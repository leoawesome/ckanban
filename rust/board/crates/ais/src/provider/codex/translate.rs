//! Codex's app-server notifications as the board's run events (Claude's stream-json shapes, see the provider README),
//! so the card's live line, the run log, the draft and every reader in `once.rs` work unchanged.
//!
//! | Codex | Board event |
//! | --- | --- |
//! | `thread/start` / `thread/resume` reply | `system`/`init` with `session_id` = thread id, `model`, `cwd` |
//! | `item/started` agentMessage | `stream_event` `message_start` + `content_block_start` (the draft starts) |
//! | `item/agentMessage/delta` | `stream_event` `content_block_delta` `text_delta` (a line that may be one of Codex's own commands waits for its end and is dropped if it is one) |
//! | `item/completed` agentMessage | `assistant` with one `text` block (message id = item id), Codex's own commands taken out (`TEXT_RULES`); a `system`/`ai_note` per command with a note |
//! | `item/completed` reasoning | `assistant` with one `thinking` block (only when it has text) |
//! | `item/started` commandExecution | `assistant` `tool_use` `Bash` {command} (the shell wrapper taken off) |
//! | `item/started` fileChange | `assistant` `tool_use` `Write` (add) or `Edit` {file_path, files, and `paths` when several} |
//! | `item/started` mcpToolCall | `assistant` `tool_use` `mcp__<server>__<tool>` {arguments} |
//! | `item/started` webSearch, imageView, collabAgentToolCall, dynamicToolCall | `tool_use` `WebSearch`, `Read`, `Agent`, its tool name |
//! | `item/completed` of a tool item | `user` `tool_result` (`is_error` when failed or declined); a `tool_use` first if none was sent |
//! | `item/completed` userMessage | `user` with `isReplay` and its text (the board's "message was read") |
//! | `error` | kept for the turn's end; `system`/`codex_retry` when Codex retries by itself |
//! | `account/rateLimits/updated` | `system`/`rate_limits` with the windows (`message_spend` reads it as a plan share) |
//! | `thread/tokenUsage/updated` | `system`/`context_usage` with `used` (the last call's total tokens) and `window` |
//! | `turn/completed` | `result`: `success`, or `error_during_execution` with `is_error` and the error's words |

use serde_json::{Map, Value, json};

/// The longest tool output kept in a run event (the full output stays in Codex's own files).
const OUTPUT_MAX: usize = 20_000;

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn clip(text: &str) -> String {
    if text.len() <= OUTPUT_MAX {
        return text.to_string();
    }
    let mut end = OUTPUT_MAX;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… (cut)", &text[..end])
}

/// `/bin/zsh -lc 'echo hi'` as `echo hi`: Codex wraps every command in a login shell; the card wants the command.
pub fn unwrap_shell(cmd: &str) -> String {
    let mut parts = cmd.splitn(3, ' ');
    let (Some(sh), Some(flag), Some(rest)) = (parts.next(), parts.next(), parts.next()) else { return cmd.to_string() };
    let shell = sh.rsplit('/').next().unwrap_or(sh);
    if !matches!(shell, "zsh" | "bash" | "sh") || !matches!(flag, "-lc" | "-c") {
        return cmd.to_string();
    }
    match rest.strip_prefix('\'').and_then(|r| r.strip_suffix('\'')) {
        Some(inner) => inner.replace("'\\''", "'"),
        None => rest.trim_matches('"').to_string(),
    }
}

/// How the board shows a tool item: (tool name, input); None for items that aren't tool calls.
pub fn tool_of(item: &Value) -> Option<(String, Value)> {
    Some(match s(item, "type") {
        "commandExecution" => {
            let cmd = match item.get("command") {
                Some(Value::Array(a)) => a.last().and_then(Value::as_str).unwrap_or("").to_string(),
                Some(Value::String(c)) => unwrap_shell(c),
                _ => String::new(),
            };
            ("Bash".into(), json!({ "command": cmd }))
        }
        "fileChange" => {
            let changes = item.get("changes").and_then(Value::as_array).cloned().unwrap_or_default();
            let first = changes.first().cloned().unwrap_or(Value::Null);
            let add = first.pointer("/kind/type").and_then(Value::as_str) == Some("add");
            let name = if add && changes.len() == 1 { "Write" } else { "Edit" };
            let mut input = json!({ "file_path": s(&first, "path"), "files": changes.len() });
            // Every file of a change of several, so a guest's card can name them all.
            if changes.len() > 1 {
                input["paths"] = changes.iter().map(|c| Value::from(s(c, "path"))).collect();
            }
            (name.into(), input)
        }
        "mcpToolCall" => {
            let args = item.get("arguments").filter(|a| a.is_object()).cloned().unwrap_or_else(|| json!({}));
            (format!("mcp__{}__{}", s(item, "server"), s(item, "tool")), args)
        }
        "webSearch" => ("WebSearch".into(), json!({ "query": s(item, "query") })),
        "imageView" => ("Read".into(), json!({ "file_path": s(item, "path") })),
        "collabAgentToolCall" => ("Agent".into(), json!({ "description": crate::runs::activity::clip(s(item, "prompt"), 80) })),
        "dynamicToolCall" => (s(item, "tool").to_string(), item.get("arguments").cloned().unwrap_or_else(|| json!({}))),
        _ => return None,
    })
}

/// A tool item's output and whether it failed.
fn tool_output(item: &Value) -> (String, bool) {
    let status = s(item, "status");
    let failed = matches!(status, "failed" | "declined");
    match s(item, "type") {
        "commandExecution" => {
            let code = item.get("exitCode").and_then(Value::as_i64);
            let out = s(item, "aggregatedOutput").to_string();
            let out = if out.is_empty() && status == "declined" { "The command was not allowed in this run.".into() } else { out };
            (clip(&out), failed || code.is_some_and(|c| c != 0))
        }
        "fileChange" => {
            let files: Vec<&str> = item.get("changes").and_then(Value::as_array).map(|a| a.iter().map(|c| s(c, "path")).collect()).unwrap_or_default();
            let what = if status == "declined" { "Not changed (this run can't edit files)" } else if failed { "Change failed" } else { "Changed" };
            (format!("{what}: {}", files.join(", ")), failed)
        }
        "mcpToolCall" => {
            if let Some(e) = item.get("error").filter(|e| !e.is_null()) {
                let msg = e.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| e.to_string());
                return (clip(&msg), true);
            }
            let text: Vec<&str> = item.pointer("/result/content").and_then(Value::as_array).map(|a| a.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect()).unwrap_or_default();
            (clip(&text.join("\n")), failed)
        }
        "webSearch" => (format!("Searched: {}", s(item, "query")), failed),
        _ => (status.to_string(), failed),
    }
}

/// The words of a Codex `error` notification's `error` (its message, else its kind).
pub fn error_words(err: &Value) -> String {
    let msg = s(err, "message");
    if !msg.is_empty() {
        return msg.to_string();
    }
    err.get("codexErrorInfo").map(|i| i.as_str().map(str::to_string).unwrap_or_else(|| i.to_string())).unwrap_or_else(|| "Codex failed".into())
}

/// `codexErrorInfo`'s kind: the string form, or the one key of the object form (`httpConnectionFailed`).
pub fn error_kind(info: Option<&Value>) -> Option<String> {
    match info? {
        Value::String(k) => Some(k.clone()),
        Value::Object(m) => m.keys().next().cloned(),
        _ => None,
    }
}

/// How full the thread is, from `thread/tokenUsage/updated`: (the last model call's total tokens, the model's window).
/// None without a window (no share to show).
pub fn context_usage(p: &Value) -> Option<(u64, u64)> {
    let u = p.get("tokenUsage")?;
    let used = u.pointer("/last/totalTokens").and_then(Value::as_u64)?;
    let window = u.get("modelContextWindow").and_then(Value::as_u64).filter(|w| *w > 0)?;
    Some((used, window))
}

/// One run's translation state.
#[derive(Default)]
pub struct Translator {
    pub thread_id: String,
    pub model: String,
    /// The text of the turn's last agent message (its final answer when it has one).
    turn_text: String,
    final_answer: bool,
    /// Tool items already shown as a tool_use.
    shown: std::collections::HashSet<String>,
    /// The last `error` notification of this turn (cleared when a turn starts).
    pub last_error: Option<Value>,
    /// The last rate limits Codex sent.
    pub rate_limits: Option<Value>,
    /// The streamed message's text not sent yet: a line starting with `:` waits for its end, since it may be one of
    /// Codex's own commands (`::browser-complete{...}`), which the draft must not show.
    held: String,
    /// Whether `held` starts at the start of a line.
    mid_line: bool,
}

/// Whether the start of a line may still turn into a command (`:` or `::name...`).
fn may_be_command(start: &str) -> bool {
    start == ":" || start.starts_with("::")
}

fn assistant(id: &str, model: &str, block: Value) -> Value {
    json!({ "type": "assistant", "message": { "id": id, "type": "message", "role": "assistant", "model": model, "content": [block] }, "parent_tool_use_id": null })
}

fn stream(event: Value) -> Value {
    json!({ "type": "stream_event", "event": event, "parent_tool_use_id": null })
}

impl Translator {
    /// The run's first event, once Codex answered `thread/start` or `thread/resume` (`result`).
    pub fn init(&mut self, result: &Value, cwd: &str) -> Value {
        let thread = result.get("thread").cloned().unwrap_or(Value::Null);
        self.thread_id = s(&thread, "id").to_string();
        self.model = result.get("model").and_then(Value::as_str).or_else(|| thread.get("model").and_then(Value::as_str)).unwrap_or("").to_string();
        let effort = result.get("reasoningEffort").cloned().unwrap_or(Value::Null);
        json!({
            "type": "system",
            "subtype": "init",
            "provider": "codex",
            "session_id": self.thread_id,
            "model": self.model,
            "effort": effort,
            "cwd": thread.get("cwd").and_then(Value::as_str).unwrap_or(cwd),
            "tools": [],
            "mcp_servers": [],
            "slash_commands": [],
        })
    }

    /// A turn started: forget the last one's text and error.
    pub fn turn_started(&mut self) {
        self.turn_text.clear();
        self.final_answer = false;
        self.last_error = None;
    }

    /// The board events for one notification (`method`, `params`).
    pub fn notification(&mut self, method: &str, p: &Value) -> Vec<Value> {
        let item = p.get("item").cloned().unwrap_or(Value::Null);
        match method {
            "item/started" => match s(&item, "type") {
                "agentMessage" => {
                    self.held.clear();
                    self.mid_line = false;
                    vec![stream(json!({ "type": "message_start" })), stream(json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }))]
                }
                _ => self.tool_use(&item).into_iter().collect(),
            },
            "item/agentMessage/delta" => {
                let d = self.release(s(p, "delta"));
                if d.is_empty() {
                    return Vec::new();
                }
                vec![stream(json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": d } }))]
            }
            "item/completed" => self.item_completed(&item),
            "error" => {
                let err = p.get("error").cloned().unwrap_or(Value::Null);
                let retry = p.get("willRetry").and_then(Value::as_bool).unwrap_or(false);
                self.last_error = Some(err.clone());
                if retry {
                    vec![json!({ "type": "system", "subtype": "codex_retry", "text": error_words(&err), "error_kind": error_kind(err.get("codexErrorInfo")) })]
                } else {
                    Vec::new()
                }
            }
            "account/rateLimits/updated" => {
                let rl = p.get("rateLimits").cloned().unwrap_or(Value::Null);
                self.rate_limits = Some(rl.clone());
                vec![json!({ "type": "system", "subtype": "rate_limits", "provider": "codex", "rate_limits": rl })]
            }
            "thread/tokenUsage/updated" => context_usage(p).map(|(used, window)| vec![json!({ "type": "system", "subtype": "context_usage", "provider": "codex", "session_id": self.thread_id, "model": self.model, "used": used, "window": window })]).unwrap_or_default(),
            "turn/completed" => vec![self.result(p)],
            _ => Vec::new(),
        }
    }

    /// A delta's text with what came before it, less what must wait: whole lines that aren't commands, and the start
    /// of a line that can't be one any more.
    fn release(&mut self, delta: &str) -> String {
        self.held.push_str(delta);
        let mut out = String::new();
        while !self.held.is_empty() {
            let nl = self.held.find('\n');
            if !self.mid_line && self.held.starts_with(':') {
                match nl {
                    Some(i) => {
                        let line: String = self.held.drain(..=i).collect();
                        if !super::TEXT_RULES.is_command(&line) {
                            out.push_str(&line);
                        }
                    }
                    None if may_be_command(&self.held) => break,
                    None => {
                        out.push_str(&std::mem::take(&mut self.held));
                        self.mid_line = true;
                    }
                }
                continue;
            }
            match nl {
                Some(i) => {
                    out.extend(self.held.drain(..=i));
                    self.mid_line = false;
                }
                None => {
                    out.push_str(&std::mem::take(&mut self.held));
                    self.mid_line = true;
                }
            }
        }
        out
    }

    fn tool_use(&mut self, item: &Value) -> Option<Value> {
        let (name, input) = tool_of(item)?;
        let id = s(item, "id").to_string();
        self.shown.insert(id.clone());
        Some(assistant(&id, &self.model, json!({ "type": "tool_use", "id": id, "name": name, "input": input })))
    }

    fn item_completed(&mut self, item: &Value) -> Vec<Value> {
        let id = s(item, "id").to_string();
        match s(item, "type") {
            "agentMessage" => {
                self.held.clear();
                // Codex's own commands come out; a message of nothing but commands is no answer (its notes only).
                let cleaned = super::TEXT_RULES.clean(s(item, "text"));
                let text = cleaned.text.to_string();
                let final_answer = s(item, "phase") == "final_answer";
                if !text.trim().is_empty() && (final_answer || !self.final_answer) {
                    self.turn_text = text.clone();
                    self.final_answer = final_answer;
                }
                let mut out = Vec::new();
                if cleaned.has_text() || cleaned.notes.is_empty() {
                    out.push(assistant(&id, &self.model, json!({ "type": "text", "text": text })));
                }
                out.extend(cleaned.notes.iter().map(|n| super::super::clean::note_event(n)));
                out
            }
            "reasoning" => {
                let parts = |k: &str| -> Vec<String> { item.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default() };
                let mut text = parts("summary");
                if text.is_empty() {
                    text = parts("content");
                }
                let text = text.join("\n\n");
                if text.trim().is_empty() {
                    return Vec::new();
                }
                vec![assistant(&id, &self.model, json!({ "type": "thinking", "thinking": text }))]
            }
            "userMessage" => {
                let text: String = item.get("content").and_then(Value::as_array).map(|a| a.iter().filter(|c| s(c, "type") == "text").map(|c| s(c, "text")).collect()).unwrap_or_default();
                vec![json!({ "type": "user", "isReplay": true, "message": { "role": "user", "content": [{ "type": "text", "text": text }] } })]
            }
            _ => {
                if tool_of(item).is_none() {
                    return Vec::new();
                }
                let mut out = Vec::new();
                if !self.shown.remove(&id) {
                    out.extend(self.tool_use(item));
                    self.shown.remove(&id);
                }
                let (content, is_error) = tool_output(item);
                out.push(json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error }] }, "parent_tool_use_id": null }));
                out
            }
        }
    }

    /// The turn's end as a `result` event.
    fn result(&mut self, p: &Value) -> Value {
        let turn = p.get("turn").cloned().unwrap_or(Value::Null);
        let status = s(&turn, "status");
        let failed = status == "failed";
        let err = turn.get("error").filter(|e| !e.is_null()).cloned().or_else(|| self.last_error.clone());
        let text = if failed { err.as_ref().map(error_words).unwrap_or_else(|| "Codex failed".into()) } else { self.turn_text.clone() };
        let mut r = Map::new();
        r.insert("type".into(), "result".into());
        r.insert("subtype".into(), (if status == "completed" { "success" } else { "error_during_execution" }).into());
        r.insert("is_error".into(), failed.into());
        r.insert("result".into(), text.into());
        r.insert("session_id".into(), self.thread_id.clone().into());
        r.insert("num_turns".into(), 1.into());
        r.insert("codex_status".into(), status.into());
        if let Some(d) = turn.get("durationMs").filter(|d| d.is_number()) {
            r.insert("duration_ms".into(), d.clone());
        }
        if failed && let Some(e) = &err {
            r.insert("codex_error".into(), e.clone());
            if let Some(k) = error_kind(e.get("codexErrorInfo")) {
                r.insert("error_kind".into(), k.into());
            }
        }
        self.turn_text.clear();
        self.final_answer = false;
        Value::Object(r)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::activity::summarize_event;

    fn tr() -> Translator {
        let mut t = Translator::default();
        let init = t.init(&json!({ "thread": { "id": "th1", "cwd": "/w" }, "model": "gpt-6.2-sol" }), "/x");
        assert_eq!(init["session_id"], "th1");
        assert_eq!(init["subtype"], "init");
        assert_eq!(init["cwd"], "/w");
        t
    }

    #[test]
    fn shell_wrapper_comes_off() {
        assert_eq!(unwrap_shell("/bin/zsh -lc 'echo hi'"), "echo hi");
        assert_eq!(unwrap_shell("/bin/zsh -lc 'echo '\\''a'\\'''"), "echo 'a'");
        assert_eq!(unwrap_shell("ls -la"), "ls -la");
        assert_eq!(unwrap_shell("bash -c \"git status\""), "git status");
    }

    #[test]
    fn a_turn_reads_like_a_claude_run() {
        let mut t = tr();
        let ev = t.notification("item/started", &json!({ "item": { "type": "agentMessage", "id": "m1" } }));
        assert_eq!(ev[0]["event"]["type"], "message_start");
        let ev = t.notification("item/agentMessage/delta", &json!({ "itemId": "m1", "delta": "Hel" }));
        assert_eq!(ev[0]["event"]["delta"]["text"], "Hel");
        let ev = t.notification("item/completed", &json!({ "item": { "type": "agentMessage", "id": "m1", "text": "Looking", "phase": "commentary" } }));
        assert_eq!(summarize_event(&ev[0], false).as_deref(), Some("Looking"));
        let cmd = json!({ "type": "commandExecution", "id": "exec-1", "command": "/bin/zsh -lc 'bun run test'", "status": "inProgress" });
        let ev = t.notification("item/started", &json!({ "item": cmd }));
        assert_eq!(summarize_event(&ev[0], false).as_deref(), Some("Running tests"));
        let done = json!({ "type": "commandExecution", "id": "exec-1", "command": "x", "status": "completed", "exitCode": 1, "aggregatedOutput": "1 fail" });
        let ev = t.notification("item/completed", &json!({ "item": done }));
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0]["message"]["content"][0]["tool_use_id"], "exec-1");
        assert_eq!(ev[0]["message"]["content"][0]["is_error"], true);
        let mcp = json!({ "type": "mcpToolCall", "id": "exec-2", "server": "ckanban", "tool": "update_status", "arguments": { "a": 1 }, "status": "completed", "result": { "content": [{ "type": "text", "text": "ok" }] } });
        // Completed without a start: the tool_use comes first.
        let ev = t.notification("item/completed", &json!({ "item": mcp }));
        assert_eq!(ev.len(), 2);
        assert_eq!(summarize_event(&ev[0], false).as_deref(), Some("ckanban: update status"));
        assert_eq!(ev[1]["message"]["content"][0]["content"], "ok");
        let file = json!({ "type": "fileChange", "id": "exec-3", "changes": [{ "path": "/w/a.txt", "kind": { "type": "add" } }], "status": "declined" });
        let ev = t.notification("item/completed", &json!({ "item": file }));
        assert_eq!(summarize_event(&ev[0], false).as_deref(), Some("Writing a.txt"));
        assert_eq!(ev[1]["message"]["content"][0]["is_error"], true);
        assert!(ev[0]["message"]["content"][0]["input"].get("paths").is_none(), "one file: file_path only");
        let two = json!({ "type": "fileChange", "id": "exec-4", "changes": [{ "path": "/w/a.txt", "kind": { "type": "update" } }, { "path": "/w/b.txt", "kind": { "type": "update" } }], "status": "completed" });
        let ev = t.notification("item/completed", &json!({ "item": two }));
        assert_eq!(ev[0]["message"]["content"][0]["input"]["paths"], json!(["/w/a.txt", "/w/b.txt"]), "a change of several names every file");
        t.notification("item/completed", &json!({ "item": { "type": "agentMessage", "id": "m2", "text": "Done.\nCKANBAN_RESULT: {}", "phase": "final_answer" } }));
        t.notification("item/completed", &json!({ "item": { "type": "agentMessage", "id": "m3", "text": "later commentary", "phase": "commentary" } }));
        let ev = t.notification("turn/completed", &json!({ "turn": { "id": "u1", "status": "completed", "durationMs": 1200 } }));
        assert_eq!(ev[0]["type"], "result");
        assert_eq!(ev[0]["subtype"], "success");
        assert_eq!(ev[0]["result"], "Done.\nCKANBAN_RESULT: {}");
        assert_eq!(ev[0]["session_id"], "th1");
    }

    #[test]
    fn a_failed_turn_carries_its_error() {
        let mut t = tr();
        t.turn_started();
        let ev = t.notification("error", &json!({ "error": { "message": "Reconnecting... 1/5", "codexErrorInfo": { "responseStreamDisconnected": { "httpStatusCode": 401 } } }, "willRetry": true }));
        assert_eq!(ev[0]["subtype"], "codex_retry");
        t.notification("error", &json!({ "error": { "message": "The 'x' model is not supported", "codexErrorInfo": "modelNotFound" }, "willRetry": false }));
        let ev = t.notification("turn/completed", &json!({ "turn": { "status": "failed", "error": null } }));
        assert_eq!(ev[0]["is_error"], true);
        assert_eq!(ev[0]["result"], "The 'x' model is not supported");
        assert_eq!(ev[0]["error_kind"], "modelNotFound");
    }

    #[test]
    fn token_usage_becomes_a_context_event() {
        let mut t = tr();
        let p = json!({ "threadId": "th1", "turnId": "u1", "tokenUsage": { "total": { "totalTokens": 40000 }, "last": { "totalTokens": 17549, "inputTokens": 17000 }, "modelContextWindow": 258400 } });
        let ev = t.notification("thread/tokenUsage/updated", &p);
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0]["type"], "system");
        assert_eq!(ev[0]["subtype"], "context_usage");
        assert_eq!(ev[0]["used"], 17549);
        assert_eq!(ev[0]["window"], 258400);
        assert_eq!(ev[0]["session_id"], "th1");
        assert_eq!(summarize_event(&ev[0], false), None);
        // No window: nothing to show.
        assert!(t.notification("thread/tokenUsage/updated", &json!({ "tokenUsage": { "last": { "totalTokens": 5 } } })).is_empty());
    }
}

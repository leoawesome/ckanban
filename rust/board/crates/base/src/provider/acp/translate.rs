//! An ACP agent's `session/update` notifications as the board's run events (Claude's stream-json shapes, see the
//! provider README), so the card's live line, the run log, the draft and every reader in `once.rs` work unchanged.
//!
//! | ACP | Board event |
//! | --- | --- |
//! | `session/new` / `session/resume` answer | `system`/`init` with `provider`, `session_id`, `model`, `cwd` |
//! | first `agent_message_chunk` of a message | `stream_event` `message_start` + `content_block_start` (the draft starts) |
//! | `agent_message_chunk` | `stream_event` `content_block_delta` `text_delta` |
//! | the message's end (another message, a tool call, the prompt's end) | `assistant` with one `text` block |
//! | `agent_thought_chunk`s | `assistant` with one `thinking` block, at the thought's end; at its first chunk a `live_line` "<AI> is thinking…" |
//! | the agent's tool servers starting after a prompt went out (`Dialect::tools_starting`, Grok's `_x.ai/mcp/*`) | `system` `live_line` "Waiting for Grok's tools to start (1 of 2 ready)", until the first real update |
//! | `tool_call` | `assistant` `tool_use` (Claude's tool name: `Dialect::tool`, else by ACP `kind`) |
//! | `tool_call` / `tool_call_update` with status `completed` or `failed` | `user` `tool_result` (`is_error` when failed); a `tool_use` first if none was sent |
//! | a message the board sends (`session/prompt`) | `user` with `isReplay` and its text (the board's "message was read") |
//! | `session/prompt` answer | `result`: `success` (`end_turn`), `error_during_execution` otherwise, with `usage` |
//! | `session/prompt` error | `result` with `is_error`, the error's words and `error_kind` (`limit`, `transient`) |
//!
//! | `usage_update` (agy) | `system`/`context_usage` with `used` and `window` (its `size`) |
//! | `session/prompt` answer's `_meta.totalTokens` (Grok, no `usage_update`) | `system`/`context_usage`, the window from `session/new`'s model list (`_meta.totalContextTokens`) |
//!
//! `session_info_update`, `available_commands_update`, `config_option_update`, `plan` and the
//! replayed `user_message_chunk` are left out.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::dialect::{Dialect, ToolsStart};

/// The longest tool output kept in a run event (the full output stays in the agent's own files).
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

/// A tool call's input as the agent gives it (`rawInput`, else agy's `args`).
fn input_of(u: &Value) -> Value {
    u.get("rawInput").filter(|v| !v.is_null()).or_else(|| u.get("args")).cloned().unwrap_or_else(|| json!({}))
}

/// The first path a tool call names.
fn first_path(u: &Value) -> String {
    u.pointer("/locations/0/path").and_then(Value::as_str).unwrap_or("").to_string()
}

/// How the board shows a tool call: (Claude's tool name, input). The dialect's own names first, then ACP's `kind`.
pub fn tool_of(d: &dyn Dialect, u: &Value) -> (String, Value) {
    let input = input_of(u);
    let own = d.call_name(u);
    let name = own.as_str();
    if let Some(t) = d.tool(name, &input) {
        return t;
    }
    let title = s(u, "title").to_string();
    match s(u, "kind") {
        "execute" => ("Bash".into(), json!({ "command": title })),
        "read" => ("Read".into(), json!({ "file_path": first_path(u) })),
        "edit" => ("Edit".into(), json!({ "file_path": first_path(u) })),
        "delete" => ("Delete".into(), json!({ "file_path": first_path(u) })),
        "search" => ("Grep".into(), json!({ "pattern": title })),
        "fetch" => ("WebFetch".into(), json!({ "url": title })),
        _ => {
            let n = if !name.is_empty() { name.to_string() } else if !title.is_empty() { title } else { "Tool".into() };
            (n, input)
        }
    }
}

/// A finished tool call's output text: its content blocks' text (a diff as "Changed: <path>"), else `rawOutput`.
pub fn tool_output(u: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for c in u.get("content").and_then(Value::as_array).into_iter().flatten() {
        match s(c, "type") {
            "content" => {
                let t = c.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                if !t.is_empty() {
                    parts.push(t.to_string());
                }
            }
            "diff" => parts.push(format!("Changed: {}", s(c, "path"))),
            "terminal" => {}
            _ => {}
        }
    }
    if parts.is_empty() {
        match u.get("rawOutput") {
            Some(Value::String(t)) => parts.push(t.clone()),
            Some(Value::Object(o)) => {
                // Grok's tool-server answer: `output` is `{"OkayOutput": text}` or `{"Error": text}`; its tool search
                // has the text in `content`.
                let inner = o.get("output").and_then(Value::as_object).filter(|m| m.len() == 1).and_then(|m| m.values().next()).and_then(Value::as_str);
                if let Some(t) = o.get("output").and_then(Value::as_str).or(inner).or_else(|| o.get("content").and_then(Value::as_str)) {
                    parts.push(t.to_string());
                } else if !o.is_empty() {
                    parts.push(Value::Object(o.clone()).to_string());
                }
            }
            _ => {}
        }
    }
    clip(&parts.join("\n"))
}

/// One run's translation state.
pub struct Translator {
    pub provider: &'static str,
    pub session_id: String,
    pub model: String,
    /// The message being streamed: its id and text so far.
    msg: Option<(String, String)>,
    /// The thought being streamed.
    thought: String,
    /// The text of the prompt's last message (its answer).
    turn_text: String,
    /// Tool calls already shown as a tool_use.
    shown: HashSet<String>,
    /// Tool calls already finished (an update after the end is left out).
    finished: HashSet<String>,
    n: u64,
    /// Each model's context window, from `session/new`'s `models.availableModels[]._meta.totalContextTokens` (Grok).
    windows: std::collections::HashMap<String, u64>,
    /// The agent sends `usage_update` itself (agy): the prompt answer's tokens aren't used then.
    usage_updates: bool,
    /// A prompt went out and nothing of the agent's own (a message, thought or tool call) came yet.
    awaiting: bool,
    /// The agent's tool servers: the last progress it gave, while they are still starting.
    tools: Option<(u64, u64)>,
    /// The tools line last shown in this wait (the same one isn't sent twice).
    tools_line: Option<String>,
}

/// A line for the card's and the chat's live line only (`runs::activity::summarize_event`); the transcript skips it.
/// The rules of an id the board doesn't know (a test's): none.
static NO_RULES: crate::provider::clean::TextRules = crate::provider::clean::TextRules::none("");

pub fn live_line(text: &str) -> Value {
    json!({ "type": "system", "subtype": "live_line", "text": text })
}

fn assistant(id: &str, model: &str, block: Value) -> Value {
    json!({ "type": "assistant", "message": { "id": id, "type": "message", "role": "assistant", "model": model, "content": [block] }, "parent_tool_use_id": null })
}

fn stream(event: Value) -> Value {
    json!({ "type": "stream_event", "event": event, "parent_tool_use_id": null })
}

impl Translator {
    pub fn new(provider: &'static str) -> Self {
        Translator { provider, session_id: String::new(), model: String::new(), msg: None, thought: String::new(), turn_text: String::new(), shown: HashSet::new(), finished: HashSet::new(), n: 0, awaiting: false, tools: None, tools_line: None, windows: Default::default(), usage_updates: false }
    }

    /// The run's first event, once the agent answered `session/new` or `session/resume` (`result`).
    pub fn init(&mut self, session_id: &str, result: &Value, cwd: &str) -> Value {
        self.session_id = session_id.to_string();
        if let Some(m) = result.pointer("/models/currentModelId").and_then(Value::as_str) {
            self.model = m.to_string();
        }
        for m in result.pointer("/models/availableModels").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(id), Some(w)) = (m.get("modelId").and_then(Value::as_str), m.pointer("/_meta/totalContextTokens").and_then(Value::as_u64).filter(|w| *w > 0)) {
                self.windows.insert(id.to_string(), w);
            }
        }
        json!({
            "type": "system",
            "subtype": "init",
            "provider": self.provider,
            "session_id": self.session_id,
            "model": self.model,
            "cwd": cwd,
            "tools": [],
            "mcp_servers": [],
            "slash_commands": [],
        })
    }

    /// A message the board sent, as the board's "message was read".
    pub fn sent(&self, text: &str) -> Value {
        json!({ "type": "user", "isReplay": true, "message": { "role": "user", "content": [{ "type": "text", "text": text }] } })
    }

    /// A prompt went out: until the agent's first update the live line says its tools are starting, if they are.
    pub fn prompt_started(&mut self) -> Vec<Value> {
        self.awaiting = true;
        self.tools_line = None;
        self.tools_line_now()
    }

    /// The agent's tool servers starting (`Dialect::tools_starting`).
    pub fn tools_starting(&mut self, n: ToolsStart) -> Vec<Value> {
        match n {
            ToolsStart::Progress { connected, total } => {
                self.tools = Some((connected.min(total), total));
                self.tools_line_now()
            }
            ToolsStart::Ready => {
                self.tools = None;
                // The wait is over and the model call starts: the line goes back to thinking.
                if self.awaiting && self.tools_line.take().is_some() { vec![live_line(&self.thinking_line())] } else { Vec::new() }
            }
        }
    }

    fn tools_line_now(&mut self) -> Vec<Value> {
        let Some((connected, total)) = self.tools.filter(|_| self.awaiting) else { return Vec::new() };
        let line = format!("Waiting for {}'s tools to start ({connected} of {total} ready)", self.provider_name());
        if self.tools_line.as_deref() == Some(line.as_str()) {
            return Vec::new();
        }
        self.tools_line = Some(line.clone());
        vec![live_line(&line)]
    }

    /// The thinking marker the card shows with the AI's name (`runloop::rules::thinking_line`, `avatarMood.ts`).
    fn thinking_line(&self) -> String {
        format!("{} is thinking…", self.provider_name())
    }

    fn next_id(&mut self, what: &str) -> String {
        self.n += 1;
        format!("{what}-{}", self.n)
    }

    /// Ends the message and thought being streamed (their `assistant` events).
    pub fn flush(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        if !self.thought.trim().is_empty() {
            let id = self.next_id("thought");
            out.push(assistant(&id, &self.model, json!({ "type": "thinking", "thinking": std::mem::take(&mut self.thought) })));
        }
        self.thought.clear();
        if let Some((id, text)) = self.msg.take()
            && !text.trim().is_empty()
        {
            // The AI's own commands come out (`provider::clean`; Gemini and Grok have none): a message of nothing but
            // commands is no answer, only its notes.
            let rules = crate::provider::clean::rules_for(self.provider).unwrap_or(&NO_RULES);
            let cleaned = rules.clean(&text);
            if cleaned.has_text() {
                self.turn_text = cleaned.text.to_string();
                out.push(assistant(&id, &self.model, json!({ "type": "text", "text": cleaned.text })));
            }
            out.extend(cleaned.notes.iter().map(|n| crate::provider::clean::note_event(n)));
        }
        out
    }

    /// The board events for one `session/update`'s `update`.
    pub fn update(&mut self, d: &dyn Dialect, u: &Value) -> Vec<Value> {
        let kind = s(u, "sessionUpdate");
        if matches!(kind, "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update") {
            self.awaiting = false;
            self.tools_line = None;
        }
        match kind {
            "agent_message_chunk" => {
                let text = u.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                let mid = s(u, "messageId").to_string();
                let mut out = Vec::new();
                let same = self.msg.as_ref().is_some_and(|(id, _)| mid.is_empty() || *id == mid);
                if !same {
                    out.extend(self.flush());
                    let id = if mid.is_empty() { self.next_id("msg") } else { mid };
                    self.msg = Some((id, String::new()));
                    out.push(stream(json!({ "type": "message_start" })));
                    out.push(stream(json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } })));
                }
                if !text.is_empty() {
                    if let Some((_, t)) = self.msg.as_mut() {
                        t.push_str(text);
                    }
                    out.push(stream(json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": text } })));
                }
                out
            }
            "agent_thought_chunk" => {
                let text = u.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                // The thought is sent whole at its end; the live line says so at its start.
                let starts = self.thought.trim().is_empty() && !text.trim().is_empty();
                self.thought.push_str(text);
                if starts { vec![live_line(&self.thinking_line())] } else { Vec::new() }
            }
            "tool_call" | "tool_call_update" => self.tool(d, u),
            "usage_update" => {
                self.usage_updates = true;
                let used = u.get("used").and_then(Value::as_u64);
                let size = u.get("size").and_then(Value::as_u64).filter(|w| *w > 0);
                match (used, size) {
                    // `used: 0` comes once at the start, before anything was said: not worth a line.
                    (Some(used), Some(window)) if used > 0 => vec![self.context(used, window)],
                    _ => Vec::new(),
                }
            }
            _ => Vec::new(),
        }
    }

    fn tool(&mut self, d: &dyn Dialect, u: &Value) -> Vec<Value> {
        let id = s(u, "toolCallId").to_string();
        if id.is_empty() || self.finished.contains(&id) {
            return Vec::new();
        }
        let mut out = self.flush();
        if !self.shown.contains(&id) && (s(u, "sessionUpdate") == "tool_call" || u.get("kind").is_some() || !d.call_name(u).is_empty()) {
            let (name, input) = tool_of(d, u);
            self.shown.insert(id.clone());
            out.push(assistant(&id, &self.model, json!({ "type": "tool_use", "id": id, "name": name, "input": input })));
        }
        let status = s(u, "status");
        if matches!(status, "completed" | "failed") {
            if !self.shown.contains(&id) {
                let (name, input) = tool_of(d, u);
                out.push(assistant(&id, &self.model, json!({ "type": "tool_use", "id": id, "name": name, "input": input })));
            }
            self.shown.remove(&id);
            self.finished.insert(id.clone());
            let content = tool_output(u);
            out.push(json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": status == "failed" }] }, "parent_tool_use_id": null }));
        }
        out
    }

    /// A model's window from the model list: its id, else its id without the effort ("grok-4.7-low" → "grok-4.7").
    fn window_of(&self, model: &str) -> Option<u64> {
        self.windows.get(model).or_else(|| self.windows.get(super::dialect::split_effort(model).0)).copied()
    }

    /// How full the conversation is (`system`/`context_usage`).
    fn context(&self, used: u64, window: u64) -> Value {
        json!({ "type": "system", "subtype": "context_usage", "provider": self.provider, "session_id": self.session_id, "model": self.model, "used": used, "window": window })
    }

    /// The prompt's end: its answer (`stopReason`, `usage`) as a `result` event, after the last message.
    pub fn result(&mut self, answer: &Value) -> Vec<Value> {
        let mut out = self.flush();
        self.awaiting = false;
        let stop = s(answer, "stopReason");
        let mut r = Map::new();
        r.insert("type".into(), "result".into());
        r.insert("subtype".into(), (if stop == "end_turn" { "success" } else { "error_during_execution" }).into());
        // A cancelled prompt (Stop) is not a failure; a refusal or a cut-off answer is.
        let failed = !matches!(stop, "end_turn" | "cancelled");
        r.insert("is_error".into(), failed.into());
        let text = std::mem::take(&mut self.turn_text);
        let text = if failed && text.trim().is_empty() { format!("{} stopped: {stop}", self.provider_name()) } else { text };
        r.insert("result".into(), text.into());
        r.insert("session_id".into(), self.session_id.clone().into());
        r.insert("num_turns".into(), 1.into());
        r.insert("stop_reason".into(), stop.into());
        // agy gives `usage`; Grok puts it in `_meta.usage`.
        if let Some(u) = answer.get("usage").or_else(|| answer.pointer("/_meta/usage")).filter(|u| u.is_object()) {
            let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
            r.insert("usage".into(), json!({ "input_tokens": n("inputTokens"), "output_tokens": n("outputTokens") + n("thoughtTokens"), "cache_read_input_tokens": n("cachedReadTokens"), "cache_creation_input_tokens": n("cachedWriteTokens") + n("cacheCreationTokens") }));
        }
        // Grok: no `usage_update`; `_meta.totalTokens` is the conversation's size after the call, against the model's
        // window from `session/new`.
        if !self.usage_updates
            && let Some(used) = answer.pointer("/_meta/totalTokens").and_then(Value::as_u64)
        {
            let model = answer.pointer("/_meta/modelId").and_then(Value::as_str).unwrap_or(&self.model);
            if let Some(w) = self.window_of(model).or_else(|| self.window_of(&self.model)) {
                out.push(self.context(used, w));
            }
        }
        out.push(Value::Object(r));
        self.shown.clear();
        out
    }

    /// The prompt failed (a JSON-RPC error): a `result` with its words and `kind` (`limit`, `transient`, or none).
    pub fn failed(&mut self, words: &str, kind: Option<&str>) -> Vec<Value> {
        let mut out = self.flush();
        self.awaiting = false;
        self.turn_text.clear();
        let mut r = json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "result": words, "session_id": self.session_id, "num_turns": 1 });
        if let Some(k) = kind {
            r["error_kind"] = k.into();
        }
        out.push(r);
        self.shown.clear();
        out
    }

    fn provider_name(&self) -> &'static str {
        crate::provider::provider_name(self.provider)
    }
}

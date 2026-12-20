//! `RolloutParser`: a Codex rollout file, fed as it grows, into the common chat format (`provider::history`).
//!
//! The chat reads only the `event_msg` lines whose payload is `item_completed`: they carry the same items app-server
//! reports live (`UserMessage`, `AgentMessage`, `Reasoning`, `CommandExecution`, `FileChange`, `McpToolCall`, ...).
//! `response_item` lines are skipped: the first `user` messages there are Codex's own context (AGENTS.md, the
//! environment), and in Codex 0.174 every shell, patch and tool call goes through one `exec` JavaScript tool, so they
//! show a script instead of the call.
//!
//! Tool calls are given Claude Code's tool names where they mean the same (a command is `Bash` with `command`, a new
//! file `Write` with `file_path` and `content`, a changed one `MultiEdit` with `file_path` and `edits`), so the chat's
//! icons, plain-words lines and diff view work unchanged; a tool server's tool is `mcp__<server>__<tool>`, which makes
//! the board's own tools (server `ckanban`) show their cards as for Claude.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use crate::provider::claude::history::parser::{SessionParser, last_message, pending_since};
use crate::provider::claude::history::subagents::tool_label;
use crate::provider::history::Parsed;
use crate::sessions::Obj;
use crate::sessions::js;
use crate::sessions::markers;
use crate::sessions::text::parse_setup_block;

/// One tool call as the chat shows it: Claude's tool name and input, the output, and whether it failed.
pub struct Call {
    /// The item id, or `<item id>:<n>` for the n-th (from 1) of several files one change touched.
    pub id: String,
    pub name: String,
    pub input: Value,
    pub output: String,
    pub error: bool,
}

impl Call {
    /// A `tool_use` block, the shape the board's shared marker code reads.
    pub fn block(&self) -> Value {
        json!({ "type": "tool_use", "id": self.id, "name": self.name, "input": self.input })
    }
}

fn str_at<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

/// The text parts of a content list (`text` / `Text` items), one per line.
fn content_text(content: Option<&Value>) -> String {
    let Some(Value::Array(a)) = content else { return String::new() };
    a.iter()
        .filter(|c| str_at(c, "type").is_some_and(|t| t.eq_ignore_ascii_case("text")))
        .map(|c| js::string_or_empty(c.get("text")))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The command a `CommandExecution` ran: `["/bin/zsh", "-lc", "echo hi"]` is `echo hi`; a string as is.
pub fn command_line(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => {
            let parts: Vec<String> = a.iter().map(js::string).collect();
            match parts.as_slice() {
                [_, flag, cmd] if flag == "-lc" || flag == "-c" => cmd.clone(),
                _ => parts.join(" "),
            }
        }
        _ => String::new(),
    }
}

/// A unified diff's hunks as Edit pairs (`old_string`, `new_string`).
fn hunks(diff: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let (mut old, mut new, mut open) = (Vec::new(), Vec::new(), false);
    let mut flush = |old: &mut Vec<&str>, new: &mut Vec<&str>, open: &mut bool| {
        if *open && (!old.is_empty() || !new.is_empty()) {
            out.push(json!({ "old_string": old.join("\n"), "new_string": new.join("\n") }));
        }
        old.clear();
        new.clear();
        *open = false;
    };
    for line in diff.lines() {
        if line.starts_with("@@") {
            flush(&mut old, &mut new, &mut open);
            open = true;
        } else if line.starts_with("---") || line.starts_with("+++") || line.starts_with("diff ") || line.starts_with("index ") {
            continue;
        } else if let Some(l) = line.strip_prefix('-') {
            open = true;
            old.push(l);
        } else if let Some(l) = line.strip_prefix('+') {
            open = true;
            new.push(l);
        } else if let Some(l) = line.strip_prefix(' ') {
            old.push(l);
            new.push(l);
        }
    }
    flush(&mut old, &mut new, &mut open);
    out
}

/// One changed file of a `FileChange`: (`Write` | `MultiEdit` | `Delete`, input).
fn file_call(path: &str, kind: &Value) -> (String, Value) {
    let ty = str_at(kind, "type").unwrap_or("update");
    match ty {
        "add" => ("Write".into(), json!({ "file_path": path, "content": js::string_or_empty(kind.get("content")) })),
        "delete" => ("Delete".into(), json!({ "file_path": path })),
        _ => {
            let diff = str_at(kind, "unified_diff").or_else(|| str_at(kind, "diff")).unwrap_or("");
            let mut input = json!({ "file_path": path, "edits": hunks(diff) });
            if let Some(to) = str_at(kind, "move_path").filter(|m| !m.is_empty()) {
                input["move_path"] = json!(to);
            }
            ("MultiEdit".into(), input)
        }
    }
}

/// A completed item's tool calls (none for messages and reasoning).
pub fn calls(item: &Value) -> Vec<Call> {
    let id = str_at(item, "id").unwrap_or("").to_string();
    let status = str_at(item, "status").unwrap_or("");
    let failed = matches!(status, "failed" | "declined");
    match str_at(item, "type").unwrap_or("") {
        "UserMessage" | "AgentMessage" | "Reasoning" | "" => Vec::new(),
        "CommandExecution" => {
            let code = item.get("exit_code").and_then(Value::as_i64);
            vec![Call {
                id,
                name: "Bash".into(),
                input: json!({ "command": command_line(item.get("command")) }),
                output: js::string_or_empty(item.get("aggregated_output")),
                error: failed || code.is_some_and(|c| c != 0),
            }]
        }
        "FileChange" => {
            let output = [item.get("stdout"), item.get("stderr")].into_iter().map(js::string_or_empty).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
            let changes: Vec<(String, Value)> = match item.get("changes") {
                Some(Value::Object(m)) => m.iter().map(|(p, k)| (p.clone(), k.clone())).collect(),
                // The live event's shape: `[{path, kind, diff}]`.
                Some(Value::Array(a)) => a
                    .iter()
                    .map(|c| {
                        let mut k = c.get("kind").cloned().unwrap_or(Value::Null);
                        if let (Some(o), Some(d)) = (k.as_object_mut(), c.get("diff")) {
                            o.entry("diff").or_insert(d.clone());
                        }
                        (js::string_or_empty(c.get("path")), k)
                    })
                    .collect(),
                _ => Vec::new(),
            };
            changes
                .into_iter()
                .enumerate()
                .map(|(i, (path, kind))| {
                    let (name, input) = file_call(&path, &kind);
                    Call { id: if i == 0 { id.clone() } else { format!("{id}:{i}") }, name, input, output: output.clone(), error: failed }
                })
                .collect()
        }
        "McpToolCall" => {
            let server = str_at(item, "server").unwrap_or("");
            let tool = str_at(item, "tool").unwrap_or("");
            let result = item.get("result").unwrap_or(&Value::Null);
            let err = item.get("error").filter(|e| !e.is_null());
            let mut output = markers::result_text(result.get("content").unwrap_or(&Value::Null));
            if let Some(e) = err {
                let words = str_at(e, "message").map(str::to_string).unwrap_or_else(|| js::string(e));
                output = if output.is_empty() { words } else { format!("{output}\n{words}") };
            }
            vec![Call {
                id,
                name: format!("mcp__{server}__{tool}"),
                input: item.get("arguments").filter(|a| a.is_object()).cloned().unwrap_or_else(|| json!({})),
                output,
                error: failed || err.is_some() || result.get("isError") == Some(&Value::Bool(true)),
            }]
        }
        "WebSearch" => vec![Call { id, name: "WebSearch".into(), input: json!({ "query": js::string_or_empty(item.get("query")) }), output: String::new(), error: failed }],
        other => {
            // Another kind of step (image view, plan update...): a row named by its kind, its fields as the input.
            let mut input: Map<String, Value> = item.as_object().cloned().unwrap_or_default();
            input.remove("id");
            input.remove("type");
            vec![Call { id, name: other.to_string(), input: Value::Object(input), output: String::new(), error: failed }]
        }
    }
}

/// How many copies deep a copy's history is followed (a copy of a copy...); deeper ones show from their own start.
const MAX_BASES: u8 = 16;

/// Codex's rollout file as it grows into a `Parsed`.
///
/// A copy of a thread (`thread/fork`: Branch, Fork from here, a Codex Rewind) keeps none of the copied messages: its
/// first line's `history_base` names the original thread and how many bytes of the original's rollout come first.
/// Those are read from the original's file (found by id in `sessions`) and parsed before the copy's own lines.
#[derive(Default)]
pub struct RolloutParser {
    title: Option<String>,
    entries: Vec<Value>,
    // A completion updates the start row even when the two events arrived in separate reads.
    active_agents: std::collections::HashMap<String, usize>,
    /// Published pages by url (a newer publish of the same url moves it last).
    artifacts: Vec<Value>,
    tail: Vec<u8>,
    snapshot: Option<Arc<Parsed>>,
    /// Where an original's rollout is looked for (None: Codex's own sessions folder).
    sessions: Option<PathBuf>,
    /// How many originals were followed to reach this file.
    depth: u8,
    /// The turn of the last user message that can be rewound to: a turn's later messages (sent while it ran) can't.
    rewind_turn: Option<String>,
    /// A compacted marker already emitted the notice for the next ContextCompaction.
    pending_compaction: bool,
}

fn base(uuid: &str, at: &str, role: &str, kind: &str, text: &str) -> Obj {
    let mut e = Obj::new();
    e.insert("uuid".into(), json!(uuid));
    e.insert("at".into(), json!(at));
    e.insert("role".into(), json!(role));
    e.insert("kind".into(), json!(kind));
    e.insert("text".into(), json!(text));
    e
}

/// `basename(p)` without its extension.
fn label_of(path: &str) -> String {
    let b = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    match b.rfind('.') {
        Some(i) if i > 0 && b[i + 1..].bytes().all(|c| c.is_ascii_alphanumeric()) => b[..i].to_string(),
        _ => b.to_string(),
    }
}

impl RolloutParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// A parser that finds a copy's original in `sessions`.
    pub fn in_folder(sessions: PathBuf) -> Self {
        RolloutParser { sessions: Some(sessions), ..Self::default() }
    }

    /// A copy's first line: the original's history up to where the copy was made, parsed first. Blocking (reads that
    /// part of the original's file).
    fn base(&mut self, payload: &Value) {
        let Some(b) = payload.get("history_base") else { return };
        let (Some(thread), Some(end)) = (str_at(b, "thread_id"), b.get("end_byte_offset").and_then(Value::as_u64)) else { return };
        if self.depth >= MAX_BASES || !self.entries.is_empty() {
            return;
        }
        let sessions = self.sessions.clone().unwrap_or_else(super::files::sessions_dir);
        let Some(file) = super::files::find_rollout(&sessions, thread) else { return };
        let Ok(f) = std::fs::File::open(&file) else { return };
        let mut bytes = Vec::new();
        use std::io::Read;
        if f.take(end).read_to_end(&mut bytes).is_err() {
            return;
        }
        let mut p = RolloutParser { sessions: Some(sessions), depth: self.depth + 1, ..Self::default() };
        p.lines(&String::from_utf8_lossy(&bytes));
        // A message of the original names its thread: a copy may not know the original's turns (a second Rewind
        // that goes back before the copy forks from the original instead).
        for e in &mut p.entries {
            if let Some(o) = e.as_object_mut()
                && o.contains_key("turnId")
                && !o.contains_key("turnThread")
            {
                o.insert("turnThread".into(), json!(thread));
            }
        }
        self.active_agents = p.active_agents;
        self.entries = p.entries;
        self.artifacts = p.artifacts;
        self.title = self.title.take().or(p.title);
        self.rewind_turn = p.rewind_turn;
        self.snapshot = None;
    }

    /// New bytes of the file, cut anywhere (even inside a line or a character); a half-written last line waits.
    pub fn feed(&mut self, chunk: &[u8]) {
        let mut buf = std::mem::take(&mut self.tail);
        buf.extend_from_slice(chunk);
        let mut start = 0;
        if let Some(nl) = buf.iter().rposition(|&b| b == b'\n') {
            let text = String::from_utf8_lossy(&buf[..nl]).into_owned();
            self.lines(&text);
            start = nl + 1;
        }
        let rest = &buf[start..];
        if !rest.is_empty() && rest[0] == b'{' && rest[rest.len() - 1] == b'}'
            && let Ok(ev @ Value::Object(_)) = serde_json::from_slice::<Value>(rest)
        {
            self.event(&ev);
            return;
        }
        self.tail = rest.to_vec();
    }

    /// Whole lines (the last one may lack its newline).
    pub fn lines(&mut self, text: &str) {
        for line in text.split('\n') {
            // Cheap skip: the chat reads only completed items and a few markers.
            if line.is_empty() || !(line.contains("\"event_msg\"") || line.contains("\"compacted\"") || line.contains("\"history_base\"")) {
                continue;
            }
            if let Ok(ev @ Value::Object(_)) = serde_json::from_str::<Value>(line) {
                self.event(&ev);
            }
        }
    }

    fn push(&mut self, e: Obj) {
        self.entries.push(Value::Object(e));
    }

    fn event(&mut self, ev: &Value) {
        let at = str_at(ev, "timestamp").unwrap_or("").to_string();
        let payload = ev.get("payload").unwrap_or(&Value::Null);
        match str_at(ev, "type") {
            Some("compacted") => {
                self.snapshot = None;
                self.pending_compaction = true;
                let uuid = format!("compacted:{}", self.entries.len());
                self.push(base(&uuid, &at, "user", "board", "Conversation compacted"));
            }
            Some("session_meta") => self.base(payload),
            Some("event_msg") => match str_at(payload, "type") {
                Some("item_completed") => {
                    let item = payload.get("item").unwrap_or(&Value::Null);
                    // Metadata may separate the records, even across reads. Only the next completed
                    // item in this turn can match. Keep the marker's original row and timestamp.
                    if std::mem::take(&mut self.pending_compaction) && str_at(item, "type") == Some("ContextCompaction") {
                        return;
                    }
                    self.snapshot = None;
                    self.item(item, &at, str_at(payload, "turn_id"));
                }
                Some("task_started" | "task_complete" | "turn_aborted" | "item_started") => self.pending_compaction = false,
                Some("thread_name_updated") => {
                    if let Some(n) = str_at(payload, "thread_name").map(js::trim).filter(|n| !n.is_empty()) {
                        self.snapshot = None;
                        self.title = Some(n.to_string());
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    fn publish(&mut self, text: &str, at: &str) {
        let mut links: Vec<(String, String)> = markers::published(text).into_iter().map(|(p, u)| (label_of(&p), u)).collect();
        if links.is_empty()
            && let Some(l) = markers::published_json(text)
        {
            links.push(l);
        }
        for (label, url) in links {
            self.artifacts.retain(|a| a.get("url").and_then(Value::as_str) != Some(url.as_str()));
            self.artifacts.push(json!({ "url": url, "label": label, "at": at }));
        }
    }

    // Codex records lifecycle events, without the child transcript. Keep unrecognised
    // events available as ordinary tool details.
    fn agent_activity(&mut self, item: &Value, id: &str, at: &str) -> bool {
        let Some(thread) = str_at(item, "agent_thread_id").filter(|v| !v.is_empty()) else { return false };
        let status = match str_at(item, "kind") {
            Some("started") => "running",
            Some("completed") => "done",
            Some("failed") => "failed",
            Some("stopped" | "cancelled" | "aborted") => "stopped",
            _ => return false,
        };
        let running = status == "running";
        if !running && let Some(index) = self.active_agents.remove(thread) {
            let agent = &mut self.entries[index]["agent"];
            agent["status"] = json!(status);
            agent["updatedAt"] = json!(at);
            agent["endedAt"] = json!(at);
            return true;
        }
        let path = str_at(item, "agent_path").unwrap_or("");
        let name = path.strip_prefix("/root/").unwrap_or(path);
        let name = if name.is_empty() { "Subagent" } else { name };
        let mut e = base(id, at, "assistant", "agent", name);
        e.insert("agent".into(), json!({
            "toolUseId":id, "description":name, "type":null, "background":false,
            "status":status, "startedAt":at, "updatedAt":at, "endedAt":(!running).then_some(at),
            "steps":[], "stepCount":0, "current":null, "result":null, "error":null,
            "path":path
        }));
        if running {
            self.active_agents.insert(thread.to_string(), self.entries.len());
        }
        self.push(e);
        true
    }

    fn item(&mut self, item: &Value, at: &str, turn: Option<&str>) {
        let id = str_at(item, "id").map(str::to_string).unwrap_or_else(|| self.entries.len().to_string());
        match str_at(item, "type").unwrap_or("") {
            "UserMessage" => {
                let content = item.get("content").cloned().unwrap_or(Value::Null);
                if let Some(u) = markers::user_text(&content) {
                    let mut e = SessionParser::peer_entry(&u, &id, at);
                    // Rewind goes back to before a turn (a copy of the thread made before it), so only the message
                    // that started a turn can be rewound to, and only the user's own (as in Claude's chat).
                    if let Some(t) = turn.filter(|t| !t.is_empty() && self.rewind_turn.as_deref() != Some(*t)) {
                        self.rewind_turn = Some(t.to_string());
                        if u.kind == "text" && !e.contains_key("peer") && !e.contains_key("setup") {
                            e.insert("rewind".into(), Value::Bool(true));
                            e.insert("turnId".into(), json!(t));
                        }
                    } else if turn.is_some_and(|t| !t.is_empty()) {
                        // Sent while the turn ran (turn/steer): it doesn't close the turn's questions form (`closes_form`).
                        e.insert("steer".into(), Value::Bool(true));
                    }
                    self.push(e);
                }
            }
            "AgentMessage" => {
                let text = content_text(item.get("content"));
                // Codex's own commands come out (`provider::clean`): `::browser-complete{...}` is a note.
                let cleaned = crate::provider::codex::TEXT_RULES.clean(&text);
                let t = js::trim(&cleaned.text);
                if !t.is_empty() {
                    let mut e = base(&id, at, "assistant", "text", "");
                    e.remove("text");
                    for (k, v) in markers::assistant_block(t) {
                        e.insert(k, v);
                    }
                    self.push(e);
                }
                for (n, note) in cleaned.notes.iter().enumerate() {
                    self.push(crate::provider::clean::note_row(&id, n, at, note));
                }
            }
            "SubAgentActivity" if self.agent_activity(item, &id, at) => {}
            "Reasoning" => {}
            t if t.contains("Compact") => self.push(base(&id, at, "user", "board", "Conversation compacted")),
            _ => {
                for c in calls(item) {
                    self.call(&c, at);
                }
            }
        }
    }

    fn call(&mut self, c: &Call, at: &str) {
        let block = c.block();
        if let Some(card) = markers::card_entry(&block) {
            // A refused board tool call shows no card, as in Claude's chat.
            if !c.error {
                let mut e = base(&c.id, at, "assistant", "text", "");
                for (k, v) in card {
                    e.insert(k, v);
                }
                // A form's local photos show as the copies its tool answer names, as in Claude's chat.
                if let Some(q) = e.get_mut("questions") {
                    markers::with_saved_photos(q, &c.input, &c.output);
                }
                self.push(e);
            }
            return;
        }
        let mut e = base(&c.id, at, "assistant", "tool", &tool_label(&block));
        e.insert("toolUseId".into(), json!(c.id));
        if c.error {
            e.insert("error".into(), Value::Bool(true));
        }
        self.push(e);
        if c.error {
            return;
        }
        if markers::is_publisher(&block) {
            self.publish(&c.output, at);
        }
        // A file send_file posted shows in the chat as a photo or a file card, as in Claude's chat.
        if let Some(shown) = markers::sent_file_text(&c.name, &c.input, &c.output) {
            self.push(base(&format!("{}:file", c.id), at, "assistant", "text", &shown));
        }
        if c.name == "Bash"
            && markers::is_setup_helper(&js::string_or_empty(c.input.get("command")))
            && let Some(setup) = parse_setup_block(&c.output)
        {
            let mut e = base(&format!("{}:setup", c.id), at, "assistant", "board", "");
            e.insert("setup".into(), setup);
            self.push(e);
        }
    }

    /// The conversation so far (the same `Arc` until more lines arrive).
    pub fn result(&mut self) -> Arc<Parsed> {
        if let Some(p) = &self.snapshot {
            return p.clone();
        }
        let mut entries = self.entries.clone();
        markers::drop_blocked_moves(&mut entries);
        let p = Arc::new(Parsed {
            title: self.title.clone().map(Value::String).unwrap_or(Value::Null),
            last_message: last_message(&entries),
            pending: pending_since(&entries),
            artifacts: self.artifacts.clone(),
            entries: Arc::new(entries),
            // Codex says nothing about a prompt cache's age.
            cache: Value::Null,
        });
        self.snapshot = Some(p.clone());
        p
    }
}

/// A whole rollout file at once.
pub fn parse_rollout(raw: &str) -> Arc<Parsed> {
    let mut p = RolloutParser::new();
    p.lines(raw);
    p.result()
}

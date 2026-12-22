//! Grok's chat history: the readable transcript Grok keeps of each ACP session,
//! `~/.grok/agent-host/projects/<folder slug>/agent-transcripts/<id>/<id>.jsonl` (one JSON line per message, appended as
//! the session goes). The folder slug is the session's working folder with every run of other characters than letters
//! and digits turned into one `-` (`/private/var/x_y/a.b` → `private-var-x-y-a-b`); the folder comes from the session's
//! `~/.grok/agent-host/sessions/<id>/meta.json` (`workspacePaths`). So a session's file is found from its id with one
//! small read and one stat, and the projects folder (one per folder Grok ever worked in) is never walked; the change
//! feed maps a changed transcript back to its id.
//!
//! Lines and how they fit the common chat format (`provider::history`):
//! - `{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Friday, Dec 11, 2026, 9:30 AM (UTC+8)</timestamp>\n<user_query>\n...\n</user_query>"}]}}`:
//!   a `user` entry with the inside of `<user_query>` (the board's own prompts read by `sessions::markers::user_text`
//!   as for Claude); its timestamp is the time of the entries that follow (the file has no other).
//! - `{"role":"assistant","message":{"content":[text and tool_use blocks]}}`: each `text` an `assistant` text entry,
//!   each `tool_use` an `assistant` `tool` entry named as Claude's tools (the transcript uses Cursor's names: `Read`,
//!   `Shell`, `Write`, `StrReplace`, `CallDynamicTool {namespace, toolName, arguments}`...), or the board tool's card
//!   (`mcp__ckanban__<tool>`).
//!
//! The transcript keeps no tool outputs: a call's detail has its input and an empty output. Tool ids are
//! `line-<n>:<i>` (the n-th line's i-th block).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::own_server;

use crate::provider::claude::history::parser::{SessionParser, last_message, pending_since};
use crate::provider::claude::history::subagents::tool_label;
use crate::provider::history::{ChatHistory, HelperSteps, HistoryFiles, HistoryReader, Obj, Parsed};
use crate::sessions::js;
use crate::sessions::markers;

const TRANSCRIPTS: &str = "agent-transcripts";

/// `~/.grok/agent-host`.
pub fn host_dir() -> PathBuf {
    ckanban_core::home::home_dir().join(".grok").join("agent-host")
}

/// `~/.grok/agent-host/projects`: one folder per working folder, each with its sessions' transcripts.
pub fn projects_dir() -> PathBuf {
    host_dir().join("projects")
}

/// A session id that can name a folder (Grok's are UUIDs): never a path.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// A working folder as Grok names its projects folder: every run of other characters than letters and digits is one
/// `-`, none at either end.
pub fn slug(folder: &str) -> String {
    let mut out = String::new();
    for c in folder.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

/// A session's transcript under `projects` (its sibling `sessions/<id>/meta.json` names the folder). One small read
/// and a stat per folder it names.
pub fn find_transcript(projects: &Path, id: &str) -> Option<PathBuf> {
    if !valid_id(id) {
        return None;
    }
    let meta = projects.parent()?.join("sessions").join(id).join("meta.json");
    let raw = std::fs::read(meta).ok()?;
    let meta: Value = serde_json::from_slice(&raw).ok()?;
    let name = format!("{id}.jsonl");
    meta.get("workspacePaths")?.as_array()?.iter().filter_map(Value::as_str).map(|f| projects.join(slug(f)).join(TRANSCRIPTS).join(id).join(&name)).find(|p| p.is_file())
}

/// Grok's stored ACP sessions.
pub struct GrokHistory;

impl ChatHistory for GrokHistory {
    fn transcript(&self, id: &str) -> Option<PathBuf> {
        find_transcript(&projects_dir(), id)
    }

    /// By the session itself: Grok writes the readable transcript later, and a guest's run ends before that.
    fn guest_kept(&self, id: &str, ticket: &Path) -> bool {
        valid_id(id) && ticket.join(super::GUEST_HOME).join("agent-host/sessions").join(id).join("session.sqlite").is_file()
    }

    fn files(&self, folder: Option<&Path>) -> Arc<dyn HistoryFiles> {
        Arc::new(GrokFiles { projects: folder.map(Path::to_path_buf).unwrap_or_else(projects_dir) })
    }
}

/// The code that turns a transcript into the chat format: its hash goes into the saved summaries' tag.
const CODE: [&str; 2] = [include_str!("history.rs"), include_str!("../acp/last_write.rs")];

/// One Grok projects folder.
pub struct GrokFiles {
    projects: PathBuf,
}

impl GrokFiles {
    #[cfg(test)]
    pub fn new_for_tests(projects: PathBuf) -> Self {
        GrokFiles { projects }
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// The text of a message's content (its `text` blocks joined).
fn text_of(content: &Value) -> String {
    match content {
        Value::String(t) => t.clone(),
        Value::Array(a) => a.iter().filter(|b| s(b, "type") == "text").map(|b| s(b, "text")).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// What the user typed: the inside of `<user_query>`, else the text without Grok's `<timestamp>`.
pub fn user_query(text: &str) -> String {
    let open = "<user_query>";
    if let Some(i) = text.find(open) {
        let rest = &text[i + open.len()..];
        let end = rest.rfind("</user_query>").unwrap_or(rest.len());
        return rest[..end].trim_matches('\n').to_string();
    }
    match (text.find("<timestamp>"), text.find("</timestamp>")) {
        (Some(a), Some(b)) if a < b => format!("{}{}", &text[..a], &text[b + "</timestamp>".len()..]).trim().to_string(),
        _ => text.to_string(),
    }
}

/// Grok's `<timestamp>Friday, Dec 11, 2026, 9:30 AM (UTC+8)</timestamp>` as an ISO time ("2026-12-11T01:30:00.000Z",
/// milliseconds as the board writes them: `acp::last_write`).
pub fn timestamp(text: &str) -> Option<String> {
    let a = text.find("<timestamp>")? + "<timestamp>".len();
    let b = a + text[a..].find("</timestamp>")?;
    let t = text[a..b].trim();
    // Without the weekday: "Dec 11, 2026, 9:30 AM (UTC+8)".
    let t = t.split_once(", ").map(|(_, r)| r).unwrap_or(t);
    let (when, zone) = match t.rfind(" (") {
        Some(i) => (&t[..i], t[i + 2..].trim_end_matches(')')),
        None => (t, "UTC"),
    };
    let local = chrono::NaiveDateTime::parse_from_str(when.trim(), "%b %d, %Y, %I:%M %p").ok()?;
    let offset = zone.strip_prefix("UTC").or_else(|| zone.strip_prefix("GMT"))?;
    let secs = if offset.is_empty() {
        0
    } else {
        let sign = if offset.starts_with('-') { -1 } else { 1 };
        let (h, m) = offset[1..].split_once(':').unwrap_or((&offset[1..], "0"));
        sign * (h.parse::<i64>().ok()? * 3600 + m.parse::<i64>().ok()? * 60)
    };
    let utc = local - chrono::Duration::seconds(secs);
    Some(utc.format("%Y-%m-%dT%H:%M:%S.000Z").to_string())
}

/// A transcript tool call (Cursor's names) as Claude's tool name and input.
pub fn named(name: &str, input: &Value) -> (String, Value) {
    let text = |keys: &[&str]| keys.iter().find_map(|k| input.get(*k).and_then(Value::as_str)).unwrap_or("").to_string();
    let path = || text(&["path", "file_path", "target_file"]);
    match name {
        "Read" => ("Read".into(), json!({ "file_path": path() })),
        "Shell" => ("Bash".into(), json!({ "command": text(&["command"]) })),
        "Write" => ("Write".into(), json!({ "file_path": path(), "content": text(&["contents", "content"]) })),
        "StrReplace" | "Edit" | "MultiEdit" | "SearchReplace" => ("Edit".into(), json!({ "file_path": path() })),
        "Delete" => ("Delete".into(), json!({ "file_path": path() })),
        "LS" => ("LS".into(), json!({ "path": text(&["target_directory", "path"]) })),
        "Grep" => ("Grep".into(), json!({ "pattern": text(&["pattern"]), "path": text(&["path"]) })),
        "Glob" => ("Glob".into(), json!({ "pattern": text(&["glob_pattern", "pattern"]) })),
        "WebSearch" => ("WebSearch".into(), json!({ "query": text(&["search_term", "query"]) })),
        "WebFetch" => ("WebFetch".into(), json!({ "url": text(&["url"]) })),
        "GetDynamicTools" => ("ToolSearch".into(), json!({ "query": format!("{}__{}", own_server(&text(&["namespace"])), text(&["toolName"])) })),
        "CallDynamicTool" | "CallMcpTool" => {
            let args = match input.get("arguments") {
                Some(Value::String(t)) => serde_json::from_str(t).unwrap_or_else(|_| json!({})),
                Some(v @ Value::Object(_)) => v.clone(),
                _ => json!({}),
            };
            (format!("mcp__{}__{}", own_server(&text(&["namespace", "server"])), text(&["toolName", "tool_name"])), args)
        }
        _ => (name.to_string(), input.clone()),
    }
}

/// One tool call as the chat shows it.
pub struct Call {
    pub id: String,
    pub name: String,
    pub input: Value,
}

/// Every tool call of a transcript, in order (for one call's detail).
pub fn calls(raw: &str) -> Vec<Call> {
    let mut out = Vec::new();
    for (n, line) in raw.lines().enumerate() {
        let Ok(m) = serde_json::from_str::<Value>(line) else { continue };
        if s(&m, "role") != "assistant" {
            continue;
        }
        for (i, b) in m.pointer("/message/content").and_then(Value::as_array).into_iter().flatten().enumerate() {
            if s(b, "type") == "tool_use" {
                let (name, input) = named(s(b, "name"), b.get("input").unwrap_or(&Value::Null));
                out.push(Call { id: format!("line-{n}:{i}"), name, input });
            }
        }
    }
    out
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

/// A transcript, fed as it grows, into a `Parsed`.
#[derive(Default)]
pub struct TranscriptParser {
    entries: Vec<Value>,
    /// Lines read so far (tool ids count them).
    n: usize,
    /// The time of the last user message.
    at: String,
    tail: Vec<u8>,
    snapshot: Option<Arc<Parsed>>,
}

impl TranscriptParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// New bytes of the file, cut anywhere; a half-written last line waits.
    pub fn feed(&mut self, chunk: &[u8]) {
        let mut buf = std::mem::take(&mut self.tail);
        buf.extend_from_slice(chunk);
        let mut start = 0;
        if let Some(nl) = buf.iter().rposition(|&b| b == b'\n') {
            let text = String::from_utf8_lossy(&buf[..nl]).into_owned();
            for line in text.split('\n') {
                self.line(line);
            }
            start = nl + 1;
        }
        self.tail = buf[start..].to_vec();
    }

    fn line(&mut self, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        let n = self.n;
        self.n += 1;
        if let Ok(m @ Value::Object(_)) = serde_json::from_str::<Value>(line) {
            self.message(n, &m);
        }
    }

    fn push(&mut self, e: Obj) {
        self.entries.push(Value::Object(e));
    }

    fn message(&mut self, n: usize, m: &Value) {
        let content = m.pointer("/message/content").cloned().unwrap_or(Value::Null);
        match s(m, "role") {
            "user" => {
                self.snapshot = None;
                let raw = text_of(&content);
                if let Some(t) = timestamp(&raw) {
                    self.at = t;
                }
                if let Some(u) = markers::user_text(&Value::String(user_query(&raw))) {
                    let e = SessionParser::peer_entry(&u, &format!("line-{n}"), &self.at);
                    self.push(e);
                }
            }
            "assistant" => {
                self.snapshot = None;
                let at = self.at.clone();
                for (i, b) in content.as_array().into_iter().flatten().enumerate() {
                    let id = format!("line-{n}:{i}");
                    match s(b, "type") {
                        "text" => {
                            // Grok's own commands would come out here (`provider::clean`; it has none).
                            let cleaned = super::TEXT_RULES.clean(s(b, "text"));
                            let t = js::trim(&cleaned.text);
                            if !t.is_empty() {
                                let mut e = base(&id, &at, "assistant", "text", "");
                                e.remove("text");
                                for (k, v) in markers::assistant_block(t) {
                                    e.insert(k, v);
                                }
                                self.push(e);
                            }
                            for (j, note) in cleaned.notes.iter().enumerate() {
                                self.push(crate::provider::clean::note_row(&id, j, &at, note));
                            }
                        }
                        "tool_use" => {
                            let (name, input) = named(s(b, "name"), b.get("input").unwrap_or(&Value::Null));
                            self.call(&Call { id, name, input }, &at);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    fn call(&mut self, c: &Call, at: &str) {
        let block = json!({ "type": "tool_use", "id": c.id, "name": c.name, "input": c.input });
        // A form's local photos can't show here: the transcript keeps no tool answer to name their copies
        // (`markers::with_saved_photos`), so only board links show (ask_questions' `images` says so).
        if let Some(card) = markers::card_entry(&block) {
            let mut e = base(&c.id, at, "assistant", "text", "");
            for (k, v) in card {
                e.insert(k, v);
            }
            self.push(e);
            return;
        }
        let mut e = base(&c.id, at, "assistant", "tool", &tool_label(&block));
        e.insert("toolUseId".into(), json!(c.id));
        self.push(e);
    }

    /// The conversation so far (the same `Arc` until more lines arrive).
    pub fn result(&mut self) -> Arc<Parsed> {
        if let Some(p) = &self.snapshot {
            return p.clone();
        }
        let mut entries = self.entries.clone();
        markers::drop_blocked_moves(&mut entries);
        let p = Arc::new(Parsed {
            title: Value::Null,
            last_message: last_message(&entries),
            pending: pending_since(&entries),
            artifacts: Vec::new(),
            entries: Arc::new(entries),
            cache: Value::Null,
        });
        self.snapshot = Some(p.clone());
        p
    }
}

impl HistoryReader for TranscriptParser {
    fn feed(&mut self, bytes: &[u8]) {
        TranscriptParser::feed(self, bytes)
    }

    fn result(&mut self) -> Arc<Parsed> {
        TranscriptParser::result(self)
    }
}

/// A whole transcript at once.
pub fn parse_transcript(raw: &str) -> Arc<Parsed> {
    let mut p = TranscriptParser::new();
    p.feed(raw.as_bytes());
    p.feed(b"\n");
    p.result()
}

fn read(file: &Path) -> Option<String> {
    std::fs::read(file).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

impl HistoryFiles for GrokFiles {
    fn root(&self) -> &Path {
        &self.projects
    }

    /// Nothing: the projects folder holds every Grok conversation on the Mac and is never listed; sessions are found by
    /// id (`find`).
    fn scan(&self) -> HashMap<String, PathBuf> {
        HashMap::new()
    }

    fn find(&self, id: &str) -> Option<PathBuf> {
        find_transcript(&self.projects, id)
    }

    /// `<slug>/agent-transcripts/<id>/<id>.jsonl`.
    fn changed(&self, parts: &[String]) -> Option<(String, bool)> {
        match parts {
            [_, t, id, name] if t == TRANSCRIPTS && valid_id(id) && name.strip_suffix(".jsonl") == Some(id.as_str()) => Some((id.clone(), true)),
            _ => None,
        }
    }

    fn reader(&self) -> Box<dyn HistoryReader> {
        Box::new(TranscriptParser::new())
    }

    /// Its last answer timed by the file's last change (`acp::last_write`).
    fn reader_for(&self, file: &Path) -> Box<dyn HistoryReader> {
        Box::new(crate::provider::acp::last_write::LastWrite::new(self.reader(), file.to_path_buf()))
    }

    fn code(&self) -> &'static [&'static str] {
        &CODE
    }

    fn side_version(&self, _file: &Path) -> String {
        String::new()
    }

    fn merge_key(&self, _file: &Path, _p: &Parsed) -> Option<String> {
        None
    }

    fn merge(&self, _file: &Path, p: &Parsed) -> Vec<Value> {
        (*p.entries).clone()
    }

    fn tool_detail(&self, file: &Path, tool_use_id: &str) -> Option<Value> {
        let raw = read(file)?;
        let c = calls(&raw).into_iter().find(|c| c.id == tool_use_id)?;
        Some(json!({ "id": c.id, "name": c.name, "input": ckanban_core::jsnum::normalize(c.input), "output": "", "isError": false, "truncated": false }))
    }

    /// Grok's transcript keeps no tool outputs.
    fn tool_outputs(&self, _file: &Path) -> Option<HashMap<String, String>> {
        Some(HashMap::new())
    }

    fn workflow_script(&self, _file: Option<&Path>, _workflow: &Obj) -> Option<String> {
        None
    }

    fn workflow_agent(&self, _file: Option<&Path>, _view: &Obj, _agent_id: &str) -> Option<Value> {
        None
    }

    fn recent(&self, _project_path: &str, _limit: usize) -> Vec<Obj> {
        Vec::new()
    }

    fn helper_steps(&self, _raw: &str) -> HelperSteps {
        HelperSteps::default()
    }
}

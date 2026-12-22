//! Gemini's chat history: agy's ACP sessions, stored one folder per session under
//! `~/.gemini/antigravity-cli/brain/<session id>/.system_generated/logs/transcript_full.jsonl` (one JSON line per step,
//! appended as the session goes; `transcript.jsonl` is the same with each tool argument as a JSON string). The folder
//! holds every agy conversation on the Mac and is never walked: a session's file is found from its id alone, and the
//! change feed maps a changed transcript back to its id.
//!
//! Steps and how they fit the common chat format (`provider::history`):
//! - `USER_INPUT`: a `user` entry; the user's words are inside `<USER_REQUEST>`, the rest is agy's own metadata. The
//!   board's own prompts are read by `sessions::markers::user_text` as for Claude.
//! - `PLANNER_RESPONSE`: its `content` an `assistant` `text` entry; each of its `tool_calls` waits for its output.
//! - `GENERIC` after it: the next waiting call's output ("Created At / Completed At" lines taken off); `CANCELED` or
//!   `ERROR` marks it failed. The call becomes an `assistant` `tool` entry named as Claude's tools
//!   (`GeminiDialect::tool`), or the board tool's card (`mcp__ckanban__<tool>`).
//! - `SYSTEM_MESSAGE` and anything else: no entry.
//!
//! Tool ids are `step-<n>:<i>` (the n-th step's i-th call): the transcript has no call ids of its own.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use crate::provider::acp::dialect::Dialect;
use crate::provider::claude::history::parser::{SessionParser, last_message, pending_since};
use crate::provider::claude::history::subagents::tool_label;
use crate::provider::history::{ChatHistory, HelperSteps, HistoryFiles, HistoryReader, Obj, Parsed};
use crate::sessions::js;
use crate::sessions::markers;
use crate::sessions::text::parse_setup_block;

/// Same cap as Claude's tool detail (UTF-16 units).
const TOOL_OUTPUT_MAX: usize = 8000;
/// Same cap as Claude's tool outputs for chat search.
const SEARCH_OUTPUT_MAX: usize = 20_000;
const FULL: &str = "transcript_full.jsonl";
const PLAIN: &str = "transcript.jsonl";

/// `~/.gemini/antigravity-cli/brain`: one folder per agy ACP session.
pub fn brain_dir() -> PathBuf {
    ckanban_core::home::home_dir().join(".gemini").join("antigravity-cli").join("brain")
}

/// A session id that can name a folder (agy's are UUIDs): never a path.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// A session's transcript under `brain`: the full one, else the plain one. Two stats at most.
pub fn find_transcript(brain: &Path, id: &str) -> Option<PathBuf> {
    if !valid_id(id) {
        return None;
    }
    let logs = brain.join(id).join(".system_generated").join("logs");
    [FULL, PLAIN].iter().map(|n| logs.join(n)).find(|p| p.is_file())
}

/// agy's stored ACP sessions.
pub struct GeminiHistory;

impl ChatHistory for GeminiHistory {
    fn transcript(&self, id: &str) -> Option<PathBuf> {
        find_transcript(&brain_dir(), id)
    }

    fn files(&self, folder: Option<&Path>) -> Arc<dyn HistoryFiles> {
        Arc::new(GeminiFiles { brain: folder.map(Path::to_path_buf).unwrap_or_else(brain_dir) })
    }
}

/// The code that turns a transcript into the chat format: its hash goes into the saved summaries' tag.
const CODE: [&str; 2] = [include_str!("history.rs"), include_str!("../acp/last_write.rs")];

/// One agy brain folder.
pub struct GeminiFiles {
    brain: PathBuf,
}

impl GeminiFiles {
    #[cfg(test)]
    pub fn new_for_tests(brain: PathBuf) -> Self {
        GeminiFiles { brain }
    }
}

/// One tool call as the chat shows it.
pub struct Call {
    pub id: String,
    pub name: String,
    pub input: Value,
    pub output: String,
    pub error: bool,
}

impl Call {
    fn block(&self) -> Value {
        json!({ "type": "tool_use", "id": self.id, "name": self.name, "input": self.input })
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// What the user typed: the inside of `<USER_REQUEST>`, else the whole text.
pub fn user_request(content: &str) -> String {
    let open = "<USER_REQUEST>";
    match content.find(open) {
        Some(i) => {
            let rest = &content[i + open.len()..];
            let end = rest.find("</USER_REQUEST>").unwrap_or(rest.len());
            rest[..end].trim_matches('\n').to_string()
        }
        None => content.to_string(),
    }
}

/// A tool step's output without agy's "Created At:" / "Completed At:" lines.
pub fn step_output(content: &str) -> String {
    let mut lines = content.lines().peekable();
    while lines.peek().is_some_and(|l| l.starts_with("Created At:") || l.starts_with("Completed At:")) {
        lines.next();
    }
    lines.collect::<Vec<_>>().join("\n")
}

/// A tool call's arguments as values (`transcript.jsonl` keeps each as a JSON string).
fn args_of(call: &Value) -> Value {
    match call.get("args") {
        Some(Value::Object(m)) => Value::Object(m.iter().map(|(k, v)| (k.clone(), match v {
            Value::String(t) if t.starts_with('"') || t.starts_with('{') || t.starts_with('[') || t == "true" || t == "false" => serde_json::from_str(t).unwrap_or_else(|_| v.clone()),
            _ => v.clone(),
        })).collect()),
        _ => json!({}),
    }
}

/// A call's name and input as Claude's tools.
fn named(name: &str, args: &Value) -> (String, Value) {
    super::GeminiDialect::new("agy").tool(name, args).unwrap_or_else(|| (name.to_string(), args.clone()))
}

/// Every tool call of a transcript with its output, in order (for one call's detail and chat search).
pub fn calls(raw: &str) -> Vec<Call> {
    let mut out = Vec::new();
    let mut waiting: VecDeque<(String, String, Value)> = VecDeque::new();
    for line in raw.lines() {
        let Ok(step) = serde_json::from_str::<Value>(line) else { continue };
        match s(&step, "type") {
            "PLANNER_RESPONSE" => {
                let n = step.get("step_index").and_then(Value::as_u64).unwrap_or(0);
                for (i, c) in step.get("tool_calls").and_then(Value::as_array).into_iter().flatten().enumerate() {
                    let (name, input) = named(s(c, "name"), &args_of(c));
                    waiting.push_back((format!("step-{n}:{i}"), name, input));
                }
            }
            "GENERIC" => {
                if let Some((id, name, input)) = waiting.pop_front() {
                    let error = matches!(s(&step, "status"), "CANCELED" | "ERROR" | "FAILED");
                    out.push(Call { id, name, input, output: step_output(s(&step, "content")), error });
                }
            }
            _ => {}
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

/// `basename(p)` without its extension.
fn label_of(path: &str) -> String {
    let b = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    match b.rfind('.') {
        Some(i) if i > 0 && b[i + 1..].bytes().all(|c| c.is_ascii_alphanumeric()) => b[..i].to_string(),
        _ => b.to_string(),
    }
}

/// A transcript, fed as it grows, into a `Parsed`.
#[derive(Default)]
pub struct TranscriptParser {
    entries: Vec<Value>,
    artifacts: Vec<Value>,
    /// Calls waiting for their output step: (id, name, input, time).
    waiting: VecDeque<(String, String, Value, String)>,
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
        let rest = &buf[start..];
        // A last line without its newline yet is read once it parses whole.
        if !rest.is_empty() && rest[0] == b'{' && rest[rest.len() - 1] == b'}'
            && let Ok(step @ Value::Object(_)) = serde_json::from_slice::<Value>(rest)
        {
            self.step(&step);
            return;
        }
        self.tail = rest.to_vec();
    }

    fn line(&mut self, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        if let Ok(step @ Value::Object(_)) = serde_json::from_str::<Value>(line) {
            self.step(&step);
        }
    }

    fn push(&mut self, e: Obj) {
        self.entries.push(Value::Object(e));
    }

    fn step(&mut self, step: &Value) {
        let at = crate::provider::acp::last_write::board_time(s(step, "created_at"));
        let n = step.get("step_index").and_then(Value::as_u64).unwrap_or(self.entries.len() as u64);
        match s(step, "type") {
            "USER_INPUT" => {
                self.snapshot = None;
                let text = user_request(s(step, "content"));
                if let Some(u) = markers::user_text(&Value::String(text)) {
                    let e = SessionParser::peer_entry(&u, &format!("step-{n}"), &at);
                    self.push(e);
                }
            }
            "PLANNER_RESPONSE" => {
                self.snapshot = None;
                // Gemini's own commands would come out here (`provider::clean`; it has none).
                let cleaned = super::TEXT_RULES.clean(s(step, "content"));
                let t = js::trim(&cleaned.text);
                if !t.is_empty() {
                    let mut e = base(&format!("step-{n}"), &at, "assistant", "text", "");
                    e.remove("text");
                    for (k, v) in markers::assistant_block(t) {
                        e.insert(k, v);
                    }
                    self.push(e);
                }
                for (i, note) in cleaned.notes.iter().enumerate() {
                    self.push(crate::provider::clean::note_row(&format!("step-{n}"), i, &at, note));
                }
                for (i, c) in step.get("tool_calls").and_then(Value::as_array).into_iter().flatten().enumerate() {
                    let (name, input) = named(s(c, "name"), &args_of(c));
                    self.waiting.push_back((format!("step-{n}:{i}"), name, input, at.clone()));
                }
            }
            "GENERIC" => {
                if let Some((id, name, input, _)) = self.waiting.pop_front() {
                    self.snapshot = None;
                    let error = matches!(s(step, "status"), "CANCELED" | "ERROR" | "FAILED");
                    let c = Call { id, name, input, output: step_output(s(step, "content")), error };
                    self.call(&c, &at);
                }
            }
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

    /// The conversation so far (the same `Arc` until more steps arrive).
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
            artifacts: self.artifacts.clone(),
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

impl HistoryFiles for GeminiFiles {
    fn root(&self) -> &Path {
        &self.brain
    }

    /// Nothing: the brain folder holds every agy conversation on the Mac and is never listed; sessions are found by
    /// id (`find`).
    fn scan(&self) -> HashMap<String, PathBuf> {
        HashMap::new()
    }

    fn find(&self, id: &str) -> Option<PathBuf> {
        find_transcript(&self.brain, id)
    }

    /// `<id>/.system_generated/logs/transcript_full.jsonl` (or `transcript.jsonl`).
    fn changed(&self, parts: &[String]) -> Option<(String, bool)> {
        match parts {
            [id, sys, logs, name] if sys == ".system_generated" && logs == "logs" && (name == FULL || name == PLAIN) && valid_id(id) => Some((id.clone(), true)),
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
        let truncated = js::len16(&c.output) > TOOL_OUTPUT_MAX;
        let output = if truncated { js::cut16(&c.output, TOOL_OUTPUT_MAX).to_string() } else { c.output };
        Some(json!({ "id": c.id, "name": c.name, "input": ckanban_core::jsnum::normalize(c.input), "output": output, "isError": c.error, "truncated": truncated }))
    }

    fn tool_outputs(&self, file: &Path) -> Option<HashMap<String, String>> {
        let raw = read(file)?;
        Some(
            calls(&raw)
                .into_iter()
                .map(|c| {
                    let text = if js::len16(&c.output) > SEARCH_OUTPUT_MAX { js::cut16(&c.output, SEARCH_OUTPUT_MAX).to_string() } else { c.output };
                    (c.id, text)
                })
                .collect(),
        )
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

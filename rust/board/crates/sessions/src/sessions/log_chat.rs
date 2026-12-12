//! A chat read from the board's own run log (`tickets/<id>/activity.jsonl` or `.gz`, a quick chat's
//! `chats/<id>.activity.jsonl`), for when the AI's own conversation file is gone (Claude Code deletes its transcripts
//! after `cleanupPeriodDays`, 30 days by default).
//!
//! Each log line is `{run, at, event}`, `event` being the AI's stream event (Codex, Gemini and Grok already write the
//! same Claude shape). `transcript_event` turns one into the transcript line Claude Code would have written, and the
//! lines of each session go through Claude's own transcript parser (`SessionParser`), so the chat comes out in the
//! same rows as from the transcript. A sub-agent's own events (`parent_tool_use_id`) become its row's steps, as its
//! transcript would.
//!
//! `read` is blocking and cached: a log is parsed once, then only the bytes it gained since are read (logs only grow;
//! a compressed copy has the same bytes), and only the sessions that changed are made again. The cache keeps the
//! LOG_CACHE most recently read logs. A Claude rewind is a marker line (`REWIND`): what it cut is left out.
//! Entries from the log carry no `rewind` mark: going back to a message needs the AI's own file.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use serde_json::{Map, Value};

use crate::provider::claude::history::parser::SessionParser;
use crate::provider::claude::history::subagents::{parse_agent_transcript, with_transcript};
use crate::provider::history::Parsed;
use crate::runs::run_log;

/// How many parsed logs stay in memory, most recently read first.
const LOG_CACHE: usize = 30;
/// How much of a log one read step takes.
const CHUNK: usize = 1 << 20;

/// One log's chat: each session the log holds, in the order it first appears, parsed into the common chat format.
#[derive(Default)]
pub struct LogChat {
    pub sessions: Vec<(String, Arc<Parsed>)>,
}

impl LogChat {
    /// The session's chat as the log holds it.
    pub fn get(&self, sid: &str) -> Option<Arc<Parsed>> {
        self.sessions.iter().find(|(s, _)| s == sid).map(|(_, p)| p.clone())
    }
}

/// `{run, at, event}`'s event as the transcript line Claude Code writes for it; None for what a transcript doesn't
/// hold (the board's own markers, results, rate limits). `uuid`: the id to give an event that has none (Codex's).
pub fn transcript_event(ev: &Value, at: &str, uuid: &str) -> Option<Value> {
    let ty = ev.get("type").and_then(Value::as_str)?;
    if !matches!(ty, "user" | "assistant" | "system") {
        return None;
    }
    let mut o: Map<String, Value> = ev.as_object()?.clone();
    if !o.get("timestamp").is_some_and(Value::is_string) {
        o.insert("timestamp".into(), Value::String(at.to_string()));
    }
    if !o.get("uuid").is_some_and(Value::is_string) {
        o.insert("uuid".into(), Value::String(uuid.to_string()));
    }
    if let Some(r) = o.remove("tool_use_result") {
        o.insert("toolUseResult".into(), r);
    }
    if o.get("parent_tool_use_id").is_some_and(Value::is_string) {
        o.insert("isSidechain".into(), Value::Bool(true));
    }
    Some(Value::Object(o))
}

/// The board's line in a ticket's run log for a rewind of Claude's chat: Claude cuts its own file in place, keeping the
/// session id, so without it the log would hold the dropped messages and the ones sent after the rewind as one chat.
/// `uuid`: the user message the chat was cut before (it and everything after it in that session, up to this line, is
/// gone). Codex's rewind goes on in a copy (a new session id), which needs none.
pub const REWIND: &str = "ckanban_rewind";
/// The line for Undo of the last rewind: that session's last cut is taken back.
pub const REWIND_UNDO: &str = "ckanban_rewind_undo";

pub fn rewind_event(sid: &str, uuid: &str) -> Value {
    serde_json::json!({ "type": REWIND, "session_id": sid, "uuid": uuid })
}

pub fn rewind_undo_event(sid: &str) -> Value {
    serde_json::json!({ "type": REWIND_UNDO, "session_id": sid })
}

/// A rewind as the log holds it: the session, and the log bytes from the cut message up to the marker.
#[derive(Clone, PartialEq, Debug)]
struct Cut {
    sid: String,
    from: u64,
    to: u64,
}

/// Every tool's output of each session (`tooldetail::tool_outputs`), read on demand and then only from where it was
/// read up to.
#[derive(Default)]
struct Tools {
    at: u64,
    by_sid: HashMap<String, Arc<HashMap<String, String>>>,
}

/// Where a log is read up to, and the parse so far.
#[derive(Default)]
struct Item {
    offset: u64,
    tail: Vec<u8>,
    /// Sessions in the order they first appear, each with its parser.
    order: Vec<String>,
    parsers: HashMap<String, SessionParser>,
    /// A sub-agent's own events as transcript lines, by the Agent call's tool_use id.
    agents: HashMap<String, String>,
    /// The session each run is in (events without a session id, Codex's, belong to their run's).
    run_sid: HashMap<String, String>,
    /// Where each user message of a session starts in the log, by uuid (where a rewind cuts).
    user_at: HashMap<String, HashMap<String, u64>>,
    /// The rewinds the log has said so far (an undo takes its session's last one back).
    rewinds: Vec<Cut>,
    /// The rewinds this parse dropped lines for: when the log says more (or fewer), it is parsed again with them.
    cuts: Vec<Cut>,
    /// Sessions whose lines changed since their chat was last made.
    changed: std::collections::HashSet<String>,
    /// Each session's chat as last made.
    made: HashMap<String, Arc<Parsed>>,
    /// Each sub-agent's steps as last parsed, with how long its lines were then.
    agent_made: HashMap<String, (usize, Value)>,
    tools: Option<Tools>,
    result: Option<Arc<LogChat>>,
}

/// The session of a log line (`run_sid` keeps each run's, for events without one); None when it has none yet.
fn sid_of(run_sid: &mut HashMap<String, String>, l: &Map<String, Value>, ev: &Value) -> Option<String> {
    let run = l.get("run").map(|r| r.to_string()).unwrap_or_default();
    match ev.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(s) => {
            run_sid.insert(run, s.to_string());
            Some(s.to_string())
        }
        None => run_sid.get(&run).cloned(),
    }
}

/// Whether a session's line at `at` was rewound away.
fn cut_away(cuts: &[Cut], sid: &str, at: u64) -> bool {
    cuts.iter().any(|c| c.sid == sid && c.from <= at && at < c.to)
}

impl Item {
    fn line(&mut self, line: &[u8], at_offset: u64) {
        let Ok(Value::Object(l)) = serde_json::from_slice::<Value>(line) else { return };
        let Some(ev) = l.get("event") else { return };
        match ev.get("type").and_then(Value::as_str) {
            Some(REWIND) => {
                let (Some(sid), Some(uuid)) = (ev.get("session_id").and_then(Value::as_str), ev.get("uuid").and_then(Value::as_str)) else { return };
                if let Some(&from) = self.user_at.get(sid).and_then(|u| u.get(uuid)) {
                    self.rewinds.push(Cut { sid: sid.to_string(), from, to: at_offset });
                }
                return;
            }
            Some(REWIND_UNDO) => {
                let Some(sid) = ev.get("session_id").and_then(Value::as_str) else { return };
                if let Some(i) = self.rewinds.iter().rposition(|c| c.sid == sid) {
                    self.rewinds.remove(i);
                }
                return;
            }
            _ => {}
        }
        let at = l.get("at").and_then(Value::as_str).unwrap_or("");
        let Some(sid) = sid_of(&mut self.run_sid, &l, ev) else { return };
        let Some(t) = transcript_event(ev, at, &format!("log-{at_offset}")) else { return };
        let parent = ev.get("parent_tool_use_id").and_then(Value::as_str);
        if parent.is_none()
            && ev.get("type").and_then(Value::as_str) == Some("user")
            && let Some(u) = ev.get("uuid").and_then(Value::as_str)
        {
            self.user_at.entry(sid.clone()).or_default().insert(u.to_string(), at_offset);
        }
        if cut_away(&self.cuts, &sid, at_offset) {
            return;
        }
        self.changed.insert(sid.clone());
        if let Some(parent) = parent {
            let raw = self.agents.entry(parent.to_string()).or_default();
            raw.push_str(&t.to_string());
            raw.push('\n');
            return;
        }
        if !self.parsers.contains_key(&sid) {
            self.order.push(sid.clone());
        }
        let mut text = t.to_string();
        text.push('\n');
        let parser = self.parsers.entry(sid).or_default();
        // Another AI's words are cleaned with its rules (`provider::clean`), named by its run's `init`.
        if ev.get("subtype").and_then(Value::as_str) == Some("init")
            && let Some(rules) = ev.get("provider").and_then(Value::as_str).and_then(crate::provider::clean::rules_for)
        {
            parser.set_rules(rules);
        }
        parser.feed(text.as_bytes());
    }

    /// New bytes of the log from `self.offset`.
    fn feed(&mut self, bytes: &[u8]) {
        let start = self.offset - self.tail.len() as u64;
        let mut buf = std::mem::take(&mut self.tail);
        buf.extend_from_slice(bytes);
        self.offset += bytes.len() as u64;
        let mut from = 0;
        while let Some(nl) = buf[from..].iter().position(|&b| b == b'\n') {
            let end = from + nl;
            if end > from {
                self.line(&buf[from..end], start + from as u64);
            }
            from = end + 1;
        }
        self.tail = buf[from..].to_vec();
        if !self.changed.is_empty() {
            self.result = None;
        }
    }

    /// Where the whole lines read so far end.
    fn lines_end(&self) -> u64 {
        self.offset - self.tail.len() as u64
    }

    /// The chat of every session; only the sessions that gained lines since the last call are made again, and only
    /// the sub-agents whose lines grew are parsed again.
    fn result(&mut self) -> Arc<LogChat> {
        if let Some(r) = &self.result {
            return r.clone();
        }
        let mut sessions = Vec::with_capacity(self.order.len());
        for sid in &self.order {
            if !self.changed.contains(sid)
                && let Some(p) = self.made.get(sid)
            {
                sessions.push((sid.clone(), p.clone()));
                continue;
            }
            let Some(p) = self.parsers.get_mut(sid) else { continue };
            let parsed = p.result();
            let (agents, agent_made) = (&self.agents, &mut self.agent_made);
            let entries: Vec<Value> = parsed
                .entries
                .iter()
                .map(|e| {
                    let mut e = e.clone();
                    let Some(o) = e.as_object_mut() else { return e };
                    o.shift_remove("rewind");
                    let merged = o.get("agent").and_then(Value::as_object).and_then(|a| {
                        let id = a.get("toolUseId").and_then(Value::as_str)?;
                        let raw = agents.get(id)?;
                        let made = agent_made.entry(id.to_string()).or_insert((usize::MAX, Value::Null));
                        if made.0 != raw.len() {
                            *made = (raw.len(), parse_agent_transcript(raw));
                        }
                        Some(with_transcript(a, Some(&made.1)))
                    });
                    if let Some(m) = merged {
                        o.insert("agent".into(), Value::Object(m));
                    }
                    e
                })
                .collect();
            let mut out = (*parsed).clone();
            out.entries = Arc::new(entries);
            let out = Arc::new(out);
            self.made.insert(sid.clone(), out.clone());
            sessions.push((sid.clone(), out));
        }
        self.changed.clear();
        let r = Arc::new(LogChat { sessions });
        self.result = Some(r.clone());
        r
    }

    /// The log's lines from `from` to `to` (whole lines), each with where it starts.
    fn each_line(reader: &run_log::LogReader, from: u64, to: u64, mut f: impl FnMut(&[u8], u64)) {
        let mut buf = vec![0u8; CHUNK];
        let mut tail: Vec<u8> = Vec::new();
        let mut at = from;
        while at < to {
            let want = ((to - at) as usize).min(CHUNK);
            let n = match ckanban_core::jsonl::ReadAt::read_at(reader, &mut buf[..want], at) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            let start = at - tail.len() as u64;
            tail.extend_from_slice(&buf[..n]);
            at += n as u64;
            let mut p = 0;
            while let Some(nl) = tail[p..].iter().position(|&b| b == b'\n') {
                let end = p + nl;
                if end > p {
                    f(&tail[p..end], start + p as u64);
                }
                p = end + 1;
            }
            tail.drain(..p);
        }
    }

    /// `tools` brought up to the lines read so far: only the lines since its last call are read.
    fn tools(&mut self, reader: &run_log::LogReader) -> &Tools {
        let end = self.lines_end();
        let mut tools = self.tools.take().unwrap_or_default();
        if tools.at < end {
            // Each run's session as the parse found it (a run is in one session).
            let mut run_sid = self.run_sid.clone();
            let mut chunk: HashMap<String, String> = HashMap::new();
            Item::each_line(reader, tools.at, end, |line, at| {
                if !line.windows(11).any(|w| w == b"tool_result") {
                    return;
                }
                let Ok(Value::Object(l)) = serde_json::from_slice::<Value>(line) else { return };
                let Some(ev) = l.get("event") else { return };
                let Some(sid) = sid_of(&mut run_sid, &l, ev) else { return };
                if cut_away(&self.cuts, &sid, at) {
                    return;
                }
                let Some(t) = transcript_event(ev, "", "") else { return };
                let text = chunk.entry(sid).or_default();
                text.push_str(&t.to_string());
                text.push('\n');
            });
            for (sid, text) in chunk {
                let outs = crate::provider::claude::history::tooldetail::tool_outputs(&text);
                Arc::make_mut(tools.by_sid.entry(sid).or_default()).extend(outs);
            }
            tools.at = end;
        }
        self.tools.insert(tools)
    }
}

struct Cache {
    items: HashMap<PathBuf, (u64, Arc<Mutex<Item>>)>,
    seq: u64,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache { items: HashMap::new(), seq: 0 }));

fn item(file: &Path) -> Arc<Mutex<Item>> {
    let mut c = CACHE.lock();
    c.seq += 1;
    let seq = c.seq;
    if let Some((used, it)) = c.items.get_mut(file) {
        *used = seq;
        return it.clone();
    }
    if c.items.len() >= LOG_CACHE
        && let Some(old) = c.items.iter().min_by_key(|(_, (u, _))| *u).map(|(k, _)| k.clone())
    {
        c.items.remove(&old);
    }
    let it = Arc::new(Mutex::new(Item::default()));
    c.items.insert(file.to_path_buf(), (seq, it.clone()));
    it
}

/// The log's parse brought up to date: what it gained since the last call (all of it the first time). A rewind the
/// log tells of since then means parsing it again from the start, without what was rewound away (rare: a rewind is
/// a click of the user's).
fn synced(file: &Path) -> Option<(run_log::LogReader, Arc<Mutex<Item>>)> {
    let reader = run_log::open_log(file)?;
    let size = reader.size();
    let it = item(file);
    {
        let mut it = it.lock();
        // Rewritten from scratch (a ticket deleted and made again): start over.
        if size < it.offset {
            *it = Item::default();
        }
        let mut buf = vec![0u8; CHUNK];
        for _ in 0..3 {
            while it.offset < size {
                let want = ((size - it.offset) as usize).min(CHUNK);
                let n = match ckanban_core::jsonl::ReadAt::read_at(&reader, &mut buf[..want], it.offset) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                it.feed(&buf[..n]);
            }
            if it.rewinds == it.cuts {
                break;
            }
            let cuts = it.rewinds.clone();
            *it = Item { cuts, ..Item::default() };
        }
    }
    Some((reader, it))
}

/// The chat in the run log `file` (`activity.jsonl`, plain or compressed); None when there is no log. Blocking: reads
/// what the log gained since the last call (all of it the first time) and parses it.
pub fn read(file: &Path) -> Option<Arc<LogChat>> {
    let (_, it) = synced(file)?;
    let r = it.lock().result();
    Some(r)
}

/// Every tool's output in the session as the log holds it (read_chat, search_chat with tool outputs). Blocking; the
/// log is read for it once, then only what it gained.
pub fn tool_outputs(file: &Path, sid: &str) -> Option<Arc<HashMap<String, String>>> {
    let (reader, it) = synced(file)?;
    let mut it = it.lock();
    Some(it.tools(&reader).by_sid.get(sid).cloned().unwrap_or_default())
}

/// The session's lines (sub-agents' included) as transcript lines, for one tool call in full or every tool output.
/// Reads the whole log: only on demand (a click on a tool row, a search with tool outputs).
pub fn session_text(file: &Path, sid: &str) -> Option<String> {
    let bytes = run_log::read_log_sync(file)?;
    let mut run_sid: HashMap<String, String> = HashMap::new();
    let mut out = String::new();
    let mut pos = 0u64;
    for line in bytes.split(|&b| b == b'\n') {
        let at_offset = pos;
        pos += line.len() as u64 + 1;
        // Cheap skip: Codex's lines have no session id, so only Claude's can be ruled out by it.
        let Ok(Value::Object(l)) = serde_json::from_slice::<Value>(line) else { continue };
        let Some(ev) = l.get("event") else { continue };
        let run = l.get("run").map(|r| r.to_string()).unwrap_or_default();
        let s = match ev.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(s) => {
                run_sid.insert(run, s.to_string());
                s.to_string()
            }
            None => run_sid.get(&run).cloned().unwrap_or_default(),
        };
        if s != sid {
            continue;
        }
        let at = l.get("at").and_then(Value::as_str).unwrap_or("");
        if let Some(t) = transcript_event(ev, at, &format!("log-{at_offset}")) {
            out.push_str(&t.to_string());
            out.push('\n');
        }
    }
    Some(out)
}

/// A ticket's or quick chat's run log, read only when a session's own file is gone (`read` on first use).
pub struct LazyLog {
    file: Option<PathBuf>,
    chat: std::sync::OnceLock<Option<Arc<LogChat>>>,
}

impl LazyLog {
    pub fn new(file: Option<PathBuf>) -> Self {
        LazyLog { file, chat: std::sync::OnceLock::new() }
    }

    pub fn file(&self) -> Option<&Path> {
        self.file.as_deref()
    }

    /// The log's chat (read now if it wasn't yet); None when there is no log.
    pub fn chat(&self) -> Option<&Arc<LogChat>> {
        self.chat.get_or_init(|| self.file.as_deref().and_then(read)).as_ref()
    }

    /// One session's chat from the log.
    pub fn get(&self, sid: &str) -> Option<Arc<Parsed>> {
        self.chat()?.get(sid)
    }

    /// One session's lines from the log (`session_text`).
    pub fn text(&self, sid: &str) -> Option<String> {
        session_text(self.file.as_deref()?, sid)
    }

    /// One session's tool outputs from the log (`tool_outputs`).
    pub fn tool_outputs(&self, sid: &str) -> Option<Arc<HashMap<String, String>>> {
        tool_outputs(self.file.as_deref()?, sid)
    }
}

/// Forgets every parsed log (tests).
pub fn reset() {
    CACHE.lock().items.clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(run: u32, at: &str, ev: Value) -> String {
        format!("{}\n", json!({ "run": run, "at": at, "event": ev }))
    }

    fn user(sid: &str, uuid: &str, text: &str) -> Value {
        json!({ "type": "user", "session_id": sid, "uuid": uuid, "timestamp": "2026-10-23T03:53:18.000Z", "isReplay": true, "parent_tool_use_id": null,
            "message": { "role": "user", "content": [{ "type": "text", "text": text }] } })
    }

    fn assistant(sid: &str, uuid: &str, text: &str) -> Value {
        json!({ "type": "assistant", "session_id": sid, "uuid": uuid, "timestamp": "2026-10-23T03:53:20.000Z", "parent_tool_use_id": null,
            "message": { "role": "assistant", "model": "claude-opus-5-5", "content": [{ "type": "text", "text": text }],
                "usage": { "input_tokens": 10, "cache_creation_input_tokens": 1000, "cache_read_input_tokens": 0, "output_tokens": 5 } } })
    }

    fn texts(p: &Parsed) -> Vec<(String, String)> {
        p.entries.iter().map(|e| (e["role"].as_str().unwrap_or("").to_string(), e["text"].as_str().unwrap_or("").to_string())).collect()
    }

    #[test]
    fn reads_sessions_and_runs_in_order_and_follows_a_growing_log() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        let mut log = String::new();
        log += &line(1, "2026-10-23T03:53:12Z", json!({ "type": "ckanban_run", "kind": "planning" }));
        log += &line(1, "2026-10-23T03:53:17Z", json!({ "type": "system", "subtype": "init", "session_id": "s1" }));
        log += &line(1, "2026-10-23T03:53:18Z", user("s1", "u1", "Hello there"));
        log += &line(1, "2026-10-23T03:53:20Z", assistant("s1", "a1", "Hi, how can I help?"));
        log += &line(1, "2026-10-23T03:53:21Z", json!({ "type": "result", "subtype": "success", "session_id": "s1" }));
        std::fs::write(&f, &log).unwrap();
        let c = read(&f).unwrap();
        assert_eq!(c.sessions.len(), 1);
        let p = c.get("s1").unwrap();
        assert_eq!(texts(&p), [("user".into(), "Hello there".into()), ("assistant".into(), "Hi, how can I help?".into())]);
        assert!(p.entries.iter().all(|e| e.get("rewind").is_none()), "no rewind from the log");
        assert_eq!(p.cache["tokens"].as_f64(), Some(1010.0));

        // A second run in a new session (Codex shape: no session id, uuid or time on its messages); half a line waits.
        let more = line(2, "2026-10-24T08:00:00Z", json!({ "type": "system", "subtype": "init", "provider": "codex", "session_id": "s2" }))
            + &line(2, "2026-10-24T08:00:01Z", json!({ "type": "user", "isReplay": true, "message": { "role": "user", "content": [{ "type": "text", "text": "Next please" }] } }));
        let last = line(2, "2026-10-24T08:00:02Z", json!({ "type": "assistant", "message": { "role": "assistant", "content": [{ "type": "text", "text": "Done." }] } }));
        let (a, b) = last.split_at(20);
        std::fs::write(&f, format!("{log}{more}{a}")).unwrap();
        let c = read(&f).unwrap();
        assert_eq!(c.sessions.iter().map(|(s, _)| s.as_str()).collect::<Vec<_>>(), ["s1", "s2"]);
        assert_eq!(texts(&c.get("s2").unwrap()), [("user".into(), "Next please".into())]);
        std::fs::write(&f, format!("{log}{more}{a}{b}")).unwrap();
        let p2 = read(&f).unwrap().get("s2").unwrap();
        assert_eq!(texts(&p2), [("user".into(), "Next please".into()), ("assistant".into(), "Done.".into())]);
        assert_eq!(p2.entries[1]["at"], json!("2026-10-24T08:00:02Z"));
        assert!(p2.entries[1]["uuid"].as_str().unwrap().starts_with("log-"));
    }

    #[test]
    fn a_sub_agents_events_become_its_steps_and_tool_calls_read_from_the_log() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        let call = json!({ "type": "assistant", "session_id": "s1", "uuid": "a1", "timestamp": "2026-10-23T03:53:20.000Z", "parent_tool_use_id": null,
            "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "t1", "name": "Agent", "input": { "description": "Look around", "prompt": "Look", "subagent_type": "Explore" } }] } });
        let step = json!({ "type": "assistant", "session_id": "s1", "uuid": "x1", "timestamp": "2026-10-23T03:53:21.000Z", "parent_tool_use_id": "t1",
            "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "t2", "name": "Read", "input": { "file_path": "/a/b.txt" } }] } });
        let done = json!({ "type": "user", "session_id": "s1", "uuid": "u2", "timestamp": "2026-10-23T03:53:25.000Z", "parent_tool_use_id": null, "tool_use_result": { "status": "completed" },
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": [{ "type": "text", "text": "All fine." }] }] } });
        let log = line(1, "a", user("s1", "u1", "Check it")) + &line(1, "b", call) + &line(1, "c", step) + &line(1, "d", done);
        std::fs::write(&f, &log).unwrap();
        let p = read(&f).unwrap().get("s1").unwrap();
        let agent = p.entries.iter().find_map(|e| e.get("agent")).expect("an agent row");
        assert_eq!(agent["stepCount"], json!(1));
        assert_eq!(agent["status"], json!("done"));
        let text = session_text(&f, "s1").unwrap();
        let detail = crate::provider::claude::history::tooldetail::find_tool_detail(&text, "t1").unwrap();
        assert_eq!(detail["name"], json!("Agent"));
        assert!(session_text(&f, "other").unwrap().is_empty());
    }

    #[test]
    fn reads_a_compressed_log() {
        use std::io::Write;
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        let log = line(1, "a", user("s1", "u1", "Old question")) + &line(1, "b", assistant("s1", "a1", "Old answer"));
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(log.as_bytes()).unwrap();
        std::fs::write(run_log::gz_of(&f), gz.finish().unwrap()).unwrap();
        let p = read(&f).unwrap().get("s1").unwrap();
        assert_eq!(texts(&p), [("user".into(), "Old question".into()), ("assistant".into(), "Old answer".into())]);
        assert!(read(&d.path().join("none.jsonl")).is_none());
    }

    fn tool_call(sid: &str, uuid: &str, id: &str) -> Value {
        json!({ "type": "assistant", "session_id": sid, "uuid": uuid, "timestamp": "2026-10-23T03:53:20.000Z", "parent_tool_use_id": null,
            "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": id, "name": "Read", "input": { "file_path": "/a.txt" } }] } })
    }

    fn tool_done(sid: &str, uuid: &str, id: &str, out: &str) -> Value {
        json!({ "type": "user", "session_id": sid, "uuid": uuid, "timestamp": "2026-10-23T03:53:21.000Z", "parent_tool_use_id": null,
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": out }] } })
    }

    /// Claude cuts its file in place on a rewind and keeps the session id, so the log holds both branches: the board's
    /// marker line leaves out what was rewound away (chat and tool outputs), and an undo's marker brings it back.
    #[test]
    fn a_rewind_marker_leaves_out_what_was_rewound_away_and_undo_brings_it_back() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        let mut log = line(1, "a", user("s1", "u1", "Price the counter")) + &line(1, "b", assistant("s1", "a1", "RM5,300."));
        log += &line(2, "c", user("s1", "u2", "Make it oak"));
        log += &line(2, "d", tool_call("s1", "a2", "t-old"));
        log += &line(2, "e", tool_done("s1", "u3", "t-old", "oak RM9,000"));
        log += &line(2, "f", assistant("s1", "a3", "Oak comes to RM9,000."));
        std::fs::write(&f, &log).unwrap();
        assert_eq!(read(&f).unwrap().get("s1").unwrap().entries.len(), 5);
        assert!(tool_outputs(&f, "s1").unwrap().contains_key("t-old"));
        // Rewind to "Make it oak", then a new branch in the same session.
        log += &line(2, "g", rewind_event("s1", "u2"));
        log += &line(3, "h", user("s1", "u4", "Make it marble"));
        log += &line(3, "i", tool_call("s1", "a4", "t-new"));
        log += &line(3, "j", tool_done("s1", "u5", "t-new", "marble RM12,000"));
        std::fs::write(&f, &log).unwrap();
        let p = read(&f).unwrap().get("s1").unwrap();
        let said: Vec<String> = texts(&p).into_iter().map(|(_, t)| t).collect();
        assert_eq!(said, ["Price the counter", "RM5,300.", "Make it marble", "Read: /a.txt"]);
        let outs = tool_outputs(&f, "s1").unwrap();
        assert!(!outs.contains_key("t-old") && outs.get("t-new").map(String::as_str) == Some("marble RM12,000"), "{outs:?}");
        // The same from a cold read (a restart), and from a compressed copy.
        reset();
        assert_eq!(texts(&read(&f).unwrap().get("s1").unwrap()).len(), 4);
        // A rewind to a message the log doesn't have cuts nothing; an undo takes the session's last cut back.
        log += &line(3, "k", rewind_event("s1", "nowhere"));
        log += &line(3, "l", rewind_undo_event("s1"));
        std::fs::write(&f, &log).unwrap();
        assert_eq!(read(&f).unwrap().get("s1").unwrap().entries.len(), 7);
        assert!(tool_outputs(&f, "s1").unwrap().contains_key("t-old"));
    }

    /// A log that grows makes only its changed sessions again, and tool outputs are read only from where they were.
    #[test]
    fn a_growing_log_remakes_only_the_session_that_changed() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        let mut log = line(1, "a", user("old", "u1", "Old question")) + &line(1, "b", tool_call("old", "a1", "t1")) + &line(1, "c", tool_done("old", "u2", "t1", "old out"));
        log += &line(2, "d", user("new", "u3", "New question"));
        std::fs::write(&f, &log).unwrap();
        let before = read(&f).unwrap().get("old").unwrap();
        assert_eq!(tool_outputs(&f, "old").unwrap().get("t1").map(String::as_str), Some("old out"));
        log += &(line(2, "e", tool_call("new", "a2", "t2")) + &line(2, "f", tool_done("new", "u4", "t2", "new out")));
        std::fs::write(&f, &log).unwrap();
        let c = read(&f).unwrap();
        assert!(Arc::ptr_eq(&before, &c.get("old").unwrap()), "the unchanged session is kept as made");
        assert_eq!(c.get("new").unwrap().entries.len(), 2);
        assert_eq!(tool_outputs(&f, "new").unwrap().get("t2").map(String::as_str), Some("new out"));
        assert_eq!(tool_outputs(&f, "old").unwrap().len(), 1);
    }

    /// Old (the AI's own file) against new (the run log) on real tickets, read-only: LOG_CHAT_COMPARE="<ticket dir>
    /// <session id>;..." (`cargo test -p ckanban-board compare_with_transcripts -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn compare_with_transcripts() {
        let Ok(list) = std::env::var("LOG_CHAT_COMPARE") else { return };
        let cache = crate::sessions::cache::SessionCache::with_files(crate::provider::all_chat_files(), None, Arc::new(ckanban_core::time::now_ms), Arc::new(|s: &str| s.to_string()));
        let strip = |e: &Value| {
            let mut e = e.clone();
            if let Some(o) = e.as_object_mut() {
                for k in ["uuid", "rewind", "at"] {
                    o.shift_remove(k);
                }
                if let Some(Value::Object(a)) = o.get_mut("agent") {
                    a.shift_remove("updatedAt");
                    a.shift_remove("endedAt");
                }
            }
            e
        };
        for item in list.split(';').filter(|s| !s.is_empty()) {
            let (dir, sid) = item.split_once(' ').unwrap();
            let old = cache.get(sid);
            let new = read(&Path::new(dir).join("activity.jsonl")).and_then(|c| c.get(sid));
            let (Some(old), Some(new)) = (old, new) else {
                let new = read(&Path::new(dir).join("activity.jsonl")).and_then(|c| c.get(sid));
                let users = new.as_ref().map_or(String::new(), |p| p.entries.iter().filter(|e| e["role"] == "user").map(|e| e["kind"].to_string()).collect::<Vec<_>>().join(","));
                println!("{dir} {sid}: old {} new {} rows ({users} user messages); cache {}", cache.get(sid).is_some(), new.as_ref().map_or(0, |p| p.entries.len()), new.as_ref().map_or(Value::Null, |p| p.cache.clone()));
                continue;
            };
            let (o, n): (Vec<Value>, Vec<Value>) = (old.entries.iter().map(strip).collect(), new.entries.iter().map(strip).collect());
            let same = o.iter().filter(|e| n.contains(e)).count();
            println!("== {dir} {sid}: old {} rows, new {} rows, {} identical; cache old {} new {}", o.len(), n.len(), same, old.cache, new.cache);
            println!("   title old {} new {}; pending same: {}; artifacts old {} new {}", old.title, new.title, old.pending == new.pending, old.artifacts.len(), new.artifacts.len());
            let short = |e: &Value| { let t = e.to_string(); t.chars().take(260).collect::<String>() };
            let mut shown = 0;
            for e in o.iter().filter(|e| !n.contains(e)) {
                if shown < 6 { println!("   only old: {}", short(e)); }
                shown += 1;
            }
            let mut shown2 = 0;
            for e in n.iter().filter(|e| !o.contains(e)) {
                if shown2 < 6 { println!("   only new: {}", short(e)); }
                shown2 += 1;
            }
            println!("   only old {shown}, only new {shown2}");
            for e in o.iter().filter(|e| !n.contains(e)) {
                let Some(a) = e.get("agent").and_then(Value::as_object) else { continue };
                let id = &a["toolUseId"];
                let Some(b) = n.iter().find_map(|x| x.get("agent").filter(|b| b["toolUseId"] == *id)).and_then(Value::as_object) else { continue };
                for (k, v) in a {
                    if b.get(k) != Some(v) {
                        println!("   agent {id} {k}: old {} new {}", short(v), b.get(k).map(short).unwrap_or_default());
                    }
                }
            }
        }
    }
}

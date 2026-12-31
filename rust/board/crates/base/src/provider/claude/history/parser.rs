//! `SessionParser` (`src/runs/session-parser.ts`): parses a transcript as it grows. Feed it the new bytes, read the
//! result when needed; feeding a transcript in pieces gives the same result as parsing it whole, so a running
//! session's new lines are parsed on their own.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use indexmap_shim::IndexMap;
use serde_json::{Value, json};

use crate::sessions::chat_cache::ChatCacheTracker;
use crate::sessions::js::{self, truthy};
use crate::sessions::markers::{self, UserText};
use super::subagents::{is_agent_tool, notified_status, parse_task_notification, tool_label};
use crate::sessions::text::{command_text, local_command_output, parse_setup_block};
use super::workflows::{self, is_workflow_tool, workflow_from_call};
use crate::provider::clean::{TextRules, note_row};
use crate::provider::history::Parsed;
use crate::sessions::Obj;

/// A tiny insertion-ordered map (Bun's `Map` keeps insertion order; a delete and set moves a key last).
mod indexmap_shim {
    use std::collections::HashMap;

    #[derive(Default, Clone)]
    pub struct IndexMap<V> {
        order: Vec<Option<String>>,
        at: HashMap<String, (usize, V)>,
    }

    impl<V: Clone> IndexMap<V> {
        pub fn remove(&mut self, k: &str) {
            if let Some((i, _)) = self.at.remove(k) {
                self.order[i] = None;
            }
        }
        pub fn insert(&mut self, k: String, v: V) {
            self.remove(&k);
            self.order.push(Some(k.clone()));
            self.at.insert(k, (self.order.len() - 1, v));
        }
        pub fn values(&self) -> Vec<V> {
            self.order.iter().flatten().filter_map(|k| self.at.get(k).map(|(_, v)| v.clone())).collect()
        }
    }
}

#[derive(Default)]
pub struct SessionParser {
    custom_title: Option<String>,
    ai_title: Option<String>,
    entries: Vec<Value>,
    artifacts: IndexMap<Value>,
    publishers: HashSet<String>,
    setups: HashSet<String>,
    cards: HashSet<String>,
    failed: HashSet<String>,
    errored: HashSet<String>,
    /// Subagents and workflows by tool_use id: the index of their entry (updated in place as results arrive).
    agents: HashMap<String, usize>,
    workflows: HashMap<String, usize>,
    /// ask_questions cards with photos by tool_use id: the entry's index and the call's input, so the tool result's
    /// `Photo saved:` lines can turn local paths into the saved copies.
    photo_forms: HashMap<String, (usize, Value)>,
    /// send_file calls by tool_use id: the call's input, so its answer can show the file with the caption.
    sent_files: HashMap<String, Value>,
    hide_output: bool,
    /// Claude Code's own error messages since Claude last spoke (their entries): hidden when the run went on with
    /// another Claude account, which the chat says in one line of its own.
    error_rows: Vec<String>,
    cache: ChatCacheTracker,
    tail: Vec<u8>,
    snapshot: Option<Arc<Parsed>>,
    /// The AI's own commands taken out of its words (`provider::clean`); None: Claude's (none). The run-log chat
    /// (`sessions::log_chat`) sets another AI's.
    rules: Option<&'static TextRules>,
}

fn s(v: &str) -> Value {
    Value::String(v.to_string())
}

fn str_at<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

/// `basename(p).replace(/\.[a-z0-9]+$/i, "")`.
fn label_of(path: &str) -> String {
    let base = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    if let Some(i) = base.rfind('.') {
        let ext = &base[i + 1..];
        if !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return base[..i].to_string();
        }
    }
    base.to_string()
}

/// A sync agent's tool_result wraps its report in a notice and indents it; keep just the report.
fn hand_back(text: &str) -> String {
    const HEAD: &str = "[Subagent hand-back]";
    if let Some(rest) = text.strip_prefix(HEAD)
        && let Some(nl) = rest.find('\n')
    {
        let body = &rest[nl + 1..];
        let lines: Vec<&str> = body.split('\n').map(|l| l.strip_prefix("  ").unwrap_or(l)).collect();
        return js::trim(&lines.join("\n")).to_string();
    }
    js::trim(text).to_string()
}

/// `at || fallback`.
fn or_at(at: &str, fallback: Option<&Value>) -> Value {
    if at.is_empty() { fallback.cloned().unwrap_or(Value::Null) } else { s(at) }
}

/// The parent's tool_result for an Agent call: the report (sync), the launch (background) or an error.
fn agent_result(a: &mut Obj, block: &Value, meta: &Value, at: &str) {
    let updated = or_at(at, a.get("updatedAt"));
    a.insert("updatedAt".into(), updated);
    if meta.get("status").and_then(Value::as_str) == Some("async_launched") {
        a.insert("background".into(), Value::Bool(true));
        return;
    }
    if truthy(block.get("is_error")) {
        a.insert("status".into(), s("failed"));
        let t = js::trim(&markers::result_text(block.get("content").unwrap_or(&Value::Null))).to_string();
        a.insert("error".into(), s(if t.is_empty() { "Agent failed" } else { &t }));
    } else {
        a.insert("status".into(), s("done"));
        let report = match meta.get("content") {
            Some(c @ Value::Array(_)) => js::trim(&markers::result_text(c)).to_string(),
            _ => String::new(),
        };
        let result = if report.is_empty() { hand_back(&markers::result_text(block.get("content").unwrap_or(&Value::Null))) } else { report };
        a.insert("result".into(), Value::String(result));
        if let Some(t) = meta.get("agentType").and_then(Value::as_str)
            && a.get("type").is_none_or(Value::is_null)
        {
            a.insert("type".into(), s(t));
        }
    }
    a.insert("endedAt".into(), if at.is_empty() { Value::Null } else { s(at) });
}

/// `content.map((c) => (c?.type === "text" ? c.text : "")).join("\n")`.
fn joined_text(content: &[Value]) -> String {
    content
        .iter()
        .map(|c| if str_at(c, "type") == Some("text") { js::string_or_empty(c.get("text")) } else { String::new() })
        .collect::<Vec<_>>()
        .join("\n")
}

impl SessionParser {
    /// Reads the text of the AI with these rules (`provider::clean`).
    pub fn set_rules(&mut self, rules: &'static TextRules) {
        self.rules = Some(rules);
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// New bytes of the transcript, cut anywhere (even inside a line or a character).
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
        // A complete JSON object with no newline yet is a whole line; a half-written one waits.
        if !rest.is_empty() && rest[0] == b'{' && rest[rest.len() - 1] == b'}' {
            let text = String::from_utf8_lossy(rest);
            if let Ok(ev @ Value::Object(_)) = serde_json::from_str::<Value>(&text) {
                self.event(&ev);
                return;
            }
        }
        self.tail = rest.to_vec();
    }

    /// Whole lines of text (the last one may lack its newline).
    pub fn lines(&mut self, text: &str) {
        for line in text.split('\n') {
            if line.is_empty() {
                continue;
            }
            // JSON.parse allows surrounding whitespace (a "\r" before the newline).
            match serde_json::from_str::<Value>(line) {
                // `null` would throw in Bun's event(); nothing to show from it either way.
                Ok(Value::Null) | Err(_) => continue,
                Ok(ev) => self.event(&ev),
            }
        }
    }

    fn entry_mut(&mut self, i: usize, key: &str) -> Option<&mut Obj> {
        self.entries.get_mut(i)?.get_mut(key)?.as_object_mut()
    }

    fn notified(&mut self, text: &str, at: &str) {
        let Some((id, status, result)) = parse_task_notification(text) else { return };
        if let Some(&i) = self.workflows.get(&id)
            && let Some(w) = self.entry_mut(i, "workflow")
        {
            workflows::workflow_notified(w, &status, result.as_deref(), at);
        }
        let Some(&i) = self.agents.get(&id) else { return };
        let Some(a) = self.entry_mut(i, "agent") else { return };
        let st = notified_status(&status);
        a.insert("status".into(), s(st));
        let ended = or_at(at, a.get("endedAt"));
        a.insert("endedAt".into(), ended);
        let updated = or_at(at, a.get("updatedAt"));
        a.insert("updatedAt".into(), updated);
        if st == "done" {
            if let Some(r) = result {
                a.insert("result".into(), Value::String(r));
            }
        } else {
            a.insert("error".into(), Value::String(result.unwrap_or_else(|| format!("Agent {status}"))));
        }
    }

    pub fn peer_entry(u: &UserText, uuid: &str, at: &str) -> Obj {
        let from = if u.kind == "text" && u.huddle.is_none() { markers::from_ticket(&u.text) } else { None };
        let auto = if u.kind == "text" && u.huddle.is_none() && from.is_none() { markers::from_automation(&u.text) } else { None };
        let text = match (&from, &auto) {
            (Some((_, _, t)), _) => t.clone(),
            (_, Some((_, t))) => t.clone(),
            _ => u.text.clone(),
        };
        let mut e = Obj::new();
        e.insert("uuid".into(), s(uuid));
        e.insert("at".into(), s(at));
        e.insert("role".into(), s("user"));
        e.insert("kind".into(), s(u.kind));
        e.insert("text".into(), Value::String(text));
        if let Some(c) = &u.command {
            e.insert("command".into(), s(c));
        }
        if let Some(h) = &u.huddle {
            e.insert("peer".into(), json!({"dir": "in", "ticketId": null}));
            e.insert("huddleId".into(), s(h));
        }
        if let Some((id, title, _)) = &from {
            e.insert("peer".into(), json!({"dir": "in", "ticketId": id, "title": title}));
        }
        if u.form_open && (from.is_some() || !u.share.is_empty() || (u.kind == "text" && u.huddle.is_none() && markers::from_chat_page(&u.text))) {
            e.insert("keepsForm".into(), Value::Bool(true));
        }
        if let Some((name, _)) = &auto {
            e.insert("peer".into(), json!({"dir": "in", "ticketId": null, "automation": name}));
        }
        if let Some(setup) = &u.setup {
            e.insert("setup".into(), setup.clone());
        }
        if let Some(w) = &u.wake {
            e.insert("wake".into(), s(w));
        }
        if !u.share.is_empty() {
            e.insert("share".into(), json!({ "ids": u.share }));
        }
        e
    }

    fn push(&mut self, e: Obj) {
        self.entries.push(Value::Object(e));
    }

    fn base(uuid: &str, at: &str, role: &str, kind: &str, text: &str) -> Obj {
        let mut e = Obj::new();
        e.insert("uuid".into(), s(uuid));
        e.insert("at".into(), s(at));
        e.insert("role".into(), s(role));
        e.insert("kind".into(), s(kind));
        e.insert("text".into(), s(text));
        e
    }

    fn command_output(&mut self, uuid: &str, at: &str, out: String) {
        if self.hide_output {
            self.hide_output = false;
        } else if !out.is_empty() {
            let mut e = Self::base(uuid, at, "assistant", "text", &out);
            e.insert("commandOutput".into(), Value::Bool(true));
            self.push(e);
        }
    }

    fn event(&mut self, ev: &Value) {
        self.snapshot = None;
        let ty = str_at(ev, "type");
        if ty == Some("custom-title")
            && let Some(t) = str_at(ev, "customTitle")
        {
            self.custom_title = Some(t.to_string());
        } else if ty == Some("ai-title")
            && let Some(t) = str_at(ev, "aiTitle")
        {
            self.ai_title = Some(t.to_string());
        }
        let at = str_at(ev, "timestamp").unwrap_or("").to_string();
        let uuid = str_at(ev, "uuid").map(str::to_string).unwrap_or_else(|| self.entries.len().to_string());
        let sidechain = truthy(ev.get("isSidechain"));
        let attachment = ev.get("attachment");
        let queued = ty == Some("attachment")
            && attachment.and_then(|a| a.get("type")).and_then(Value::as_str) == Some("queued_command")
            && !sidechain;
        if queued && let Some(p) = attachment.and_then(|a| a.get("prompt")).and_then(Value::as_str) {
            self.notified(p, &at);
        }
        if ty == Some("queue-operation")
            && str_at(ev, "operation") == Some("enqueue")
            && let Some(c) = str_at(ev, "content")
        {
            self.notified(c, &at);
        }
        if queued && attachment.and_then(|a| a.get("commandMode")).and_then(Value::as_str) == Some("prompt") {
            let prompt = attachment.and_then(|a| a.get("prompt")).unwrap_or(&Value::Null);
            if let Some(u) = markers::user_text(prompt) {
                let mut e = Self::peer_entry(&u, &uuid, &at);
                // Sent while the run worked (steer): it never closes that run's questions form (`closes_form`).
                e.insert("steer".into(), Value::Bool(true));
                self.push(e);
            }
            return;
        }
        if ty == Some("system") && !sidechain {
            let out = if str_at(ev, "subtype") == Some("local_command") { str_at(ev, "content").and_then(local_command_output) } else { None };
            match out {
                Some(_) if self.hide_output => self.hide_output = false,
                Some(o) if !o.is_empty() => {
                    let mut e = Self::base(&uuid, &at, "assistant", "text", &o);
                    e.insert("commandOutput".into(), Value::Bool(true));
                    self.push(e);
                }
                _ => {
                    if str_at(ev, "subtype") == Some("compact_boundary") {
                        self.push(Self::base(&uuid, &at, "user", "board", "Conversation compacted"));
                    }
                    // An AI's note in place of one of its own commands, from the board's run log (`provider::clean`).
                    if str_at(ev, "subtype") == Some("ai_note")
                        && let Some(t) = str_at(ev, "text").filter(|t| !t.trim().is_empty())
                    {
                        self.push(note_row(&uuid, 0, &at, t));
                    }
                }
            }
            return;
        }
        if (ty != Some("user") && ty != Some("assistant")) || sidechain {
            return;
        }
        let compact = truthy(ev.get("isCompactSummary"));
        if !compact {
            self.cache.add(ev);
        }
        let null = Value::Null;
        let content = ev.get("message").and_then(|m| m.get("content")).unwrap_or(&null);

        if ty == Some("user") {
            if compact {
                return;
            }
            if let Value::String(c) = content
                && markers::terminal_only(command_text(js::trim(c)).as_deref())
            {
                self.hide_output = true;
                return;
            }
            if let Value::String(c) = content
                && let Some(out) = local_command_output(c)
            {
                self.command_output(&uuid, &at, out);
                return;
            }
            let meta_ev = truthy(ev.get("isMeta"));
            if !meta_ev {
                self.hide_output = false;
            }
            let note = match content {
                Value::String(c) => c.clone(),
                Value::Array(a) => joined_text(a),
                _ => String::new(),
            };
            if markers::account_moved(&note) {
                self.failed.extend(std::mem::take(&mut self.error_rows));
                return;
            }
            self.notified(&note, &at);
            if let Value::Array(blocks) = content {
                let tool_use_result = ev.get("toolUseResult").unwrap_or(&null);
                for b in blocks {
                    if str_at(b, "type") != Some("tool_result") {
                        continue;
                    }
                    let id = str_at(b, "tool_use_id").unwrap_or("").to_string();
                    let has_id = b.get("tool_use_id").is_some_and(Value::is_string);
                    if has_id && let Some(&i) = self.agents.get(&id)
                        && let Some(a) = self.entry_mut(i, "agent")
                    {
                        agent_result(a, b, tool_use_result, &at);
                    }
                    if has_id && let Some(&i) = self.workflows.get(&id)
                        && let Some(w) = self.entry_mut(i, "workflow")
                    {
                        workflows::workflow_launched(w, b, tool_use_result, &at);
                    }
                    let is_error = truthy(b.get("is_error"));
                    if has_id && is_error && self.cards.contains(&id) {
                        self.failed.insert(id.clone());
                    }
                    if is_error {
                        // Bun's Set keeps whatever tool_use_id is, even a missing one.
                        self.errored.insert(js::string_or_empty(b.get("tool_use_id")));
                    }
                    let text = || markers::result_text(b.get("content").unwrap_or(&Value::Null));
                    if has_id && !is_error
                        && let Some((i, input)) = self.photo_forms.remove(&id)
                        && let Some(q) = self.entries.get_mut(i).and_then(|e| e.get_mut("questions"))
                    {
                        markers::with_saved_photos(q, &input, &text());
                    }
                    if has_id && !is_error
                        && let Some(input) = self.sent_files.remove(&id)
                        && let Some(shown) = markers::sent_file_text("send_file", &input, &text())
                    {
                        let e = Self::base(&format!("{id}:file"), &at, "assistant", "text", &shown);
                        self.push(e);
                    }
                    if has_id && self.setups.contains(&id)
                        && let Some(setup) = parse_setup_block(&text())
                    {
                        let mut e = Self::base(&format!("{id}:setup"), &at, "assistant", "board", "");
                        e.insert("setup".into(), setup);
                        self.push(e);
                    }
                    if !has_id || !self.publishers.contains(&id) {
                        continue;
                    }
                    let text = text();
                    let mut links: Vec<(String, String)> = markers::published(&text).into_iter().map(|(path, url)| (label_of(&path), url)).collect();
                    // Claude Code's artifact MCP tools answer with JSON instead of a "Published … at …" line.
                    if links.is_empty()
                        && let Some(l) = markers::published_json(&text)
                    {
                        links.push(l);
                    }
                    for (label, url) in links {
                        let mut a = Obj::new();
                        a.insert("url".into(), s(&url));
                        a.insert("label".into(), Value::String(label));
                        a.insert("at".into(), s(&at));
                        self.artifacts.insert(url, Value::Object(a));
                    }
                }
            }
            if let Some(u) = markers::user_text(content)
                && !meta_ev
            {
                let mut e = Self::peer_entry(&u, &uuid, &at);
                if u.kind == "text" && !e.contains_key("peer") && !e.contains_key("setup") {
                    e.insert("rewind".into(), Value::Bool(true));
                }
                self.push(e);
            }
            return;
        }

        self.hide_output = false;
        let own_error = truthy(ev.get("isApiErrorMessage")) || truthy(ev.get("is_api_error_message"));
        if !own_error {
            self.error_rows.clear();
        }
        let Value::Array(blocks) = content else { return };
        for (i, b) in blocks.iter().enumerate() {
            let is_use = str_at(b, "type") == Some("tool_use");
            let bid = if is_use { str_at(b, "id") } else { None };
            if let Some(id) = bid {
                if markers::is_publisher(b) {
                    self.publishers.insert(id.to_string());
                }
                if markers::is_send_file(str_at(b, "name").unwrap_or("")) {
                    self.sent_files.insert(id.to_string(), b.get("input").cloned().unwrap_or(Value::Null));
                }
                if str_at(b, "name") == Some("Bash") {
                    let cmd = js::string_or_empty(b.get("input").and_then(|x| x.get("command")));
                    if markers::is_setup_helper(&cmd) {
                        self.setups.insert(id.to_string());
                    }
                }
            }
            let id = if i > 0 { format!("{uuid}:{i}") } else { uuid.clone() };
            let card = if bid.is_some() { markers::card_entry(b) } else { None };
            let name = js::string_or_empty(b.get("name"));
            let text = if str_at(b, "type") == Some("text") { b.get("text").and_then(Value::as_str).map(js::trim).filter(|t| !t.is_empty()) } else { None };
            if let Some(t) = text {
                if own_error {
                    self.error_rows.push(id.clone());
                }
                let cleaned = self.rules.unwrap_or(&crate::provider::claude::TEXT_RULES).clean(t);
                if cleaned.has_text() {
                    let mut e = Self::base(&id, &at, "assistant", "text", "");
                    e.remove("text");
                    for (k, v) in markers::assistant_block(js::trim(&cleaned.text)) {
                        e.insert(k, v);
                    }
                    self.push(e);
                }
                for (n, note) in cleaned.notes.iter().enumerate() {
                    self.push(note_row(&id, n, &at, note));
                }
            } else if let Some(card) = card {
                let bid = bid.unwrap_or_default();
                self.cards.insert(bid.to_string());
                let photos = card.contains_key("questions")
                    && b.get("input").and_then(|x| x.get("questions")).and_then(Value::as_array).is_some_and(|qs| qs.iter().any(|q| q.get("images").is_some()));
                if photos {
                    self.photo_forms.insert(bid.to_string(), (self.entries.len(), b.get("input").cloned().unwrap_or(Value::Null)));
                }
                let mut e = Self::base(bid, &at, "assistant", "text", "");
                for (k, v) in card {
                    e.insert(k, v);
                }
                self.push(e);
            } else if is_use && is_agent_tool(&name) && bid.is_some() {
                let bid = bid.unwrap_or_default();
                let null = Value::Null;
                let input = b.get("input").filter(|v| !v.is_null()).unwrap_or(&null);
                let desc = input.get("description").and_then(Value::as_str).map(js::trim).filter(|d| !d.is_empty()).unwrap_or("Subagent");
                let mut a = Obj::new();
                a.insert("toolUseId".into(), s(bid));
                a.insert("description".into(), s(desc));
                a.insert("type".into(), input.get("subagent_type").and_then(Value::as_str).map(s).unwrap_or(Value::Null));
                a.insert("background".into(), Value::Bool(input.get("run_in_background") == Some(&Value::Bool(true))));
                a.insert("status".into(), s("running"));
                a.insert("startedAt".into(), s(&at));
                a.insert("endedAt".into(), Value::Null);
                a.insert("updatedAt".into(), s(&at));
                a.insert("steps".into(), json!([]));
                a.insert("stepCount".into(), json!(0));
                a.insert("current".into(), Value::Null);
                a.insert("result".into(), Value::Null);
                a.insert("error".into(), Value::Null);
                self.agents.insert(bid.to_string(), self.entries.len());
                let mut e = Self::base(bid, &at, "assistant", "agent", &tool_label(b));
                e.insert("agent".into(), Value::Object(a));
                self.push(e);
            } else if is_use && is_workflow_tool(&name) && bid.is_some() {
                let bid = bid.unwrap_or_default();
                let w = workflow_from_call(bid, b.get("input").unwrap_or(&Value::Null), &at);
                let wname = js::string_or_empty(w.get("name"));
                self.workflows.insert(bid.to_string(), self.entries.len());
                let mut e = Self::base(bid, &at, "assistant", "workflow", &wname);
                e.insert("workflow".into(), Value::Object(w));
                self.push(e);
            } else if is_use {
                let mut e = Self::base(&id, &at, "assistant", "tool", &tool_label(b));
                if let Some(t) = bid {
                    e.insert("toolUseId".into(), s(t));
                }
                self.push(e);
            }
        }
    }

    /// The session as parsed so far (the same `Arc` until more lines arrive).
    pub fn result(&mut self) -> Arc<Parsed> {
        if let Some(p) = &self.snapshot {
            return p.clone();
        }
        let mut entries: Vec<Value> = self
            .entries
            .iter()
            .filter(|e| !str_at(e, "uuid").is_some_and(|u| self.failed.contains(u)))
            .cloned()
            .map(|mut e| {
                if let Some(t) = str_at(&e, "toolUseId").map(str::to_string)
                    && self.errored.contains(&t)
                    && let Some(o) = e.as_object_mut()
                {
                    o.insert("error".into(), Value::Bool(true));
                }
                e
            })
            .collect();
        markers::drop_blocked_moves(&mut entries);
        let p = Parsed {
            title: self.custom_title.clone().or_else(|| self.ai_title.clone()).map(Value::String).unwrap_or(Value::Null),
            last_message: last_message(&entries),
            pending: pending_since(&entries),
            artifacts: self.artifacts.values(),
            entries: Arc::new(entries),
            cache: self.cache.result(),
        };
        let p = Arc::new(p);
        self.snapshot = Some(p.clone());
        p
    }
}

/// `parseSession(raw)`: a whole transcript at once.
pub fn parse_session(raw: &str) -> Arc<Parsed> {
    let mut p = SessionParser::new();
    p.lines(raw);
    p.result()
}

const CARD_KEYS: [&str; 11] = ["questions", "proposal", "branch", "deletion", "scheduleDeletion", "helperRule", "teammate", "squad", "automation", "keys", "connect"];

fn plural(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n > 1 { "s" } else { "" })
}

pub fn last_message(entries: &[Value]) -> Value {
    let found = entries.iter().enumerate().rev().find(|(_, e)| {
        str_at(e, "kind") == Some("text") && (truthy(e.get("text")) || CARD_KEYS.iter().any(|k| truthy(e.get(*k))))
    });
    let Some((li, last)) = found else { return Value::Null };
    let len = |k: &str, sub: Option<&str>| {
        let v = last.get(k);
        let v = match sub {
            Some(s2) => v.and_then(|x| x.get(s2)),
            None => v,
        };
        v.and_then(Value::as_array).map(Vec::len).unwrap_or(0)
    };
    let text = if truthy(last.get("text")) {
        js::string(&last["text"])
    } else if truthy(last.get("questions")) {
        format!("Asked {}", plural(len("questions", None), "question"))
    } else if truthy(last.get("branch")) {
        "Offered to branch this ticket".into()
    } else if truthy(last.get("deletion")) {
        format!("Asked to delete {}", plural(len("deletion", Some("ids")), "ticket"))
    } else if truthy(last.get("scheduleDeletion")) {
        "Asked to delete a schedule".into()
    } else if truthy(last.get("helperRule")) {
        "Suggested a line for your alerts".into()
    } else if truthy(last.get("teammate")) {
        format!("Proposed teammate @{}", js::string_or_empty(last["teammate"].get("name")))
    } else if truthy(last.get("squad")) {
        format!("Proposed squad \"{}\"", js::string_or_empty(last["squad"].get("squad").and_then(|q| q.get("label"))))
    } else if truthy(last.get("automation")) {
        format!("Proposed automation \"{}\"", js::string_or_empty(last["automation"].get("name")))
    } else if truthy(last.get("connect")) {
        format!("Asked to connect {}", js::string_or_empty(last["connect"].get("service")))
    } else {
        "Proposed an updated ticket".into()
    };
    let role = str_at(last, "role").unwrap_or("");
    let asked = if role == "assistant" {
        entries[..li].iter().rev().find(|e| str_at(e, "role") == Some("user") && str_at(e, "kind") == Some("text"))
    } else {
        None
    };
    let mut m = Obj::new();
    m.insert("role".into(), s(role));
    m.insert("text".into(), Value::String(text));
    m.insert("at".into(), last.get("at").cloned().unwrap_or(Value::Null));
    if role == "user" && truthy(last.get("huddleId")) {
        m.insert("from".into(), s("huddle"));
    }
    if role == "user" && truthy(last.get("peer").and_then(|p| p.get("automation"))) {
        m.insert("from".into(), s("automation"));
    }
    if asked.is_some_and(|a| truthy(a.get("huddleId"))) {
        m.insert("peerReply".into(), Value::Bool(true));
    }
    Value::Object(m)
}

fn uuids(entries: &[&Value], key: &str) -> Value {
    Value::Array(entries.iter().filter(|e| truthy(e.get(key))).map(|e| e.get("uuid").cloned().unwrap_or(Value::Null)).collect())
}

/// A user message that answers what came before it; board updates, huddle messages and an automation's items don't.
fn answers(e: &Value) -> bool {
    str_at(e, "role") == Some("user") && str_at(e, "kind") == Some("text") && !truthy(e.get("huddleId")) && !truthy(e.get("peer").and_then(|p| p.get("automation")))
}

/// Whether a message closes the questions form above it (the page's `formStates` in `questionForms.ts` decides the
/// same): one sent while the run still worked (`steer`) only when it is the form's answers ("My answers:"), and another
/// ticket's message, or what a teammate passes on from the Chat page, not when the board marked it so (`keepsForm`,
/// `markers::FORM_OPEN_NOTE`). `older`: the form is from before the run that works now (such a marked message started it), so
/// words the user types mid-run answer it as they would at rest; another AI's words mid-run still don't.
fn closes_form(e: &Value, older: bool) -> bool {
    let text = str_at(e, "text").unwrap_or("").trim_start();
    answers(e)
        && !truthy(e.get("keepsForm"))
        && (!truthy(e.get("steer")) || text.starts_with("My answers:\n") || older && !truthy(e.get("peer")) && !text.starts_with("Message from "))
}

/// The index after the last message that closed the form above it (0: none).
fn after_closed_form(entries: &[Value]) -> usize {
    let (mut end, mut older) = (0, false);
    for (i, e) in entries.iter().enumerate() {
        if closes_form(e, older) {
            (end, older) = (i + 1, false);
        } else if truthy(e.get("questions")) {
            older = false;
        } else if truthy(e.get("keepsForm")) && !truthy(e.get("steer")) {
            older = true;
        }
    }
    end
}

/// The suggested replies under the newest reply, while only the AI's own steps come after it (the page's `quickReplies` in
/// `web/src/features/chat/quickReplyRules.ts` decides the same).
fn suggested(entries: &[Value]) -> Option<Value> {
    let own = |e: &Value| str_at(e, "role") == Some("assistant") && str_at(e, "kind") != Some("board") && !["huddleId", "peer", "share", "commandOutput"].iter().any(|k| truthy(e.get(*k)));
    let e = entries.iter().rev().take_while(|e| own(e)).find(|e| str_at(e, "kind") == Some("text") && truthy(e.get("text")))?;
    let r = e.get("replies")?.as_array().filter(|r| !r.is_empty())?;
    Some(r.iter().take(3).cloned().collect())
}

pub fn pending_since(entries: &[Value]) -> Obj {
    let last = |f: fn(&Value) -> bool| entries.iter().rposition(f).map_or(0, |i| i + 1);
    let after: Vec<&Value> = entries[last(answers)..].iter().collect();
    let all: Vec<&Value> = entries.iter().collect();
    let since = &entries[after_closed_form(entries)..];
    let form = since.iter().rev().find(|e| truthy(e.get("questions")));
    let open_form = form.and_then(|f| f.get("questions")).cloned().unwrap_or_else(|| json!([]));
    let mut o = Obj::new();
    let count = open_form.as_array().map(Vec::len).unwrap_or(0);
    o.insert("openQuestions".into(), json!(count));
    o.insert("openForm".into(), open_form);
    if let Some(ask) = form.and_then(|f| f.get("ask")).filter(|a| truthy(Some(a))) {
        o.insert("openAsk".into(), ask.clone());
    }
    if let Some(f) = form {
        o.insert("openFormId".into(), f.get("uuid").cloned().unwrap_or(Value::Null));
        o.insert("openFormAt".into(), f.get("at").cloned().unwrap_or(Value::Null));
        // Asked again without an answer in between: all of them, oldest first (the page keeps the picks under the first).
        let row: Vec<&Value> = since.iter().filter(|e| truthy(e.get("questions"))).collect();
        if row.len() > 1 {
            o.insert("openFormRow".into(), uuids(&row, "questions"));
        }
    }
    let card = after.iter().rev().find(|e| truthy(e.get("proposal")));
    o.insert("pendingProposal".into(), card.and_then(|e| e.get("proposal")).cloned().unwrap_or(Value::Null));
    // The card's id (its propose_ticket call), so "needs you" can tell a card that wrote the ticket by itself or was
    // undone (`cardWrite`, tickets/proposal_write.rs) from one still waiting. Only with a pending card.
    if let Some(e) = card {
        o.insert("pendingProposalId".into(), e.get("uuid").cloned().unwrap_or(Value::Null));
    }
    // The newest plan is a small job, for a Start work outside the ticket's chat. Only then.
    if all.iter().rev().find_map(|e| e.get("proposal").filter(|p| truthy(Some(p)))).is_some_and(|p| p.get("oneSession") == Some(&Value::Bool(true))) {
        o.insert("smallJob".into(), Value::Bool(true));
    }
    if let Some(r) = suggested(entries) {
        o.insert("replies".into(), r);
    }
    o.insert("pendingTeammates".into(), uuids(&after, "teammate"));
    o.insert("pendingSquads".into(), uuids(&after, "squad"));
    o.insert("pendingAutomations".into(), uuids(&after, "automation"));
    // A key box stays open across the user's later messages (a question about how to get the key); only a newer
    // key box replaces it. Answered ones are filtered out by callers through `keyCards`.
    let newest_keys: Vec<&Value> = all.iter().rev().find(|e| truthy(e.get("keys"))).into_iter().copied().collect();
    o.insert("pendingKeys".into(), uuids(&newest_keys, "keys"));
    // Connect boxes the same way: the newest one, open until answered (`connectCards`) or replaced. Only when there is
    // one, so a chat without one parses to the same answer as before.
    if let Some(e) = all.iter().rev().find(|e| truthy(e.get("connect"))) {
        o.insert("pendingConnects".into(), uuids(&[*e], "connect"));
    }
    let deletes: Vec<Value> = all
        .iter()
        .filter_map(|e| {
            let d = e.get("scheduleDeletion").filter(|d| truthy(Some(d)))?;
            Some(json!({"uuid": e.get("uuid").cloned().unwrap_or(Value::Null), "id": d.get("id").cloned().unwrap_or(Value::Null)}))
        })
        .collect();
    o.insert("pendingScheduleDeletes".into(), Value::Array(deletes));
    o.insert("pendingHelperRules".into(), uuids(&all, "helperRule"));
    // Since when each card or box is there. Only with one.
    let kinds = ["proposal", "teammate", "squad", "automation", "keys", "connect", "scheduleDeletion", "helperRule"];
    let at: Obj = all.iter().filter(|e| kinds.iter().any(|k| truthy(e.get(k)))).filter_map(|e| Some((str_at(e, "uuid")?.to_string(), e.get("at").filter(|a| a.is_string())?.clone()))).collect();
    if !at.is_empty() {
        o.insert("pendingAt".into(), Value::Object(at));
    }
    o
}


#[cfg(test)]
mod tests {
    use super::*;

    fn entry(uuid: &str, role: &str, extra: Value) -> Value {
        let mut e = json!({"uuid": uuid, "role": role, "kind": "text", "text": uuid, "at": ""});
        if let (Some(o), Value::Object(x)) = (e.as_object_mut(), extra) {
            o.extend(x);
        }
        e
    }

    fn keys(uuid: &str) -> Value {
        entry(uuid, "assistant", json!({"keys": {"keys": [{"name": "API_KEY"}], "reason": "r"}}))
    }

    #[test]
    fn key_box_stays_pending_after_a_user_message_until_a_newer_box() {
        let q = |uuid: &str| entry(uuid, "assistant", json!({"questions": [{"question": "?"}]}));
        // A user message after the key box (asking how to get the key) keeps the box open, while a form closes.
        let list = vec![q("f1"), keys("k1"), entry("u1", "user", json!({})), entry("a1", "assistant", json!({}))];
        let p = pending_since(&list);
        assert_eq!(p["pendingKeys"], json!(["k1"]));
        assert_eq!(p["openQuestions"], json!(0));
        // A newer key box replaces the older one.
        let mut list = list;
        list.push(keys("k2"));
        list.push(entry("u2", "user", json!({})));
        assert_eq!(pending_since(&list)["pendingKeys"], json!(["k2"]));
        // No key box: nothing pending.
        assert_eq!(pending_since(&[entry("u", "user", json!({}))])["pendingKeys"], json!([]));
    }

    #[test]
    fn suggested_replies_stand_only_under_the_newest_reply() {
        let r = |uuid: &str| entry(uuid, "assistant", json!({"replies": ["Go ahead", "Shorter"]}));
        let tool = json!({"uuid": "t", "role": "assistant", "kind": "tool", "text": "Bash", "at": ""});
        assert_eq!(pending_since(&[r("a"), tool.clone()])["replies"], json!(["Go ahead", "Shorter"]));
        for later in [entry("u", "user", json!({})), entry("b", "assistant", json!({})), json!({"uuid": "n", "role": "assistant", "kind": "board", "text": "Note", "at": ""}), entry("h", "user", json!({"huddleId": "h"}))] {
            assert_eq!(pending_since(&[r("a"), later]).get("replies"), None);
        }
        // The newest plan is a small job, also after the user wrote again.
        let plan = |uuid: &str, one: Value| entry(uuid, "assistant", json!({"proposal": {"title": "x", "oneSession": one}}));
        assert_eq!(pending_since(&[plan("p", json!(true)), entry("u", "user", json!({}))])["smallJob"], json!(true));
        assert_eq!(pending_since(&[plan("p", json!(true)), plan("q", Value::Null)]).get("smallJob"), None);
    }

    #[test]
    fn each_card_says_since_when_it_is_there() {
        let at = |uuid: &str, at: &str, what: Value| {
            let mut e = entry(uuid, "assistant", what);
            e["at"] = at.into();
            e
        };
        let list = [at("k", "T1", json!({"keys": {"names": ["A"]}})), at("s", "T2", json!({})), at("t", "T3", json!({"teammate": {"name": "Pip"}}))];
        assert_eq!(pending_since(&list)["pendingAt"], json!({"k": "T1", "t": "T3"}));
        assert_eq!(pending_since(&list[1..2]).get("pendingAt"), None);
    }

    #[test]
    fn connect_box_stays_pending_until_a_newer_box() {
        let c = |uuid: &str| entry(uuid, "assistant", json!({"connect": {"service": "claude.ai Gmail", "reason": "r"}}));
        let mut list = vec![c("c1"), entry("u1", "user", json!({}))];
        assert_eq!(pending_since(&list)["pendingConnects"], json!(["c1"]));
        list.push(c("c2"));
        assert_eq!(pending_since(&list)["pendingConnects"], json!(["c2"]));
        assert_eq!(pending_since(&[entry("u", "user", json!({}))]).get("pendingConnects"), None);
        let quiet = json!({"uuid": "c3", "role": "assistant", "kind": "text", "text": "", "at": "", "connect": {"service": "claude.ai Gmail", "reason": "r"}});
        assert_eq!(last_message(&[quiet])["text"], json!("Asked to connect claude.ai Gmail"));
    }

    // Bug t_20261215_xdgw: a note the user sent while the run still worked (`queued_command`, written after the form)
    // closed the run's form, so the page said "Replied in chat instead" and Claude was never told.
    #[test]
    fn a_change_of_account_hides_the_limit_message_before_it() {
        let user = |id: &str, t: &str| json!({ "type": "user", "uuid": id, "timestamp": "2026-12-24T09:00:00Z", "message": { "role": "user", "content": [{ "type": "text", "text": t }] } });
        let says = |id: &str, t: &str, error: bool| json!({ "type": "assistant", "uuid": id, "isApiErrorMessage": error, "timestamp": "2026-12-24T09:00:00Z", "message": { "role": "assistant", "content": [{ "type": "text", "text": t }] } });
        let moved = crate::prompts::js::context("Board: x", "Carry on.", &[(markers::HIDDEN_ATTR, crate::provider::claude::accounts::MOVED.into())]);
        let shown = |lines: &[Value]| {
            let raw = lines.iter().map(|l| format!("{l}\n")).collect::<String>();
            parse_session(&raw).entries.iter().map(|e| e["uuid"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        };
        let limit = |id| says(id, "You've hit your session limit", true);
        let mut chat = vec![user("u1", "hi"), limit("e0"), user("u2", "again"), says("a1", "Working", false), limit("e1"), user("u3", "faster"), limit("e2")];
        assert_eq!(shown(&chat), ["u1", "e0", "u2", "a1", "e1", "u3", "e2"]);
        chat.extend([user("m", &moved), says("a2", "Done", false)]);
        // Only this limit's; an older one that ended a run stays.
        assert_eq!(shown(&chat), ["u1", "e0", "u2", "a1", "u3", "a2"]);
    }

    #[test]
    fn a_message_sent_mid_run_leaves_the_runs_form_open() {
        let qs = json!([{ "question": "Which avatar?", "options": [{ "label": "Old" }, { "label": "New" }] }]);
        let queued = |uuid: &str, text: &str| json!({ "type": "attachment", "uuid": uuid, "timestamp": "2026-12-15T16:12:59Z", "attachment": { "type": "queued_command", "commandMode": "prompt", "prompt": [{ "type": "text", "text": format!("{text}\n\n<ckanban-context note=\"\">\n(Sent from the kanban board's ticket chat while you were working. Take it into account and carry on.)\n</ckanban-context>") }] } });
        let typed = |uuid: &str, text: &str| json!({ "type": "user", "uuid": uuid, "timestamp": "2026-12-15T16:20:00Z", "message": { "role": "user", "content": text } });
        let head = vec![
            typed("u0", "Plan the teammates"),
            json!({ "type": "assistant", "uuid": "a1", "timestamp": "2026-12-15T16:12:00Z", "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "q1", "name": "mcp__ckanban__ask_questions", "input": { "questions": qs } }] } }),
            json!({ "type": "user", "uuid": "r1", "timestamp": "2026-12-15T16:12:01Z", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "q1", "content": [{ "type": "text", "text": "Shown to the user as a form." }] }] } }),
            queued("s1", "Don't forget the avatar we had, reuse it."),
        ];
        let parse = |lines: &[Value]| parse_session(&format!("{}\n", lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")));
        let p = parse(&head);
        let steer = p.entries.iter().find(|e| e["uuid"] == json!("s1")).expect("the mid-run message is in the chat");
        assert_eq!(steer["steer"], json!(true), "{steer:?}");
        assert_eq!(p.pending["openQuestions"], json!(1), "{:?}", p.pending);
        assert_eq!(p.pending["openForm"][0]["question"], json!("Which avatar?"));
        // The form's answers sent mid-run still answer it.
        let mut answered = head.clone();
        answered.push(queued("s2", "My answers:\n1. Which avatar? Old"));
        assert_eq!(parse(&answered).pending["openQuestions"], json!(0));
        // A message typed after the run ended still closes it (the run tells Claude with form_skipped_note).
        let mut after = head.clone();
        after.push(typed("u1", "Why two avatars?"));
        let p = parse(&after);
        assert_eq!(p.pending["openQuestions"], json!(0));
        assert_eq!(p.entries.iter().find(|e| e["uuid"] == json!("u1")).unwrap().get("steer"), None);
    }

    // Round 5 B: any message closed the form above it, also one another ticket's AI wrote, so the user's question went
    // away unanswered.
    #[test]
    fn another_tickets_message_with_the_open_form_note_leaves_the_form_open() {
        let user = |uuid: &str, text: &str| json!({ "type": "user", "uuid": uuid, "timestamp": "2026-12-24T10:00:00Z", "message": { "role": "user", "content": text } });
        let form = json!({ "type": "assistant", "uuid": "a1", "timestamp": "2026-12-24T09:00:00Z", "message": { "role": "assistant", "content": [
            { "type": "tool_use", "id": "p1", "name": "mcp__ckanban__propose_ticket", "input": { "title": "T", "description": "D" } },
            { "type": "tool_use", "id": "q1", "name": "mcp__ckanban__ask_questions", "input": { "questions": [{ "question": "Which one?", "options": [{ "label": "A" }, { "label": "B" }] }] } },
        ] } });
        let parse = |more: &[Value]| {
            let lines: Vec<String> = [user("u0", "Plan it"), form.clone()].iter().chain(more).map(Value::to_string).collect();
            parse_session(&format!("{}\n", lines.join("\n")))
        };
        let open = |more: &[Value]| parse(more).pending["openQuestions"].clone();
        let rules = "<ckanban-context note=\"\">\nrules\n</ckanban-context>";
        let note = "<ckanban-context note=\"Questions form still open\">\nIt is open.\n</ckanban-context>";
        let from = |uuid: &str, more: &str| user(uuid, &format!("Message from ticket t_20261224_abcd (\"Other\"): News.\n\n{rules}{more}"));
        assert_eq!(open(&[]), json!(1));
        let p = parse(&[from("m1", &format!("\n\n{note}")), from("m2", &format!("\n\n{note}"))]);
        assert_eq!(p.pending["openQuestions"], json!(1));
        assert_eq!(p.entries.iter().find(|e| e["uuid"] == "m1").unwrap()["text"], "News.");
        // The proposal cards keep their rule: any message answers them.
        assert_eq!(p.pending["pendingProposal"], Value::Null);
        // Without the note (written before this rule, or by its own main ticket): closed, so an old chat reads as it did.
        assert_eq!(open(&[from("m1", "")]), json!(0));
        // What a teammate passes on from the Chat page: open with the note; without it (an old chat, or the user typing
        // the same words) closed.
        for who in ["@pip", "a teammate"] {
            let passed = |more: &str| user("m1", &format!("Message from {who} on the Chat page: News.\n\n{rules}{more}"));
            assert_eq!(open(&[passed(&format!("\n\n{note}"))]), json!(1), "{who}");
            assert_eq!(open(&[passed("")]), json!(0), "{who}");
            assert_eq!(open(&[passed(&format!("\n\n{note}")), user("u1", "Never mind, take A")]), json!(0));
        }
        // The message left the form open and started a run: what the user types during that run answers the older form,
        // what another AI says then doesn't. A form the run itself asked stays open, as ever.
        let mid = |text: &str| json!({ "type": "attachment", "uuid": "s1", "timestamp": "2026-12-24T10:01:00Z", "attachment": { "type": "queued_command", "commandMode": "prompt", "prompt": [{ "type": "text", "text": text }] } });
        let mut again = form.clone();
        again["uuid"] = json!("a2");
        for m in [from("m1", &format!("\n\n{note}")), user("m1", &format!("Message from @pip on the Chat page: News.\n\n{rules}\n\n{note}"))] {
            assert_eq!(open(&[m.clone(), mid("Take A")]), json!(0));
            assert_eq!(open(&[m.clone(), mid("Message from ticket t_20261224_abcd (\"Other\"): More.")]), json!(1));
            assert_eq!(open(&[m.clone(), mid(&format!("Message from @pip on the Chat page: More.\n\n{note}"))]), json!(1));
            assert_eq!(open(&[m, again.clone(), mid("Take A")]), json!(1));
        }
        // An automation's item never closed it; the user's own words do, whatever they quote, and so do the answers.
        assert_eq!(open(&[user("i1", &format!("Message from automation (\"Mail\"): New.\n\n{rules}"))]), json!(1));
        assert_eq!(open(&[from("m1", &format!("\n\n{note}")), user("u1", "Never mind, take A")]), json!(0));
        assert_eq!(open(&[user("u1", &format!("Take A\n\n{note}"))]), json!(0));
        assert_eq!(open(&[user("u1", "My answers:\n- Which one? → A")]), json!(0));
    }

    #[test]
    fn artifact_mcp_publish_joins_the_links() {
        let url = "https://claude.ai/artifact/QcuktyVTx4jWaPgs7mGiHJ";
        let answer = json!({ "slug": "bf45bbd2", "title": "ckanban artifact test", "url": url, "version": "1" }).to_string();
        let raw = [
            json!({ "type": "assistant", "uuid": "a1", "timestamp": "2026-12-07T13:34:05Z", "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "m", "name": "mcp__claude-artifacts__publish_files", "input": { "files": [] } }] } }),
            json!({ "type": "user", "uuid": "u1", "timestamp": "2026-12-07T13:34:06Z", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "m", "content": [{ "type": "text", "text": answer }] }] } }),
            json!({ "type": "assistant", "uuid": "a2", "timestamp": "2026-12-07T13:34:07Z", "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "x", "name": "mcp__claude-artifacts__read_artifact", "input": {} }] } }),
            json!({ "type": "user", "uuid": "u2", "timestamp": "2026-12-07T13:34:08Z", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "x", "content": [{ "type": "text", "text": json!({ "url": "https://claude.ai/artifact/other", "title": "read" }).to_string() }] }] } }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let p = parse_session(&format!("{raw}\n"));
        assert_eq!(p.artifacts.len(), 1, "{:?}", p.artifacts);
        assert_eq!(p.artifacts[0]["url"], json!(url));
        assert_eq!(p.artifacts[0]["label"], json!("ckanban artifact test"));
    }

    #[test]
    fn a_file_send_file_posted_shows_in_the_chat_after_the_call() {
        let pdf = format!("{}.pdf", "e".repeat(32));
        let png = format!("{}.png", "f".repeat(32));
        let call = |id: &str, path: &str, caption: Option<&str>| {
            let mut input = json!({ "path": path });
            if let Some(c) = caption {
                input["caption"] = json!(c);
            }
            json!({ "type": "assistant", "uuid": format!("a-{id}"), "timestamp": "2026-12-15T10:00:00Z", "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": id, "name": "mcp__ckanban__send_file", "input": input }] } })
        };
        let result = |id: &str, text: &str, error: bool| {
            json!({ "type": "user", "uuid": format!("u-{id}"), "timestamp": "2026-12-15T10:00:01Z", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "is_error": error, "content": [{ "type": "text", "text": text }] }] } })
        };
        let lines = [
            call("f1", "/x/outputs/quote.pdf", Some("Quotation for\n Mrs Tan")),
            result("f1", &format!("Posted quote.pdf (1 KB) in this ticket's chat, where the user can open it.\n[quote.pdf](/api/attachments/{pdf})"), false),
            call("f2", "/x/plan.png", None),
            result("f2", &format!("Posted plan.png (1 KB) in this ticket's chat, where the user can open it.\n![plan.png](/api/attachments/{png})"), false),
            // A refusal and an answer without the board link show no file.
            call("f3", "/etc/hosts", None),
            result("f3", "send_file only posts files from this ticket's own folders", true),
            call("f4", "/x/a.pdf", None),
            result("f4", "Sent a.pdf (1 KB).", false),
        ];
        let raw: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let p = parse_session(&raw);
        let files: Vec<&Value> = p.entries.iter().filter(|e| e["uuid"].as_str().is_some_and(|u| u.ends_with(":file"))).collect();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["role"], "assistant");
        assert_eq!(files[0]["kind"], "text");
        assert_eq!(files[0]["text"], format!("Quotation for Mrs Tan\n\n[quote.pdf](/api/attachments/{pdf})"));
        assert_eq!(files[1]["text"], format!("![plan.png](/api/attachments/{png})"));
        // It sits right after its own tool row, in the order of the conversation.
        let at = |u: &str| p.entries.iter().position(|e| e["uuid"] == u).unwrap();
        assert!(at("f1:file") < at("f2:file"));
        // A same-named tool of another server is not the board's.
        assert!(markers::sent_file_text("mcp__other__send_file", &json!({}), &format!("[a.pdf](/api/attachments/{pdf})")).is_none());
    }

    #[test]
    fn question_photos_become_board_links_once_the_tool_saved_them() {
        let png = format!("{}.png", "a".repeat(32));
        let jpg = format!("{}.jpg", "c".repeat(32));
        let input = json!({ "questions": [
            { "question": "Which photo?", "options": [{ "label": "A", "recommended": true }, { "label": "B" }],
              "images": [format!("![x](http://127.0.0.1:7777/api/attachments/{png})"), "/Users/me/shot.jpg", "/Users/me/never-saved.png"] },
            { "question": "No photo?", "options": [{ "label": "A", "recommended": true }, { "label": "B" }] },
        ] });
        let call = json!({ "type": "assistant", "uuid": "a1", "timestamp": "2026-12-12T10:00:00Z", "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "q1", "name": "mcp__ckanban__ask_questions", "input": input }] } });
        let answer = format!("Shown to the user as a form. End your turn and wait for their reply.\nPhoto saved: /Users/me/shot.jpg -> /api/attachments/{jpg}");
        let result = json!({ "type": "user", "uuid": "u1", "timestamp": "2026-12-12T10:00:01Z", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "q1", "content": [{ "type": "text", "text": answer }] }] } });
        let form = |p: &Parsed| p.entries.iter().find(|e| e.get("questions").is_some()).cloned().unwrap();

        // Before the result: the board link only, never a local path.
        let before = form(&parse_session(&format!("{call}\n")));
        assert_eq!(before["questions"][0]["images"], json!([format!("/api/attachments/{png}")]));
        assert!(before["questions"][1].get("images").is_none());

        // Whole, and fed in pieces: the saved copy takes the path's place; the unsaved path is left out.
        let whole = form(&parse_session(&format!("{call}\n{result}\n")));
        let want = json!([format!("/api/attachments/{png}"), format!("/api/attachments/{jpg}")]);
        assert_eq!(whole["questions"][0]["images"], want);
        assert!(whole["questions"][1].get("images").is_none(), "a question with no photos has no images key");
        let mut parser = SessionParser::new();
        parser.feed(format!("{call}\n").as_bytes());
        let _ = parser.result();
        parser.feed(format!("{result}\n").as_bytes());
        assert_eq!(form(&parser.result())["questions"][0]["images"], want);
        assert!(!serde_json::to_string(&*parser.result().entries).unwrap().contains("/Users/me"));
    }

}

//! The session routes the Rust board answers in board mode (Bun's `src/api/ticket-files.ts`, `chats.ts`,
//! `profiles.ts`): a ticket's conversation, one tool call, one subagent, a workflow's script and helper agents, chat
//! search and read, and the board folder's Claude sessions. Answers are JSON values; the server masks saved keys and
//! writes them. A request this code doesn't answer the same way Bun would (another ticket's chat from a run, odd query
//! numbers, a workflow stop) returns None and goes on to Bun.
//!
//! Every answer reads files (ticket files, transcripts), so it runs on a blocking thread.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Value, json};

use super::log_chat::LazyLog;
use super::search::{self, ChatSource};
use super::service::Sessions;
use super::settle::{self, AGENT_STEP_TAIL};
use super::ticket_files::{earlier_sessions, session_id};
use super::{Obj, js};

pub const RUN_HEADER: &str = "x-ckanban-run";
pub const HUDDLE_HEADER: &str = "x-ckanban-huddle-agent";

/// What the routes read from a request.
#[derive(Debug, Clone, Default)]
pub struct Req {
    pub method: String,
    /// The path as sent (still percent-encoded).
    pub path: String,
    pub query: Option<String>,
    /// `x-ckanban-run`, when sent.
    pub run: Option<String>,
    /// `x-ckanban-huddle-agent` was sent.
    pub huddle: bool,
    /// `x-ckanban-ask`, when sent: an ask_ticket answer's pass (`runloop::ask`), which may read one ticket's chat.
    pub ask: Option<String>,
}

/// An answer: status and JSON body (`{"error": ...}` for errors, as Bun's `HttpError`).
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

fn ok(body: Value) -> Option<Reply> {
    Some(Reply { status: 200, body })
}

fn err(status: u16, msg: impl Into<String>) -> Option<Reply> {
    Some(Reply { status, body: json!({ "error": msg.into() }) })
}

/// Whether this request is one the session routes may answer (cheap: no file read). The server only hands these over.
pub fn wanted(method: &str, path: &str) -> bool {
    if method != "GET" {
        return false;
    }
    let p: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    matches!(
        p.as_slice(),
        ["api", "chat-search"]
            | ["api", "profiles", _, "sessions"]
            | ["api", "profiles", _, "chat", "search" | "read"]
            | ["api", "profiles", _, "tickets", _, "conversation"]
            | ["api", "profiles", _, "tickets", _, "tool" | "agent", _]
            | ["api", "profiles", _, "tickets", _, "workflow", _, "script"]
            | ["api", "profiles", _, "tickets", _, "workflow", _, "agent", _]
    )
}

/// `URLSearchParams.get`: the first value of `key`, `+` as a space, percent-decoded.
fn query_get(q: Option<&str>, key: &str) -> Option<String> {
    let q = q?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if form_decode(k) == key {
            return Some(form_decode(v));
        }
    }
    None
}

fn form_decode(s: &str) -> String {
    let s = s.replace('+', " ");
    percent_encoding::percent_decode_str(&s).decode_utf8_lossy().into_owned()
}

/// JS `Number(s)` for a query value: None for NaN (the caller lets Bun answer then).
pub(crate) fn js_number(s: &str) -> Option<f64> {
    let t = js::trim(s);
    if t.is_empty() {
        return Some(0.0);
    }
    let lower = t.to_ascii_lowercase();
    if lower.contains("inf") || lower.contains("nan") {
        return match t {
            "Infinity" | "+Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            _ => None,
        };
    }
    if let Some(h) = lower.strip_prefix("0x") {
        return u64::from_str_radix(h, 16).ok().map(|v| v as f64);
    }
    t.parse::<f64>().ok()
}

impl Sessions {
    /// The answer to a session route, or None: Bun answers it.
    pub async fn answer(self: &Arc<Self>, req: Req) -> Option<Reply> {
        if !wanted(&req.method, &req.path) {
            return None;
        }
        let me = self.clone();
        tokio::task::spawn_blocking(move || me.answer_now(&req)).await.ok().flatten()
    }

    /// `answer`, on the calling thread (blocking).
    pub fn answer_now(self: &Arc<Self>, req: &Req) -> Option<Reply> {
        let raw: Vec<&str> = req.path.split('/').filter(|s| !s.is_empty()).skip(1).collect();
        // decodeURIComponent: a malformed escape throws in Bun; let it answer that.
        let mut parts = Vec::with_capacity(raw.len());
        for p in raw {
            parts.push(percent_encoding::percent_decode_str(p).decode_utf8().ok()?.into_owned());
        }
        if parts.first().map(String::as_str) == Some("chat-search") {
            return self.chat_search_route(req);
        }
        let slug = parts.get(1)?.clone();
        let Some(profile) = self.tickets.profile(&slug) else { return err(404, format!("board {slug} not found")) };
        let q = req.query.as_deref();
        match parts.get(2).map(String::as_str) {
            Some("sessions") => return self.sessions_route(&slug, &profile),
            Some("chat") if parts[3] == "search" => return self.search_route(req, &slug, q),
            Some("chat") => return self.read_route(req, &slug, q),
            _ => {}
        }
        let id = parts.get(3)?.clone();
        let Some(t) = self.tickets.ticket(&slug, &id) else { return err(404, format!("ticket {id} not found")) };
        match parts[4].as_str() {
            "conversation" => self.conversation(&slug, &id, &t, q),
            "tool" => self.tool(&slug, &id, &t, &parts[5]),
            "agent" => self.agent(&slug, &id, &t, &parts[5]),
            "workflow" => self.workflow(&slug, &id, &t, &parts[5], &parts[6..]),
            _ => None,
        }
    }

    /// `chatEntries`: chats left behind with "Send in a fresh chat" (no rewinding into them), each followed by a note,
    /// then the current chat. Also how many entries the current chat has.
    fn chat_entries(&self, t: &Obj, log: &LazyLog) -> (Vec<Value>, usize) {
        self.chat_entries_in(t, None, log)
    }

    /// The ticket's run log, read only when one of its sessions' own files is gone.
    pub(crate) fn ticket_log(&self, slug: &str, id: &str) -> LazyLog {
        LazyLog::new(self.tickets.ticket_dir(slug, id).map(|d| d.join("activity.jsonl")))
    }

    /// A session's chat: from the AI's own file while it exists, else from the board's run log.
    fn parse(&self, log: &LazyLog, sid: &str) -> Option<Arc<crate::provider::history::Parsed>> {
        self.cache.get(sid).or_else(|| log.get(sid))
    }

    /// The sessions a ticket's chat is made of, oldest first (its earlier chats, then the current one). When none of
    /// them can be read and the run log holds sessions, the log's (a ticket whose session ids were lost too).
    fn chat_ids(&self, t: &Obj, log: &LazyLog) -> Vec<String> {
        let mut ids: Vec<String> = earlier_sessions(t).into_iter().map(|(s, _)| s).collect();
        ids.extend(session_id(t));
        if ids.iter().any(|s| self.parse(log, s).is_some()) || !log_fallback(t) {
            return ids;
        }
        log.chat().map(|c| c.sessions.iter().map(|(s, _)| s.clone()).collect()).unwrap_or(ids)
    }

    /// `chat_entries`; with `fold` (the ticket's folder) a chat left behind by a hand-off to another AI isn't listed
    /// message by message: one entry stands for it (`handoff`: from, to, at, reason, the summary sent, its index in
    /// `earlierSessions` as `earlier`, how many entries it has as `messages`), and `?earlier=<index>` opens it. A turn
    /// the user undid is one entry too (`undone`: who, provider, earlier), at the time of the undo.
    fn chat_entries_in(&self, t: &Obj, fold: Option<&std::path::Path>, log: &LazyLog) -> (Vec<Value>, usize) {
        let current = session_id(t).and_then(|s| self.parse(log, &s)).map(|p| (*p.entries).clone()).unwrap_or_default();
        let earlier = earlier_sessions(t);
        // Nothing of the ticket's own sessions left anywhere: whatever sessions its run log holds, one after another.
        if current.is_empty() && log_fallback(t) && earlier.iter().all(|(s, _)| self.parse(log, s).is_none())
            && let Some(c) = log.chat().filter(|c| !c.sessions.is_empty())
        {
            let all: Vec<Value> = c.sessions.iter().flat_map(|(_, p)| p.entries.iter().cloned()).collect();
            let n = c.sessions.last().map_or(0, |(_, p)| p.entries.len());
            return (all, n);
        }
        if earlier.is_empty() {
            let n = current.len();
            return (current, n);
        }
        let mut all = Vec::new();
        let raw = t.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let last = earlier.len() - 1;
        // How many entries the chat right after an earlier one has (the copy of a copied chat).
        let next_len = |i: usize| match earlier.get(i + 1) {
            Some((s, _)) => self.parse(log, s).map_or(0, |p| p.entries.len()),
            None => current.len(),
        };
        // A copy whose own chat carries the copied messages (Grok's): its first `upTo` entries are the copy. Each of its
        // entries says whether it is one (`copied`), as the times can't tell: Grok's have whole minutes, so a message
        // sent in the minute of the branch would look older than it.
        let mut carried_upto = None;
        let mut undone: Vec<Value> = Vec::new();
        for (i, (sid, ended)) in earlier.iter().cloned().enumerate() {
            let copied = raw.get(i).and_then(|s| crate::sessions::ticket_files::copied_part(s, next_len(i)));
            if copied == Some(Some(0)) {
                if i == last {
                    carried_upto = raw.get(i).and_then(|s| s.get("upTo")).and_then(Value::as_u64).map(|n| n as usize);
                }
                continue;
            }
            if let (Some(dir), Some(h)) = (fold, raw.get(i).and_then(|s| s.get("handoff")).and_then(Value::as_object)) {
                let mut h = crate::runloop::handoff_summary::handoff_view(dir, h);
                h.insert("earlier".into(), json!(i));
                h.insert("messages".into(), self.parse(log, &sid).map_or(Value::Null, |p| json!(p.entries.len())));
                let (from, to) = (h.get("from").and_then(Value::as_str).unwrap_or(""), h.get("to").and_then(Value::as_str).unwrap_or(""));
                let text = format!("Handed off from {} to {}: the chat with {} is folded above.", crate::provider::provider_name(from), crate::provider::provider_name(to), crate::provider::provider_name(from));
                let at = h.get("at").cloned().unwrap_or(ended);
                all.push(json!({ "uuid": format!("handoff-{sid}"), "at": at, "role": "assistant", "kind": "board", "text": text, "handoff": h }));
                continue;
            }
            // A turn at this desk the user undid: one line too, where it was undone (below).
            if fold.is_some()
                && let Some(s) = raw.get(i).filter(|s| s.get("undone").and_then(Value::as_bool) == Some(true))
            {
                let who = s.get("who").cloned().unwrap_or(Value::Null);
                let text = crate::sessions::carry::lost_divider(Some(s)).unwrap_or_default();
                undone.push(json!({ "uuid": format!("undone-{sid}"), "at": ended, "role": "assistant", "kind": "board", "text": text,
                    "undone": { "who": who, "provider": s.get("provider"), "earlier": i } }));
                continue;
            }
            if let Some(p) = self.parse(log, &sid) {
                let upto = copied.flatten().unwrap_or(usize::MAX);
                for e in p.entries.iter().take(upto) {
                    let mut e = e.clone();
                    if let Some(o) = e.as_object_mut() {
                        o.shift_remove("rewind");
                    }
                    all.push(e);
                }
            }
            let text = if copied.is_some() {
                crate::sessions::ticket_files::copied_note(t, i == last)
            } else {
                crate::sessions::carry::lost_divider(raw.get(i)).unwrap_or_else(|| "Fresh chat from here: your teammate no longer reads the messages above, but can look them up.".to_string())
            };
            all.push(json!({ "uuid": format!("fresh-chat-{sid}"), "at": ended, "role": "assistant", "kind": "board", "text": text }));
        }
        let mut n = current.len();
        match carried_upto {
            Some(upto) => all.extend(current.into_iter().enumerate().map(|(j, mut e)| {
                if let Some(o) = e.as_object_mut() {
                    o.insert("copied".into(), Value::Bool(j < upto));
                }
                e
            })),
            None => all.extend(current),
        }
        // Into the chat that went on after the undo, by time: before the first message newer than it.
        for u in undone {
            let start = all.len() - n;
            let at = u["at"].as_str().unwrap_or("");
            let i = all[start..].iter().position(|e| e["at"].as_str().is_some_and(|t| t > at)).map_or(all.len(), |i| start + i);
            all.insert(i, u);
            n += 1;
        }
        (all, n)
    }

    /// `workflowView`: a workflow as the chat shows it, settled once the run is gone, without its script. The run's
    /// live progress comes from the run loop (R7a); none yet.
    fn workflow_view(&self, w: &Obj, active: bool) -> Obj {
        let mut v = settle::settle_workflow(w, active, ckanban_core::time::now_ms());
        v.shift_remove("script");
        v.shift_remove("scriptPath");
        v
    }

    fn conversation(&self, slug: &str, id: &str, t: &Obj, q: Option<&str>) -> Option<Reply> {
        let sid = session_id(t);
        let log = self.ticket_log(slug, id);
        let parsed = sid.as_deref().and_then(|s| self.parse(&log, s));
        let dir = self.tickets.ticket_dir(slug, id);
        // `?earlier=<index>`: one earlier chat of the ticket alone (a chat left behind by a hand-off or a fresh chat).
        let (mut all, mut current) = match query_get(q, "earlier") {
            Some(e) => {
                let Some(sid) = e.parse::<usize>().ok().and_then(|i| earlier_sessions(t).get(i).map(|(s, _)| s.clone())) else {
                    return err(404, "no such earlier chat on this ticket");
                };
                let entries: Vec<Value> = self
                    .parse(&log, &sid)
                    .map(|p| {
                        p.entries
                            .iter()
                            .map(|e| {
                                let mut e = e.clone();
                                if let Some(o) = e.as_object_mut() {
                                    o.shift_remove("rewind");
                                }
                                e
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                (entries, 0)
            }
            None => self.chat_entries_in(t, dir.as_deref(), &log),
        };
        if query_get(q, "earlier").is_none() && let Some(dir) = dir {
            current += super::restart_receipts::merge(&dir.join("restart-receipts.json"), &mut all);
        }
        let len = all.len() as f64;
        // `Number(limit) || 100`: NaN counts as 0.
        let limit_raw = match query_get(q, "limit") {
            Some(v) => js_number(&v).unwrap_or(0.0),
            None => 0.0,
        };
        let limit = 500f64.min(1f64.max(if limit_raw == 0.0 { 100.0 } else { limit_raw }));
        let before = match query_get(q, "before") {
            Some(v) => js_number(&v).unwrap_or(f64::NAN),
            None => len,
        };
        // JS: a NaN `before` stays NaN through Math.min/max, `slice(NaN, NaN)` is empty and `start` is null.
        let end = if before.is_nan() { f64::NAN } else { 0f64.max(len.min(before)) };
        let start = if end.is_nan() { f64::NAN } else { 0f64.max(end - limit) };
        let active = self.runs().is_running(slug, id);
        let earlier = all.len() - current;
        let now = ckanban_core::time::now_ms();
        let idx = |x: f64| if x.is_nan() { 0 } else { x.trunc() as usize };
        let (a, b) = (idx(start), idx(end));
        let entries: Vec<Value> = all[a.min(b)..b]
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let Some(o) = e.as_object() else { return e.clone() };
                let mut o = o.clone();
                if let Some(w) = o.get("workflow").and_then(Value::as_object) {
                    let view = self.workflow_view(w, active && (start + i as f64) >= earlier as f64);
                    o.insert("workflow".into(), Value::Object(view));
                } else if let Some(ag) = o.get("agent").and_then(Value::as_object) {
                    let mut ag = settle::settle_agent(ag, active, now);
                    if let Some(Value::Array(steps)) = ag.get_mut("steps") {
                        let cut = steps.len().saturating_sub(AGENT_STEP_TAIL);
                        steps.drain(..cut);
                    }
                    o.insert("agent".into(), Value::Object(ag));
                }
                Value::Object(o)
            })
            .collect();
        // The current session only in the run log: its summary (the old-chat note, open questions) from there too.
        if let Some(sid) = sid.as_deref().filter(|s| self.cache.file(s).is_none() && log.get(s).is_some()) {
            self.poll_log_now(slug, id, sid);
        }
        let title = parsed.map(|p| p.title.clone()).unwrap_or(Value::Null);
        ok(json!({ "entries": entries, "start": js::num(start), "total": all.len(), "title": title }))
    }

    fn tool(&self, slug: &str, id: &str, t: &Obj, tool_use_id: &str) -> Option<Reply> {
        let log = self.ticket_log(slug, id);
        let mut ids = self.chat_ids(t, &log);
        ids.reverse();
        for sid in &ids {
            if let Some(d) = self.cache.tool_detail(sid, tool_use_id) {
                return ok(d);
            }
        }
        // Sessions whose own file is gone: the call as the run log holds it.
        for sid in &ids {
            if self.cache.file(sid).is_some() {
                continue;
            }
            if let Some(d) = log.text(sid).and_then(|raw| crate::provider::claude::history::tooldetail::find_tool_detail(&raw, tool_use_id)) {
                return ok(d);
            }
        }
        err(404, "no such tool call in this ticket's conversation")
    }

    fn agent(&self, slug: &str, id: &str, t: &Obj, tool_use_id: &str) -> Option<Reply> {
        let (all, _) = self.chat_entries(t, &self.ticket_log(slug, id));
        let found = all.iter().find_map(|e| e.get("agent").and_then(Value::as_object).filter(|a| a.get("toolUseId").and_then(Value::as_str) == Some(tool_use_id)));
        let Some(a) = found else { return err(404, "no such subagent in this ticket's conversation") };
        ok(Value::Object(settle::settle_agent(a, self.runs().is_running(slug, id), ckanban_core::time::now_ms())))
    }

    fn workflow(&self, slug: &str, id: &str, t: &Obj, tool_use_id: &str, rest: &[String]) -> Option<Reply> {
        let sid = session_id(t);
        let parsed = sid.as_deref().and_then(|s| self.cache.get(s));
        let found = parsed.as_ref().and_then(|p| {
            p.entries.iter().find_map(|e| e.get("workflow").and_then(Value::as_object).filter(|w| w.get("toolUseId").and_then(Value::as_str) == Some(tool_use_id)).cloned())
        });
        let (Some(w), Some(sid)) = (found, sid) else { return err(404, "no such workflow in this ticket's conversation") };
        match rest {
            [s] if s == "script" => match self.cache.workflow_script(&sid, &w) {
                Some(script) => ok(json!({ "script": script })),
                None => err(404, "the workflow's script wasn't saved"),
            },
            [a, agent_id] if a == "agent" => {
                let view = self.workflow_view(&w, self.runs().is_running(slug, id));
                match self.cache.workflow_agent(&sid, &view, agent_id) {
                    Some(d) => ok(d),
                    None => err(404, "no such extra agent in this workflow"),
                }
            }
            _ => None,
        }
    }

    /// `chatReach`: who may search or read a ticket's chat. A run reads its own ticket's chat, and a main ticket its
    /// family's; a chat answering the user's typed message any ticket's, on any board; the user's own Claude any.
    /// Some(Err(reply)) refuses.
    fn reach(&self, req: &Req, slug: &str, target: &str) -> Option<Result<(), Reply>> {
        use crate::tickets::rights::{Who, is_manager, other_board, split_run};
        // An ask_ticket answer reads exactly its one ticket's chat, whatever else it sent (the daemon's gate already
        // refused a pass sent with another identity).
        if let Some(pass) = &req.ask {
            return Some(match crate::runloop::ask_pass::ask_target(pass) {
                Some((s, t)) if s == slug && t == target => Ok(()),
                Some((_, t)) => Err(Reply { status: 403, body: json!({ "error": format!("{target} is out of reach: this ask_ticket answer may only read ticket {t}'s chat") }) }),
                None => Err(Reply { status: 403, body: json!({ "error": "this ask_ticket answer has ended; its board tools no longer work" }) }),
            });
        }
        if req.huddle {
            return Some(Err(Reply { status: 403, body: json!({ "error": "search_chat and read_chat work in a ticket's own runs, not for teammates in a huddle" }) }));
        }
        let Some(run) = &req.run else { return Some(Ok(())) };
        let (run_slug, run_id) = split_run(run);
        let caller = (run_slug == slug && !run_id.is_empty()).then_some(run_id.as_str());
        if caller == Some(target) {
            return Some(Ok(()));
        }
        let refuse = |status: u16, msg: String| Some(Err(Reply { status, body: json!({ "error": msg }) }));
        let Some(tickets) = self.board.get() else {
            return refuse(503, "the board is still starting; try again in a moment".into());
        };
        let who = Who { tickets, hooks: tickets.hooks() };
        let manager = caller.and_then(|c| tickets.get(slug, c)).is_some_and(|t| is_manager(&t));
        if manager && who.in_family(slug, caller.unwrap_or(""), target) {
            return Some(Ok(()));
        }
        // `askedBy`: a chat answering the user's typed message there (its ticket must exist).
        if !run_slug.is_empty() && !run_id.is_empty() && who.user_asked_run(&run_slug, &run_id) && tickets.get(&run_slug, &run_id).is_some() {
            return Some(Ok(()));
        }
        let Some(caller) = caller else {
            let (status, msg) = other_board("reading chats", slug, &run_slug);
            return refuse(status, msg);
        };
        refuse(
            403,
            format!(
                "{target} is out of reach: from this run you may search the chat of your own ticket ({caller}){}; other tickets' chats only in a reply to a message the user typed in this chat.",
                if manager { " and of its tool tickets (get_family lists them)" } else { "" }
            ),
        )
    }

    /// `chatSources`: a ticket's chat, oldest session first, with tool outputs for the sessions `tools` names. A
    /// session only the run log lists for the ticket (its own ids were lost too) is named `<ticket id>/<session id>`,
    /// so the refs search_chat gives for it open in read_chat.
    fn chat_sources(&self, slug: &str, t: &Obj, tools: &dyn Fn(&str) -> bool) -> Vec<ChatSource> {
        let id = t.get("id").and_then(Value::as_str).unwrap_or("");
        let log = self.ticket_log(slug, id);
        let listed: Vec<String> = earlier_sessions(t).into_iter().map(|(s, _)| s).chain(session_id(t)).collect();
        self.chat_ids(t, &log)
            .into_iter()
            .filter_map(|sid| {
                let p = self.parse(&log, &sid)?;
                let name = if listed.contains(&sid) { sid.clone() } else { format!("{id}/{sid}") };
                let tool_output: Option<Arc<HashMap<String, String>>> = if !tools(&name) {
                    None
                } else if self.cache.file(&sid).is_some() {
                    self.cache.tool_outputs(&sid).map(Arc::new)
                } else {
                    log.tool_outputs(&sid)
                };
                Some(ChatSource { session_id: name, entries: p.entries.clone(), tool_output })
            })
            .collect()
    }

    fn search_route(&self, req: &Req, slug: &str, q: Option<&str>) -> Option<Reply> {
        let own = req.run.as_deref().and_then(|r| {
            let mut it = r.split('/');
            let (s, i) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
            (s == slug && !i.is_empty()).then(|| i.to_string())
        });
        // An ask_ticket answer searches its one ticket by default.
        let asked = || req.ask.as_deref().and_then(crate::runloop::ask_pass::ask_target).filter(|(s, _)| s == slug).map(|(_, t)| t);
        let id = query_get(q, "ticket").filter(|s| !s.is_empty()).or(own).or_else(asked);
        let Some(id) = id else { return err(400, "say which ticket's chat to search (ticket)") };
        let Some(t) = self.tickets.ticket(slug, &id) else { return err(404, format!("ticket {id} not found")) };
        let tid = t.get("id").and_then(Value::as_str).unwrap_or(&id).to_string();
        if let Err(r) = self.reach(req, slug, &tid)? {
            return Some(r);
        }
        let tools = query_get(q, "tools").as_deref() == Some("1");
        let query = query_get(q, "q").unwrap_or_default();
        let sources = self.chat_sources(slug, &t, &|_| tools);
        match search::search_chat(&sources, &query, tools, None) {
            Ok(r) => ok(json!({ "text": search::matches_text(&tid, &query, &r, tools) })),
            Err(e) => err(400, e),
        }
    }

    /// `/api/chat-search?q=&limit=`: messages on every board's tickets that have every word (⌘K's "In chats"). For the
    /// page only: a run or huddle helper looks things up with search_chat, which keeps to the chats it may read.
    fn chat_search_route(&self, req: &Req) -> Option<Reply> {
        if req.run.is_some() || req.huddle {
            return err(403, "chat search across boards is for the board's page; in a run, use search_chat");
        }
        let q = req.query.as_deref();
        let query = query_get(q, "q").unwrap_or_default();
        let limit = query_get(q, "limit").and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(super::chat_index::DEFAULT_LIMIT);
        self.chat_index_kick();
        let (hits, total) = self.chat_index.search(&query, limit);
        ok(json!({ "hits": hits, "total": total, "indexing": self.chat_index.indexing() }))
    }

    fn read_route(&self, req: &Req, slug: &str, q: Option<&str>) -> Option<Reply> {
        let Some((sid, index)) = search::parse_ref(&query_get(q, "ref").unwrap_or_default()) else {
            return err(400, "ref must look like <sessionId>:<message number>, as search_chat gives it");
        };
        // `<ticket id>/<session id>`: a session only the ticket's run log lists (`chat_sources`).
        let t = match sid.split_once('/') {
            Some((tid, _)) => self.tickets.ticket(slug, tid),
            // Every ticket of the board is looked through (Bun's listTickets().find): the ticket store (R1) will index it.
            None => self.tickets.tickets(slug).into_iter().find(|t| {
                session_id(t).as_deref() == Some(sid.as_str()) || earlier_sessions(t).iter().any(|(s, _)| *s == sid)
            }),
        };
        let Some(t) = t else { return err(404, format!("no ticket on this board has the chat {sid}")) };
        let tid = t.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        if let Err(r) = self.reach(req, slug, &tid)? {
            return Some(r);
        }
        let Some(src) = self.chat_sources(slug, &t, &|s| s == sid).into_iter().find(|s| s.session_id == sid) else {
            return err(404, format!("the chat {sid} can't be read any more (its transcript is gone)"));
        };
        let num = |k: &str| -> Option<Option<f64>> {
            match query_get(q, k) {
                None => Some(None),
                // NaN reads as the default (`read_chat`).
                Some(v) => Some(Some(js_number(&v).unwrap_or(f64::NAN))),
            }
        };
        let (before, after) = (num("before")?, num("after")?);
        match search::read_chat(&src, index, before, after) {
            Ok(r) => ok(json!({ "text": search::read_text(&tid, &r) })),
            Err(e) => err(400, e),
        }
    }

    /// `/profiles/:p/sessions`: Claude Code sessions started in the board's folder, newest first, whether a `claude`
    /// process has each open, and the ticket linked to it.
    fn sessions_route(&self, slug: &str, profile: &Value) -> Option<Reply> {
        let path = profile.get("path").and_then(Value::as_str).unwrap_or("");
        let commands = process_commands();
        let mut linked: HashMap<String, (Value, Value)> = HashMap::new();
        for t in self.tickets.tickets(slug) {
            if let Some(s) = session_id(&t) {
                linked.insert(s, (t.get("id").cloned().unwrap_or(Value::Null), t.get("title").cloned().unwrap_or(Value::Null)));
            }
        }
        let list: Vec<Value> = self
            .files
            .recent(path, 50)
            .into_iter()
            .map(|mut s| {
                let id = s.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let title = s.get("title").and_then(Value::as_str).map(str::to_string);
                s.insert("live".into(), Value::Bool(live_session_match(&commands, &id, title.as_deref())));
                let ticket = linked.get(&id).map(|(i, t)| json!({ "id": i, "title": t })).unwrap_or(Value::Null);
                s.insert("ticket".into(), ticket);
                Value::Object(s)
            })
            .collect();
        ok(Value::Array(list))
    }
}

// Claude-only: the terminal sessions list (`Capabilities::terminal`) finds `claude` processes resuming a session.
use crate::provider::claude::install::is_claude_command;

/// `liveSessionMatch`: a `claude` process resuming this session (by id or title).
pub fn live_session_match(commands: &[String], id: &str, title: Option<&str>) -> bool {
    commands.iter().any(|c| is_claude_command(c) && (c.contains(id) || title.is_some_and(|t| !t.is_empty() && c.contains(t))))
}

/// `processCommands`: every process's command line (`ps -axo args=`), none when ps fails.
fn process_commands() -> Vec<String> {
    let out = std::process::Command::new("ps").args(["-axo", "args="]).current_dir(ckanban_core::home::home_dir()).output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

/// Whether a ticket none of whose listed sessions can be read shows every session of its run log instead (its session
/// ids were lost too). Never while its current session hasn't started (a rewind that emptied the chat, a fresh chat
/// or session): that chat is deliberately empty, and the log still holds the messages it left behind.
fn log_fallback(t: &Obj) -> bool {
    t.get("sessionStarted").and_then(Value::as_bool) != Some(false) && t.get("freshSession").and_then(Value::as_bool) != Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_helpers_match_bun() {
        assert!(wanted("GET", "/api/profiles/b/tickets/t/conversation"));
        assert!(wanted("GET", "/api/profiles/b/tickets/t/workflow/w/agent/a"));
        assert!(!wanted("POST", "/api/profiles/b/tickets/t/workflow/w/stop"));
        assert!(!wanted("GET", "/api/profiles/b/chats/c/tool/x"));
        assert_eq!(query_get(Some("q=a+b%21&x=1"), "q").as_deref(), Some("a b!"));
        assert_eq!(query_get(Some("q"), "q").as_deref(), Some(""));
        assert_eq!(js_number(" 12 "), Some(12.0));
        assert_eq!(js_number(""), Some(0.0));
        assert_eq!(js_number("abc"), None);
        assert_eq!(js_number("0x10"), Some(16.0));
        assert!(is_claude_command("/usr/local/bin/claude --resume x"));
        assert!(is_claude_command("node /x/claude-code/cli.js"));
        assert!(!is_claude_command("claudette"));
        assert!(live_session_match(&["claude --resume abc".into()], "abc", None));
        assert!(!live_session_match(&["vim abc".into()], "abc", None));
    }

    fn get(s: &Arc<Sessions>, path: &str, query: &str) -> Reply {
        let req = Req { method: "GET".into(), path: path.into(), query: Some(query.into()), ..Req::default() };
        s.answer_now(&req).expect("an answer")
    }

    /// Claude Code deleted the ticket's session file: the chat, search_chat and read_chat come from the board's run log,
    /// plain or compressed.
    #[test]
    fn a_ticket_whose_session_file_is_gone_reads_its_chat_from_the_run_log() {
        use std::io::Write;
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("data");
        let projects = d.path().join("projects");
        std::fs::create_dir_all(&projects).unwrap();
        std::fs::create_dir_all(root.join("profiles/b")).unwrap();
        std::fs::write(root.join("profiles/b/profile.json"), r#"{"slug":"b","name":"B","path":"/tmp/b"}"#).unwrap();
        let s = Sessions::with(&root, &projects, Arc::new(|t: &str| t.to_string()));
        let ev = |ty: &str, uuid: &str, content: Value| json!({ "type": ty, "session_id": "s-gone", "uuid": uuid, "timestamp": "2026-10-23T03:53:18.000Z", "parent_tool_use_id": null, "message": { "role": ty, "content": content } });
        let lines = [
            json!({ "run": 1, "at": "2026-10-23T03:53:12Z", "event": { "type": "ckanban_run", "kind": "planning" } }),
            json!({ "run": 1, "at": "2026-10-23T03:53:18Z", "event": ev("user", "u1", json!([{ "type": "text", "text": "Quote for the kitchen counter please" }])) }),
            json!({ "run": 1, "at": "2026-10-23T03:53:19Z", "event": ev("assistant", "a1", json!([{ "type": "tool_use", "id": "t1", "name": "Read", "input": { "file_path": "/tmp/b/price.txt" } }])) }),
            json!({ "run": 1, "at": "2026-10-23T03:53:20Z", "event": ev("user", "u2", json!([{ "type": "tool_result", "tool_use_id": "t1", "content": "Quartz RM10,500" }])) }),
            json!({ "run": 1, "at": "2026-10-23T03:53:21Z", "event": ev("assistant", "a2", json!([{ "type": "text", "text": "The quartz top comes to RM10,500." }])) }),
        ];
        let log: String = lines.iter().map(|l| format!("{l}\n")).collect();
        for (id, gz) in [("t1", false), ("t2", true)] {
            let dir = root.join("profiles/b/tickets").join(id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("ticket.md"), format!("---\nid: {id}\ntitle: Kitchen\nstatus: review\nsessionId: s-gone\n---\n")).unwrap();
            if gz {
                let mut z = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                z.write_all(log.as_bytes()).unwrap();
                std::fs::write(dir.join("activity.jsonl.gz"), z.finish().unwrap()).unwrap();
            } else {
                std::fs::write(dir.join("activity.jsonl"), &log).unwrap();
            }
            let r = get(&s, &format!("/api/profiles/b/tickets/{id}/conversation"), "");
            assert_eq!(r.status, 200, "{id}: {}", r.body);
            let texts: Vec<&str> = r.body["entries"].as_array().unwrap().iter().map(|e| e["text"].as_str().unwrap_or("")).collect();
            assert_eq!(texts, ["Quote for the kitchen counter please", "Read: /tmp/b/price.txt", "The quartz top comes to RM10,500."], "{id}");
            assert_eq!(r.body["total"], json!(3));
            let tool = get(&s, &format!("/api/profiles/b/tickets/{id}/tool/t1"), "");
            assert_eq!(tool.status, 200, "{id}: {}", tool.body);
            assert_eq!(tool.body["output"], json!("Quartz RM10,500"));
            let found = get(&s, "/api/profiles/b/chat/search", &format!("ticket={id}&q=quartz"));
            assert_eq!(found.status, 200, "{id}: {}", found.body);
            assert!(found.body["text"].as_str().unwrap().contains("s-gone:"), "{}", found.body);
        }
        // A ticket none of whose listed sessions is anywhere: its log's sessions, unless its current chat is
        // deliberately empty (a rewind to the first message, a fresh chat or session that hasn't started).
        for (id, extra, want) in [
            ("t3", "sessionId: s-other\nsessionStarted: true\n", 3),
            ("t4", "sessionId: s-other\n", 3),
            ("t5", "sessionId: s-new\nsessionStarted: false\nfreshSession: true\n", 0),
            ("t6", "sessionId: s-new\nfreshSession: true\n", 0),
        ] {
            let dir = root.join("profiles/b/tickets").join(id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("ticket.md"), format!("---\nid: {id}\ntitle: Kitchen\nstatus: review\n{extra}---\n")).unwrap();
            std::fs::write(dir.join("activity.jsonl"), &log).unwrap();
            let r = get(&s, &format!("/api/profiles/b/tickets/{id}/conversation"), "");
            assert_eq!(r.status, 200, "{id}: {}", r.body);
            assert_eq!(r.body["entries"].as_array().unwrap().len(), want, "{id}: {}", r.body);
            let tool = get(&s, &format!("/api/profiles/b/tickets/{id}/tool/t1"), "");
            assert_eq!(tool.status == 200, want > 0, "{id}: {}", tool.body);
        }
        // A session only the run log lists for the ticket: search_chat names it with the ticket, so its refs open in
        // read_chat (none of the board's tickets lists it).
        let found = get(&s, "/api/profiles/b/chat/search", "ticket=t3&q=quartz&tools=1");
        let text = found.body["text"].as_str().unwrap();
        let r = text.split('[').nth(1).and_then(|x| x.split(']').next()).unwrap_or("");
        assert!(r.starts_with("t3/s-gone:"), "{text}");
        let read = get(&s, "/api/profiles/b/chat/read", &format!("ref={r}"));
        assert_eq!(read.status, 200, "{}", read.body);
        assert!(read.body["text"].as_str().unwrap().contains("RM10,500"), "{}", read.body);
        assert_eq!(get(&s, "/api/profiles/b/chat/read", "ref=t5/s-gone:1").status, 404, "a ticket whose chat is deliberately empty");
        // read_chat finds the first ticket with that session.
        let read = get(&s, "/api/profiles/b/chat/read", "ref=s-gone:1");
        assert_eq!(read.status, 200, "{}", read.body);
        assert!(read.body["text"].as_str().unwrap().contains("Quote for the kitchen counter"), "{}", read.body);
    }

    /// read_chat on a real ticket copy, timed (read-only): CHAT_TIMING="<data root> <projects dir> <board> <ref>"
    /// (`cargo test -p ckanban-board read_chat_timing -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn read_chat_timing() {
        let Ok(v) = std::env::var("CHAT_TIMING") else { return };
        let a: Vec<&str> = v.split(' ').collect();
        let s = Sessions::with(std::path::Path::new(a[0]), std::path::Path::new(a[1]), Arc::new(|t: &str| t.to_string()));
        for i in 0..3 {
            let t0 = std::time::Instant::now();
            let r = get(&s, &format!("/api/profiles/{}/chat/read", a[2]), &format!("ref={}", a[3]));
            println!("read_chat call {i}: {:?} status {} ({} chars)", t0.elapsed(), r.status, r.body.to_string().len());
        }
        let t0 = std::time::Instant::now();
        let r = get(&s, &format!("/api/profiles/{}/chat/search", a[2]), &format!("ticket={}&q=the&tools=1", a[4]));
        println!("search_chat with tools: {:?} status {}", t0.elapsed(), r.status);
    }
}

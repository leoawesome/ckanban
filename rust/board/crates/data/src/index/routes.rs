//! The board's read routes (`GET` only), answered from the index: `/api/profiles`, `/api/profiles/:p`,
//! `/api/profiles/:p/tickets?scope=…`, `/api/profiles/:p/tickets/:id`, `/api/tickets` and `/api/inbox`
//! (`src/api/tickets-list.ts`, `tickets.ts`, `profiles.ts`, `inbox.ts`). Blocking (file stats and reads): call
//! `answer` off the async runtime. Answers are JSON values; the server masks saved keys in their text, as Bun's
//! `json()` does.

use std::sync::Arc;

use ckanban_core::home::DataDir;
use ckanban_core::time::{iso, parse_date};
use serde_json::{Map, Value, json};

use super::attention::form_waiting;
use super::cmdbar::{CMD_SEARCH_LIMIT, CmdRow, DoneSearch, with_main, with_place};
use super::family::{feature_root, main_of};
use super::links::Comments;
use super::run_result::RunResults;
use super::scope::{DONE_PAGE, ListQuery, board_scope, count_scope, done_page, done_search, done_tagged, ids_scope, list_scope};
use super::store::{BoardList, Index};
use super::text::js_trim;
use super::ticket::Tk;
use super::view::{Live, Viewer, attention_of, recovery_for};
use crate::tickets::send_cards;

pub const STATUSES: [&str; 6] = ["backlog", "planning", "ready", "in_progress", "review", "done"];

/// An answer: status and JSON body.
pub type Answer = (u16, Value);

/// Historical identity. Never assign an old ticket to today's default teammate.
pub fn activity_who(people: &super::desk::People, bot: Option<&str>, ai: Option<&str>) -> Value {
    let bot = bot.filter(|s| !s.is_empty());
    let row = bot.and_then(|id| people.who.as_ref()?.known(id));
    let field = |key| row.and_then(|r| r.get(key)).and_then(Value::as_str);
    let name = field("handle").or_else(|| bot.filter(|s| !crate::team::memory::personal_id(s)));
    json!({"bot":field("botId").or(bot), "name":name.map(|s| s.trim_start_matches('@')), "ai":ai.or_else(|| field("provider"))})
}

fn error(status: u16, msg: impl Into<String>) -> Answer {
    (status, json!({ "error": msg.into() }))
}

/// `URLSearchParams.get`: the first value, form-decoded.
pub fn param(query: &str, name: &str) -> Option<String> {
    query.split('&').filter(|p| !p.is_empty()).find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (form_decode(k) == name).then(|| form_decode(v))
    })
}

fn form_decode(s: &str) -> String {
    let s = s.replace('+', " ");
    percent_encoding::percent_decode_str(&s).decode_utf8_lossy().into_owned()
}

/// `Number(x) || 0`.
pub fn js_number(s: Option<&str>) -> f64 {
    let Some(s) = s else { return 0.0 };
    let t = js_trim(s);
    if t.is_empty() {
        return 0.0;
    }
    let n = match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if t.len() > 2 && (t.starts_with("0x") || t.starts_with("0X")) => u64::from_str_radix(&t[2..], 16).map(|n| n as f64).unwrap_or(f64::NAN),
        _ if t.len() > 2 && (t.starts_with("0o") || t.starts_with("0O")) => u64::from_str_radix(&t[2..], 8).map(|n| n as f64).unwrap_or(f64::NAN),
        _ if t.len() > 2 && (t.starts_with("0b") || t.starts_with("0B")) => u64::from_str_radix(&t[2..], 2).map(|n| n as f64).unwrap_or(f64::NAN),
        _ if t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) => t.parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    };
    if n.is_nan() || n == 0.0 { 0.0 } else { n }
}

/// `(get(k) ?? "").split(",").map(trim).filter(Boolean)`.
fn list_param(query: &str, k: &str) -> Vec<String> {
    param(query, k).unwrap_or_default().split(',').map(|s| js_trim(s).to_string()).filter(|s| !s.is_empty()).collect()
}

/// `pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent)`; None when a part doesn't decode.
pub fn path_parts(path: &str) -> Option<Vec<String>> {
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    parts.next()?;
    parts.map(|p| percent_encoding::percent_decode_str(p).decode_utf8().ok().map(|c| c.into_owned())).collect()
}

/// A finished run that named nothing to try: the card's words (`TRY_MISSING` in `web/src/features/board/cardState.ts`).
const TRY_MISSING: &str = "No way to try this given. Check the work before you rely on it.";

fn short(x: &str) -> String {
    super::ask::cut(&x.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// `short`, but cut at the end of its last whole word, without a comma or colon left there. Text without a space near the
/// cut (Chinese, a long address) is cut as `short` does.
fn short_at_word(x: &str) -> String {
    let line = x.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut = short(&line);
    let Some(kept) = cut.strip_suffix('…').filter(|_| cut != line) else { return cut };
    if line[kept.len()..].starts_with(' ') {
        return format!("{}…", kept.trim_end_matches([',', ':']));
    }
    match kept.rsplit_once(' ') {
        Some((words, part)) if part.chars().count() <= 30 => format!("{}…", words.trim_end_matches([',', ':'])),
        _ => cut,
    }
}

/// What the AI said last; None when the user wrote after it.
pub fn last_said(session: Option<&Value>) -> Option<&str> {
    session?.get("lastMessage").filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))?.get("text")?.as_str()
}

/// The AI's last reply as one plain line of at most 200 characters.
fn last_reply(session: Option<&Value>) -> Option<String> {
    Some(short(&super::ask::plain_line(&super::ask::without_result(last_said(session)?)))).filter(|x| !x.is_empty())
}

/// How a finished ticket's row says its result: what to try, else the AI's last words. Only for the Chat page.
pub fn result_of(t: &Tk, session: Option<&Value>) -> Option<String> {
    let text = t.get("tryIt").and_then(|x| x.get("text")).and_then(Value::as_str).map(short).filter(|x| !x.is_empty());
    text.map(|x| format!("Try this: {x}")).or_else(|| last_reply(session))
}

/// The board's own words for a last message that is a form alone (`last_message` in `provider/claude/history/parser.rs`).
fn only_a_form(text: &str) -> bool {
    let n = text.strip_prefix("Asked ").and_then(|x| x.strip_suffix(" question").or_else(|| x.strip_suffix(" questions")));
    n.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// What the ticket says above its open form once work has begun, `{text, ask}`: its last reply's first sentence, and the
/// bold sentence that tells the user to do something (`ask`, null without one, or when it is a question or already in the
/// first). In Planning the reply only leads to the form. Only for the Chat page.
pub fn said_above(t: &Tk, session: Option<&Value>) -> Option<Value> {
    if matches!(t.status.as_str(), "planning" | "backlog") {
        return None;
    }
    let reply = super::ask::without_result(last_said(session).filter(|x| !only_a_form(x))?);
    let text = short(&super::ask::first_sentence(&reply));
    let ask = super::ask::ask_line(&reply).filter(|a| !super::ask::is_question(a) && !text.contains(a.as_str()));
    (!text.is_empty()).then(|| serde_json::json!({ "text": text, "ask": ask }))
}

/// What a plan that waits for Start work says beside its request, `{text, ask: null}`: the whole reply without the
/// sentence `ask_of` shows. None when that finds none (the row then has the last words already) or nothing is left.
pub fn said_of_plan(session: Option<&Value>) -> Option<Value> {
    let reply = super::ask::without_result(last_said(session).filter(|x| !only_a_form(x))?);
    let text = short_at_word(&super::ask::without_ask(&reply)?);
    (!text.is_empty()).then(|| json!({ "text": text, "ask": null }))
}

/// A question asked in words, not in a form, a key box or a card (the page's `ASKED_IN_WORDS`).
fn asked_in_words(attention: &Value) -> bool {
    attention["kind"] == "questions" && matches!(attention["label"].as_str(), Some("Needs your answer" | "Answer Claude"))
}

/// The last words of a ticket that waits with a new reply, or a question of its own in words, in which `ask_of` finds no
/// question. Not a question: say so where they go to an AI. Only for the Chat page and the search over all boards; the
/// Inbox shows the label alone.
pub fn last_words(attention: &Value, session: Option<&Value>) -> Option<String> {
    let own_question = asked_in_words(attention) && attention["step"].is_null();
    ((attention["kind"] == "reply" || own_question) && super::ask::ask_line(last_said(session)?).is_none()).then(|| last_reply(session)).flatten()
}

/// What a waiting ticket's last reply asks, while it waits with a new reply or a question asked in words (the page's
/// `ASKED_IN_WORDS`). An open form says its first question, a Send card to whom it goes and how it starts. Work to check says what to try,
/// else the start of its last reply, and a blocked or failed ticket why, as their cards do. Reads no file: all of it is in memory.
pub fn ask_of(t: &Tk, attention: &Value, session: Option<&Value>) -> Option<String> {
    let s = |k: &str| attention.get(k).and_then(Value::as_str);
    if s("kind") == Some("review") {
        let Some(text) = t.get("tryIt").and_then(|x| x.get("text")).and_then(Value::as_str) else {
            // Nothing named to try: the start of the last reply, as the board's card shows it. "Stopped" says enough.
            return if s("label") == Some("Ready for review") { last_reply(session) } else { None };
        };
        let text = short(text);
        return Some(if text.is_empty() { TRY_MISSING.into() } else { format!("Try this: {text}") });
    }
    // Other labels ("Plan stuck", "Missed follow-up", a task's "... is blocked") are the reason themselves. `error`: the
    // board stopped it itself, so the last reply is an older one.
    if s("kind") == Some("blocked") && s("label") == Some("Blocked") {
        return match t.s("error").map(js_trim).filter(|e| !e.is_empty()) {
            Some(e) => Some(short(e)),
            None => last_reply(session),
        };
    }
    // Its own failed run (the page's `runFailed`): a failed task's label is the reason, a recovery or a corrupt file has
    // a banner of its own.
    if s("kind") == Some("failed") {
        let error = t.s("error").filter(|e| !e.starts_with("corrupt") && recovery_for(Some(e)).is_null())?;
        let own = s("label") == Some("Run failed") && attention.get("step").is_none_or(Value::is_null);
        return Some(crate::provider::claude::hints::failed_line(error)).filter(|x| own && !x.is_empty());
    }
    if s("kind") == Some("questions") && attention.get("step").is_none_or(Value::is_null) {
        if s("label").is_some_and(|l| form_waiting(t, session).as_deref() == Some(l)) {
            let question = session?.get("openForm")?.get(0)?.get("question")?.as_str()?;
            return Some(short(question)).filter(|x| !x.is_empty());
        }
        if s("label").is_some_and(|l| [false, true].iter().any(|r| send_cards::waiting_label(&t.json, *r).as_deref() == Some(l))) {
            return send_cards::first_line(&t.json).map(|x| short(&x));
        }
    }
    if !(s("kind") == Some("reply") || asked_in_words(attention)) {
        return None;
    }
    // Asked before a task's result or its own check woke it, when the newest reply asks nothing: that question's words,
    // or the end of the reply it was in.
    let kept = || t.s(crate::families::plan::ASKED_IN_WORDS).and_then(|k| super::ask::asked(k).or_else(|| Some(short(&super::ask::plain_line(k))).filter(|x| !x.is_empty())));
    let said = last_said(session)?;
    super::ask::ask_line(said).or_else(kept).or_else(|| super::ask::asked(said))
}

/// The read routes over the index, with live state from `live`.
pub struct Reads {
    pub index: Arc<Index>,
    pub viewer: Viewer,
    pub live: Arc<dyn Live>,
    results: RunResults,
}

impl Reads {
    pub fn new(index: Arc<Index>, live: Arc<dyn Live>) -> Reads {
        Reads { viewer: Viewer::new(index.clone()), index, live, results: RunResults::default() }
    }

    pub(super) fn data(&self) -> DataDir {
        DataDir::new(self.index.root().to_path_buf())
    }

    fn comments(&self) -> &Comments {
        &self.viewer.comments
    }

    /// The answer to `GET <path>?<query>` when it is one of these routes; None: it goes on (to Bun).
    pub fn answer(&self, path: &str, query: &str) -> Option<Answer> {
        if !path.starts_with("/api/") {
            return None;
        }
        let parts = path_parts(path)?;
        match parts.first().map(String::as_str) {
            Some("inbox") => Some(self.inbox()),
            Some("activity") if parts.len() == 1 => Some(self.activity()),
            Some("tickets") if parts.len() == 1 => Some(self.tickets(query)),
            Some("profiles") => self.profiles(&parts, query),
            _ => None,
        }
    }

    fn profiles(&self, parts: &[String], query: &str) -> Option<Answer> {
        if parts.len() == 1 {
            return Some(self.profile_list(param(query, "teammates").as_deref() == Some("1")));
        }
        let slug = parts[1].as_str();
        if parts.len() > 2 && parts[2] != "tickets" {
            return None;
        }
        if parts.len() > 4 {
            return None;
        }
        let Some(profile) = self.data().profile(slug) else { return Some(error(404, format!("board {slug} not found"))) };
        if parts.len() == 2 && param(query, "teamDefaults").as_deref() == Some("1") {
            let dir = self.data();
            let global = crate::team::who::read_global(&dir.root);
            return Some((200, serde_json::json!({
                "shared": dir.team_defaults().0, "board": profile.record.0,
                "small": global.as_ref().and_then(|g| g.get("jobs")).and_then(|j| j.get("small")),
            })));
        }
        let p = profile.record.0;
        match parts.len() {
            2 => Some((200, Value::Object(p))),
            3 => Some(self.ticket_list(slug, &p, query)),
            _ => {
                let id = parts[3].as_str();
                let list = self.index.list(slug);
                let Some(t) = self.index.ticket(slug, id) else { return Some(error(404, format!("ticket {id} not found"))) };
                let list = if list.get(id).is_some_and(|x| !Arc::ptr_eq(x, &t)) { self.index.list(slug) } else { list };
                Some((200, Value::Object(self.viewer.view(slug, &p, &list, &self.index.people(slug), &t, &*self.live))))
            }
        }
    }

    /// `teammates`: with the teammates' own boards, which no list the user picks from has.
    fn profile_list(&self, teammates: bool) -> Answer {
        let data = self.data();
        let mut profiles = if teammates { data.list_profiles() } else { data.user_boards() }.unwrap_or_default();
        // The user's come first.
        profiles.sort_by_key(|p| p.of_teammate().is_some());
        let out = profiles
            .into_iter()
            .map(|p| {
                let slug = p.slug().unwrap_or("").to_string();
                let mut m = p.record.0;
                let exists = m.get("path").and_then(Value::as_str).is_some_and(|x| std::path::Path::new(x).exists());
                m.insert("pathExists".into(), exists.into());
                m.insert("running".into(), self.live.board_running(&slug).into());
                Value::Object(m)
            })
            .collect();
        (200, Value::Array(out))
    }

    /// One row of a list answer: the view, with `feature: true` for an open feature's top ticket.
    fn row(&self, slug: &str, p: &Map<String, Value>, list: &BoardList, people: &super::desk::People, t: &Tk) -> Value {
        let mut v = self.viewer.view(slug, p, list, people, t, &*self.live);
        if list.features().contains(&t.id) {
            v.insert("feature".into(), true.into());
        }
        // A card shows who sits there and who visits; their words, files and history come with the open ticket.
        super::desk::trim_turns(&mut v);
        if let Some(Value::Object(d)) = v.get_mut("desk") {
            d.shift_remove("been");
        }
        Value::Object(v)
    }

    fn rows(&self, slug: &str, p: &Map<String, Value>, list: &BoardList, idx: &[usize]) -> Value {
        let people = self.index.people(slug);
        Value::Array(idx.iter().map(|&i| self.row(slug, p, list, &people, list.at(i))).collect())
    }

    /// `GET /api/profiles/:p/tickets`.
    pub fn ticket_list(&self, slug: &str, p: &Map<String, Value>, query: &str) -> Answer {
        let list = self.index.list(slug);
        let scope = param(query, "scope").filter(|s| !s.is_empty());
        let Some(scope) = scope else {
            let all: Vec<usize> = (0..list.tickets.len()).collect();
            return (200, self.rows(slug, p, &list, &all));
        };
        let num = |k: &str| js_number(param(query, k).as_deref());
        match scope.as_str() {
            "routine" => {
                let rows = list.routine(param(query, "kind").unwrap_or_default(), param(query, "id").unwrap_or_default());
                let offset = num("offset") as usize;
                let tickets: Vec<_> = rows.iter().skip(offset).take(20).map(|&i| {
                    let t = list.at(i);
                    let running = self.live.running(slug, &t.id);
                    // While it works again, the last result is an old one.
                    let result = if running { None } else { self.results.of(&self.index.ticket_dir(slug, &t.id)) };
                    json!({
                        "id": t.id, "title": t.title, "status": t.status, "createdAt": t.created_at,
                        "outcome": t.get("outcome"), "running": running, "result": result,
                    })
                }).collect();
                (200, json!({"total": rows.len(), "tickets": tickets}))
            }
            "count" => {
                let (total, open, done_total) = count_scope(&list);
                (200, json!({ "total": total, "open": open, "doneTotal": done_total }))
            }
            "list" => {
                let status = param(query, "status");
                if let Some(s) = status.as_deref().filter(|s| !s.is_empty()) {
                    if !STATUSES.contains(&s) {
                        return error(400, format!("status must be one of {}", STATUSES.join(", ")));
                    }
                }
                let tags = list_param(query, "tags");
                let q = param(query, "q");
                let after = param(query, "after");
                let page = list_scope(&list, &ListQuery {
                    status: status.as_deref(),
                    tool: param(query, "tool").as_deref() == Some("1"),
                    q: q.as_deref(),
                    tags: &tags,
                    limit: num("limit"),
                    after: after.as_deref(),
                });
                let mut m = Map::new();
                m.insert("tickets".into(), self.rows(slug, p, &list, &page.tickets));
                m.insert("total".into(), page.total.into());
                m.insert("matched".into(), page.matched.into());
                m.insert("doneLeft".into(), page.done_left.into());
                m.insert("next".into(), page.next.map(Value::String).unwrap_or(Value::Null));
                (200, Value::Object(m))
            }
            "board" | "done" | "search" | "ids" => {
                let after = param(query, "after");
                let mut matched = None;
                let picked = match scope.as_str() {
                    "board" => board_scope(&list, num("done"), &list_param(query, "ids"), after.as_deref().filter(|a| !a.is_empty())),
                    "done" => {
                        let limit = num("limit");
                        done_page(&list, num("offset"), if limit == 0.0 { DONE_PAGE as f64 } else { limit }, after.as_deref().filter(|a| !a.is_empty()))
                    }
                    "search" => {
                        let (q, tags) = (param(query, "q").unwrap_or_default(), list_param(query, "tags"));
                        let (picked, all) = if js_trim(&q).is_empty() { done_tagged(&list, &tags, num("skip")) } else { done_search(&list, &q, &tags, num("skip")) };
                        matched = Some(all);
                        picked
                    }
                    _ => ids_scope(&list, &list_param(query, "ids")),
                };
                let mut m = Map::new();
                m.insert("tickets".into(), self.rows(slug, p, &list, &picked.tickets));
                m.insert("doneTotal".into(), picked.done_total.into());
                m.insert("tags".into(), list.scope().tags.iter().map(|(name, count)| json!({ "name": name, "count": count })).collect());
                if let Some(n) = matched {
                    m.insert("matched".into(), n.into());
                }
                if let Some(h) = picked.done_head {
                    m.insert("doneHead".into(), h.map(Value::String).unwrap_or(Value::Null));
                }
                (200, Value::Object(m))
            }
            _ => error(400, "scope must be board, done, search, ids, list or count"),
        }
    }

    /// `GET /api/inbox`: every board's tickets that need the user, oldest first; those a colleague waits on before all.
    pub fn inbox(&self) -> Answer {
        let mut out: Vec<(String, Value)> = Vec::new();
        for profile in self.data().list_profiles().unwrap_or_default() {
            let Some(slug) = profile.slug().map(str::to_string) else { continue };
            let name = profile.name();
            let list = self.index.list(&slug);
            for &i in list.inboxable() {
                let t = list.at(i);
                let session = match t.s("sessionId") {
                    Some(s) if !s.is_empty() => self.live.session(s),
                    _ => None,
                };
                let (attention, snoozed) = attention_of(self.index.root(), &slug, &list, t, &*self.live, session.as_ref());
                let base = |a: Value| {
                    let ask = ask_of(t, &a, session.as_ref());
                    let mut m = Map::new();
                    m.insert("profile".into(), slug.clone().into());
                    m.insert("profileName".into(), name.clone());
                    m.insert("id".into(), t.id.clone().into());
                    m.insert("title".into(), t.json.get("title").cloned().unwrap_or(Value::Null));
                    m.insert("attention".into(), a);
                    if let Some(ask) = ask {
                        m.insert("ask".into(), ask.into());
                    }
                    m
                };
                if !attention.is_null() {
                    let since = attention.get("since").and_then(Value::as_str).unwrap_or("").to_string();
                    out.push((since, Value::Object(base(attention))));
                } else if !snoozed.is_null() {
                    let a = snoozed.get("attention").cloned().unwrap_or(Value::Null);
                    let since = a.get("since").and_then(Value::as_str).unwrap_or("").to_string();
                    let mut m = base(a);
                    m.insert("snoozedUntil".into(), snoozed.get("until").cloned().unwrap_or(Value::Null));
                    out.push((since, Value::Object(m)));
                }
            }
        }
        let later = |v: &Value| v.pointer("/attention/kind").and_then(Value::as_str) != Some("share");
        out.sort_by(|a, b| later(&a.1).cmp(&later(&b.1)).then_with(|| a.0.cmp(&b.0)));
        (200, Value::Array(out.into_iter().map(|x| x.1).collect()))
    }

    /// `GET /api/activity`: what the Mac menu bar shows. Every board's tickets that need the user (the Inbox's rows,
    /// snoozed ones left out), then the work going on now (`crate::activity`, in memory), one row per ticket: "stuck"
    /// when it has been quiet past its threshold or the board's watchdog marked it stalled (the Inbox's "stalled" rows
    /// are listed here, not as needing the user), else "working". Reads no ticket, chat or log file beyond what the
    /// Inbox already reads.
    pub fn activity(&self) -> Answer {
        use crate::activity::{self as act, Kind};
        let now = act::now_ms();
        let (stuck_ms, tool_ms) = act::thresholds();
        let iso = |ms: u64| chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms as i64).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let mut names: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        for p in self.data().list_profiles().unwrap_or_default() {
            if let Some(slug) = p.slug() {
                names.insert(slug.to_string(), p.name());
            }
        }
        let mut items: Vec<Value> = Vec::new();
        let mut needs: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
        // Stalled runs as the Inbox names them, for one the live list no longer has.
        let mut stalled_rows: Vec<Value> = Vec::new();
        if let (_, Value::Array(rows)) = self.inbox() {
            for r in rows {
                if r.get("snoozedUntil").is_some_and(|v| !v.is_null()) {
                    continue;
                }
                let (Some(slug), Some(id)) = (r.get("profile").and_then(Value::as_str), r.get("id").and_then(Value::as_str)) else { continue };
                let a = r.get("attention");
                if a.and_then(|a| a.get("kind")).and_then(Value::as_str) == Some("stalled") {
                    stalled_rows.push(json!({
                        "state": "stuck",
                        "kind": "run",
                        "profile": slug,
                        "profileName": r.get("profileName").cloned().unwrap_or(Value::Null),
                        "id": id,
                        "title": r.get("title").cloned().unwrap_or(Value::Null),
                        "reason": Value::Null,
                        "since": Value::Null,
                        "startedAt": Value::Null,
                        "lastOutputAt": Value::Null,
                    }));
                    continue;
                }
                needs.insert((slug.to_string(), id.to_string()));
                items.push(json!({
                    "state": "needs_you",
                    "kind": "ticket",
                    "profile": slug,
                    "profileName": r.get("profileName").cloned().unwrap_or(Value::Null),
                    "id": id,
                    "title": r.get("title").cloned().unwrap_or(Value::Null),
                    "reason": a.and_then(|a| a.get("label")).cloned().unwrap_or(Value::Null),
                    "since": a.and_then(|a| a.get("since")).cloned().unwrap_or(Value::Null),
                    "startedAt": Value::Null,
                    "lastOutputAt": Value::Null,
                }));
            }
        }
        // One row per ticket (a run and its huddle helpers together); a job with no ticket gets its own row.
        struct Row {
            kind: Kind,
            slug: String,
            ticket: Option<String>,
            who: Option<String>,
            label: Option<String>,
            started: u64,
            last: u64,
            stuck: bool,
        }
        let mut rows: Vec<Row> = Vec::new();
        for w in act::now().into_iter().filter(|w| w.kind.on_menu_bar()) {
            if let Some(t) = &w.ticket
                && needs.contains(&(w.slug.clone(), t.clone()))
            {
                continue;
            }
            let stuck = w.stuck_after().is_some_and(|after| now.saturating_sub(w.last_ms()) >= after);
            let same = rows.iter_mut().find(|r| r.ticket.is_some() && r.ticket == w.ticket && r.slug == w.slug);
            match same {
                Some(r) => {
                    // The ticket's own run names the row; a stuck helper makes the whole row stuck.
                    if matches!(w.kind, Kind::Run | Kind::Chat) && !matches!(r.kind, Kind::Run | Kind::Chat) {
                        r.kind = w.kind;
                        r.who = w.who.clone();
                    }
                    r.started = r.started.min(w.started_ms);
                    if stuck && !r.stuck {
                        r.stuck = true;
                        r.last = w.last_ms();
                    } else if !r.stuck {
                        r.last = r.last.max(w.last_ms());
                    }
                }
                None => rows.push(Row { kind: w.kind, who: w.who.clone(), slug: w.slug.clone(), ticket: w.ticket.clone(), label: w.label.clone(), started: w.started_ms, last: w.last_ms(), stuck }),
            }
        }
        for r in rows {
            let t = r.ticket.as_deref().and_then(|id| self.index.ticket(&r.slug, id));
            let stalled = t.as_ref().is_some_and(|t| t.is("stalled"));
            let title = match (&r.kind, &t, &r.label) {
                (Kind::Job, _, Some(l)) => Value::String(l.clone()),
                (_, Some(t), _) => Value::String(t.title.clone()),
                (_, None, Some(l)) => Value::String(l.clone()),
                _ => Value::Null,
            };
            items.push(json!({
                "state": if r.stuck || stalled { "stuck" } else { "working" },
                "kind": r.kind.as_str(),
                "who": r.who,
                "profile": r.slug,
                "profileName": names.get(&r.slug).cloned().unwrap_or_else(|| Value::String(r.slug.clone())),
                "id": r.ticket,
                "title": title,
                "reason": Value::Null,
                "since": Value::Null,
                "startedAt": iso(r.started),
                "lastOutputAt": iso(r.last),
            }));
        }
        for r in stalled_rows {
            if !items.iter().any(|i| i.get("profile") == r.get("profile") && i.get("id") == r.get("id")) {
                items.push(r);
            }
        }
        let mut people = std::collections::HashMap::new();
        for item in &mut items {
            let slug = item["profile"].as_str().unwrap_or("");
            let t = item["id"].as_str().and_then(|id| self.index.peek(slug)?.get(id).cloned());
            let bot = item["who"].as_str().or_else(|| t.as_ref()?.s("teammate"));
            let ai = t.as_ref().filter(|_| item["kind"] != "huddle").and_then(|t| t.s("provider"));
            item["who"] = if item["kind"] == "job" || (bot.is_none() && ai.is_none()) {
                Value::Null
            } else {
                let team = people.entry(slug.to_string()).or_insert_with(|| self.index.people(slug));
                activity_who(team, bot, ai)
            };
        }
        let count = |s: &str| items.iter().filter(|i| i.get("state").and_then(Value::as_str) == Some(s)).count();
        let counts = json!({ "needsYou": count("needs_you"), "stuck": count("stuck"), "working": count("working") });
        (200, json!({ "now": iso(now), "stuckAfterMs": stuck_ms, "commandStuckAfterMs": tool_ms, "counts": counts, "items": items }))
    }

    fn cmd_row(&self, slug: &str, name: &Value, t: &Tk) -> CmdRow {
        let summary = self.comments().last_ai(&self.index.ticket_dir(slug, &t.id));
        CmdRow::new(slug, name, t, self.live.running(slug, &t.id), summary)
    }

    /// The page's `restsAtLimit` (`columns.ts`): stopped by its own usage limit, and it goes on by itself. A main ticket whose
    /// tasks rest doesn't count: its card stays where it is. The session is read only for a ticket at a limit.
    fn rests_by_itself(&self, slug: &str, list: &BoardList, t: &Tk) -> bool {
        if !super::desk::waits_for_limit(t) {
            return false;
        }
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.live.session(s));
        let (attention, _) = attention_of(self.index.root(), slug, list, t, &*self.live, session.as_ref());
        super::desk::rests_json(list, t, &attention, &|id| self.live.running(slug, id))["auto"] == true
    }

    /// `GET /api/tickets?scope=find`: tickets of every board together, newest first, a page at a time, from the index in
    /// memory. `q`: every word must be in the title, description or id (any order and case); finished tickets count too
    /// then. `after`: `next` of the page before (`<id>/<board>`: two boards can have the same id). `doneSince` (ISO): only
    /// what was finished since then, latest finished first; `next` then starts with that time, for two of one moment.
    fn find(&self, query: &str, boards: &[(String, Value)]) -> Answer {
        let status = param(query, "status").filter(|s| !s.is_empty());
        if let Some(s) = status.as_deref().filter(|s| !STATUSES.contains(s)) {
            return error(400, format!("status must be one of {} (not {s})", STATUSES.join(", ")));
        }
        let since = match param(query, "doneSince").filter(|s| !s.is_empty()).map(|s| parse_date(&s).ok_or(s)) {
            Some(Err(s)) => return error(400, format!("doneSince must be a time like 2026-12-26T08:00:00.000Z (not {s})")),
            Some(Ok(_)) if status.as_deref().is_some_and(|s| s != "done") => return error(400, "doneSince lists finished tickets: leave out status, or use done"),
            x => x.and_then(Result::ok),
        };
        let words: Vec<String> = param(query, "q").unwrap_or_default().to_lowercase().split_whitespace().map(str::to_string).collect();
        let tool = param(query, "tool").as_deref() == Some("1");
        let after = param(query, "after").unwrap_or_default();
        // The place in the list: when it was finished (0 without `doneSince`), id, board.
        let after = match (since, &after.splitn(3, '/').collect::<Vec<_>>()[..]) {
            (Some(_), [at, id, board]) if parse_date(at).is_some() => Some((parse_date(at).unwrap_or(0.0) as i64, id.to_string(), board.to_string())),
            (Some(_), _) if !after.is_empty() => return error(400, "after must be the next of the page before, with the same doneSince"),
            (None, _) => after.split_once('/').map(|(id, board)| (0, id.to_string(), board.to_string())),
            _ => None,
        };
        let limit = param(query, "limit").and_then(|l| l.parse::<usize>().ok()).filter(|l| *l > 0).unwrap_or(FIND_PAGE).min(FIND_MAX);
        let lists: Vec<_> = boards.iter().map(|(slug, name)| (slug, name, self.index.list(slug))).collect();
        let mut found: Vec<(&Tk, usize)> = Vec::new();
        for (b, (_, _, list)) in lists.iter().enumerate() {
            for &i in list.newest() {
                let t = list.at(i);
                let column = match since {
                    Some(from) => t.status == "done" && finished(t).is_some_and(|at| at >= from),
                    None => status.as_deref().map_or(!words.is_empty() || t.status != "done", |s| t.status == s),
                };
                if !column || (t.tool && !tool) {
                    continue;
                }
                if !words.is_empty() {
                    let text = format!("{}\n{}\n{}", t.id, t.title, t.body).to_lowercase();
                    if !words.iter().all(|w| text.contains(w.as_str())) {
                        continue;
                    }
                }
                found.push((t, b));
            }
        }
        let place = |x: &(&Tk, usize)| (since.and_then(|_| finished(x.0)).unwrap_or(0.0) as i64, x.0.id.clone(), lists[x.1].0.clone());
        found.sort_by_cached_key(|x| std::cmp::Reverse(place(x)));
        let total = found.len();
        let from = after.map_or(0, |a| found.partition_point(|x| place(x) >= a));
        let page = &found[from..total.min(from + limit)];
        let next = (from + page.len() < total).then(|| page.last().map(place)).flatten().map(|(at, id, board)| match since {
            Some(_) => format!("{}/{id}/{board}", iso(at as f64)),
            None => format!("{id}/{board}"),
        });
        // Who sits there is an id: its handle is what a reader (and a mention) needs.
        let bots = crate::team::bots::Store::new(self.index.root()).list(None).map(|r| r.bots).unwrap_or_default();
        let mut seats: std::collections::HashMap<usize, (Map<String, Value>, super::desk::People)> = Default::default();
        let rows: Vec<Value> = page
            .iter()
            .map(|(t, b)| {
                let (slug, name, list) = &lists[*b];
                let (profile, people) = seats.entry(*b).or_insert_with(|| (self.data().profile(slug).map(|p| p.record.0).unwrap_or_default(), self.index.people(slug)));
                let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.live.session(s));
                let (attention, _) = attention_of(self.index.root(), slug, list, t, &*self.live, session.as_ref());
                // Work to check asks nothing: its state says enough.
                let ask = (attention["kind"] != "review").then(|| ask_of(t, &attention, session.as_ref())).flatten();
                let said = last_words(&attention, session.as_ref());
                let since = ask.as_ref().or(said.as_ref()).map(|_| attention["since"].clone());
                let who = people.sits(list, t, profile);
                let handle = bots.iter().find(|b| b.id == who).map(|b| b.profile.name.as_str()).or_else(|| people.handle_of(&who)).unwrap_or(who.as_str());
                json!({
                    "board": slug, "boardName": name, "id": t.id, "title": t.title, "status": t.status, "doneAt": t.get("doneAt").filter(|_| t.status == "done"),
                    "running": self.live.running(slug, &t.id), "needs": attention["label"], "ask": ask, "said": said, "since": since, "who": who, "handle": handle,
                    "parentId": t.parent_id, "rests": super::desk::rests_json(list, t, &attention, &|id| self.live.running(slug, id)),
                })
            })
            .collect();
        (200, json!({ "tickets": rows, "total": total, "next": next }))
    }

    /// `GET /api/tickets`: the command bar's rows (scope=open, scope=done&q=…) or a light row per ticket.
    pub fn tickets(&self, query: &str) -> Answer {
        let profiles = self.data().list_profiles().unwrap_or_default();
        let boards: Vec<(String, Value)> = profiles.iter().filter_map(|p| p.slug().map(|s| (s.to_string(), p.name()))).collect();
        match param(query, "scope").filter(|s| !s.is_empty()).as_deref() {
            Some("open") => {
                let mut out = Vec::new();
                for (slug, name) in &boards {
                    let list = self.index.list(slug);
                    let running = |id: &str| self.live.running(slug, id);
                    for &i in list.open() {
                        let t = list.at(i);
                        let mut row = with_place(self.cmd_row(slug, name, t), t, &list, &running);
                        row.rests_at_limit = self.rests_by_itself(slug, &list, t);
                        out.push(with_main(row, t, &list).to_json());
                    }
                }
                (200, Value::Array(out))
            }
            Some("done") => {
                let q = param(query, "q").unwrap_or_default();
                let current = param(query, "board");
                let query_text = js_trim(&q).to_string();
                if query_text.is_empty() {
                    return (200, json!([]));
                }
                let lim = js_number(param(query, "limit").as_deref()).floor();
                let lim = if lim.is_nan() || lim == 0.0 { CMD_SEARCH_LIMIT as f64 } else { lim };
                let n = lim.clamp(1.0, 50.0) as usize;
                let mut search = DoneSearch { query: super::cmdbar::Query::new(&query_text), current: current.as_deref(), n, best: Vec::new() };
                for (slug, name) in &boards {
                    let list = self.index.list(slug);
                    let mut chunk: Vec<(CmdRow, &Tk)> = Vec::new();
                    for t in list.tickets.iter().filter(|t| t.status == "done") {
                        chunk.push((self.cmd_row(slug, name, t), t));
                        if chunk.len() >= DoneSearch::chunk_size() {
                            search.flush(std::mem::take(&mut chunk), &list);
                        }
                    }
                    search.flush(chunk, &list);
                }
                (200, Value::Array(search.best.iter().map(CmdRow::to_json).collect()))
            }
            Some("since") => self.since(query),
            Some("find") => self.find(query, &boards),
            Some(_) => error(400, "scope must be open, done, find or since"),
            None => {
                let mut out = Vec::new();
                for (slug, name) in &boards {
                    let list = self.index.list(slug);
                    for t in &list.tickets {
                        let mut row = self.cmd_row(slug, name, t);
                        if t.tool {
                            let main = main_of(&list, t).or_else(|| feature_root(&list, &t.id));
                            row.main_ticket = Some(main.filter(|&m| list.at(m).id != t.id).map(|m| (list.at(m).id.clone(), list.at(m).title.clone())));
                        }
                        out.push(row.to_json());
                    }
                }
                (200, Value::Array(out))
            }
        }
    }
}

/// When it was finished, as a number. None without a time.
fn finished(t: &Tk) -> Option<f64> {
    t.s("doneAt").and_then(parse_date)
}

/// Tickets a page of `scope=find` holds, and at most.
const FIND_PAGE: usize = 50;
const FIND_MAX: usize = 200;

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::index::family::tests::tk;

    #[test]
    fn what_stands_above_a_form_and_what_a_finished_ticket_keeps() {
        let t = |v: Value| Tk::from_json(v.as_object().unwrap().clone(), false);
        let said = |status: &str, text: &str| said_above(&t(json!({ "id": "a", "status": status })), Some(&json!({ "lastMessage": { "role": "assistant", "text": text } })));
        assert_eq!(said("review", "It works. More.\n\n**Please restart the Mac**"), Some(json!({ "text": "It works.", "ask": "Please restart the Mac" })));
        assert_eq!(said("review", "**Please restart the Mac.** Then look."), Some(json!({ "text": "Please restart the Mac.", "ask": null })));
        assert_eq!(said("review", "It works. **Which colour do you want?**"), Some(json!({ "text": "It works.", "ask": null })));
        for (status, text) in [("planning", "It works."), ("review", "Asked 1 question"), ("review", "Asked 12 questions"), ("review", "CKANBAN_RESULT: {\"status\":\"questions\"}")] {
            assert_eq!(said(status, text), None, "{status} {text}");
        }
        let words = json!({ "lastMessage": { "role": "assistant", "text": "All **baked**." } });
        assert_eq!(result_of(&t(json!({ "id": "a", "tryIt": { "text": "Open it" } })), Some(&words)).as_deref(), Some("Try this: Open it"));
        assert_eq!(result_of(&t(json!({ "id": "a", "tryIt": { "text": "" } })), Some(&words)).as_deref(), Some("All baked."));
        assert_eq!(result_of(&t(json!({ "id": "a" })), None), None);
    }

    #[test]
    fn what_a_ready_plan_says_beside_its_request() {
        let said = |text: &str| said_of_plan(Some(&json!({ "lastMessage": { "role": "assistant", "text": text } }))).map(|x| x["text"].as_str().unwrap().to_string());
        let of = |text: &str| said(text).unwrap();
        assert_eq!(of("The plan is ready. **Press Start work to begin.** It can't take bookings yet."), "The plan is ready. It can't take bookings yet.");
        // The dot after the bold goes with it, and a paragraph of its own needs none.
        assert_eq!(of("## Plan\n\nThree pages.\n\n**Press Start work to begin**. No payments yet."), "Plan Three pages. No payments yet.");
        assert_eq!(of("Three pages.\n\n**Press Start work to begin**\n\n- No payments yet\nCKANBAN_RESULT: {}"), "Three pages. No payments yet");
        // Bold inside a sentence: that one stays whole.
        assert_eq!(of("Three pages. **Press Start work now** once the baker sent the prices."), "Three pages. Press Start work now once the baker sent the prices.");
        // A request too long for its line goes whole.
        assert_eq!(of(&format!("Three pages. **Press {}.** No payments.", "字".repeat(300))), "Three pages. No payments.");
        assert_eq!(of(&format!("{} **Press Start work to begin.**", "字".repeat(300))).chars().count(), 200);
        // Cut at the end of a word, without the comma or colon that stood there.
        let long = format!("{} it prepares an email with every order of the day. **Press Start work to begin.**", "a".repeat(180));
        assert_eq!(of(&long), format!("{} it prepares an…", "a".repeat(180)));
        for mark in [",", ":"] {
            let text = format!("{} it lists{mark} strawberries and more. **Press Start work to begin.**", "a".repeat(185));
            assert_eq!(of(&text), format!("{} it lists…", "a".repeat(185)), "{mark}");
        }
        // A word that ends right at the limit stays, and a gap further back than 30 characters (a long address) doesn't count.
        assert_eq!(of(&format!("{} end more words. **Press Start work to begin.**", "a".repeat(195))), format!("{} end…", "a".repeat(195)));
        assert_eq!(of(&format!("See {}. **Press Start work to begin.**", "x".repeat(300))), format!("See {}…", "x".repeat(195)));
        for none in ["**Press Start work to begin.**", "The plan is in the ticket.", "Asked 1 question"] {
            assert_eq!(said(none), None, "{none}");
        }
        assert_eq!(said_of_plan(Some(&json!({ "lastMessage": { "role": "user", "text": "Fine. **Press it now please.**" } }))), None);
    }

    #[test]
    fn only_a_reply_or_a_question_in_words_shows_its_ask() {
        let said = json!({ "lastMessage": { "role": "assistant", "text": "**Shall I send it now?**" } });
        let t = tk(json!({ "id": "a", "status": "review" }));
        let ask = |kind: &str, label: &str, s: &Value| ask_of(&t, &json!({ "kind": kind, "label": label }), Some(s));
        assert_eq!(ask("reply", "New reply", &said).as_deref(), Some("Shall I send it now?"));
        assert_eq!(ask("questions", "Needs your answer", &said).as_deref(), Some("Shall I send it now?"));
        // A form or a Send card that isn't there (closed, sent) leaves the row as it was: never the reply in its place.
        for (kind, label) in [("questions", "Answer 1 question"), ("questions", "Send to Mei Ling?"), ("questions", "Add keys"), ("questions", "Connect a service"), ("blocked", "Plan stuck"), ("blocked", "Missed follow-up"), ("failed", "Run failed"), ("review", "Stopped")] {
            assert_eq!(ask(kind, label, &said), None, "{label}");
        }
        assert_eq!(ask("reply", "New reply", &json!({ "lastMessage": { "role": "user", "text": "**Shall I send it now?**" } })), None);
    }

    #[test]
    fn an_open_form_says_its_first_question() {
        let t = tk(json!({ "id": "a", "status": "review", "outcome": "needs_input" }));
        let said = json!({ "role": "assistant", "text": "**Two things.**" });
        let form = |qs: &[&str]| json!({ "openQuestions": qs.len(), "openFormId": "f1", "lastMessage": said, "openForm": qs.iter().map(|q| json!({ "question": q })).collect::<Vec<_>>() });
        let of = |t: &Tk, n: usize, s: &Value| ask_of(t, &json!({ "kind": "questions", "label": format!("Answer {n} question{}", if n == 1 { "" } else { "s" }) }), Some(s));
        assert_eq!(of(&t, 1, &form(&["Which logo goes\n on the  bags?"])).as_deref(), Some("Which logo goes on the bags?"));
        assert_eq!(of(&t, 2, &form(&["Which day?", "Which cake?"])).as_deref(), Some("Which day?"));
        assert_eq!(of(&t, 1, &form(&[&"字".repeat(300)])).unwrap().chars().count(), 200);
        assert_eq!(of(&t, 1, &form(&[" "])), None);
        // Closed without an answer: not its question any more.
        let closed = tk(json!({ "id": "a", "status": "review", "sessionId": "s1", "closedForms": { "f1": { "sessionId": "s1", "at": "2026-01-01T00:00:00Z" } } }));
        assert_eq!(of(&closed, 1, &form(&["Which logo?"])), None);
        // A main ticket that waits because of a task: that task's question is in another chat.
        let step = json!({ "kind": "questions", "label": "Cart asks a question", "step": "questions", "stepId": "t_2" });
        assert_eq!(ask_of(&t, &step, Some(&form(&["Which logo?"]))), None);
    }

    #[test]
    fn a_long_question_ends_in_a_mark_and_one_that_fits_stays_whole() {
        let t = tk(json!({ "id": "a", "status": "review", "outcome": "needs_input" }));
        let of = |n: usize| ask_of(&t, &json!({ "kind": "questions", "label": "Answer 1 question" }), Some(&json!({ "openQuestions": 1, "openFormId": "f1", "openForm": [{ "question": "字".repeat(n) }] }))).unwrap();
        assert_eq!(of(200), "字".repeat(200));
        assert_eq!(of(201), format!("{}…", "字".repeat(199)));
    }

    #[test]
    fn a_waiting_send_card_says_to_whom_and_how_it_starts() {
        let card = |state: &str, to: &str, text: &str| json!({ "state": state, "to": to, "where": "WhatsApp", "text": text });
        let of = |cards: Value, label: &str| ask_of(&tk(json!({ "id": "a", "status": "review", "sendCards": cards })), &json!({ "kind": "questions", "label": label }), None);
        let hi = "Hi Mei Ling,\n\nthe 12th works.";
        assert_eq!(of(json!([card("sent", "Tan", "Old"), card("waiting", "Mei Ling", hi)]), "Send to Mei Ling?").as_deref(), Some("To Mei Ling on WhatsApp: Hi Mei Ling, the 12th works."));
        // Several: the first that waits, as on the board's card (`messageLine` in needMe.ts).
        assert_eq!(of(json!([card("failed", "Tan", "Old"), card("waiting", "Mei Ling", hi), card("waiting", "Ah Seng", "Hi")]), "Send 2 messages?").as_deref(), Some("To Mei Ling on WhatsApp: Hi Mei Ling, the 12th works."));
        assert_eq!(of(json!([card("failed", "Tan", "Hi Tan")]), "A message was not sent").as_deref(), Some("To Tan on WhatsApp: Hi Tan"));
        let mut unsure = card("approved", "Tan", "Hi Tan");
        unsure["unsure"] = true.into();
        assert_eq!(of(json!([unsure]), "Check if a message went out").as_deref(), Some("To Tan on WhatsApp: Hi Tan"));
        assert_eq!(of(json!([card("waiting", "Mei Ling", &"字".repeat(300))]), "Send to Mei Ling?").unwrap().chars().count(), 200);
        // A task's label over a main ticket whose own card waits, and a form while a card is only on its way.
        let step = json!({ "kind": "questions", "label": "Cart asks a question", "step": "questions" });
        assert_eq!(ask_of(&tk(json!({ "id": "a", "status": "review", "sendCards": [card("waiting", "Mei Ling", hi)] })), &step, None), None);
    }

    #[test]
    fn a_finished_ticket_says_what_to_try_as_its_card_does() {
        let review = json!({ "kind": "review", "label": "Ready for review" });
        let said = json!({ "lastMessage": { "role": "assistant", "text": "**All of it is done.**" } });
        let ask = |try_it: Value, a: &Value| ask_of(&tk(json!({ "id": "a", "status": "review", "tryIt": try_it })), a, Some(&said));
        assert_eq!(ask(json!({ "at": "x", "text": " Click Save  twice " }), &review).as_deref(), Some("Try this: Click Save twice"));
        assert_eq!(ask(json!({ "at": "x", "text": "" }), &review).as_deref(), Some(TRY_MISSING));
        // A run that named nothing at all: the start of its reply, as the card shows it.
        assert_eq!(ask(Value::Null, &review).as_deref(), Some("All of it is done."));
        assert_eq!(ask(Value::Null, &json!({ "kind": "review", "label": "Stopped" })), None);
        assert_eq!(ask(json!({ "at": "x", "text": "Click" }), &json!({ "kind": "failed", "label": "Run failed" })), None);
        assert_eq!(ask(json!({ "at": "x", "text": "字".repeat(300) }), &review).unwrap().chars().count(), 210);
        // The page's card says the same words (`TRY_MISSING` in `cardState.ts`).
        let page = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../web/src/features/board/cardState.ts")).unwrap();
        assert!(page.contains(TRY_MISSING));
    }

    #[test]
    fn a_finished_ticket_without_a_try_this_says_its_last_reply() {
        let review = json!({ "kind": "review", "label": "Ready for review" });
        let t = tk(json!({ "id": "a", "status": "review" }));
        let ask = |role: &str, text: &str| ask_of(&t, &review, Some(&json!({ "lastMessage": { "role": role, "text": text } })));
        let result = "CKANBAN_RESULT: {\"status\":\"done\",\"summary\":\"x\"}";
        assert_eq!(ask("assistant", &format!("The **cart** keeps\nits cakes.\n\n- Two files\n\n{result}")).as_deref(), Some("The cart keeps its cakes. Two files"));
        assert_eq!(ask("assistant", &format!("All done.\n{result}")).as_deref(), Some("All done."));
        assert_eq!(ask("assistant", result), None);
        assert_eq!(ask("assistant", &"字".repeat(300)).unwrap().chars().count(), 200);
        // The user wrote last, or there is no chat: nothing to show.
        assert_eq!(ask("user", "Thanks, looks good."), None);
        assert_eq!(ask_of(&t, &review, None), None);
    }

    #[test]
    fn a_new_reply_without_a_question_has_last_words() {
        let reply = json!({ "kind": "reply", "label": "New reply" });
        let of = |role: &str, text: &str, a: &Value| last_words(a, Some(&json!({ "lastMessage": { "role": role, "text": text } })));
        assert_eq!(of("assistant", "The plan is in the ticket.\n\n- One line\nCKANBAN_RESULT: {}", &reply).as_deref(), Some("The plan is in the ticket. One line"));
        // Its question is the line then (`ask_of`), and nothing else has last words.
        assert_eq!(of("assistant", "Done. **Shall I send it now?**", &reply), None);
        assert_eq!(of("user", "Thanks", &reply), None);
        assert_eq!(of("assistant", "CKANBAN_RESULT: {}", &reply), None);
        assert_eq!(last_words(&reply, None), None);
        // A question asked in words is no different when none is found in it.
        for label in ["Needs your answer", "Answer Claude"] {
            let asks = json!({ "kind": "questions", "label": label });
            assert_eq!(of("assistant", "The plan is in the ticket.", &asks).as_deref(), Some("The plan is in the ticket."), "{label}");
            assert_eq!(of("assistant", "Done. **Shall I send it now?**", &asks), None);
            assert_eq!(of("user", "Thanks", &asks), None);
            // A task is the reason: its own words stand in the label.
            assert_eq!(of("assistant", "The plan is in the ticket.", &json!({ "kind": "questions", "label": label, "step": { "id": "k", "title": "Oven" } })), None);
        }
        // Forms, key boxes and cards keep their own words.
        for label in ["Answer 1 question", "Add keys", "Message to send"] {
            assert_eq!(of("assistant", "The plan is in the ticket.", &json!({ "kind": "questions", "label": label })), None, "{label}");
        }
        for kind in ["review", "blocked", "failed", "limit", "proposal"] {
            assert_eq!(of("assistant", "The plan is in the ticket.", &json!({ "kind": kind, "label": "Needs your answer" })), None, "{kind}");
        }
        assert_eq!(of("assistant", "The plan is in the ticket.", &Value::Null), None);
    }

    #[test]
    fn a_blocked_ticket_says_why() {
        let blocked = json!({ "kind": "blocked", "label": "Blocked" });
        let said = json!({ "lastMessage": { "role": "assistant", "text": "I can't open the **log** without\n\n- a login." } });
        let ask = |t: Value, s: Option<&Value>| ask_of(&tk(t), &blocked, s);
        let t = json!({ "id": "a", "status": "review", "outcome": "blocked", "tryIt": { "at": "x", "text": "Click" } });
        assert_eq!(ask(t.clone(), Some(&said)).as_deref(), Some("I can't open the log without a login."));
        assert_eq!(ask(t.clone(), None), None);
        assert_eq!(ask(t, Some(&json!({ "lastMessage": { "role": "user", "text": "Go on" } }))), None);
        // The board stopped it itself: its own words, not the reply from before.
        let own = json!({ "id": "a", "status": "review", "outcome": "blocked", "error": "The chat is open in a terminal." });
        assert_eq!(ask(own, Some(&said)).as_deref(), Some("The chat is open in a terminal."));
    }

    #[test]
    fn a_failed_ticket_says_why() {
        let own = json!({ "kind": "failed", "label": "Run failed" });
        let said = json!({ "lastMessage": { "role": "assistant", "text": "**Shall I send it now?**" } });
        let ask = |more: Value, a: &Value| {
            let mut t = json!({ "id": "a", "status": "review", "outcome": "failed" });
            t.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            ask_of(&tk(t), a, Some(&said))
        };
        assert_eq!(ask(json!({ "error": "boom: something failed\n  at x" }), &own).as_deref(), Some("boom: something failed"));
        assert_eq!(ask(json!({ "error": "API Error: 400 {\"type\":\"error\"}" }), &own).as_deref(), Some("The AI's service refused the request (error 400)."));
        // No reason, a banner of its own, or a main ticket whose task failed: as before.
        for e in ["", "No conversation found with session ID: 1", "corrupt ticket file: x"] {
            assert_eq!(ask(json!({ "error": e }), &own), None, "{e}");
        }
        assert_eq!(ask(json!({ "error": "boom" }), &json!({ "kind": "failed", "label": "Cart failed: x", "step": "t_2" })), None);
        assert_eq!(ask(json!({ "error": "boom", "outcome": "limit" }), &json!({ "kind": "limit", "label": "Limit hit" })), None);
    }

    #[test]
    fn query_and_numbers_like_js() {
        assert_eq!(param("scope=board&ids=a%2Cb,+c", "ids").as_deref(), Some("a,b, c"));
        assert_eq!(list_param("ids=a%2Cb,+c,,", "ids"), ["a", "b", "c"]);
        assert_eq!(js_number(Some(" 5 ")), 5.0);
        assert_eq!(js_number(Some("abc")), 0.0);
        assert_eq!(js_number(Some("0x10")), 16.0);
        assert_eq!(js_number(Some("inf")), 0.0);
        assert_eq!(js_number(None), 0.0);
        assert_eq!(path_parts("/api/profiles//b%20x/tickets").unwrap(), ["profiles", "b x", "tickets"]);
        assert!(path_parts("/api/profiles/%E0%A4").is_none());
    }

    /// One ticket works, nothing else is known.
    pub struct OneRuns(pub &'static str);

    impl Live for OneRuns {
        fn running(&self, _: &str, id: &str) -> bool {
            id == self.0
        }
        fn holds_slot(&self, _: &str, _: &str) -> bool {
            false
        }
        fn board_running(&self, _: &str) -> usize {
            1
        }
        fn session(&self, _: &str) -> Option<Value> {
            None
        }
        fn host(&self, _: &str, _: &str) -> Option<Value> {
            None
        }
        fn devices(&self, _: &str, _: &str) -> Value {
            json!([])
        }
        fn share_jobs(&self, _: &str, _: &str) -> Vec<Value> {
            Vec::new()
        }
        fn terminal_open(&self, _: &str, _: &str) -> bool {
            false
        }
        fn folder_wait(&self, _: &str, _: &Tk) -> bool {
            false
        }
        fn cost(&self, _: &str, _: &str) -> f64 {
            0.0
        }
        fn huddle_spend(&self, _: &str, _: &str) -> f64 {
            0.0
        }
        fn teammate_artifacts(&self, _: &str, _: &str) -> Vec<(String, Vec<Value>)> {
            Vec::new()
        }
    }

    #[test]
    fn a_routines_page_says_how_its_20_runs_ended_and_reads_only_those() {
        let d = tempfile::tempdir().unwrap();
        for i in 10..55 {
            let dir = d.path().join(format!("profiles/b/tickets/t_{i}"));
            std::fs::create_dir_all(&dir).unwrap();
            let link = if i % 2 == 0 { "source: {loopId: watch}" } else { "scheduleId: daily" };
            let end = if i == 53 { "blocked" } else { "done" };
            std::fs::write(dir.join("ticket.md"), format!("---\nid: t_{i}\ntitle: Run {i}\nstatus: done\noutcome: {end}\n{link}\ncreatedAt: 2026-12-{i}\n---\n")).unwrap();
            let say = |text: String| json!({ "author": "ai", "text": text }).to_string();
            std::fs::write(dir.join("comments.jsonl"), format!("{}\n{}\n", say(format!("Did {i}.")), say("Planner moved it to done.".into()))).unwrap();
        }
        let reads = Reads::new(Index::new(d.path()), Arc::new(OneRuns("t_51")));
        let page = |q: &str| reads.ticket_list("b", &Map::new(), &format!("scope=routine&{q}")).1;
        let v = page("kind=schedule&id=daily");
        assert_eq!((v["total"].as_u64(), v["tickets"].as_array().unwrap().len()), (Some(22), 20));
        assert_eq!(v["tickets"][0], json!({ "id": "t_53", "title": "Run 53", "status": "done", "createdAt": "2026-12-53", "outcome": "blocked", "running": false, "result": "Did 53." }));
        assert_eq!((&v["tickets"][1]["running"], &v["tickets"][1]["result"]), (&json!(true), &Value::Null));
        // The working run's file isn't read either.
        assert_eq!(reads.results.files_read(), 19);
        page("kind=schedule&id=daily");
        assert_eq!(reads.results.files_read(), 19);
        assert_eq!(page("kind=schedule&id=daily&offset=20")["tickets"].as_array().unwrap().len(), 2);
        assert_eq!(reads.results.files_read(), 21);
        assert_eq!(page("kind=loop&id=watch")["tickets"][0]["result"], "Did 54.");
    }

    #[test]
    fn a_stalled_run_is_stuck_once_with_its_last_output() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("profiles/activity-stall/tickets/t_1");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(d.path().join("profiles/activity-stall/profile.json"), json!({ "slug": "activity-stall", "name": "Stall", "path": d.path() }).to_string()).unwrap();
        std::fs::write(dir.join("ticket.md"), "---\nid: t_1\ntitle: Quiet\nstatus: in_progress\nstalled: {at: '2026-12-25T01:00:00.000Z', minutes: 20}\n---\n").unwrap();
        let reads = Reads::new(Index::new(d.path()), Arc::new(OneRuns("t_1")));
        let mine = || {
            let v = reads.activity().1;
            let mut rows: Vec<Value> = v["items"].as_array().unwrap().iter().filter(|i| i["profile"] == "activity-stall").cloned().collect();
            assert_eq!(rows.len(), 1, "{rows:?}");
            rows.remove(0)
        };
        assert_eq!(reads.inbox().1[0]["attention"]["kind"], "stalled", "the Inbox still lists it");
        // The live list no longer has it: still stuck, without a time.
        let gone = mine();
        assert_eq!((&gone["state"], &gone["title"], &gone["profileName"], &gone["lastOutputAt"]), (&json!("stuck"), &json!("Quiet"), &json!("Stall"), &Value::Null));
        let _run = crate::activity::start(crate::activity::Kind::Run, "activity-stall", Some("t_1"), None);
        let row = mine();
        assert_eq!((&row["state"], &row["kind"], &row["id"], &row["reason"]), (&json!("stuck"), &json!("run"), &json!("t_1"), &Value::Null));
        assert!(row["lastOutputAt"].is_string() && row["startedAt"].is_string());
    }
}

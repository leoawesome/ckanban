//! "What used the 5 hours" (`GET /api/plan/sessions`): the tickets and chats of every board that used one 5-hour
//! window of the Claude plan, for the last 7 days.
//!
//! - `UseIndex`: whose each Claude session is. The background job of `plan.rs` builds it after each pass
//!   (`Extras::refresh_uses`), a board again only when its tickets, huddles or chats changed; no run log of a ticket is
//!   read (its sessions are saved on the ticket). A request reads only memory.
//! - `spend`: one window's dollars per ticket, per chat and per other source; every part of the window counts
//!   (`History::groups`: an account left and used again).
//! - `answer`: the rows with their %. The window going on now uses the rate of `share`, so a ticket shows the number of
//!   its Usage tab. A finished one splits the plan's last % over everything known (transcripts, side calls, alerts,
//!   Dreaming), so its rows add up to it.
//!
//! Claude-only, as `plan.rs`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock};

use ckanban_core::jsnum::num;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{Map, Value, json};

use super::Extras;
use super::learn::{ms, s};
use super::plan::{History, Kind, Stamp, Win, agent_sessions, stamp};
use crate::index::store::BoardList;

const DAY: f64 = 86_400_000.0;
/// How far back the list goes.
const SPAN: f64 = 7.0 * DAY;
/// Rows of a page without `limit`, and at most.
pub const PAGE: usize = 5;
const PAGE_MAX: usize = 200;

/// Where use that is no ticket's and no chat's came from, in the order the screen names equal ones.
const ALERTS: &str = "alerts";
const DREAMING: &str = "dreaming";
/// Meetings of a ticket that is gone.
const HUDDLES: &str = "huddles";
/// Claude started by a ticket's own commands, or in a temporary folder.
const TRIALS: &str = "trials";
/// Runs of tickets and chats that were deleted.
const DELETED: &str = "deleted";
const TERMINAL: &str = "terminal";

/// Every Claude session saved on a ticket or chat: the one it has now, those before it, and its visitors'.
pub fn saved_sessions(t: &Map<String, Value>) -> impl Iterator<Item = &str> {
    let more = ["earlierSessions", "guests"].into_iter().filter_map(|k| t.get(k)).flat_map(|v| match v {
        Value::Array(a) => a.iter().collect::<Vec<_>>(),
        Value::Object(o) => o.values().collect(),
        _ => Vec::new(),
    });
    t.get("sessionId").into_iter().chain(more.filter_map(|e| e.get("sessionId"))).filter_map(Value::as_str).filter(|x| !x.is_empty())
}

// ---------- whose session it is ----------

/// A quick chat or a Chat page chat, as its file says.
pub struct ChatFile {
    id: String,
    title: String,
    /// The Chat page's teammate; None for a quick chat.
    bot: Option<String>,
    updated: String,
    sessions: Vec<String>,
}

fn parse_chat(text: &str) -> Option<ChatFile> {
    let c: Map<String, Value> = serde_json::from_str(text).ok()?;
    let f = |k: &str| c.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty());
    let title: String = f("title").or_else(|| f("firstMessage")?.lines().next()).unwrap_or("Chat").chars().take(120).collect();
    Some(ChatFile { id: f("id")?.into(), title, bot: f("botId").map(str::to_string), updated: f("updatedAt").unwrap_or("").into(), sessions: saved_sessions(&c).map(str::to_string).collect() })
}

type ChatDir = ckanban_core::json_dir::JsonDir<ChatFile>;

/// What `refresh_uses` keeps between passes.
pub struct UseFiles {
    chats: Mutex<ChatDir>,
    /// A ticket whose sessions no window knows: what its runs reported, until its log changes.
    logless: Mutex<HashMap<(String, String), (Stamp, Spent)>>,
}

/// (at ms, dollars) each.
type Spent = Arc<Vec<(f64, f64)>>;

impl Default for UseFiles {
    fn default() -> UseFiles {
        let o = ckanban_core::json_dir::Options { matches: ckanban_core::json_dir::id_json, parse: parse_chat, sort: |a, b| a.id.cmp(&b.id), live: None, now: ckanban_core::time::now_ms };
        UseFiles { chats: Mutex::new(ChatDir::new(o)), logless: Mutex::default() }
    }
}

pub struct Chat {
    pub id: String,
    pub title: String,
    pub bot: Option<String>,
}

/// One board's part of the index.
#[derive(Default)]
pub struct BoardUse {
    pub slug: String,
    pub name: String,
    /// Session → ticket: its own and its huddles' helpers'.
    pub tickets: HashMap<String, Arc<str>>,
    /// Session → huddle helper whose ticket is gone.
    pub huddles: HashSet<String>,
    pub chats: Vec<Chat>,
    /// Session → place in `chats`.
    pub chat_of: HashMap<String, usize>,
    /// Dollars with no transcript of a ticket: its side calls, and runs whose sessions no window knows.
    pub side: Vec<(Arc<str>, Spent)>,
    /// What the maps above were made from.
    from: Option<(Arc<BoardList>, Arc<Vec<Arc<Value>>>, Arc<Vec<Arc<ChatFile>>>)>,
}

#[derive(Default)]
pub struct UseIndex {
    pub boards: Vec<Arc<BoardUse>>,
    pub alerts: Spent,
    pub dreaming: Spent,
    /// Sessions of no board: where they came from.
    pub other: HashMap<String, &'static str>,
    /// The transcripts were read since the start, so `other` is known.
    pub traced: bool,
}

/// Where a session that is no ticket's or chat's came from. `folder`: its folder under `projects/`, the path Claude
/// ran in with every sign as "-". `headless`: started by a program, as the board does. `known`: a ticket of a board.
fn source_of(folder: &str, headless: bool, known: &dyn Fn(&str) -> bool) -> &'static str {
    static TICKET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-t-(\d{8})-([a-z0-9]{4,})").expect("ticket folder"));
    let temporary = ["-private-", "-tmp-", "-var-folders-"].iter().any(|p| folder.starts_with(p));
    if temporary {
        return TRIALS;
    }
    match TICKET.captures(folder) {
        Some(c) if known(&format!("t_{}_{}", &c[1], &c[2])) => TRIALS,
        Some(_) => DELETED,
        None if headless => DELETED,
        None => TERMINAL,
    }
}

impl Extras {
    /// Brings `UseIndex` up to date (blocking, background job only).
    pub(super) fn refresh_uses(&self, now: f64) {
        let dir = ckanban_core::DataDir::new(self.root());
        let hist = self.plan.history();
        let recent = ckanban_core::time::iso(now - SPAN - DAY);
        let old = self.plan.uses.read().clone();
        let known: HashSet<&str> = hist.five.iter().chain(&hist.week).flat_map(|w| w.sessions.keys().map(String::as_str)).collect();
        let mut out = UseIndex::default();
        let mut lists = Vec::new();
        for p in dir.list_profiles().unwrap_or_default() {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            let list = self.core.index.list(&slug);
            let huddles = self.huddles.list(&slug);
            let folder = dir.chats_dir(&slug);
            let chats = ChatDir::snapshot_unlocked(&folder, |f| f(&mut self.uses.chats.lock())).unwrap_or_default();
            let before = old.as_ref().and_then(|o| o.boards.iter().find(|b| b.slug == slug));
            let same = before.filter(|b| b.from.as_ref().is_some_and(|(l, h, c)| Arc::ptr_eq(l, &list) && Arc::ptr_eq(h, &huddles) && Arc::ptr_eq(c, &chats)));
            let mut b = BoardUse { name: p.name().as_str().filter(|n| !n.is_empty()).unwrap_or(&slug).to_string(), slug: slug.clone(), ..Default::default() };
            match same {
                Some(x) => {
                    b.tickets = x.tickets.clone();
                    b.huddles = x.huddles.clone();
                }
                None => {
                    for t in &list.tickets {
                        let id: Arc<str> = Arc::from(t.id.as_str());
                        b.tickets.extend(saved_sessions(&t.json).map(|x| (x.to_string(), id.clone())));
                    }
                    for h in huddles.iter() {
                        let host = list.get(s(h, "hostTicket")).map(|t| Arc::<str>::from(t.id.as_str()));
                        for x in h.get("participants").and_then(Value::as_array).into_iter().flatten().flat_map(agent_sessions) {
                            match &host {
                                Some(id) => {
                                    b.tickets.entry(x).or_insert_with(|| id.clone());
                                }
                                None => {
                                    b.huddles.insert(x);
                                }
                            }
                        }
                    }
                }
            }
            for c in chats.iter() {
                let mut all: HashSet<String> = c.sessions.iter().cloned().collect();
                // A Chat page chat starts a new session now and then and saves only the last one: its log has them all.
                if c.updated.as_str() >= recent.as_str() {
                    let log = self.run_logs.entries(&folder.join(format!("{}.activity.jsonl", c.id)));
                    all.extend(log.iter().filter_map(|e| e.pointer("/event/session_id").and_then(Value::as_str)).filter(|x| !x.is_empty()).map(str::to_string));
                }
                b.chat_of.extend(all.into_iter().map(|x| (x, b.chats.len())));
                b.chats.push(Chat { id: c.id.clone(), title: c.title.clone(), bot: c.bot.clone() });
            }
            // Only tickets touched lately: the others have nothing in these days.
            for t in list.tickets.iter().filter(|t| t.updated_at.as_str() >= recent.as_str()) {
                let id: Arc<str> = Arc::from(t.id.as_str());
                let side = self.plan.side_of(&dir.side_spend_path(&slug, &t.id));
                if !side.is_empty() {
                    b.side.push((id.clone(), side));
                }
                let claude = t.s("provider").is_none_or(|p| p == super::plan::PROVIDER);
                let mut own = saved_sessions(&t.json).peekable();
                if claude && !hist.five.is_empty() && own.peek().is_some() && !own.any(|x| known.contains(x)) {
                    let runs = self.reported(&slug, &t.id, &huddles);
                    if !runs.is_empty() {
                        b.side.push((id, runs));
                    }
                }
            }
            b.from = Some((list.clone(), huddles, chats));
            out.boards.push(Arc::new(b));
            lists.push(list);
        }
        out.alerts = self.plan.side_of(&dir.helper_spend());
        out.dreaming = dreaming_nights(&self.root().join("dreaming/settings.json"));
        let unowned: HashSet<&str> = known.into_iter().filter(|x| out.whose(x).is_none()).collect();
        out.traced = self.plan.with_index(|i| i.scanned);
        let (folders, headless) = self.plan.with_index(|i| (i.folders(&unowned), unowned.iter().filter(|x| i.headless(x)).map(|x| x.to_string()).collect::<HashSet<_>>()));
        let ticket = |id: &str| lists.iter().any(|l| l.get(id).is_some());
        out.other = folders.into_iter().map(|(x, f)| { let src = source_of(&f, headless.contains(&x), &ticket); (x, src) }).collect();
        *self.plan.uses.write() = Some(Arc::new(out));
    }

    /// What a ticket's runs reported themselves, for one whose sessions no window knows (as `share` counts it).
    fn reported(&self, slug: &str, id: &str, huddles: &[Arc<Value>]) -> Spent {
        let at = stamp(&ckanban_core::DataDir::new(self.root()).activity_path(slug, id));
        let key = (slug.to_string(), id.to_string());
        if let Some((k, v)) = self.uses.logless.lock().get(&key)
            && *k == at
        {
            return v.clone();
        }
        let src = self.plan_sources(slug, id, huddles);
        let v: Spent = Arc::new(src.runs.iter().flat_map(|r| &r.parts).filter(|(_, c)| *c > 0.0).map(|(t, c)| (ms(t), *c)).collect());
        self.uses.logless.lock().insert(key, (at, v.clone()));
        v
    }

    /// `GET /api/plan/sessions`, from memory.
    pub fn plan_sessions(&self, q: &Query, now: f64, chat_running: &dyn Fn(&str, &str) -> bool) -> Value {
        let Some(uses) = self.plan.uses.read().clone() else { return json!({ "ready": false }) };
        let list = |slug: &str| self.core.index.peek(slug);
        let runs = &self.core.services.runs;
        answer(&self.plan.history(), &uses, q, now, &list, &|slug, id, chat| if chat { chat_running(slug, id) } else { runs.is_running(slug, id) })
    }
}

/// Dreaming's last nights with what they cost (a small file; a night on another AI has no cost).
fn dreaming_nights(file: &Path) -> Spent {
    let v: Value = std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let nights = v.get("nights").and_then(Value::as_array).into_iter().flatten();
    Arc::new(nights.filter_map(|n| Some((ms(s(n, "at")), n.get("costUsd")?.as_f64()?))).filter(|(t, _)| !t.is_nan()).collect())
}

// ---------- one window ----------

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Owner<'a> {
    /// (place of the board in `boards`, ticket id)
    Ticket(usize, &'a str),
    Chat(usize, usize),
    Other(&'static str),
}

impl UseIndex {
    /// Tickets first: a chat that became a ticket shares its session with it.
    fn whose(&self, session: &str) -> Option<Owner<'_>> {
        for (i, b) in self.boards.iter().enumerate() {
            if let Some(id) = b.tickets.get(session) {
                return Some(Owner::Ticket(i, id));
            }
        }
        for (i, b) in self.boards.iter().enumerate() {
            if let Some(c) = b.chat_of.get(session) {
                return Some(Owner::Chat(i, *c));
            }
        }
        self.boards.iter().any(|b| b.huddles.contains(session)).then_some(Owner::Other(HUDDLES))
    }
}

/// One 5-hour window with its parts on this Mac.
struct Session<'a> {
    parts: Vec<&'a Win>,
    current: bool,
}

impl Session<'_> {
    fn start(&self) -> f64 {
        self.parts.iter().map(|w| w.start).fold(f64::INFINITY, f64::min)
    }
    fn end(&self) -> f64 {
        self.parts.iter().map(|w| w.end).fold(f64::NEG_INFINITY, f64::max)
    }
    fn id(&self) -> String {
        ckanban_core::time::iso(self.parts[0].resets)
    }
    fn holds(&self, t: f64) -> bool {
        self.parts.iter().any(|w| w.start <= t && t < w.end)
    }
}

/// The windows that can be shown, oldest first: those that ended in the last 7 days and the one going on now.
fn sessions(h: &History, now: f64) -> Vec<Session<'_>> {
    let current = h.current(Kind::FiveHour, now).map(|w| w.resets);
    let mut out: Vec<Session> = Vec::new();
    for w in h.list(Kind::FiveHour).iter().filter(|w| w.start <= now) {
        match out.iter_mut().find(|x| x.parts[0].resets == w.resets) {
            Some(x) => x.parts.push(w),
            None => out.push(Session { parts: vec![w], current: current == Some(w.resets) }),
        }
    }
    out.retain(|x| x.current || (x.end() > now - SPAN && x.end() <= now));
    // The one going on now is always the last.
    out.sort_by(|a, b| a.current.cmp(&b.current).then(a.end().total_cmp(&b.end())));
    out
}

/// Dollars of a window per owner. What nobody is known for is in `machine` only.
struct Spend<'a> {
    by: HashMap<Owner<'a>, f64>,
    /// This Mac's transcripts.
    machine: f64,
    /// What has no transcript: side calls, alerts, Dreaming.
    beside: f64,
}

/// None: this Mac's cost in it isn't known yet.
fn spend<'a>(x: &Session, u: &'a UseIndex) -> Option<Spend<'a>> {
    if x.parts.iter().all(|w| w.machine.is_none()) {
        return None;
    }
    let mut out = Spend { by: HashMap::new(), machine: x.parts.iter().filter_map(|w| w.machine).sum(), beside: 0.0 };
    for (sid, usd) in x.parts.iter().flat_map(|w| &w.sessions) {
        let owner = u.whose(sid).or_else(|| u.other.get(sid.as_str()).map(|k| Owner::Other(k)));
        if let Some(o) = owner {
            *out.by.entry(o).or_insert(0.0) += usd;
        }
    }
    let mut beside = |o: Owner<'a>, l: &Spent| {
        let usd: f64 = l.iter().filter(|(t, _)| x.holds(*t)).map(|(_, c)| c).sum();
        if usd > 0.0 {
            *out.by.entry(o).or_insert(0.0) += usd;
            out.beside += usd;
        }
    };
    for (i, b) in u.boards.iter().enumerate() {
        for (id, l) in &b.side {
            beside(Owner::Ticket(i, id), l);
        }
    }
    beside(Owner::Other(ALERTS), &u.alerts);
    beside(Owner::Other(DREAMING), &u.dreaming);
    Some(out)
}

/// % per dollar of a window; None when it can't be told (as `share`).
fn rate(h: &History, x: &Session, sp: &Spend, now: f64) -> Option<f64> {
    if !x.current {
        let all = sp.machine + sp.beside;
        return Some(if all > 0.0 { x.parts[0].util / all } else { 0.0 });
    }
    let groups = h.groups(Kind::FiveHour);
    let r = History::group_of(&groups, x.parts[0]).map_or(0.0, |g| g.rate);
    if r > 0.0 || sp.by.is_empty() { Some(r) } else { h.rate(Kind::FiveHour, now) }
}

// ---------- the answer ----------

#[derive(Default, Debug, Clone)]
pub struct Query {
    /// Which session (its `id`); None: the one going on now.
    pub session: Option<String>,
    pub offset: usize,
    pub limit: Option<usize>,
}

struct Part {
    id: String,
    title: String,
    usd: f64,
    working: bool,
    own: bool,
}

struct Row {
    board: usize,
    id: String,
    title: String,
    bot: Option<String>,
    chat: bool,
    usd: f64,
    parts: Vec<Part>,
}

/// The ticket whose row counts this one: the highest main ticket above it, else its family's top.
fn row_of(list: &BoardList, at: usize) -> usize {
    let (mut cur, mut main) = (at, list.at(at).main.then_some(at));
    let mut seen = HashSet::from([at]);
    while let Some((up, _)) = crate::index::family::parent_in(list, list.at(cur)) {
        if !seen.insert(up) {
            break;
        }
        cur = up;
        if list.at(up).main {
            main = Some(up);
        }
    }
    main.unwrap_or(cur)
}

/// To a thousandth of a percent.
fn pct(x: f64) -> Value {
    num((x * 1000.0).round() / 1000.0)
}

fn answer(h: &History, u: &UseIndex, q: &Query, now: f64, list: &dyn Fn(&str) -> Option<Arc<BoardList>>, running: &dyn Fn(&str, &str, bool) -> bool) -> Value {
    let all = sessions(h, now);
    let at = match &q.session {
        Some(id) => all.iter().position(|x| x.id() == *id),
        None => all.iter().position(|x| x.current),
    };
    let last = all.len();
    // "Now" is there also when no session is going on: it comes after the last one.
    let now_at = all.iter().position(|x| x.current).unwrap_or(last);
    let id_at = |i: usize| all.get(i).map(|x| Value::String(x.id())).unwrap_or(Value::Null);
    if q.session.is_some() && at.is_none() {
        return json!({ "ready": true, "gone": true });
    }
    // Only the live page polls after a ready answer. For a session opened by
    // id, let the page retry until the first scan can name the sources.
    if q.session.is_some() && !u.traced {
        return json!({ "ready": false });
    }
    let at = at.unwrap_or(now_at);
    let mut out = json!({
        "ready": true,
        "session": null,
        "earlier": if at > 0 { id_at(at - 1) } else { Value::Null },
        // The way back: another session's id, or "now".
        "later": if at >= now_at { Value::Null } else if at + 1 >= now_at { "now".into() } else { id_at(at + 1) },
        "known": true, "rows": [], "total": 0, "biggest": 0, "rest": null,
    });
    let Some(x) = all.get(at) else { return out };
    out["session"] = json!({
        "id": x.id(), "current": x.current, "start": ckanban_core::time::iso(x.start()), "end": ckanban_core::time::iso(x.end()),
        "percent": num(x.parts[0].util), "seenAt": x.parts[0].seen_at,
    });
    let found = spend(x, u).and_then(|sp| rate(h, x, &sp, now).map(|r| (sp, r)));
    let Some((sp, rate)) = found else {
        out["known"] = false.into();
        return out;
    };
    let lists: Vec<Option<Arc<BoardList>>> = u.boards.iter().map(|b| list(&b.slug)).collect();
    let mut rows: HashMap<(usize, bool, String), Row> = HashMap::new();
    let mut other: BTreeMap<&'static str, f64> = BTreeMap::new();
    let mut rowed = 0.0;
    for (o, usd) in &sp.by {
        match *o {
            Owner::Other(k) => *other.entry(k).or_insert(0.0) += usd,
            Owner::Chat(b, i) => {
                let c = &u.boards[b].chats[i];
                rows.insert((b, true, c.id.clone()), Row { board: b, id: c.id.clone(), title: c.title.clone(), bot: c.bot.clone(), chat: true, usd: *usd, parts: Vec::new() });
                rowed += usd;
            }
            Owner::Ticket(b, id) => {
                let Some((l, i)) = lists[b].as_deref().and_then(|l| Some((l, l.idx(id)?))) else {
                    // Deleted a moment ago: its share stays counted.
                    *other.entry(DELETED).or_insert(0.0) += usd;
                    continue;
                };
                let top = row_of(l, i);
                let head = l.at(top);
                let row = rows.entry((b, false, head.id.clone())).or_insert_with(|| Row { board: b, id: head.id.clone(), title: head.title.clone(), bot: None, chat: false, usd: 0.0, parts: Vec::new() });
                row.usd += usd;
                rowed += usd;
                row.parts.push(Part { id: id.to_string(), title: l.at(i).title.clone(), usd: *usd, working: x.current && running(&u.boards[b].slug, id, false), own: i == top });
            }
        }
    }
    let mut rows: Vec<Row> = rows.into_values().collect();
    rows.sort_by(|a, b| b.usd.total_cmp(&a.usd).then_with(|| a.id.cmp(&b.id)));
    out["total"] = rows.len().into();
    out["biggest"] = pct(rows.first().map_or(0.0, |r| r.usd * rate));
    let page = rows.into_iter().skip(q.offset).take(q.limit.unwrap_or(PAGE).clamp(1, PAGE_MAX));
    out["rows"] = page.map(|r| row_json(r, u, rate, x.current, running)).collect();
    let mut kinds: Vec<(&str, f64)> = other.into_iter().filter(|(_, c)| *c > 0.0).collect();
    kinds.sort_by(|a, b| b.1.total_cmp(&a.1));
    out["rest"] = json!({ "percent": pct((sp.machine + sp.beside - rowed).max(0.0) * rate), "kinds": if u.traced { kinds.iter().map(|k| k.0).collect::<Vec<_>>() } else { Vec::new() } });
    out
}

fn row_json(mut r: Row, u: &UseIndex, rate: f64, current: bool, running: &dyn Fn(&str, &str, bool) -> bool) -> Value {
    let b = &u.boards[r.board];
    let working = current && (r.parts.iter().any(|p| p.working) || running(&b.slug, &r.id, r.chat));
    // A single ticket has nothing to open. (The parts of one row are what ran in 5 hours, so they stay few.)
    let single = r.parts.iter().all(|p| p.own);
    if !single && !r.parts.iter().any(|p| p.own) {
        r.parts.push(Part { id: r.id.clone(), title: r.title.clone(), usd: 0.0, working: current && running(&b.slug, &r.id, false), own: true });
    }
    // The main ticket's own work first, then its tasks by size.
    r.parts.sort_by(|a, b| b.own.cmp(&a.own).then(b.usd.total_cmp(&a.usd)).then_with(|| a.id.cmp(&b.id)));
    let parts: Vec<Value> = if single { Vec::new() } else { r.parts.iter().map(|p| json!({ "id": p.id, "title": p.title, "percent": pct(p.usd * rate), "working": p.working, "own": p.own })).collect() };
    json!({
        "kind": if !r.chat { "ticket" } else if r.bot.is_some() { "chatPage" } else { "chat" },
        "board": b.slug, "boardName": b.name, "id": r.id, "title": r.title, "bot": r.bot,
        "percent": pct(r.usd * rate), "working": working, "parts": parts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::ticket::Tk;

    const NOW: &str = "2026-12-27T10:00:00.000Z";

    fn tk(v: Value) -> Arc<Tk> {
        let mut m: Map<String, Value> = v.as_object().cloned().unwrap();
        m.entry("body").or_insert(json!(""));
        Arc::new(Tk::from_json(m, false))
    }

    fn board(tickets: Vec<Value>) -> BoardList {
        BoardList::new("home", tickets.into_iter().map(tk).collect(), 0)
    }

    fn win(start: &str, end: &str, resets: &str, util: f64, usd: Option<f64>, sessions: &[(&str, f64)]) -> Win {
        Win {
            start: ms(start), end: ms(end), resets: ms(resets), util, seen_at: end.into(), machine: usd, seen_machine: usd,
            sessions: sessions.iter().map(|(k, c)| (k.to_string(), *c)).collect(),
        }
    }

    /// A finished window by its hours on 27 Dec.
    fn day(from: u32, util: f64, usd: f64, sessions: &[(&str, f64)]) -> Win {
        let (a, b) = (format!("2026-12-27T{from:02}:00:00.000Z"), format!("2026-12-27T{:02}:00:00.000Z", from + 5));
        win(&a, &b, &b, util, Some(usd), sessions)
    }

    fn tickets() -> Vec<Value> {
        vec![
            json!({ "id": "main", "title": "Recipe app", "main": true, "sessionId": "s-main" }),
            json!({ "id": "sub", "title": "List", "main": true, "partOf": "main", "sessionId": "s-sub" }),
            json!({ "id": "deep", "title": "Build", "tool": true, "parentId": "sub", "sessionId": "s-deep", "earlierSessions": [{ "sessionId": "s-deep-0" }] }),
            json!({ "id": "one", "title": "Fix the login", "sessionId": "s-one", "guests": { "pip": { "sessionId": "s-guest" } } }),
        ]
    }

    fn index(l: &BoardList) -> UseIndex {
        let mut b = BoardUse { slug: "home".into(), name: "Home".into(), ..Default::default() };
        for t in &l.tickets {
            b.tickets.extend(saved_sessions(&t.json).map(|x| (x.to_string(), Arc::from(t.id.as_str()))));
        }
        b.tickets.insert("s-gone".into(), Arc::from("gone"));
        b.chats = vec![Chat { id: "c1".into(), title: "Why is the export slow?".into(), bot: None }, Chat { id: "home1".into(), title: "Pip".into(), bot: Some("pip".into()) }];
        b.chat_of = HashMap::from([("s-chat".into(), 0), ("s-pip".into(), 1), ("s-one".into(), 0)]);
        UseIndex { boards: vec![Arc::new(b)], other: HashMap::from([("s-term".into(), TERMINAL)]), traced: true, ..Default::default() }
    }

    fn ask(h: &History, u: &UseIndex, q: Query) -> Value {
        let l = Arc::new(board(tickets()));
        answer(h, u, &q, ms(NOW), &|_| Some(l.clone()), &|_, id, chat| id == "deep" && !chat)
    }

    fn five(five: Vec<Win>) -> History {
        History { five, week: Vec::new() }
    }

    fn brief(v: &Value) -> Vec<(String, f64)> {
        v["rows"].as_array().unwrap().iter().map(|r| (r["id"].as_str().unwrap().to_string(), r["percent"].as_f64().unwrap())).collect()
    }

    #[test]
    fn a_main_ticket_adds_up_what_ran_below_it() {
        let u = index(&board(tickets()));
        let h = five(vec![day(8, 40.0, 40.0, &[("s-sub", 5.0), ("s-deep", 6.0), ("s-deep-0", 4.0), ("s-one", 10.0), ("s-guest", 1.0), ("s-pip", 3.0)])]);
        let v = ask(&h, &u, Query::default());
        assert_eq!(brief(&v), [("main".to_string(), 15.0), ("one".to_string(), 11.0), ("home1".to_string(), 3.0)]);
        assert_eq!(v["biggest"], 15);
        let main = &v["rows"][0];
        assert_eq!((main["title"].as_str(), main["boardName"].as_str(), main["working"].as_bool()), (Some("Recipe app"), Some("Home"), Some(true)));
        // The main ticket did nothing itself, and can still be opened.
        let parts: Vec<_> = main["parts"].as_array().unwrap().iter().map(|p| (p["id"].as_str().unwrap(), p["percent"].as_f64().unwrap(), p["own"] == true)).collect();
        assert_eq!(parts, [("main", 0.0, true), ("deep", 10.0, false), ("sub", 5.0, false)]);
        assert_eq!(v["rows"][1]["parts"], json!([]));
        assert_eq!((v["rows"][2]["kind"].as_str(), v["rows"][2]["bot"].as_str()), (Some("chatPage"), Some("pip")));
        assert_eq!(v["session"]["current"], true);
    }

    #[test]
    fn what_nobody_is_known_for_is_the_last_row() {
        let mut u = index(&board(tickets()));
        u.alerts = Arc::new(vec![(ms("2026-12-27T09:00:00.000Z"), 1.0), (ms("2026-12-27T02:00:00.000Z"), 9.0)]);
        // 20 dollars of transcripts: 8 known, 2 of a deleted ticket, 3 from a terminal, 7 nobody knows.
        let one = [("s-one", 8.0), ("s-gone", 2.0), ("s-term", 3.0), ("s-what", 6.5)];
        let v = ask(&five(vec![day(8, 20.0, 20.0, &one)]), &u, Query::default());
        assert_eq!(brief(&v), [("one".to_string(), 8.0)]);
        assert_eq!(v["rest"], json!({ "percent": 13, "kinds": ["terminal", "deleted", "alerts"] }));
        // Finished: the rows and the rest add up to the plan's last number, side calls included.
        u.alerts = Arc::new(vec![(ms("2026-12-27T04:00:00.000Z"), 5.0)]);
        let v = ask(&five(vec![day(3, 50.0, 20.0, &one)]), &u, Query { session: Some("2026-12-27T08:00:00.000Z".into()), ..Default::default() });
        assert_eq!(brief(&v), [("one".to_string(), 16.0)]);
        assert_eq!(v["rest"], json!({ "percent": 34, "kinds": ["alerts", "terminal", "deleted"] }));
    }

    #[test]
    fn right_after_a_start_the_last_row_names_nothing() {
        // The saved windows are there, but where the unknown sessions came from isn't read yet: alerts alone would mislead.
        let mut u = index(&board(tickets()));
        u.alerts = Arc::new(vec![(ms("2026-12-27T09:00:00.000Z"), 1.0)]);
        u.other.clear();
        u.traced = false;
        let v = ask(&five(vec![day(8, 20.0, 20.0, &[("s-one", 8.0), ("s-term", 12.0)])]), &u, Query::default());
        assert_eq!(v["rest"], json!({ "percent": 13, "kinds": [] }));
    }

    #[test]
    fn a_past_session_waits_for_the_sources_because_the_page_does_not_poll_it() {
        let mut u = index(&board(tickets()));
        let end = "2026-12-26T10:00:00.000Z";
        let h = five(vec![win("2026-12-26T05:00:00.000Z", end, end, 10.0, Some(1.0), &[("s-term", 1.0)])]);
        let query = || Query { session: Some(end.into()), ..Default::default() };
        u.traced = false;
        assert_eq!(ask(&h, &u, query()), json!({ "ready": false }));
        u.traced = true;
        assert_eq!(ask(&h, &u, query())["rest"]["kinds"], json!(["terminal"]));
    }

    #[test]
    fn an_account_left_and_used_again_is_one_session() {
        let u = index(&board(tickets()));
        let r = "2026-12-27T12:00:00.000Z";
        let h = five(vec![
            win("2026-12-27T07:00:00.000Z", "2026-12-27T08:00:00.000Z", r, 30.0, Some(10.0), &[("s-one", 10.0)]),
            win("2026-12-27T08:00:00.000Z", "2026-12-27T09:00:00.000Z", "2026-12-27T11:00:00.000Z", 4.0, Some(8.0), &[("s-one", 8.0)]),
            win("2026-12-27T09:00:00.000Z", r, r, 30.0, Some(5.0), &[("s-one", 2.0), ("s-main", 3.0)]),
        ]);
        let v = ask(&h, &u, Query::default());
        assert_eq!(brief(&v), [("one".to_string(), 24.0), ("main".to_string(), 6.0)]);
        assert_eq!((v["session"]["start"].as_str(), v["later"].is_null()), (Some("2026-12-27T07:00:00.000Z"), true));
        // The ticket's Usage tab says the same.
        let own = |id: &str| super::super::plan::Sources { own: HashSet::from([id.to_string()]), ..Default::default() };
        assert_eq!(super::super::plan::share(&h, Kind::FiveHour, &own("s-one"), ms(NOW)).now, Some(24.0));
        // One step back is the other account's, and then there is nothing.
        let v = ask(&h, &u, Query { session: v["earlier"].as_str().map(str::to_string), ..Default::default() });
        assert_eq!((brief(&v), v["earlier"].is_null(), v["later"].as_str()), (vec![("one".to_string(), 4.0)], true, Some("now")));
    }

    #[test]
    fn seven_days_back_and_no_further() {
        let u = index(&board(tickets()));
        let at = |end: &str| win(&ckanban_core::time::iso(ms(end) - 5.0 * 3_600_000.0), end, end, 10.0, Some(1.0), &[("s-one", 1.0)]);
        // Nothing is going on now: "Now" is empty and the last session is one step back.
        let h = five(vec![at("2026-12-20T10:00:00.000Z"), at("2026-12-20T10:00:01.000Z"), at("2026-12-26T10:00:00.000Z")]);
        let v = ask(&h, &u, Query::default());
        assert_eq!((v["session"].is_null(), v["earlier"].as_str(), v["later"].is_null()), (true, Some("2026-12-26T10:00:00.000Z"), true));
        let v = ask(&h, &u, Query { session: Some("2026-12-26T10:00:00.000Z".into()), ..Default::default() });
        assert_eq!((v["earlier"].as_str(), v["later"].as_str()), (Some("2026-12-20T10:00:01.000Z"), Some("now")));
        let v = ask(&h, &u, Query { session: Some("2026-12-20T10:00:01.000Z".into()), ..Default::default() });
        assert_eq!((v["earlier"].is_null(), v["later"].as_str()), (true, Some("2026-12-26T10:00:00.000Z")));
        assert_eq!(ask(&h, &u, Query { session: Some("2026-12-20T10:00:00.000Z".into()), ..Default::default() })["gone"], true);
    }

    #[test]
    fn pages_and_a_session_with_no_cost_yet() {
        let u = index(&board(tickets()));
        let h = five(vec![day(8, 10.0, 10.0, &[("s-one", 4.0), ("s-main", 3.0), ("s-chat", 2.0), ("s-pip", 1.0)])]);
        let page = |offset, limit| ask(&h, &u, Query { session: None, offset, limit: Some(limit) });
        assert_eq!(brief(&page(0, 3)).len(), 3);
        let v = page(3, 3);
        assert_eq!((brief(&v), v["total"].as_u64(), v["biggest"].as_f64()), (vec![("home1".to_string(), 1.0)], Some(4), Some(4.0)));
        let v = ask(&five(vec![win("2026-12-27T08:00:00.000Z", "2026-12-27T13:00:00.000Z", "2026-12-27T13:00:00.000Z", 3.0, None, &[])]), &u, Query::default());
        assert_eq!((v["known"].as_bool(), v["session"]["percent"].as_f64(), v["rest"].is_null()), (Some(false), Some(3.0), true));
    }

    #[test]
    fn sources_by_folder() {
        let known = |id: &str| id == "t_20261226_ab12";
        for (folder, headless, is) in [
            ("-private-tmp-claude-501--Users-x-t-20261226-ab12-abc-scratchpad", true, TRIALS),
            ("-Users-x--ckanban-worktrees-home-t-20261226-ab12-the-title", true, TRIALS),
            ("-Users-x--ckanban-worktrees-home-t-20261226-zz99-the-title", true, DELETED),
            ("-Users-x-shop", true, DELETED),
            ("-Users-x-shop", false, TERMINAL),
        ] {
            assert_eq!(source_of(folder, headless, &known), is, "{folder}");
        }
    }

    #[test]
    fn a_ticket_uses_the_same_json() {
        assert_eq!(saved_sessions(&tk(tickets()[2].clone()).json).collect::<Vec<_>>(), ["s-deep", "s-deep-0"]);
    }

    /// On a copy of a data folder (`CKANBAN_HOME=<copy> CLAUDE_CONFIG_DIR=<..> cargo test -p ckanban-board-sessions
    /// real_mac_sessions -- --ignored --nocapture`): the list of every session, and how long each step takes. Writes
    /// the copy's `plan-windows.json`, so never point it at the real folder.
    #[test]
    #[ignore]
    fn real_mac_sessions() {
        let root = std::path::PathBuf::from(std::env::var("CKANBAN_HOME").expect("CKANBAN_HOME: a copy of the data folder"));
        assert_ne!(root, ckanban_core::home::home_dir().join(".claude-kanban"));
        let core = crate::core::Core::new(&root, crate::core::Services::stand_ins());
        core.index.load_all();
        let x = Extras::new(&core, super::super::side_caller(None), None);
        let now = ckanban_core::time::now_ms();
        let time = |what: &str, f: &dyn Fn()| {
            let t = std::time::Instant::now();
            f();
            println!("{what}: {:?}", t.elapsed());
        };
        time("first pass over the transcripts", &|| x.plan.tick(None, now));
        time("second pass", &|| x.plan.tick(None, now));
        time("first index of sessions", &|| x.refresh_uses(now));
        time("second", &|| x.refresh_uses(now));
        time("one answer", &|| drop(x.plan_sessions(&Query::default(), now, &|_, _| false)));
        let mut q = Query { limit: Some(PAGE_MAX), ..Default::default() };
        let mut all = Vec::new();
        loop {
            let v = x.plan_sessions(&q, now, &|_, _| false);
            q.session = v["earlier"].as_str().map(str::to_string);
            all.push(v);
            if q.session.is_none() {
                break;
            }
        }
        std::fs::write(root.join("sessions-out.json"), serde_json::to_string(&all).unwrap()).unwrap();
        println!("{} sessions", all.len());
    }
}

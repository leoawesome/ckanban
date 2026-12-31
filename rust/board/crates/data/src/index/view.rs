//! `TicketView` (`view()` in `src/api/context.ts`): the ticket's file fields plus what the board works out for its
//! card. Live state (runs, sessions, huddles, devices, publishing, spending) comes through `Live`: in board mode from
//! the services (`ServicesLive`, stand-ins until their tasks land), in shadow mode from Bun's own answer.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use ckanban_core::home::DataDir;
use ckanban_core::jsnum::{num, truthy};
use ckanban_core::spend::SpendIndex;
use ckanban_core::time::now_ms;
use regex::Regex;
use serde_json::{Map, Value, json};

use super::attention::{huddle_ask, huddle_busy, is_complete, ticket_attention, user_wait_reason, with_snooze};
use super::card::{family_card, family_working, steps_running};
use super::family::{feature_root, feature_rows, main_of, parent_in};
use super::links::{Comments, collect_links};
use super::store::{BoardList, Index};
use super::ticket::Tk;
use crate::core::Services;

/// The plan meter's share of a ticket and of its family (`extras/plan.rs` `PlanMeter`, in a crate above this one),
/// set when the meter starts (`Extras::start_plan`); none before, as `extras::plan::meter()` is.
pub trait PlanShares: Send + Sync {
    fn card(&self, slug: &str, id: &str) -> Value;
    fn family(&self, slug: &str, id: &str) -> Value;
}
pub static PLAN_SHARES: std::sync::OnceLock<Arc<dyn PlanShares>> = std::sync::OnceLock::new();

/// Tickets shared with a colleague by link (`share/` in the server crate, above this one), set when the board starts.
/// Answers come from memory: every view and inbox row asks.
pub trait Colleagues: Send + Sync {
    /// Some(true): the ticket is shared now; Some(false): it was until lately (a day); None: not that anyone remembers.
    fn shared(&self, slug: &str, id: &str) -> Option<bool>;
    /// What colleagues wait for on it: the label ("Maya waits") and since when; None when nothing waits.
    fn waits(&self, slug: &str, id: &str) -> Option<(String, String)>;
}
pub static COLLEAGUES: std::sync::OnceLock<Arc<dyn Colleagues>> = std::sync::OnceLock::new();

/// The attention of a shared ticket a colleague waits on. It comes before the ticket's own, also while its run works
/// or it only tracks, and a snooze doesn't hide it.
pub fn colleague_waits(slug: &str, id: &str) -> Option<Value> {
    let (label, since) = COLLEAGUES.get()?.waits(slug, id)?;
    Some(json!({ "kind": "share", "label": label, "since": since }))
}

/// Whether what a ticket asks now is with the teammate that handed it out on the Chat page (`chatpage/decide.rs`, above this
/// crate), set when the board starts: until it leaves the question to the user, nothing shows or tells them of it.
pub static WITH_TEAMMATE: std::sync::OnceLock<Box<dyn Fn(&str, &str) -> bool + Send + Sync>> = std::sync::OnceLock::new();

pub fn with_teammate(slug: &str, id: &str) -> bool {
    WITH_TEAMMATE.get().is_some_and(|f| f(slug, id))
}

/// The live state a view needs, per ticket.
pub trait Live: Send + Sync {
    fn running(&self, slug: &str, id: &str) -> bool;
    fn holds_slot(&self, slug: &str, id: &str) -> bool;
    /// The board's working runs now (`Board.running(slug)`), for the boards list.
    fn board_running(&self, slug: &str) -> usize;
    /// The session's summary (`SessionSummary`), None when unknown.
    fn session(&self, session_id: &str) -> Option<Value>;
    /// The ticket's open huddle (`HostHuddle`), None without one.
    fn host(&self, slug: &str, id: &str) -> Option<Value>;
    fn devices(&self, slug: &str, id: &str) -> Value;
    /// `signInPause`: the run waits for the user to sign in to a site in a board browser, else null.
    fn sign_in_pause(&self, _slug: &str, _id: &str) -> Value {
        Value::Null
    }
    fn share_jobs(&self, slug: &str, id: &str) -> Vec<Value>;
    fn terminal_open(&self, slug: &str, id: &str) -> bool;
    fn folder_wait(&self, slug: &str, ticket: &Tk) -> bool;
    /// `folderShare`: `{others, offer}` while its run shares the folder with other running tickets, else null.
    fn folder_share(&self, _slug: &str, _ticket: &Tk) -> Value {
        Value::Null
    }
    /// `sameFiles`: `{others}` while its copy changes files another active ticket's copy changes too, else null.
    fn same_files(&self, _slug: &str, _id: &str) -> Value {
        Value::Null
    }
    /// The ticket's own runs and side calls so far (`spend.ticketSoon`).
    fn cost(&self, slug: &str, id: &str) -> f64;
    /// Its huddles' teammates' spend (`huddles.ticketSpend`).
    fn huddle_spend(&self, slug: &str, id: &str) -> f64;
    /// Its huddle teammates' session artifacts, by handle.
    fn teammate_artifacts(&self, slug: &str, id: &str) -> Vec<(String, Vec<Value>)>;
    /// The plan % it used, `{ claude: { fiveHour, week } }` (all windows added up, helpers included); null until known.
    fn plan(&self, _slug: &str, _id: &str) -> Value {
        Value::Null
    }
    /// A main ticket's feature total in plan %, the same shape.
    fn family_plan(&self, _slug: &str, _id: &str) -> Value {
        Value::Null
    }
}

/// Live state from the board's services (board mode).
pub struct ServicesLive {
    pub services: Services,
    pub spend: Arc<SpendIndex>,
}

impl ServicesLive {
    pub fn new(root: &Path, services: Services) -> ServicesLive {
        ServicesLive { services, spend: Arc::new(SpendIndex::new(DataDir::new(root.to_path_buf()))) }
    }
}

impl Live for ServicesLive {
    fn running(&self, slug: &str, id: &str) -> bool {
        self.services.runs.is_running(slug, id)
    }
    fn holds_slot(&self, slug: &str, id: &str) -> bool {
        self.services.runs.holds_slot(slug, id)
    }
    fn board_running(&self, slug: &str) -> usize {
        let runs = &self.services.runs;
        runs.running_tickets().iter().filter(|(s, id)| s == slug && runs.holds_slot(s, id)).count()
    }
    fn session(&self, session_id: &str) -> Option<Value> {
        self.services.sessions.summary(session_id)
    }
    fn host(&self, slug: &str, id: &str) -> Option<Value> {
        self.services.huddles.host_states(slug).remove(id)
    }
    fn devices(&self, slug: &str, id: &str) -> Value {
        self.services.devices.device_state(slug, id).unwrap_or(Value::Null)
    }
    fn sign_in_pause(&self, slug: &str, id: &str) -> Value {
        self.services.devices.sign_in_pause(slug, id).unwrap_or(Value::Null)
    }
    fn share_jobs(&self, slug: &str, id: &str) -> Vec<Value> {
        self.services.satellite.share_jobs(slug, id)
    }
    fn terminal_open(&self, slug: &str, id: &str) -> bool {
        self.services.devices.terminal_open(slug, id)
    }
    fn folder_wait(&self, slug: &str, ticket: &Tk) -> bool {
        self.services.runs.folder_wait(slug, &Value::Object(ticket.json.clone()))
    }
    fn folder_share(&self, slug: &str, ticket: &Tk) -> Value {
        self.services.runs.folder_share(slug, &Value::Object(ticket.json.clone()))
    }
    fn same_files(&self, slug: &str, id: &str) -> Value {
        crate::git::overlap::same_files(slug, id)
    }
    fn cost(&self, slug: &str, id: &str) -> f64 {
        self.spend.ticket(slug, id).cost_usd
    }
    fn huddle_spend(&self, slug: &str, id: &str) -> f64 {
        self.services.huddles.ticket_spend(slug, id)
    }
    fn plan(&self, slug: &str, id: &str) -> Value {
        PLAN_SHARES.get().map_or(Value::Null, |m| m.card(slug, id))
    }
    fn family_plan(&self, slug: &str, id: &str) -> Value {
        PLAN_SHARES.get().map_or(Value::Null, |m| m.family(slug, id))
    }
    fn teammate_artifacts(&self, slug: &str, id: &str) -> Vec<(String, Vec<Value>)> {
        self.services
            .huddles
            .teammates(slug, id)
            .into_iter()
            .map(|(handle, sid)| {
                let arts = match self.services.sessions.summary(&sid).and_then(|s| s.get("artifacts").cloned()) {
                    Some(Value::Array(a)) => a,
                    _ => Vec::new(),
                };
                (handle, arts)
            })
            .collect()
    }
}

/// Builds views; one per server (board mode) or per shadow check.
pub struct Viewer {
    pub index: Arc<Index>,
    pub comments: Arc<Comments>,
}

/// `t.workdir ?? t.worktree ?? p.path` as text.
fn coalesce(vals: &[Option<&Value>]) -> String {
    for v in vals {
        match v {
            None | Some(Value::Null) => continue,
            Some(Value::String(s)) => return s.clone(),
            Some(x) => return x.to_string(),
        }
    }
    "undefined".into()
}

/// `recoveryFor`: run errors the board offers a one-click fix for.
pub(super) fn recovery_for(error: Option<&str>) -> Value {
    const SESSION_OPEN_MSG: &str = "This ticket's chat is still open in a terminal. Exit it there (Ctrl+D or /exit), then try again.";
    let Some(e) = error.filter(|e| !e.is_empty()) else { return Value::Null };
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)No conversation found with session ID").expect("valid regex"));
    if re.is_match(e) {
        return "session_missing".into();
    }
    // Tickets saved by older boards keep the older words.
    if e == SESSION_OPEN_MSG || e.starts_with("This ticket's Claude session is still open in a terminal.") {
        return "session_open".into();
    }
    Value::Null
}

fn valid_chrome_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

/// `ownPicks`: a ticket's own browser list, else its old single Chrome setting.
fn own_picks(t: &Tk) -> Option<Value> {
    if let Some(Value::Array(a)) = t.get("browsers") {
        if !a.is_empty() {
            return Some(Value::Array(a.clone()));
        }
    }
    let chrome = t.s("chrome").filter(|c| !c.is_empty())?;
    if chrome == "ask" {
        return Some(json!([{ "kind": "ask" }]));
    }
    valid_chrome_id(chrome).then(|| json!([{ "kind": "chrome", "id": chrome }]))
}

/// `resolveBrowserPicks({id, parentId}, all, null)`: the nearest ticket above it (by plan links) that set browsers.
fn browsers_above(list: &BoardList, t: &Tk) -> Value {
    let mut seen = HashSet::new();
    seen.insert(t.id.clone());
    let mut up = t.parent_id.clone();
    while let Some(id) = up {
        let Some(cur) = list.get(&id) else { break };
        if let Some(p) = own_picks(cur) {
            return p;
        }
        if !seen.insert(cur.id.clone()) {
            break;
        }
        up = cur.parent_id.clone();
    }
    Value::Null
}

/// `legacyChrome`: the first Claude in Chrome pick of a list.
fn legacy_chrome(picks: &Value) -> Value {
    let Value::Array(a) = picks else { return Value::Null };
    match a.iter().find(|p| matches!(p.get("kind").and_then(Value::as_str), Some("ask") | Some("chrome"))) {
        None => Value::Null,
        Some(p) if p.get("kind").and_then(Value::as_str) == Some("ask") => "ask".into(),
        Some(p) => p.get("id").cloned().unwrap_or(Value::Null),
    }
}

/// The schedules' ids of a board (only asked when a session waits on deleting one).
pub fn schedule_ids(root: &Path, slug: &str) -> HashSet<String> {
    std::fs::read_dir(root.join("profiles").join(slug).join("schedules"))
        .map(|d| {
            d.flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| ckanban_core::json_dir::id_json(n))
                .map(|n| n.trim_end_matches(".json").to_string())
                .collect()
        })
        .unwrap_or_default()
}

/// A task of main ticket `t` that has no card of its own (and no card between it and `t`) would start now but waits
/// for the folder ("One ticket at a time in my folder"). Walks `t`'s own feature only (a sub-feature is its own card);
/// `folder_wait` answers at once for a task that isn't about to start, so a big family costs index lookups.
fn task_waits_for_folder(slug: &str, list: &BoardList, t: &Tk, live: &dyn Live) -> bool {
    feature_rows(list, &t.id).iter().any(|r| {
        let x = list.at(r.idx);
        if x.id == t.id || x.on_board() || x.status == "done" || !live.folder_wait(slug, x) {
            return false;
        }
        // Its card is `t`: no shown ticket between them.
        let mut cur = x;
        for _ in 0..8 {
            match parent_in(list, cur) {
                Some((p, _)) if list.at(p).id == t.id => return true,
                Some((p, _)) if !list.at(p).on_board() => cur = list.at(p),
                _ => return false,
            }
        }
        false
    })
}

/// What a ticket waits on the user for, before and after its snooze: (attention, snoozed).
pub fn attention_of(root: &Path, slug: &str, list: &BoardList, t: &Tk, live: &dyn Live, session: Option<&Value>) -> (Value, Value) {
    if let Some(a) = colleague_waits(slug, &t.id) {
        return (a, Value::Null);
    }
    let running = live.running(slug, &t.id);
    let host = live.host(slug, &t.id);
    let is_running = |x: &str| live.running(slug, x);
    let a = ticket_attention(list, t, session, running, host.as_ref(), &is_running, &|| schedule_ids(root, slug));
    let (a, z) = with_snooze(t, session, a, now_ms(), host.as_ref());
    if a.as_ref().is_some_and(|a| matches!(a.kind.as_str(), "questions" | "reply")) && with_teammate(slug, &t.id) {
        return (Value::Null, Value::Null);
    }
    (
        a.map(|a| a.to_json()).unwrap_or(Value::Null),
        z.map(|(a, until)| json!({ "attention": a.to_json(), "until": until })).unwrap_or(Value::Null),
    )
}

/// The review-size warning (`runloop/review_size.rs`): `{lines, files, limit}` while an open ticket's change is past the
/// board's limit as it is now, null otherwise (off, under it, Done, or never measured).
fn big_change(profile: &Map<String, Value>, t: &Tk) -> Value {
    let limit = crate::git::review_size::limit(profile);
    let size = t.get("changeSize");
    let lines = size.and_then(|s| s.get("lines")).and_then(Value::as_u64).unwrap_or(0);
    if limit == 0 || lines <= limit || t.status == "done" {
        return Value::Null;
    }
    let files = size.and_then(|s| s.get("files")).and_then(Value::as_u64).unwrap_or(0);
    json!({ "lines": lines, "files": files, "limit": limit })
}

impl Viewer {
    pub fn new(index: Arc<Index>) -> Viewer {
        Viewer { index, comments: Arc::new(Comments::default()) }
    }

    /// The ticket's `TicketView`. profile: the board's `profile.json`; list: the board's listing (families).
    /// people: its teammates (`Index::people`), taken once for a list.
    pub fn view(&self, slug: &str, profile: &Map<String, Value>, list: &BoardList, people: &super::desk::People, t: &Tk, live: &dyn Live) -> Map<String, Value> {
        let root = self.index.root();
        let id = t.id.as_str();
        let running = live.running(slug, id);
        let sid = t.s("sessionId").filter(|s| !s.is_empty());
        let session = if truthy(t.get("sessionId")) { sid.and_then(|s| live.session(s)) } else { None };
        let host = live.host(slug, id);
        let (attention, snoozed) = attention_of(root, slug, list, t, live, session.as_ref());
        let dir = self.index.ticket_dir(slug, id);
        let results = self.comments.ai(&dir);
        let links = collect_links(session.as_ref().and_then(|s| s.get("artifacts")), &live.teammate_artifacts(slug, id), &results, t.get("shareLinks"));
        let resume = match sid {
            Some(s) if truthy(t.get("sessionId")) => {
                // The command of the AI whose conversation this is (`provider::terminal`).
                let dir = coalesce(&[t.get("workdir"), t.get("worktree"), profile.get("path")]);
                Value::String(crate::provider::terminal::resume_command(crate::provider::terminal::session_ai(&t.json), &dir, s))
            }
            _ => Value::Null,
        };
        let huddle_works = !running && t.status != "in_progress" && huddle_busy(host.as_ref()) && huddle_ask(host.as_ref()).is_none();
        let above = if t.parent_id.is_some() { browsers_above(list, t) } else { Value::Null };
        let mut m = t.json.clone();
        if let Some(change) = people.who.as_deref().and_then(|w| super::desk::agent_change(t, w)) {
            m.extend(change);
        }
        m.insert("running".into(), running.into());
        m.insert("holdsSlot".into(), (running && live.holds_slot(slug, id)).into());
        m.insert("resumeCommand".into(), resume);
        m.insert("session".into(), session.clone().unwrap_or(Value::Null));
        m.insert("links".into(), links);
        m.insert("outputDir".into(), dir.join("outputs").to_string_lossy().into_owned().into());
        m.insert("shareJobs".into(), Value::Array(live.share_jobs(slug, id)));
        m.insert("canCopyFile".into(), (cfg!(target_os = "macos") || std::env::var("CKANBAN_OSASCRIPT_BIN").is_ok_and(|v| !v.is_empty())).into());
        m.insert("terminalOpen".into(), live.terminal_open(slug, id).into());
        m.insert("recovery".into(), if running { Value::Null } else { recovery_for(t.s("error")) });
        m.insert("devices".into(), live.devices(slug, id));
        // While its run (or a huddle helper working on it) waits for the user to sign in; the pause ends with the run.
        m.insert("signInPause".into(), live.sign_in_pause(slug, id));
        m.insert("chromeAbove".into(), legacy_chrome(&above));
        m.insert("browsersAbove".into(), above);
        m.insert("folderWait".into(), live.folder_wait(slug, t).into());
        // On every card, null when it doesn't share the folder: the board merges each update into the card it has, so
        // the pill goes once its sharing ends. A main ticket shares through its tasks' runs too, while not running
        // itself. A finished ticket with no run is skipped at once (most of a big board).
        let share = if t.status == "done" && !running { Value::Null } else { live.folder_share(slug, t) };
        m.insert("folderShare".into(), share);
        // Kept in memory by the background pass (`git::overlap`, runs sharing the board's folder only); null for every card it found nothing for. Another card
        // moved out of In Progress or Review since that pass is left out (its status from the in-memory list).
        let same = if t.status == "in_progress" || t.status == "review" {
            crate::git::overlap::still_active(live.same_files(slug, id), |o| list.get(o).map(|x| x.status.as_str()))
        } else {
            Value::Null
        };
        m.insert("sameFiles".into(), same);
        m.insert("bigChange".into(), big_change(profile, t));
        let user_wait = if t.parent_id.is_some() && !is_complete(t) { user_wait_reason(t, session.as_ref()).map(Value::String).unwrap_or(Value::Null) } else { Value::Null };
        m.insert("userWait".into(), user_wait);
        let mut desk = super::desk::block(list, t, profile, people, running, host.as_ref(), &attention);
        let been = super::desk::been(t, &people.sits(list, t, profile), people, running);
        if !been.is_empty() {
            desk.insert("been".into(), Value::Array(been));
        }
        m.insert("desk".into(), Value::Object(desk));
        m.shift_remove(super::desk::UNDO);
        m.insert("attention".into(), attention);
        if let Some(on) = COLLEAGUES.get().and_then(|c| c.shared(slug, id)) {
            m.insert("shared".into(), on.into());
        }
        m.insert("snoozed".into(), snoozed);
        m.insert("huddleBusy".into(), huddle_works.into());
        let line = match (&host, huddle_works) {
            (Some(h), true) => {
                let n = |k: &str| h.get(k).filter(|v| !v.is_null()).cloned();
                json!({
                    "working": n("helpersWorking").or(n("working")).unwrap_or(Value::Null),
                    "helpers": n("helpers").or(n("working")).unwrap_or(Value::Null),
                    "findings": n("findings").unwrap_or(json!(0)),
                })
            }
            _ => Value::Null,
        };
        m.insert("huddleLine".into(), line);
        let shows_cost = running || t.status == "in_progress" || t.status == "review";
        let cost = if shows_cost { num(live.cost(slug, id) + live.huddle_spend(slug, id)) } else { Value::Null };
        m.insert("costUsd".into(), cost);
        // Plan % where the card shows cost (`plan.rs`, worked out in the background; null until then).
        m.insert("planUsed".into(), if shows_cost { live.plan(slug, id) } else { Value::Null });
        let run = |x: &str| live.running(slug, x);
        if t.main {
            // A hidden task of this card waits for the folder: the card the user sees says so.
            let wait = t.status != "done" && t.on_board() && task_waits_for_folder(slug, list, t, live);
            m.insert("taskFolderWait".into(), wait.into());
            m.insert("familyWorking".into(), family_working(list, id, &run).into());
            m.insert("stepsRunning".into(), steps_running(list, id, &run).into());
            let card = if list.get(id).is_some_and(|x| x.main) { family_card(list, id, &run) } else { None };
            let card = card.map(|mut c| {
                if let Value::Object(o) = &mut c {
                    o.insert("plan".into(), live.family_plan(slug, id));
                }
                c
            });
            m.insert("familyCard".into(), card.unwrap_or(Value::Null));
            if let Some((up, _)) = t.parent_link() {
                let sub = self.index.ticket(slug, up).and_then(|u| feature_root(list, &u.id)).map(|i| json!({ "id": list.at(i).id, "title": list.at(i).title }));
                m.insert("subFeatureOf".into(), sub.unwrap_or(Value::Null));
            }
        }
        if t.tool {
            let main = main_of(list, t).map(|i| json!({ "id": list.at(i).id, "title": list.at(i).title }));
            m.insert("mainTicket".into(), main.unwrap_or(Value::Null));
        }
        m
    }
}

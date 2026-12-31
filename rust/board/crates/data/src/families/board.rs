//! `Families`: the board's family, plan and feature-status calls (`board-families.ts`, `board-plans.ts`,
//! `board-main.ts` without git and runs, `board-features.ts`), applied through the ticket writes (`Tickets`).
//!
//! What needs a run (waking a main ticket, starting Ready work, a Planning interview, notifications) goes through
//! `PlanRuns`, which the run loop (R7a) fills in; until then its stand-in does nothing, so a plan moves its tool
//! tickets to Ready and records what it would tell its main ticket, and nothing runs. Blocking: call from a blocking
//! thread (the routes and hooks run there).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use parking_lot::{Mutex, ReentrantMutex, RwLock};
use serde_json::{Map, Value, json};

use super::plan::{ASKED_IN_WORDS, wakes_beside_question, children, family_sig, finished_line, kid_waits_on_user, late_problem, trouble, loop_task, loop_task_needs_user, or_empty, waits_to_start, WOKE_FROM_DONE, plan_problem, plan_step, progress_step, result_sig, resumed_line, seen_after_stuck, stuck_cleared, wake_table, NOTES_FILE, REPORT_FILE, RESULTS_KEEP};
use super::rules::{MAX_LEVEL, Moved, groups_of, is_feature, link_problem, next_round_title, subtree_ids, would_loop, without_plan_link};
use super::status::{
    FEATURE_TRAILER, SAVED_CHANGES_FILE, STATUS_NOTE_MAX, SubFacts, apply_patch, read_status, saved_changes_markdown, status_md, status_facts,
    status_sections, write_status,
};
use crate::index::attention::{asks_user, is_complete, oldest_step, ticket_attention, tracking_on, user_wait_reason, you_waiting};
use crate::index::family::{family_below, feature_root, feature_rows, main_of, parent_in, working_in_family};
use crate::index::routes::Reads;
use crate::index::store::BoardList;
use crate::index::text::{js_trim, len16, slice16};
use crate::index::ticket::Tk;
use crate::index::view::schedule_ids;
use crate::runs::activity_digest::ActivityDigests;
use crate::tickets::rights::is_manager;
use crate::tickets::writer::{Refusal, Tickets, now};

/// A plan's wait before it wakes its main ticket with new events (`planWakeDelayMs`), so results arriving together
/// make one wake.
const PLAN_WAKE_DELAY_MS: u64 = 3000;
/// How long a feature's saved changes list is reused before it is read again (`CHANGES_TTL_MS`).
const CHANGES_TTL_MS: f64 = 60_000.0;
/// The refusal code `change` uses inside `update_with` for "leave the file as it is" (never an answer's status).
const UNCHANGED: u16 = 0;
/// Passes in a row on one board before it stops going again (each new change starts another): plans that keep
/// changing under the pass can't hold the thread.
const MAX_PASS_ROUNDS: usize = 50;

/// What the plan engine needs of the run loop (R7a). The stand-in starts nothing.
pub trait PlanRuns: Send + Sync {
    /// Starts the planner's wake run with `text` (act mode, raw); return_to: where a tool group's card goes after.
    fn wake(&self, _slug: &str, _id: &str, _text: String, _return_to: Option<String>) {}
    /// Work in Ready may start (`dispatch`).
    fn dispatch(&self, _slug: &str) {}
    /// A fresh chat before a wake when the session is too big (`autoFresh`).
    fn auto_fresh(&self, _slug: &str, _id: &str) {}
    /// A ticket moved from Planning to work may start the work in a fresh chat (see `RunLoop::fresh_for_work`).
    fn fresh_for_work(&self, _slug: &str, _id: &str, _choice: Option<bool>) {}
    /// See `RunLoop::fix_design`.
    fn fix_design(&self, _slug: &str, _id: &str) -> bool {
        false
    }
    /// A ticket moved to Planning starts its interview (`autoRefine`).
    fn auto_refine(&self, _slug: &str, _id: &str) {}
    /// A notification for the user (`notify`).
    fn notify(&self, _title: &str, _body: &str, _slug: &str, _id: &str) {}
}

pub struct NoRuns;
impl PlanRuns for NoRuns {}

/// What `gather` did.
pub struct Gathered {
    pub gathered: Vec<Arc<Tk>>,
    pub moved_up: Vec<Value>,
    pub skipped: Vec<Value>,
    pub group: Option<Arc<Tk>>,
    pub kept: Vec<Value>,
}

/// `featureStatus`' answer.
pub struct FeatureStatus {
    pub top: Arc<Tk>,
    pub feature: bool,
    pub saved: Option<Map<String, Value>>,
    pub facts: Map<String, Value>,
    pub path: PathBuf,
}

impl FeatureStatus {
    /// The route's answer: topId, title, feature, saved, facts, sections, path.
    pub fn to_json(&self) -> Map<String, Value> {
        let sections: Vec<Value> = status_sections(self.saved.as_ref(), &self.facts)
            .into_iter()
            .map(|(key, label, text)| json!({ "key": key, "label": label, "text": text }))
            .collect();
        let mut m = Map::new();
        m.insert("topId".into(), self.top.id.clone().into());
        m.insert("title".into(), self.top.title.clone().into());
        m.insert("feature".into(), self.feature.into());
        m.insert("saved".into(), self.saved.clone().map(Value::Object).unwrap_or(Value::Null));
        m.insert("facts".into(), Value::Object(self.facts.clone()));
        m.insert("sections".into(), Value::Array(sections));
        m.insert("path".into(), self.path.to_string_lossy().into_owned().into());
        m
    }
}

struct ChangesEntry {
    at: f64,
    sig: String,
    value: Value,
}

pub struct Families {
    pub tickets: Arc<Tickets>,
    pub reads: Arc<Reads>,
    runs: RwLock<Arc<dyn PlanRuns>>,
    me: Weak<Families>,
    advancing: Mutex<HashSet<String>>,
    again: Mutex<HashSet<String>>,
    wake_due: Mutex<HashMap<String, f64>>,
    /// One status.json read-change-write at a time.
    status_lock: Mutex<()>,
    /// Per board: one family link (check and write) at a time, so two opposite links can't both pass the loop and
    /// level checks. Reentrant: gather links through set_part_of. Taken before the board's write lock, never under
    /// it or in a plan pass.
    links: Mutex<HashMap<String, Arc<ReentrantMutex<()>>>>,
    changes: Mutex<HashMap<String, ChangesEntry>>,
    changes_checks: Mutex<HashSet<String>>,
    digests: Arc<ActivityDigests>,
    stopping: std::sync::atomic::AtomicBool,
    landing: std::sync::OnceLock<Arc<crate::git::landing::Git>>,
}

fn one(k: &str, v: Value) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert(k.into(), v);
    m
}

fn msg((_, e): Refusal) -> String {
    e
}

/// The plan of `t`'s parent already took in `t`'s newest result (`seen`): its AI was told, or knew when the card moved.
fn told(parent: Option<&Tk>, t: &Tk) -> bool {
    let seen = parent.and_then(|p| p.get("plan")).and_then(|p| p.get("seen")).and_then(|s| s.get(&t.id)).and_then(Value::as_str);
    seen.is_some() && result_sig(t).as_deref() == seen
}

/// The plan in a ticket's front matter (`t.plan`, when set).
fn plan_in(meta: &Map<String, Value>) -> Option<Map<String, Value>> {
    meta.get("plan").filter(|p| ckanban_core::jsnum::truthy(Some(p))).and_then(Value::as_object).cloned()
}

/// The note when a ticket in Done goes back to Review because its run asked the user something.
/// The longest question kept from a reply (`ASKED_IN_WORDS`), in characters.
const ASKED_MAX: usize = 1500;

/// The end of a reply, where its question is, as `ASKED_IN_WORDS` keeps it. None: the reply is empty.
pub fn question_end(said: &str) -> Option<String> {
    let said = js_trim(said);
    let cut = said.chars().count().saturating_sub(ASKED_MAX);
    let end: String = said.chars().skip(cut).collect();
    (!end.is_empty()).then(|| if cut > 0 { format!("…{end}") } else { end })
}
pub const UNPARKED_ASKING: &str = "Moved back from Done: it asks you a question.";
/// The note when a ticket in Done goes back to Review because its follow-up's run failed or couldn't start.
pub const UNPARKED_FAILED: &str = "Moved back from Done: its follow-up failed.";
/// The chat note when a main ticket starts running as one session (`make_one_session`).
pub const ONE_SESSION_NOTE: &str = "This ticket will run in one session without separate tasks.";

/// Why a ticket can't switch to one session: only a main ticket with no tickets in its family may (the same family
/// check `role_of` uses for "it already has tickets in its family"), and not one inside another feature.
pub fn one_session_refusal(list: &BoardList, t: &Tk) -> Option<String> {
    if !t.main {
        return Some(format!("\"{}\" is not a main ticket: it already runs as one session", t.title));
    }
    // A sub-feature would become a plain card inside the feature above it, counted as one of its tasks.
    if t.parent_link().is_some() {
        return Some(format!("\"{}\" is part of another feature, so it stays a main ticket there", t.title));
    }
    if feature_rows(list, &t.id).len() > 1 {
        return Some(format!("\"{}\" already has tickets in its family, so it stays a main ticket and its tasks do the work", t.title));
    }
    None
}

/// What a main ticket becomes when it runs as one session: plain, without its plan, status time or start point, and
/// marked so its next work run gets the plain first-run prompt. It keeps the board's effort its session used, written
/// onto the ticket only when it has none of its own.
pub fn one_session_patch(t: &Tk, profile: Option<&Map<String, Value>>) -> Map<String, Value> {
    let text = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let mut p = Map::new();
    p.insert("main".into(), false.into());
    for k in ["plan", "statusAt", "startSha", "oneSessionAsked"] {
        p.insert(k.into(), Value::Null);
    }
    p.insert("oneSessionStart".into(), true.into());
    if text(t.get("effort")).is_none()
        && let Some(e) = profile.and_then(|p| text(p.get("effort")))
    {
        p.insert("effort".into(), e.into());
    }
    p
}

/// The same plan, compared as JSON text (a number written and read back may differ in its Rust form only).
fn same_plan(a: Option<&Map<String, Value>>, b: Option<&Map<String, Value>>) -> bool {
    let text = |m: Option<&Map<String, Value>>| m.map(|m| crate::runs::js::stringify(&Value::Object(m.clone())));
    text(a) == text(b)
}

/// `closePlan`'s fields on a plan.
fn closed(mut plan: Map<String, Value>) -> Map<String, Value> {
    plan.insert("state".into(), "done".into());
    plan.insert("awaiting".into(), Value::Null);
    plan.insert("reason".into(), Value::Null);
    plan.insert("inbox".into(), json!([]));
    plan.insert("finishedAt".into(), now().into());
    plan
}

fn now_ms() -> f64 {
    ckanban_core::time::now_ms() as f64
}

impl Families {
    pub fn new(tickets: Arc<Tickets>, reads: Arc<Reads>) -> Arc<Families> {
        Arc::new_cyclic(|me| Families {
            tickets,
            reads,
            runs: RwLock::new(Arc::new(NoRuns)),
            me: me.clone(),
            advancing: Mutex::default(),
            again: Mutex::default(),
            wake_due: Mutex::default(),
            status_lock: Mutex::new(()),
            links: Mutex::default(),
            changes: Mutex::default(),
            changes_checks: Mutex::default(),
            digests: ActivityDigests::new(),
            stopping: Default::default(),
            landing: Default::default(),
        })
    }

    /// The run loop's side (R7a).
    pub fn set_runs(&self, runs: Arc<dyn PlanRuns>) {
        *self.runs.write() = runs;
    }
    fn runs(&self) -> Arc<dyn PlanRuns> {
        self.runs.read().clone()
    }
    /// R6's merge into main and landing, for `merge-into-main` and `land`.
    pub fn set_landing(&self, git: Arc<crate::git::landing::Git>) {
        let _ = self.landing.set(git);
    }
    pub fn landing(&self) -> Option<Arc<crate::git::landing::Git>> {
        self.landing.get().cloned()
    }

    /// The run loop's side as set now (the hooks call it).
    pub fn runs_handle(&self) -> Arc<dyn PlanRuns> {
        self.runs()
    }

    /// No plan moves on and no background job starts from now on (the board is stopping).
    pub fn shutdown(&self) {
        self.stopping.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    fn stopping(&self) -> bool {
        self.stopping.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn get(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.tickets.get(slug, id)
    }
    /// The board's family link lock (see `links`).
    fn link_lock(&self, slug: &str) -> Arc<ReentrantMutex<()>> {
        self.links.lock().entry(slug.to_string()).or_default().clone()
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        self.tickets.list(slug)
    }
    fn not_found(id: &str) -> String {
        format!("ticket {id} not found")
    }
    fn patch(&self, slug: &str, id: &str, p: Map<String, Value>) -> Result<Arc<Tk>, String> {
        self.tickets.patch(slug, id, p).map_err(msg)
    }
    fn note(&self, slug: &str, id: &str, text: &str) {
        self.tickets.note(slug, id, text);
    }
    pub fn is_running(&self, slug: &str, id: &str) -> bool {
        self.reads.live.running(slug, id)
    }
    fn session(&self, t: &Tk) -> Option<Value> {
        t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.reads.live.session(s))
    }
    fn profile(&self, slug: &str) -> Option<Map<String, Value>> {
        ckanban_core::DataDir::new(self.tickets.root().to_path_buf()).profile(slug).map(|p| p.record.0)
    }
    /// `outputsDir`: the ticket's outputs folder, made if missing.
    pub fn outputs_dir(&self, slug: &str, id: &str) -> PathBuf {
        let d = self.tickets.ticket_dir(slug, id).join("outputs");
        let _ = std::fs::create_dir_all(&d);
        d
    }
    fn outputs_path(&self, slug: &str, id: &str) -> PathBuf {
        self.tickets.ticket_dir(slug, id).join("outputs")
    }

    /// The ticket as the board shows it (`view`).
    pub fn view(&self, slug: &str, t: &Tk) -> Value {
        let p = self.profile(slug).unwrap_or_default();
        let list = self.list(slug);
        Value::Object(self.reads.viewer.view(slug, &p, &list, &self.reads.index.people(slug), t, &*self.reads.live))
    }

    // ---- Families (board-families.ts) ----

    /// `setPartOf`: links id under parent (None unlinks). via "chat": the parent's chat made it. subtree false: only
    /// its own depth is checked (gather moves deeper tickets up itself).
    pub fn set_part_of(&self, slug: &str, id: &str, parent: Option<&str>, via: Option<&str>, subtree: bool) -> Result<Arc<Tk>, String> {
        let lock = self.link_lock(slug);
        let _links = lock.lock();
        let mut t = self.get(slug, id).ok_or_else(|| Self::not_found(id))?;
        if let Some(parent) = parent {
            let p = self.get(slug, parent).ok_or_else(|| Self::not_found(parent))?;
            let without = without_plan_link(&self.list(slug), id);
            if would_loop(&without, id, parent) {
                return Err(if parent == id {
                    format!("\"{}\" can't be part of itself", t.title)
                } else {
                    format!("\"{}\" is already inside \"{}\", so \"{}\" can't go under it.", p.title, t.title, t.title)
                });
            }
            if let Some(problem) = link_problem(&without, &Moved { id, title: &t.title, main: None }, parent, subtree) {
                return Err(problem);
            }
        }
        // The ticket as it was: whether it was a task decides below (clearing the plan link alone makes a task with no
        // other parent a normal ticket).
        let was_tool = t.tool;
        if t.parent_id.as_deref().is_some_and(|p| Some(p) != parent) {
            // The new parent goes in first, so the file never holds a task with no parent (which loads as a normal
            // ticket) between the two writes.
            // Refused before anything is written (a sibling depends on it), so a refusal leaves the file as it was.
            if let Some(why) = crate::tickets::writer::release_refusal(&self.list(slug), &t) {
                return Err(why);
            }
            if let Some(parent) = parent {
                self.patch(slug, id, one("partOf", Value::from(parent)))?;
            }
            match self.tickets.update(slug, id, &one("parentId", Value::Null), false) {
                Ok(n) => t = n,
                Err(e) => {
                    // Refused all the same (a sibling started depending on it meanwhile): the link goes back.
                    if parent.is_some() {
                        let _ = self.patch(slug, id, one("partOf", t.get("partOf").cloned().unwrap_or(Value::Null)));
                    }
                    return Err(msg(e));
                }
            }
        }
        let mut patch = Map::new();
        patch.insert("partOf".into(), parent.map(Value::from).unwrap_or(Value::Null));
        patch.insert("partOfVia".into(), if parent.is_some() { via.map(Value::from).unwrap_or(Value::Null) } else { Value::Null });
        patch.insert("parentSuggestion".into(), Value::Null);
        patch.insert("parentChecked".into(), true.into());
        if parent.is_none() && was_tool {
            patch.extend(self.own_work_patch(slug, &t, false));
        }
        let made_from = t.s("madeFrom").filter(|s| !s.is_empty());
        if !t.tool && made_from.is_some() && t.part_of.as_deref() == made_from && parent != made_from && t.is("startFrom") && !t.is("worktree") {
            patch.insert("startFrom".into(), Value::Null);
        }
        if parent.is_some() && t.parent_id.as_deref() == parent {
            patch.insert("partOf".into(), Value::Null);
            patch.insert("partOfVia".into(), Value::Null);
        }
        self.patch(slug, id, patch)
    }

    /// `ownWorkPatch`: what a task becomes when it stops being one.
    pub fn own_work_patch(&self, slug: &str, t: &Tk, main: bool) -> Map<String, Value> {
        let list = self.list(slug);
        let has_tasks = family_below(&list, &t.id).into_iter().any(|i| list.at(i).id != t.id && list.at(i).tool);
        let mut p = Map::new();
        p.insert("tool".into(), false.into());
        p.insert("showOnBoard".into(), Value::Null);
        if main || has_tasks {
            p.insert("main".into(), true.into());
        }
        p
    }

    /// `makeOneSession`: a main ticket with no tasks becomes a plain ticket that does the work itself, in the same
    /// copy of the project and the same session. Refused once it has tickets in its family. Callers make sure
    /// no run of the ticket is going on (its edit tools are fixed when a run starts).
    pub fn make_one_session(&self, slug: &str, id: &str) -> Result<Arc<Tk>, String> {
        let lock = self.link_lock(slug);
        let _links = lock.lock();
        let t = self.get(slug, id).ok_or_else(|| Self::not_found(id))?;
        let list = self.list(slug);
        if let Some(why) = one_session_refusal(&list, &t) {
            return Err(why);
        }
        let profile = self.profile(slug);
        let out = self.patch(slug, id, one_session_patch(&t, profile.as_ref()))?;
        self.note(slug, id, ONE_SESSION_NOTE);
        Ok(out)
    }

    /// Why the ticket can't run as one session now (None: it can).
    pub fn one_session_refused(&self, slug: &str, id: &str) -> Option<String> {
        let Some(t) = self.get(slug, id) else { return Some(Self::not_found(id)) };
        one_session_refusal(&self.list(slug), &t)
    }

    /// `makeOwnWork`: a task becomes a main ticket with its own card and chat (a sub-feature while still linked).
    pub fn make_own_work(&self, slug: &str, id: &str) -> Result<Arc<Tk>, String> {
        let lock = self.link_lock(slug);
        let _links = lock.lock();
        let t = self.get(slug, id).ok_or_else(|| Self::not_found(id))?;
        if !t.tool {
            return Err(format!("\"{}\" is already its own work", t.title));
        }
        if self.is_running(slug, id) {
            return Err(format!("\"{}\" is working right now: make it its own work once its run ends", t.title));
        }
        let list = self.list(slug);
        let was = main_of(&list, &t).map(|i| list.tickets[i].clone());
        let parent = t.parent_link().and_then(|(p, _)| list.get(p).cloned());
        if let Some(parent) = &parent {
            let without = without_plan_link(&list, id);
            if let Some(problem) = link_problem(&without, &Moved { id, title: &t.title, main: Some(true) }, &parent.id, true) {
                if let Some(sub) = feature_root(&list, &parent.id).map(|i| list.at(i)).filter(|s| s.main && s.parent_link().is_some()) {
                    return Err(format!(
                        "\"{}\" can't become its own work here: it is inside the sub-feature \"{}\", and a sub-feature can't hold another sub-feature. Unlink it first to make it top-level work.",
                        t.title, sub.title
                    ));
                }
                return Err(format!("{problem} Unlink it instead to make it its own work at the top of the board."));
            }
            if t.parent_id.is_some() {
                self.tickets.update(slug, id, &one("parentId", Value::Null), false).map_err(msg)?;
            }
        }
        let mut p = self.own_work_patch(slug, &t, true);
        if let Some(parent) = &parent {
            p.insert("partOf".into(), parent.id.clone().into());
            p.insert("partOfVia".into(), Value::Null);
        }
        let out = self.patch(slug, id, p)?;
        match &parent {
            Some(parent) => self.note(
                slug,
                id,
                &format!("Made its own work: a sub-feature of \"{}\" with its own card and chat. Tasks under it report here.", parent.title),
            ),
            None => self.note(slug, id, "Made its own work: its own card and chat on the board."),
        }
        if let Some(was) = was.filter(|w| w.id != id) {
            let sub = parent.as_ref().map(|p| format!(", a sub-feature of \"{}\"", p.title)).unwrap_or_default();
            self.note(slug, &was.id, &format!("\"{}\" ({}) is now its own work{sub}: its results go to its own chat.", t.title, t.id));
        }
        Ok(out)
    }

    /// `setShowOnBoard`: a task gets a card (on) or lives in its feature only (off); a gathered card can be hidden too.
    pub fn set_show_on_board(&self, slug: &str, id: &str, on: bool) -> Result<Arc<Tk>, String> {
        let t = self.get(slug, id).ok_or_else(|| Self::not_found(id))?;
        if t.tool {
            return self.patch(slug, id, one("showOnBoard", if on { true.into() } else { Value::Null }));
        }
        if on {
            return if t.show_false { self.patch(slug, id, one("showOnBoard", Value::Null)) } else { Ok(t) };
        }
        if t.main {
            let sub = if t.parent_link().is_some() { " (a sub-feature)" } else { "" };
            return Err(format!("\"{}\" is a main ticket{sub}: it keeps its own card on the board", t.title));
        }
        if matches!(t.kind.as_deref(), Some("group" | "round")) {
            return Err(format!("\"{}\" is a group of its feature: it keeps its own card on the board", t.title));
        }
        let list = self.list(slug);
        let top = feature_root(&list, id).map(|i| list.at(i).id.clone());
        if !t.hideable_card() || top.is_none() || top.as_deref() == Some(id) {
            return Err(format!(
                "\"{}\" isn't part of a feature: only a task or a card gathered into a feature can be hidden from the board",
                t.title
            ));
        }
        self.patch(slug, id, one("showOnBoard", false.into()))
    }

    /// Cards a plain ticket's own run made "as part of" itself before such cards became its tasks: each unfinished one
    /// (Ready, In Progress, Review) becomes a task of that ticket, and the ticket a main ticket, so they leave the board
    /// and report to its chat. Proof the run made it: linked from that ticket's chat (`partOfVia: chat`) and its
    /// "Created by the run of" note. Cards filed by hand, done or parked in Backlog, cards under another feature's
    /// ticket and anything with tickets under it stay as they are. Reads the board's index, and only the comments of
    /// the few cards that match. Returns the cards it changed.
    pub fn own_cards_to_tasks(&self, slug: &str) -> Vec<String> {
        let lock = self.link_lock(slug);
        let _g = lock.lock();
        let list = self.list(slug);
        let linked: HashSet<&str> = list.tickets.iter().filter_map(|t| t.parent_link().map(|(p, _)| p)).collect();
        let plain_parent = |id: &str| {
            // Only a plain ticket: a card under a main ticket is that ticket's business (it may have been made before the
            // ticket became main, and the user already sees it there).
            list.get(id).is_some_and(|p| !is_manager(p) && !p.tool && !p.corrupt && p.parent_link().is_none())
        };
        let picks: Vec<(String, String)> = list
            .tickets
            .iter()
            .filter(|t| {
                t.part_of_chat
                    && !t.tool
                    && !t.main
                    && !t.corrupt
                    && t.parent_id.is_none()
                    && !matches!(t.kind.as_deref(), Some("group" | "round"))
                    && matches!(t.status.as_str(), "ready" | "in_progress" | "review")
                    && !linked.contains(t.id.as_str())
                    && t.part_of.as_deref().is_some_and(plain_parent)
            })
            .map(|t| (t.id.clone(), t.part_of.clone().unwrap_or_default()))
            .collect();
        drop(list);
        let mut done = Vec::new();
        for (id, parent) in picks {
            let made_by_run = format!("Created by the run of {parent} (");
            if !self.tickets.comments(slug, &id).iter().any(|c| c.get("text").and_then(Value::as_str).is_some_and(|t| t.starts_with(&made_by_run))) {
                continue;
            }
            // Read again: a run may have changed either since the listing.
            let (Some(t), Some(p)) = (self.get(slug, &id), self.get(slug, &parent)) else { continue };
            if t.tool || t.part_of.as_deref() != Some(parent.as_str()) || p.tool {
                continue;
            }
            if !p.main {
                if self.patch(slug, &parent, one("main", true.into())).is_err() {
                    continue;
                }
                self.note(slug, &parent, "Became a main ticket: cards its run made as part of it are its tasks now, so they report here.");
            }
            let mut patch = Map::new();
            patch.insert("tool".into(), true.into());
            patch.insert("parentId".into(), parent.clone().into());
            patch.insert("partOf".into(), Value::Null);
            patch.insert("partOfVia".into(), Value::Null);
            patch.insert("showOnBoard".into(), Value::Null);
            if self.patch(slug, &id, patch).is_err() {
                continue;
            }
            self.note(slug, &id, &format!("Now a task of {parent} (\"{}\"): its run made this card as part of it, so it leaves the board and its questions and result go to that ticket's chat.", p.title));
            self.ensure_plan(slug, &parent);
            done.push(id);
        }
        done
    }

    /// `placeInFeature`: a new round is titled "Testing round N" and goes under its feature's top; a new ticket under
    /// another must keep the family rules.
    pub fn place_in_feature(&self, slug: &str, input: &mut Map<String, Value>) -> Result<(), String> {
        let list = self.list(slug);
        let text = |k: &str| input.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let parent = text("partOf").or_else(|| text("parentId"));
        if input.get("kind").and_then(Value::as_str) == Some("round") {
            let top = parent.as_deref().and_then(|p| feature_root(&list, p)).map(|i| list.at(i).id.clone());
            input.insert("title".into(), next_round_title(&list, top.as_deref()).into());
            if let Some(top) = top.filter(|t| Some(t) != parent.as_ref()) {
                input.insert("partOf".into(), top.into());
                input.shift_remove("partOfVia");
            }
            return Ok(());
        }
        let Some(parent) = parent else { return Ok(()) };
        let title = input.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        let main = ckanban_core::jsnum::truthy(input.get("main"));
        match link_problem(&list, &Moved { id: "\u{0}new", title: &title, main: Some(main) }, &parent, true) {
            Some(p) => Err(p),
            None => Ok(()),
        }
    }

    /// `gather`: tickets into the feature, under one of its groups (an existing one, "new" for a new group named
    /// new_group) or the feature itself. Their own tickets deeper than MAX_LEVEL move up beside them.
    pub fn gather(&self, slug: &str, feature_id: &str, items: &[(String, Option<String>)], new_group: Option<&str>, by: Option<&str>, hide: bool) -> Result<Gathered, String> {
        let lock = self.link_lock(slug);
        let _links = lock.lock();
        let top = {
            let list = self.list(slug);
            feature_root(&list, feature_id).map(|i| list.tickets[i].clone()).ok_or_else(|| Self::not_found(feature_id))?
        };
        let mut group: Option<Arc<Tk>> = None;
        if items.iter().any(|(_, g)| g.as_deref() == Some("new")) {
            let title = new_group.map(js_trim).filter(|s| !s.is_empty()).unwrap_or("New group");
            let mut input = Map::new();
            input.insert("title".into(), title.into());
            input.insert("body".into(), "".into());
            input.insert("status".into(), "backlog".into());
            input.insert("mode".into(), "auto".into());
            input.insert("kind".into(), "group".into());
            input.insert("partOf".into(), top.id.clone().into());
            group = Some(self.tickets.create(slug, input).map_err(msg)?);
        }
        let groups: HashSet<String> = {
            let list = self.list(slug);
            groups_of(&list, &top.id).into_iter().map(|i| list.at(i).id.clone()).collect()
        };
        let mut out = Gathered { gathered: Vec::new(), moved_up: Vec::new(), skipped: Vec::new(), group: group.clone(), kept: Vec::new() };
        let skip = |out: &mut Gathered, id: &str, reason: String| out.skipped.push(json!({ "id": id, "reason": reason }));
        for (item_id, item_group) in items {
            let target = match item_group.as_deref() {
                Some("new") => group.as_ref().map(|g| g.id.clone()).unwrap_or_default(),
                Some(g) => g.to_string(),
                None => top.id.clone(),
            };
            let Some(t) = self.get(slug, item_id) else {
                skip(&mut out, item_id, "not found".into());
                continue;
            };
            if t.id == top.id {
                skip(&mut out, &t.id, "that is the feature itself".into());
                continue;
            }
            if target != top.id && !groups.contains(&target) {
                skip(&mut out, &t.id, format!("{target} is not a group of this feature"));
                continue;
            }
            let own: HashSet<String> = subtree_ids(&self.list(slug), &t.id).into_iter().collect();
            let r: Result<(), String> = (|| {
                if t.parent_link().map(|(p, _)| p) != Some(target.as_str()) {
                    self.set_part_of(slug, &t.id, Some(&target), None, false)?;
                }
                let now_t = self.get(slug, &t.id).ok_or_else(|| Self::not_found(&t.id))?;
                if hide && !now_t.tool {
                    if let Err(e) = self.set_show_on_board(slug, &t.id, false) {
                        out.kept.push(json!({ "id": t.id, "reason": e }));
                    }
                }
                out.gathered.push(self.get(slug, &t.id).ok_or_else(|| Self::not_found(&t.id))?);
                let under = if target != top.id {
                    format!(", under \"{}\"", self.get(slug, &target).map(|g| g.title.clone()).unwrap_or_else(|| "undefined".into()))
                } else {
                    String::new()
                };
                let by = by.map(|b| format!(" {b}")).unwrap_or_default();
                self.note(slug, &t.id, &format!("Gathered into the feature \"{}\" ({}){under}{by}.", top.title, top.id));
                Ok(())
            })();
            if let Err(e) = r {
                skip(&mut out, &t.id, e);
                continue;
            }
            for _ in 0..500 {
                let list = self.list(slug);
                let rows = feature_rows(&list, &top.id);
                let Some(deep) = rows.iter().position(|r| own.contains(&list.at(r.idx).id) && r.depth > MAX_LEVEL) else { break };
                let Some(anc) = rows[..deep].iter().rev().find(|r| r.depth == 1) else { break };
                let (d, a) = (list.tickets[rows[deep].idx].clone(), list.tickets[anc.idx].clone());
                let mut p = Map::new();
                p.insert("partOf".into(), a.id.clone().into());
                p.insert("partOfVia".into(), Value::Null);
                self.patch(slug, &d.id, p)?;
                out.moved_up.push(json!({ "id": d.id, "title": d.title, "to": a.id }));
                self.note(
                    slug,
                    &d.id,
                    &format!("Moved up under \"{}\" so the feature \"{}\" stays at most {MAX_LEVEL} levels deep.", a.title, top.title),
                );
            }
        }
        if !out.gathered.is_empty() {
            let n = out.gathered.len();
            let titles: Vec<String> = out.gathered.iter().map(|t| format!("\"{}\"", t.title)).collect();
            let by = by.map(|b| format!(" {b}")).unwrap_or_default();
            self.note(slug, &top.id, &format!("Gathered {n} ticket{} into this feature{by}: {}.", if n == 1 { "" } else { "s" }, titles.join(", ")));
        }
        if let Some(t) = self.get(slug, &top.id) {
            self.tickets.emit(slug, &t);
        }
        Ok(out)
    }

    // ---- Plans (board-plans.ts, board-main.ts) ----

    fn new_plan(children: usize) -> Value {
        json!({ "state": "running", "wakeups": 0, "startedAt": now(), "originalCount": children, "inbox": [], "seen": {}, "retries": {}, "awaiting": null })
    }

    /// A change worked out from the ticket's file under the board's lock (`Tickets::update_with`); `make` answers
    /// None to leave the file as it is. Ok(None): nothing written. Bun is single-threaded, so its read-then-write is
    /// one step; here routes, hooks and the wake timer run at once, so every plan write reads the file it changes.
    pub(crate) fn change(&self, slug: &str, id: &str, make: impl FnOnce(&Map<String, Value>) -> Result<Option<Map<String, Value>>, String>) -> Result<Option<Arc<Tk>>, String> {
        match self.tickets.update_with(slug, id, |meta| match make(meta) {
            Ok(Some(p)) => Ok(p),
            Ok(None) => Err((UNCHANGED, String::new())),
            Err(e) => Err((400, e)),
        }) {
            Ok(t) => Ok(Some(t)),
            Err((UNCHANGED, _)) => Ok(None),
            Err((_, e)) => Err(e),
        }
    }

    /// A plan pass's write: the planner's plan becomes `plan` (with `extra` fields) unless the file's plan is no
    /// longer `from`, the copy the pass started from (a Pause, an event, Mark done came in meanwhile): then nothing
    /// is written and the pass goes again with the file as it is now. True when written.
    fn save_plan(&self, slug: &str, id: &str, from: &Map<String, Value>, plan: Map<String, Value>) -> bool {
        let r = self.change(slug, id, |meta| {
            if !same_plan(plan_in(meta).as_ref(), Some(from)) {
                return Ok(None);
            }
            Ok(Some(one("plan", Value::Object(plan))))
        });
        match r {
            Ok(Some(_)) => true,
            Ok(None) => {
                self.again.lock().insert(slug.to_string());
                false
            }
            Err(e) => {
                eprintln!("[board] plan of {slug}/{id}: {e}");
                false
            }
        }
    }

    /// `ensurePlan`: a manager gets a running plan once it has tool tickets or events.
    pub fn ensure_plan(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        let t = self.get(slug, id)?;
        if t.is("plan") && t.plan_state() != Some("done") {
            return Some(t);
        }
        let kids = children(&self.list(slug), id).len();
        // Only the plan's own fields change, on the plan in the file now.
        let r = self.change(slug, id, |meta| Ok(Self::ensured(plan_in(meta), kids).map(|p| one("plan", Value::Object(p)))));
        match r {
            Ok(Some(t)) => Some(t),
            Ok(None) => self.get(slug, id),
            Err(_) => None,
        }
    }

    /// `ensurePlan`'s plan from the one in the file: None when it is running already (left as it is), else a done
    /// plan reopened or a new one.
    fn ensured(plan: Option<Map<String, Value>>, kids: usize) -> Option<Map<String, Value>> {
        match plan {
            Some(p) if p.get("state").and_then(Value::as_str) != Some("done") => None,
            Some(mut p) => {
                p.insert("state".into(), "running".into());
                p.insert("awaiting".into(), Value::Null);
                p.insert("reason".into(), Value::Null);
                p.insert("finishedAt".into(), Value::Null);
                let orig = p.get("originalCount").and_then(Value::as_f64).unwrap_or(f64::NAN);
                p.insert("originalCount".into(), ckanban_core::jsnum::num(if orig.is_nan() { f64::NAN } else { orig.max(kids as f64) }));
                Some(p)
            }
            None => Self::new_plan(kids).as_object().cloned(),
        }
    }

    /// `pushEvent`: an event for a manager's next wake, and the plans move on. The plan is ensured (a done one
    /// reopened) and the event added in one write, so a close can't come in between and leave the event in a done
    /// plan that never wakes its main ticket.
    pub fn push_event(&self, slug: &str, planner: &str, line: &str) {
        if self.get(slug, planner).is_none() {
            return;
        }
        let kids = children(&self.list(slug), planner).len();
        let r = self.change(slug, planner, |meta| {
            let now = plan_in(meta);
            let mut plan = Self::ensured(now.clone(), kids).or(now).unwrap_or_default();
            let mut inbox = plan.get("inbox").and_then(Value::as_array).cloned().unwrap_or_default();
            inbox.push(line.into());
            plan.insert("inbox".into(), Value::Array(inbox));
            Ok(Some(one("plan", Value::Object(plan))))
        });
        if let Err(e) = r {
            eprintln!("[board] plan event for {slug}/{planner}: {e}");
        }
        self.advance_plans(slug);
    }

    /// A ticket's run ended: the plans move on. `advance_plans` skips a plan that is done, so a task that ran again after
    /// its plan ended (set to Ready again, or woken by its follow-up) first opens that plan again: the pass then wakes
    /// the main ticket with the result and closes the plan. Only for the ticket whose run ended: comparing the tasks of
    /// every finished plan would wake old main tickets.
    /// `fresh`: nothing its main ticket's AI did started this run, so it isn't one more round of the two waking each other
    /// (`noProgress`).
    pub fn advance_after_run(&self, slug: &str, id: &str, fresh: bool) {
        self.reopen_for(slug, id, fresh);
        self.advance_plans(slug);
    }

    /// Opens the finished plan `id` is a task of, when `id` has a result that plan hasn't seen.
    fn reopen_for(&self, slug: &str, id: &str, fresh: bool) {
        let Some(t) = self.get(slug, id).filter(|t| t.tool) else { return };
        let (Some(sig), Some(parent)) = (result_sig(&t), t.parent_id.as_deref()) else { return };
        let done = |p: &Tk| is_manager(p) && p.plan_state() == Some("done");
        if self.is_running(slug, id) || !self.get(slug, parent).is_some_and(|p| done(&p)) {
            return;
        }
        let list = self.list(slug);
        // A main ticket in Done or Backlog stays quiet there, also for a task in one of its groups.
        if main_of(&list, &t).is_none_or(|i| matches!(list.at(i).status.as_str(), "done" | "backlog")) {
            return;
        }
        let mut kids = 0;
        for k in list.direct_tasks(parent) {
            // The user marked the plan done with work left: an open plan would start it.
            if k.id != t.id && k.status == "backlog" && !waits_to_start(k) {
                return;
            }
            kids += 1;
        }
        let r = self.change(slug, parent, |meta| {
            let now = plan_in(meta);
            let seen = now.as_ref().and_then(|p| p.get("seen")).and_then(|s| s.get(id)).and_then(Value::as_str);
            if now.is_none() || seen == Some(sig.as_str()) || matches!(meta.get("status").and_then(Value::as_str), Some("done" | "backlog")) {
                return Ok(None);
            }
            Ok(Self::ensured(now, kids).map(|mut p| {
                if fresh {
                    p.insert("noProgress".into(), json!(0));
                    p.insert("progressSig".into(), Value::Null);
                }
                one("plan", Value::Object(p))
            }))
        });
        if let Err(e) = r {
            eprintln!("[board] plan of {slug}/{parent}: {e}");
        }
    }

    /// `startPlan`: start or resume a manager's plan.
    pub fn start_plan(&self, slug: &str, id: &str, by: Option<&str>, why: Option<&str>) -> Result<Arc<Tk>, String> {
        let t = self.get(slug, id).ok_or_else(|| Self::not_found(id))?;
        if !is_manager(&t) {
            return Err("only a main ticket runs tickets of its own: turn this ticket into a main ticket first".into());
        }
        let kids = children(&self.list(slug), id);
        if let Some(p) = plan_problem(&kids) {
            return Err(format!("can't start the plan: {p}"));
        }
        for k in &kids {
            if k.status == "backlog" && k.s("mode") != Some("auto") {
                self.patch(slug, &k.id, one("mode", "auto".into()))?;
            }
        }
        // Looked up before the board's lock is taken: the plan's next step needs them (`resumed_line`).
        let working: HashSet<String> = kids.iter().filter(|k| self.is_running(slug, &k.id)).map(|k| k.id.clone()).collect();
        let waits: HashMap<String, String> = kids.iter().filter_map(|k| Some((k.id.clone(), self.user_wait(k)?))).collect();
        // Worked out from the plan in the file now: only the plan's own fields change.
        let mut resuming = false;
        let out = self
            .change(slug, id, |meta| {
                let prev = plan_in(meta);
                resuming = prev.as_ref().is_some_and(|p| p.get("state").and_then(Value::as_str) != Some("done"));
                let plan = match prev.filter(|_| resuming) {
                    Some(mut p) => {
                        let finishing = p.get("awaiting").and_then(Value::as_str) == Some("final") || p.get("state").and_then(Value::as_str) == Some("finishing");
                        let stuck = p.get("state").and_then(Value::as_str) == Some("stuck");
                        let reason = or_empty(p.get("reason"));
                        p.insert("state".into(), if finishing { "finishing" } else { "running" }.into());
                        p.insert("reason".into(), Value::Null);
                        p.remove("ticketOnly");
                        if stuck {
                            p.insert("wakeups".into(), 0.into());
                            p.insert("awaiting".into(), Value::Null);
                            // Else a plan stuck on wakes without progress is stuck again before its next wake.
                            p.insert("noProgress".into(), json!(0));
                            p.insert("progressSig".into(), Value::Null);
                            p.insert("seen".into(), Value::Object(seen_after_stuck(&p, &kids)));
                            let step = plan_step(&p, &kids, &|id| working.contains(id), &|t| waits.get(&t.id).cloned(), &|_| String::new(), &|_| None);
                            if let Some(line) = resumed_line(&p, &reason, t.main, &kids, &step) {
                                p.insert("inbox".into(), json!([line]));
                            }
                        }
                        Value::Object(p)
                    }
                    None => Self::new_plan(kids.len()),
                };
                let mut p = one("plan", plan);
                if meta.get("outcome").is_some_and(|o| ckanban_core::jsnum::truthy(Some(o))) && meta.get("outcome").and_then(Value::as_str) != Some("done") {
                    p.insert("outcome".into(), Value::Null);
                }
                if meta.get(ASKED_IN_WORDS).is_some_and(|a| !a.is_null()) {
                    p.insert(ASKED_IN_WORDS.into(), Value::Null);
                }
                Ok(Some(p))
            })?
            .ok_or_else(|| Self::not_found(id))?;
        let by = by.map(|b| format!(" {b}")).unwrap_or_default();
        if resuming {
            let why = why.map(|w| format!(": {w}")).unwrap_or_default();
            self.note(slug, id, &format!("Plan resumed{by}{why}."));
        } else {
            self.note(slug, id, &format!("Plan started{by}: {} tool tickets; each starts as soon as the ones it waits for are done.", kids.len()));
        }
        self.advance_plans(slug);
        Ok(self.get(slug, id).unwrap_or(out))
    }

    /// `resumeStoppedPlan`: the user acting on a paused main ticket resumes its plan.
    pub fn resume_stopped_plan(&self, slug: &str, id: &str, why: &str) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        if !t.main || t.plan_state() != Some("paused") {
            return false;
        }
        match self.start_plan(slug, id, None, Some(why)) {
            Ok(_) => true,
            Err(e) => {
                self.note(slug, id, &format!("Couldn't resume the paused plan: {e}"));
                false
            }
        }
    }

    /// `unparkMain`: a main ticket parked in Done or Backlog goes back to Review. True when it moved.
    pub fn unpark_main(&self, slug: &str, id: &str, why: &str, started_only: bool) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        if !t.main || (t.status != "done" && t.status != "backlog") {
            return false;
        }
        if started_only && t.status == "backlog" && !t.is("plan") {
            return false;
        }
        let from = if t.status == "done" { "Done" } else { "Backlog" };
        let mut p = Map::new();
        p.insert("status".into(), "review".into());
        p.insert("reopenedFrom".into(), Value::Null);
        if self.patch(slug, id, p).is_err() {
            return false;
        }
        self.note(slug, id, &format!("Moved back from {from}: {why}."));
        true
    }

    /// A main ticket in Done goes to Review because a schedule's or automation's task (or its plan) needs the user,
    /// and remembers it came from Done (`wokeFromDone`), so it goes back there once nothing waits on the user. Only a
    /// card still in Done moves. True when it moved.
    pub fn wake_from_done(&self, slug: &str, id: &str, why: &str) -> bool {
        self.back_to_review(slug, id, why, false)
    }

    /// `wake_from_done` for an ordinary task's late problem (`late_problem`). Steps the user left undone when they moved
    /// the main ticket to Done must not start because of it: then its running plan is paused in the same write.
    fn wake_for_problem(&self, slug: &str, main: &Tk, t: &Tk, why: &str) -> bool {
        let list = self.list(slug);
        let undone = list.direct_tasks(&main.id).any(|k| k.status == "backlog" && !waits_to_start(k) && !loop_task(k));
        self.back_to_review(slug, &main.id, &format!("the run \"{}\" {why}", t.title), undone)
    }

    fn back_to_review(&self, slug: &str, id: &str, why: &str, pause: bool) -> bool {
        let r = self.change(slug, id, |meta| {
            if meta.get("status").and_then(Value::as_str) != Some("done") || meta.get("main") != Some(&Value::Bool(true)) {
                return Ok(None);
            }
            let mut p = Map::new();
            p.insert("status".into(), "review".into());
            p.insert("reopenedFrom".into(), Value::Null);
            p.insert(WOKE_FROM_DONE.into(), now().into());
            if pause
                && let Some(mut plan) = plan_in(meta).filter(|p| p.get("state").and_then(Value::as_str) == Some("running"))
            {
                plan.insert("state".into(), "paused".into());
                p.insert("plan".into(), Value::Object(plan));
            }
            Ok(Some(p))
        });
        if !matches!(r, Ok(Some(_))) {
            return false;
        }
        self.note(slug, id, &format!("Back to Review: {why}."));
        true
    }

    /// After a run ends: a schedule's or automation's task that needs the user wakes its main ticket parked in Done, and
    /// so does any other task that went wrong after the main ticket went there (its AI is told too);
    /// a main ticket woken that way (or the main ticket of the task that ended) goes back to Done when nothing is left
    /// for the user. Works from the ticket at hand and its family only.
    pub fn after_run_end(&self, slug: &str, id: &str) {
        let Some(t) = self.get(slug, id) else { return };
        if t.main {
            self.settle_woken(slug, id);
            return;
        }
        if !t.tool {
            return;
        }
        let list = self.list(slug);
        let Some(main) = main_of(&list, &t).map(|i| list.at(i).clone()) else { return };
        if main.status == "done" && loop_task_needs_user(&t) && !self.is_running(slug, &t.id) {
            self.wake_from_done(slug, &main.id, &format!("the run \"{}\" needs you", t.title));
        } else if let Some(why) = late_problem(&main, &t).filter(|_| !self.is_running(slug, &t.id) && !told(t.parent_id.as_deref().and_then(|p| self.get(slug, p)).as_deref(), &t)) {
            let direct = t.parent_id.as_deref() == Some(main.id.as_str());
            if !direct {
                // A group's task: the group's own AI may be long finished, so the main ticket's hears of it. Before the
                // move, so nothing can send the card back in between (`settle_woken` sees the event).
                let line = finished_line(&t, &self.last_summary(slug, &t), self.report_of(slug, &t.id).as_deref());
                self.push_event(slug, &main.id, &line);
                // The group's plan doesn't take it in when its card is in Done: noted there, so the same result (a later
                // reply in the task's chat) doesn't come up again.
                if let (Some(group), Some(sig)) = (t.parent_id.as_deref(), result_sig(&t)) {
                    let _ = self.change(slug, group, |meta| {
                        let Some(mut plan) = plan_in(meta) else { return Ok(None) };
                        let mut seen = plan.get("seen").and_then(Value::as_object).cloned().unwrap_or_default();
                        seen.insert(t.id.clone(), sig.clone().into());
                        plan.insert("seen".into(), Value::Object(seen));
                        Ok(Some(one("plan", Value::Object(plan))))
                    });
                }
            }
            if self.wake_for_problem(slug, &main, &t, why) {
                // Out of Done now: a finished plan opens again and its AI is woken with the result.
                self.advance_after_run(slug, &t.id, false);
            }
        } else if main.is(WOKE_FROM_DONE) {
            self.settle_woken(slug, &main.id);
        }
    }

    /// A task changed by hand: its main ticket woken from Done goes back there if nothing is left for the user.
    pub fn settle_main_of(&self, slug: &str, id: &str) {
        let Some(t) = self.get(slug, id).filter(|t| t.tool) else { return };
        let list = self.list(slug);
        if let Some(main) = main_of(&list, &t).map(|i| list.at(i).clone()).filter(|m| m.is(WOKE_FROM_DONE)) {
            self.settle_woken(slug, &main.id);
        }
    }

    /// A main ticket that `wake_from_done` moved to Review goes back to Done once its own run is over and nothing is
    /// left for the user: no questions, form, proposal or failed or blocked run of its own, no task waiting on the
    /// user, no stuck plan, no wake on its way, and no ordinary task still open (a Done main ticket wouldn't start
    /// it). Moved elsewhere meanwhile: the field is cleared and the card stays. True when it went back to Done.
    pub fn settle_woken(&self, slug: &str, id: &str) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        if !t.main || !t.is(WOKE_FROM_DONE) {
            return false;
        }
        if t.status != "review" {
            let _ = self.change(slug, id, |meta| Ok(meta.get(WOKE_FROM_DONE).is_some_and(|v| !v.is_null()).then(|| one(WOKE_FROM_DONE, Value::Null))));
            return false;
        }
        if self.is_running(slug, id) || t.is("slotWait") || t.get("queued").and_then(Value::as_array).is_some_and(|q| !q.is_empty()) {
            return false;
        }
        if t.plan_state() == Some("stuck") {
            return false;
        }
        // Events waiting for its next wake (its own run is over, so a plan still `awaiting` it only has to note
        // the end: a stuck plan wakes it again from Done).
        // A paused plan's are still unread.
        let wake_coming = (crate::index::attention::plan_active(&t) || t.plan_state() == Some("paused"))
            && t.get("plan").and_then(|p| p.get("inbox")).and_then(Value::as_array).is_some_and(|a| !a.is_empty());
        if wake_coming {
            return false;
        }
        // A task's problem its AI hasn't been told of yet (its plan still has to take the result in, or is paused). One
        // from before the last move to Done was there for the user to see then.
        let list = self.list(slug);
        let late = |k: &Tk| t.s("doneAt").is_none_or(|done| k.s("runEndedAt").is_some_and(|ended| ended > done));
        if list.direct_tasks(id).any(|k| late(k) && trouble(k).is_some() && !told(Some(&t), k)) {
            return false;
        }
        // Its own last run asked, stopped short or failed (the card's rule may miss it without a saved chat).
        let own = (t.outcome_is("needs_input") && !crate::index::family::ask_closed(&t))
            || ["blocked", "failed"].iter().any(|o| t.outcome_is(o))
            || (t.outcome_is("limit") && !super::plan::waits_on_limit(&t));
        if own {
            return false;
        }
        if self.waits_on_user(slug, &list, &t) || oldest_step(&list, id, &|x| self.is_running(slug, x)).is_some() {
            return false;
        }
        // One family: its rows only. A schedule's or automation's task still waiting for the user to start it holds
        // Review too.
        let open_work = feature_rows(&list, id)
            .iter()
            .map(|r| list.at(r.idx))
            .any(|k| k.id != t.id && k.tool && if loop_task(k) { waits_to_start(k) } else { !is_complete(k) });
        if open_work {
            return false;
        }
        let r = self.change(slug, id, |meta| {
            if meta.get("status").and_then(Value::as_str) != Some("review") || !meta.get(WOKE_FROM_DONE).is_some_and(|v| !v.is_null()) {
                return Ok(None);
            }
            let mut p = Map::new();
            p.insert("status".into(), "done".into());
            p.insert(WOKE_FROM_DONE.into(), Value::Null);
            Ok(Some(p))
        });
        if !matches!(r, Ok(Some(_))) {
            return false;
        }
        self.note(slug, id, "Back to Done: nothing from its runs waits on you any more.");
        true
    }

    /// `unparkAsking`: a ticket in Done that now asks the user a question (a run ended with questions, a form is
    /// open) goes back to Review, so its "Your turn" badge shows. True when it moved.
    pub fn unpark_asking(&self, slug: &str, id: &str) -> bool {
        self.unpark(slug, id, &["questions"], UNPARKED_ASKING)
    }

    /// A ticket in Done whose follow-up's run ended failed or blocked without moving its card goes back to Review:
    /// what the follow-up was for didn't happen, and Done shows no trace of it. An old open question or a stuck plan
    /// may be what its badge names there. Only for a run a follow-up started (`after_run`). True when it moved.
    pub fn unpark_failed(&self, slug: &str, id: &str) -> bool {
        self.unpark(slug, id, &["failed", "blocked", "questions"], UNPARKED_FAILED)
    }

    /// Done to Review when the card would ask for the user there with one of `kinds`.
    fn unpark(&self, slug: &str, id: &str, kinds: &[&str], note: &str) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        if t.status != "done" || t.tool {
            return false;
        }
        // The card's own rule, read as if it sat in Review (Done cards never show "Your turn").
        let mut seen = (*t).clone();
        seen.status = "review".into();
        let list = self.list(slug);
        if self.attention(slug, &list, &seen).is_none_or(|a| !kinds.contains(&a.kind.as_str())) {
            return false;
        }
        // Only the card that is still in Done moves (the user may have moved it meanwhile).
        let r = self.change(slug, id, |meta| {
            if meta.get("status").and_then(Value::as_str) != Some("done") {
                return Ok(None);
            }
            let mut p = Map::new();
            p.insert("status".into(), "review".into());
            p.insert("reopenedFrom".into(), Value::Null);
            Ok(Some(p))
        });
        if !matches!(r, Ok(Some(_))) {
            return false;
        }
        self.note(slug, id, note);
        true
    }

    /// `holdsReview`: a merged pull request leaves a ticket in Review, whatever its AI said, while something on it is
    /// open: it waits on the user (questions, a form, a proposal or tickets to apply, a failed or blocked run), also when
    /// Tracking only keeps that quiet; Tracking only itself; a follow-up to come or missed; a huddle; a main ticket's
    /// steps. Also a card the user moved into Review by hand (`USER_HELD_REVIEW`).
    pub fn holds_review(&self, slug: &str, id: &str) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        // The user put it in Review by hand (a long-running thread whose PR merged long ago): it stays there.
        if t.status == "review" && t.is(crate::git::pr::USER_HELD_REVIEW) {
            return true;
        }
        if t.is("followUp") || tracking_on(&t) || self.tickets.hooks().huddle_open(slug, id) {
            return true;
        }
        if t.main && (t.is("doneAt") || self.open_steps(slug, id)) {
            return true;
        }
        let root = self.tickets.root().to_path_buf();
        if asks_user(&t, self.session(&t).as_ref(), &|| schedule_ids(&root, slug)) {
            return true;
        }
        // One ticket, its session summary and the cached index: cheap enough for every poll of every Review card.
        self.waits_on_user(slug, &self.list(slug), &t)
    }

    /// `openSteps`: the family still has tool tickets that aren't finished.
    pub fn open_steps(&self, slug: &str, id: &str) -> bool {
        let list = self.list(slug);
        let mut todo = children(&list, id);
        let mut seen: HashSet<String> = HashSet::from([id.to_string()]);
        while let Some(k) = todo.pop() {
            if !seen.insert(k.id.clone()) {
                continue;
            }
            if k.tool && (k.status != "done" || self.is_running(slug, &k.id)) {
                return true;
            }
            todo.extend(children(&list, &k.id));
        }
        false
    }

    fn plan_of(t: &Tk) -> Option<Map<String, Value>> {
        t.get("plan").and_then(Value::as_object).filter(|_| t.is("plan")).cloned()
    }

    /// `pausePlan`.
    pub fn pause_plan(&self, slug: &str, id: &str) -> Result<Arc<Tk>, String> {
        let t = self.get(slug, id).ok_or_else(|| "this ticket has no plan".to_string())?;
        let plan = Self::plan_of(&t).ok_or_else(|| "this ticket has no plan".to_string())?;
        if plan.get("state").and_then(Value::as_str) == Some("done") {
            return Ok(t);
        }
        self.note(slug, id, "Plan paused.");
        // Only the state changes, on the plan in the file now (an event a pass just added stays).
        let r = self.change(slug, id, |meta| {
            let Some(mut plan) = plan_in(meta) else { return Err("this ticket has no plan".into()) };
            if plan.get("state").and_then(Value::as_str) == Some("done") {
                return Ok(None);
            }
            plan.insert("state".into(), "paused".into());
            Ok(Some(one("plan", Value::Object(plan))))
        })?;
        Ok(r.or_else(|| self.get(slug, id)).unwrap_or(t))
    }

    /// `markPlanDone`.
    pub fn mark_plan_done(&self, slug: &str, id: &str) -> Result<Arc<Tk>, String> {
        let t = self.get(slug, id).ok_or_else(|| "this ticket has no plan".to_string())?;
        let plan = Self::plan_of(&t).ok_or_else(|| "this ticket has no plan".to_string())?;
        if plan.get("state").and_then(Value::as_str) == Some("done") {
            return Ok(t);
        }
        // The plan's closing fields only, on the plan in the file now.
        let r = self.change(slug, id, |meta| {
            let Some(plan) = plan_in(meta) else { return Err("this ticket has no plan".into()) };
            if plan.get("state").and_then(Value::as_str) == Some("done") {
                return Ok(None);
            }
            Ok(Some(one("plan", Value::Object(closed(plan)))))
        })?;
        match r {
            Some(out) => {
                self.note(slug, id, "Plan marked done.");
                Ok(out)
            }
            None => Ok(self.get(slug, id).unwrap_or(t)),
        }
    }

    /// A main ticket whose plan just finished ends like every ticket, in Review with Mark done. Its runs already land it
    /// there (a wake returns to Review), so this only moves a card left In Progress with no run (Planning, Ready,
    /// Backlog and Done are the user's or a run's own choice and stay). Checked under the board's lock, and only while
    /// no run is active, so it can't undo a run's own move: that is applied when the run ends, to a card in Review.
    fn finished_to_review(&self, slug: &str, id: &str) {
        if self.is_running(slug, id) {
            return;
        }
        let r = self.change(slug, id, |meta| {
            if meta.get("status").and_then(Value::as_str) != Some("in_progress")
                || meta.get("plan").and_then(|p| p.get("state")).and_then(Value::as_str) != Some("done")
                || self.is_running(slug, id)
            {
                return Ok(None);
            }
            Ok(Some(one("status", "review".into())))
        });
        if let Ok(Some(_)) = r {
            self.note(slug, id, "Plan done: every task finished, so it moved to Review for you to mark it done.");
        }
    }

    /// A pass closes the plan it read (`closePlan`); false when the file's plan changed meanwhile (the pass goes again).
    fn close_plan(&self, slug: &str, planner: &Tk, from: &Map<String, Value>, comment: &str) -> bool {
        if !self.save_plan(slug, &planner.id, from, closed(from.clone())) {
            return false;
        }
        self.note(slug, &planner.id, comment);
        true
    }

    /// A pass marks the plan it read stuck; false when the file's plan changed meanwhile (the pass goes again).
    fn stuck(&self, slug: &str, planner: &Tk, kids: &[Arc<Tk>], from: &Map<String, Value>, mut plan: Map<String, Value>, reason: &str) -> bool {
        let still = from.get("state").and_then(Value::as_str) == Some("stuck") && from.get("reason").and_then(Value::as_str) == Some(reason);
        plan.insert("state".into(), "stuck".into());
        if !still || !plan.contains_key("stuckAt") {
            plan.insert("stuckAt".into(), now().into());
        }
        plan.insert("awaiting".into(), Value::Null);
        plan.insert("reason".into(), reason.into());
        if !self.save_plan(slug, &planner.id, from, plan) {
            return false;
        }
        let asks = planner.main && reason == crate::index::attention::STUCK_ON_QUESTIONS;
        // A result woke it while its question waited, and the question still does: said already.
        if asks && still {
            return true;
        }
        let tail = if asks {
            "Answer in its chat; its tasks go on meanwhile."
        } else if planner.main {
            "Write in its chat to carry on."
        } else {
            "Its main ticket can resume it once that is fixed."
        };
        self.note(slug, &planner.id, &format!("Stuck: {reason}. {tail}"));
        // A stuck plan waits on the user: a main ticket parked in Done that hosts schedules' or automations' tasks
        // shows it in Review. Not when its own run was stopped (the user moved it to Done or pressed Stop), and an
        // ordinary main ticket stays in Done as before.
        if planner.main && planner.status == "done" && !planner.outcome_is("stopped") && kids.iter().any(|k| loop_task(k)) {
            self.wake_from_done(slug, &planner.id, "its plan is stuck");
        }
        true
    }

    /// A stuck main ticket's plan runs again when what made it stuck is gone (`plan::stuck_cleared`): only this
    /// family is looked at. True when it was written (the pass goes again and moves the plan on, its inbox waking the
    /// main ticket through the usual wake).
    fn unstick(&self, slug: &str, planner: &Arc<Tk>, orig: &Map<String, Value>, plan: &Map<String, Value>, kids: &[Arc<Tk>]) -> bool {
        let s = self.session(planner);
        let asks = !crate::index::family::form_closed(planner, s.as_ref())
            && s.as_ref().and_then(|s| s.get("openQuestions").and_then(Value::as_f64)).is_some_and(|q| q > 0.0);
        let running = |id: &str| self.is_running(slug, id);
        let kid_waits = |t: &Tk| kid_waits_on_user(t, running(&t.id), self.user_wait(t));
        let step = plan_step(plan, kids, &running, &|t| self.user_wait(t), &|t| self.last_summary(slug, t), &|t| self.report_of(slug, &t.id));
        let sig = family_sig(kids.iter().map(|k| &**k));
        let Some(why) = stuck_cleared(plan, planner, asks, kids, &kid_waits, &step, &sig) else { return false };
        let mut next = plan.clone();
        for (k, v) in [("state", json!("running")), ("reason", Value::Null), ("awaiting", Value::Null), ("noProgress", json!(0)), ("wakeups", json!(0))] {
            next.insert(k.into(), v);
        }
        if !self.save_plan(slug, &planner.id, orig, next) {
            return false;
        }
        self.note(slug, &planner.id, why);
        self.again.lock().insert(slug.to_string());
        true
    }

    /// `userWait`: why a plan child waits on the user.
    fn user_wait(&self, t: &Tk) -> Option<String> {
        user_wait_reason(t, self.session(t).as_ref())
    }

    /// `waitsOnUser`: the card still needs the user (not just a look).
    pub fn waits_on_user(&self, slug: &str, list: &BoardList, t: &Tk) -> bool {
        if t.with_you() {
            return you_waiting(t, self.is_running(slug, &t.id));
        }
        self.attention(slug, list, t).is_some_and(|a| a.kind != "review")
    }

    /// The card's attention badge (`ticketAttention`) with what the board knows now.
    fn attention(&self, slug: &str, list: &BoardList, t: &Tk) -> Option<crate::index::attention::Attention> {
        let running = self.is_running(slug, &t.id);
        let host = self.reads.live.host(slug, &t.id);
        let is_running = |x: &str| self.is_running(slug, x);
        let root = self.tickets.root().to_path_buf();
        ticket_attention(list, t, self.session(t).as_ref(), running, host.as_ref(), &is_running, &|| schedule_ids(&root, slug))
    }

    /// `lastSummary`: the ticket's newest result, or why it stopped (`result_or_reason`).
    pub fn last_summary(&self, slug: &str, t: &Tk) -> String {
        let ai = self.reads.viewer.comments.ai(&self.tickets.ticket_dir(slug, &t.id));
        crate::index::run_result::result_or_reason(&ai, t.s("outcome")).unwrap_or_default()
    }

    /// `reportOf`: the ticket's outputs/report.md, if it wrote one.
    pub fn report_of(&self, slug: &str, id: &str) -> Option<String> {
        let f = self.outputs_path(slug, id).join(REPORT_FILE);
        f.exists().then(|| f.to_string_lossy().into_owned())
    }

    /// The path of a main ticket's research notes (`outputs/notes.md`), only when the file exists.
    pub fn notes_of(&self, slug: &str, main_id: &str) -> Option<String> {
        let f = self.outputs_path(slug, main_id).join(NOTES_FILE);
        f.is_file().then(|| f.to_string_lossy().into_owned())
    }

    fn repo_plain(&self, slug: &str) -> bool {
        let Some(path) = self.profile(slug).and_then(|p| p.get("path").and_then(Value::as_str).map(PathBuf::from)) else { return false };
        matches!(wait(crate::git::repo::repo_kind(&path, false)), crate::git::repo::RepoKind::Plain | crate::git::repo::RepoKind::Empty)
    }

    /// `folderFiles`: files a tool ticket changed in the project folder itself (no version history).
    fn folder_files(&self, slug: &str, t: &Tk) -> usize {
        let root = self.profile(slug).and_then(|p| p.get("path").and_then(Value::as_str).map(PathBuf::from));
        let parse = |k: &str| t.s(k).and_then(ckanban_core::time::parse_date);
        let from = parse("lastRunAt").map(|x| x - 1000.0);
        let to = parse("runEndedAt").unwrap_or_else(now_ms) + 2000.0;
        let mut files: HashSet<String> = HashSet::new();
        if let (Some(root), Some(from)) = (root, from) {
            let mut seen = 0usize;
            fn walk(dir: &Path, depth: usize, seen: &mut usize, from: f64, to: f64, files: &mut HashSet<String>) {
                if depth > 8 || *seen > 20_000 {
                    return;
                }
                let Ok(rd) = std::fs::read_dir(dir) else { return };
                for d in rd.flatten() {
                    let name = d.file_name().to_string_lossy().into_owned();
                    if name == ".git" || name == "node_modules" || name.starts_with(".ckanban") {
                        continue;
                    }
                    let Ok(ft) = d.file_type() else { continue };
                    let p = d.path();
                    if ft.is_dir() {
                        walk(&p, depth + 1, seen, from, to, files);
                    } else if ft.is_file() {
                        *seen += 1;
                        let m = d.metadata().ok().and_then(|m| m.modified().ok()).and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok());
                        if let Some(m) = m.map(|m| m.as_secs_f64() * 1000.0)
                            && m >= from
                            && m <= to
                        {
                            files.insert(p.to_string_lossy().into_owned());
                        }
                    }
                }
            }
            walk(&root, 0, &mut seen, from, to, &mut files);
        }
        let log = self.tickets.ticket_dir(slug, &t.id).join("activity.jsonl");
        files.extend(self.digests.get_now(&log).edited);
        files.len()
    }

    /// `resultCard`: a tool ticket's result as a card for its parent's chat.
    pub fn result_card(&self, slug: &str, id: &str) -> Option<Value> {
        let t = self.get(slug, id)?;
        let summary = js_trim(&self.last_summary(slug, &t)).to_string();
        let plain = !t.is("worktree") && !t.is("branch") && !t.is("workdir") && self.repo_plain(slug);
        let cost = (self.reads.live.cost(slug, id) * 100.0).round() / 100.0;
        let summary = if len16(&summary) > 600 { format!("{}…", slice16(&summary, 599)) } else { summary };
        let mut m = Map::new();
        m.insert("at".into(), now().into());
        m.insert("ticketId".into(), t.id.clone().into());
        m.insert("title".into(), t.title.clone().into());
        m.insert("kind".into(), t.get("kind").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null));
        m.insert("outcome".into(), t.get("outcome").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| "done".into()));
        m.insert("verdict".into(), t.get("verdict").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null));
        m.insert("summary".into(), summary.into());
        m.insert("report".into(), self.report_of(slug, id).map(Value::from).unwrap_or(Value::Null));
        // The version the task really ran on ("claude-opus-5-5"), else the model it asked for.
        let model = t.get("lastModel").filter(|v| v.is_string()).or_else(|| t.get("model").filter(|v| !v.is_null()));
        m.insert("model".into(), model.cloned().unwrap_or(Value::Null));
        m.insert("costUsd".into(), ckanban_core::jsnum::num(cost));
        if plain {
            m.insert("folderFiles".into(), self.folder_files(slug, &t).into());
        }
        Some(Value::Object(m))
    }

    fn add_results(&self, slug: &str, id: &str, cards: Vec<Value>) {
        if cards.is_empty() {
            return;
        }
        let _ = self.tickets.update_with(slug, id, |meta| {
            let mut r = meta.get("results").and_then(Value::as_array).cloned().unwrap_or_default();
            r.extend(cards);
            let keep = r.len().saturating_sub(RESULTS_KEEP);
            Ok(one("results", Value::Array(r[keep..].to_vec())))
        });
    }

    /// `reportToMain`: a ticket the user added to a feature finished: its result reaches the main ticket too.
    pub fn report_to_main(&self, slug: &str, id: &str, summary: &str) {
        let Some(t) = self.get(slug, id) else { return };
        if t.tool || t.main {
            return;
        }
        let list = self.list(slug);
        let Some(main) = main_of(&list, &t).map(|i| list.tickets[i].clone()).filter(|m| m.id != id) else { return };
        if let Some(card) = self.result_card(slug, id) {
            self.add_results(slug, &main.id, vec![card]);
        }
        self.push_event(slug, &main.id, &finished_line(&t, summary, self.report_of(slug, id).as_deref()));
    }

    /// `noteUserMessage`: the user wrote in a tool ticket's chat; its parent hears the whole message.
    pub fn note_user_message(&self, slug: &str, id: &str, text: &str) {
        let Some(t) = self.get(slug, id).filter(|t| t.tool) else { return };
        let list = self.list(slug);
        let parent = t.parent_id.clone().or_else(|| main_of(&list, &t).map(|i| list.at(i).id.clone()));
        if let Some(p) = parent {
            self.push_event(slug, &p, &format!("the user wrote in tool ticket {} \"{}\": {text}", t.id, t.title));
        }
    }

    /// `familyWorking`: how many of a main ticket's family work now.
    pub fn family_working(&self, slug: &str, list: &BoardList, id: &str) -> usize {
        let below = family_below(list, id);
        working_in_family(list, &below, id, &|t| self.is_running(slug, &t.id)).len()
    }

    pub fn build_task(task: &Tk) -> bool {
        task.tool && !loop_task(task) && matches!(task.kind.as_deref(), Some("build" | "fix" | "test") | None)
    }

    /// Repair the gap between saving a task and opening its plan, and between
    /// closing a plan and moving the card. Never infer permission from a queued
    /// task in Planning. Older boards have no start marker, only the run itself.
    pub fn sync_build(&self, slug: &str, list: &BoardList, main: &Tk) {
        if !is_manager(main) || main.is("startRequested") || main.is(WOKE_FROM_DONE)
            || !matches!(main.status.as_str(), "planning" | "in_progress" | "review" | "ready")
            || main.status == "review" && (main.is(crate::git::pr::USER_HELD_REVIEW) || is_complete(main))
        {
            return;
        }
        // A round parked in Review is not an interrupted main build.
        if main.tool && main.status == "review" && !main.is("plan") {
            return;
        }
        // A missing plan can be restored while its creator is still running.
        // Only legacy build evidence can also justify moving the main card.
        let sync_status = main.main && !main.tool && main.status != "ready"
            && !(main.status == "planning" && main.is("reopenedFrom"))
            && (main.status != "review" || main.plan_state() == Some("running"));
        if !sync_status && main.is("plan") {
            return;
        }
        let mut has_build = false;
        let mut building = false;
        let mut pending = false;
        for task in list.direct_tasks(&main.id).filter(|t| t.tool && !loop_task(t)) {
            pending |= !is_complete(task);
            if Self::build_task(task) {
                has_build = true;
                building |= task.status == "in_progress";
            }
        }
        // Legacy Planning cards lack move history. Finished builds can restore Review,
        // but only a build caught in progress proves work was underway at restart.
        let started = sync_status && has_build && (main.status != "planning" || !pending || building)
            && !self.is_running(slug, &main.id);
        if !started && (main.is("plan") || !pending) {
            return;
        }
        let waiting = started && (matches!(main.s("outcome"), Some("needs_input" | "blocked" | "failed" | "stopped" | "limit"))
            || matches!(main.plan_state(), Some("paused" | "stuck"))
            || main.status != "planning" && self.user_wait(main).is_some());
        let status = if !started { main.status.as_str() } else if waiting || !pending { "review" } else { "in_progress" };
        // Leave an ordinary completion to the plan pass (including its inbox and final wake).
        if !pending && !waiting && main.status == "in_progress" && main.plan_state() == Some("running") {
            return;
        }
        let repair = pending && matches!(main.plan_state(), None | Some("done"));
        if main.status == status && !repair {
            return;
        }
        let changed = self.change(slug, &main.id, |meta| {
            let Some(now) = self.tickets.index.peek(slug) else { return Ok(None) };
            if !now.get(&main.id).is_some_and(|t| std::ptr::eq(t.as_ref(), main))
                || (started && self.is_running(slug, &main.id)) || meta.get("status") != main.get("status")
                || meta.get("outcome") != main.get("outcome") || meta.get("plan") != main.get("plan")
                || !now.direct_tasks(&main.id).map(Arc::as_ptr).eq(list.direct_tasks(&main.id).map(Arc::as_ptr))
            {
                return Ok(None);
            }
            let mut patch = Map::new();
            if main.status != status { patch.insert("status".into(), status.into()); }
            if repair && let Some(plan) = Self::ensured(plan_in(meta), now.direct_tasks(&main.id).count()) {
                patch.insert("plan".into(), Value::Object(plan));
            }
            Ok(Some(patch))
        });
        if changed.is_ok() {
            // Also retry a stale snapshot, within the plan pass limit.
            self.again.lock().insert(slug.to_string());
        }
    }

    /// `advancePlans`: every running plan on the board moves forward. Cheap and idempotent. One pass per board at a
    /// time; a call during a pass makes it go again. A plan whose step panics is skipped (Bun catches per plan) and
    /// the board is never left marked as advancing (Bun's finally).
    pub fn advance_plans(&self, slug: &str) {
        if self.stopping() {
            return;
        }
        {
            // Under the advancing lock, so a pass ending now sees the request to go again.
            let mut adv = self.advancing.lock();
            if !adv.insert(slug.to_string()) {
                self.again.lock().insert(slug.to_string());
                return;
            }
        }
        // Clears the mark if the pass panics outside a plan step; a normal end clears it under the lock below.
        struct Mark<'a>(&'a Families, &'a str, bool);
        impl Drop for Mark<'_> {
            fn drop(&mut self) {
                if self.2 {
                    self.0.advancing.lock().remove(self.1);
                }
            }
        }
        let mut mark = Mark(self, slug, true);
        let mut rounds = 0;
        loop {
            rounds += 1;
            self.again.lock().remove(slug);
            let list = self.list(slug);
            let mut started = false;
            for p in list.planners() {
                let advance = || {
                    self.sync_build(slug, &list, p);
                    if !p.is("plan") || matches!(p.plan_state(), Some("done" | "paused")) || !is_manager(p) {
                        return false;
                    }
                    // Recheck the file in case the cached listing predates an outside edit.
                    let Some(p) = self.get(slug, &p.id) else { return false };
                    if !p.is("plan") || matches!(p.plan_state(), Some("done" | "paused")) || !is_manager(&p) {
                        return false;
                    }
                    self.advance_plan(slug, &p, &children(&list, &p.id))
                };
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(advance)) {
                    Ok(s) => started = s || started,
                    Err(e) => {
                        let why = e.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| e.downcast_ref::<String>().cloned()).unwrap_or_default();
                        eprintln!("[board] plan of {slug}/{}: {why}", p.id);
                    }
                }
            }
            if started {
                self.runs().dispatch(slug);
            }
            // Another call came in meanwhile, or a write found the plan changed: go again (its changes count).
            let mut adv = self.advancing.lock();
            if !self.again.lock().contains(slug) || rounds >= MAX_PASS_ROUNDS {
                if rounds >= MAX_PASS_ROUNDS {
                    eprintln!("[board] plans of {slug}: still changing after {rounds} passes; the next change moves them on");
                }
                adv.remove(slug);
                mark.2 = false;
                break;
            }
        }
    }

    /// `advancePlan`: one plan; true when it moved children to Ready. Every write checks the file still holds the plan
    /// this pass read (`orig`); when it doesn't, nothing more is written and the pass goes again.
    fn advance_plan(&self, slug: &str, planner: &Arc<Tk>, kids: &[Arc<Tk>]) -> bool {
        let Some(orig) = Self::plan_of(planner) else { return false };
        // Stuck plans can otherwise still dispatch backlog tasks before a
        // stopped main ticket resumes, or unstick when that reply finishes.
        if planner.main && planner.plan_state() == Some("stuck")
            && (planner.s("outcome") == Some("stopped") || orig.get("ticketOnly") == Some(&Value::Bool(true)))
        {
            return false;
        }
        let mut plan = orig.clone();
        let busy = self.is_running(slug, &planner.id);
        let awaiting = plan.get("awaiting").filter(|a| ckanban_core::jsnum::truthy(Some(a))).and_then(Value::as_str).map(str::to_string);
        if let (Some(aw), false) = (&awaiting, busy) {
            let o = planner.s("outcome");
            let auto = planner.get("limit").and_then(|l| l.get("auto")).is_some_and(|a| ckanban_core::jsnum::truthy(Some(a)));
            if o == Some("limit") && auto {
                return false;
            }
            if o == Some("limit") {
                self.stuck(slug, planner, kids, &orig, plan, "the run that plans the steps hit the usage limit");
                return false;
            }
            if let Some(o @ ("blocked" | "needs_input" | "failed" | "stopped")) = o {
                let reason = match o {
                    "needs_input" => crate::index::attention::STUCK_ON_QUESTIONS.to_string(),
                    "blocked" => "the run that plans the steps is blocked".into(),
                    o => format!("the run that plans the steps {o}"),
                };
                self.stuck(slug, planner, kids, &orig, plan, &reason);
                return false;
            }
            if aw == "final" {
                plan.insert("state".into(), "done".into());
                plan.insert("awaiting".into(), Value::Null);
                plan.insert("finishedAt".into(), now().into());
                if self.save_plan(slug, &planner.id, &orig, plan) {
                    self.note(slug, &planner.id, "Plan done: every ticket in this group finished and the final check ran.");
                    self.runs().notify(&format!("Plan done: {}", planner.title), "Every ticket in this group finished.", slug, &planner.id);
                }
                return false;
            }
            plan.insert("awaiting".into(), Value::Null);
        }
        let state = plan.get("state").and_then(Value::as_str).unwrap_or("").to_string();
        // A stuck main plan whose reason is gone runs again; the next round wakes it for its inbox as usual.
        if state == "stuck" && planner.main && !busy && self.unstick(slug, planner, &orig, &plan, kids) {
            return false;
        }
        if state == "stuck" && !planner.main {
            if !kids.is_empty() && kids.iter().all(|k| is_complete(k)) {
                self.close_plan(slug, planner, &orig, "Plan done: every ticket in this group finished, so the stuck plan was closed without another run.");
            }
            return false;
        }
        // The plan written back when it changed; false when the file's plan changed meanwhile.
        let save = |plan: Map<String, Value>| plan == orig || self.save_plan(slug, &planner.id, &orig, plan);
        if state == "finishing" {
            if !ckanban_core::jsnum::truthy(plan.get("awaiting")) && !busy {
                self.wake(slug, planner, &orig, plan, "final", Vec::new(), kids, Vec::new());
            } else {
                save(plan);
            }
            return false;
        }
        let step = plan_step(
            &plan,
            kids,
            &|id| self.is_running(slug, id),
            &|t| self.user_wait(t),
            &|t| self.last_summary(slug, t),
            &|t| self.report_of(slug, &t.id),
        );
        let done_main = planner.main && planner.status == "done";
        // A schedule's or automation's task that needs the user wakes its main ticket parked in Done; the next pass
        // (not held then) records the event and wakes it as in Review.
        if done_main
            && let Some(k) = step.events.iter().filter_map(|e| kids.iter().find(|k| k.id == e.child_id)).find(|k| loop_task_needs_user(k))
        {
            if self.wake_from_done(slug, &planner.id, &format!("the run \"{}\" needs you", k.title)) {
                self.again.lock().insert(slug.to_string());
            }
            return false;
        }
        // So does any other task that went wrong after the main ticket went to Done.
        if done_main
            && let Some((k, why)) = step.events.iter().filter_map(|e| kids.iter().find(|k| k.id == e.child_id)).find_map(|k| Some((k, late_problem(planner, k)?)))
        {
            if self.wake_for_problem(slug, planner, k, why) {
                self.again.lock().insert(slug.to_string());
            }
            return false;
        }
        let held = planner.main && (planner.status == "backlog" || done_main);
        // A main ticket parked in Done still starts its schedules' and automations' tasks; its other tasks wait.
        let to_start: Vec<&String> = step.start.iter().filter(|cid| !held || (done_main && kids.iter().any(|k| &k.id == *cid && loop_task(k)))).collect();
        for cid in to_start.iter().copied() {
            // Only a child still in Backlog, and only while the plan is the one this pass read (no Pause since):
            // both checked under the board's lock, where every ticket write happens.
            let r = self.change(slug, cid, |meta| {
                let plan_now = self.get(slug, &planner.id).and_then(|t| Self::plan_of(&t));
                if meta.get("status").and_then(Value::as_str) != Some("backlog") || !same_plan(plan_now.as_ref(), Some(&orig)) {
                    return Ok(None);
                }
                let mut p = Map::new();
                p.insert("status".into(), "ready".into());
                p.insert("mode".into(), "auto".into());
                p.insert("outcome".into(), Value::Null);
                p.insert("error".into(), Value::Null);
                // A main ticket that a run started hands its chain on to the tasks its plan starts.
                if self.get(slug, &planner.id).is_some_and(|t| t.get("startedBy").is_some_and(|v| v.get("chain").is_some())) {
                    let who = crate::tickets::rights::Who { tickets: &self.tickets, hooks: self.tickets.hooks() };
                    p.insert("startedBy".into(), who.plan_start(slug, &planner.id));
                }
                Ok(Some(p))
            });
            if let Ok(None) = r {
                self.again.lock().insert(slug.to_string());
            }
        }
        // Result cards go to the planner once its plan records the events (seen), so a pass that has to go again
        // doesn't add them twice.
        let mut cards: Vec<Value> = Vec::new();
        if !step.events.is_empty() {
            let mut inbox = plan.get("inbox").and_then(Value::as_array).cloned().unwrap_or_default();
            inbox.extend(step.events.iter().map(|e| Value::from(e.line.clone())));
            plan.insert("inbox".into(), Value::Array(inbox));
            let mut seen = plan.get("seen").and_then(Value::as_object).cloned().unwrap_or_default();
            for e in &step.events {
                seen.insert(e.child_id.clone(), e.sig.clone().into());
            }
            plan.insert("seen".into(), Value::Object(seen));
            cards = step.events.iter().filter(|e| e.result).filter_map(|e| self.result_card(slug, &e.child_id)).collect();
        }
        // A plan that only waits for the user's answer still wakes its main ticket for each result: work that doesn't
        // need the answer goes on, and the question stays open. Nothing else moves such a plan.
        let news = plan.get("inbox").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
        let quiet = state == "stuck" && !(news && wakes_beside_question(&plan, planner));
        let starts = !step.start.is_empty();
        let with_cards = |written: bool, cards: Vec<Value>| {
            if written {
                self.add_results(slug, &planner.id, cards);
            }
        };
        if held || quiet {
            // A Done main ticket whose tasks all finished quietly: its plan closes without moving the card.
            let inbox_empty = plan.get("inbox").and_then(Value::as_array).is_none_or(|a| a.is_empty());
            if done_main && !quiet && !busy && step.all_complete && inbox_empty && !ckanban_core::jsnum::truthy(plan.get("awaiting")) {
                plan.insert("state".into(), "done".into());
                plan.insert("awaiting".into(), Value::Null);
                plan.insert("reason".into(), Value::Null);
                plan.insert("finishedAt".into(), now().into());
            }
            with_cards(save(plan), cards);
            return if held { !to_start.is_empty() } else { starts };
        }
        let inbox: Vec<String> = plan.get("inbox").and_then(Value::as_array).into_iter().flatten().map(|v| or_empty(Some(v))).collect();
        if !busy && !ckanban_core::jsnum::truthy(plan.get("awaiting")) {
            if !inbox.is_empty() {
                let (_, no_progress, stuck) = progress_step(&plan, &family_sig(kids.iter().map(|k| &**k)));
                if stuck {
                    let waiting = slice16(&inbox.join("; "), 600).to_string();
                    let n = ckanban_core::jsnum::js_string(no_progress);
                    let written = self.stuck(slug, planner, kids, &orig, plan, &format!("{n} wakes in a row without any tool ticket changing; waiting events: {waiting}"));
                    with_cards(written, cards);
                    return false;
                }
                let key = format!("{slug}\u{0}{}", planner.id);
                let due = self.wake_due.lock().get(&key).copied();
                match due {
                    None => {
                        self.wake_due.lock().insert(key, now_ms() + PLAN_WAKE_DELAY_MS as f64);
                        let me = self.me.clone();
                        let s = slug.to_string();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(PLAN_WAKE_DELAY_MS + 5));
                            if let Some(me) = me.upgrade() {
                                me.advance_plans(&s);
                            }
                        });
                    }
                    Some(due) if now_ms() >= due => {
                        // The wait ends only when the wake is written; a pass that has to go again wakes then.
                        if self.wake(slug, planner, &orig, plan, "event", inbox, kids, cards) {
                            self.wake_due.lock().remove(&key);
                        }
                        return starts;
                    }
                    Some(_) => {}
                }
                with_cards(save(plan), cards);
                return starts;
            }
            if step.all_complete || (planner.main && kids.is_empty()) {
                if planner.main {
                    plan.insert("state".into(), "done".into());
                    plan.insert("awaiting".into(), Value::Null);
                    plan.insert("reason".into(), Value::Null);
                    plan.insert("finishedAt".into(), now().into());
                    let written = self.save_plan(slug, &planner.id, &orig, plan);
                    if written {
                        self.finished_to_review(slug, &planner.id);
                    }
                    with_cards(written, cards);
                    return false;
                }
                plan.insert("state".into(), "finishing".into());
                self.wake(slug, planner, &orig, plan, "final", Vec::new(), kids, cards);
                return false;
            }
            if let (Some(dead), false) = (&step.dead_end, starts) {
                with_cards(self.stuck(slug, planner, kids, &orig, plan, dead), cards);
                return false;
            }
        }
        with_cards(save(plan), cards);
        starts
    }

    /// `openForm`: the questions form in the ticket's chat still waiting for the user's answers.
    fn open_form(&self, t: &Tk) -> Value {
        let s = self.session(t);
        if crate::index::family::form_closed(t, s.as_ref()) {
            return json!([]);
        }
        s.and_then(|s| s.get("openForm").cloned()).filter(|f| !f.is_null()).unwrap_or_else(|| json!([]))
    }

    /// What a main ticket asked in its reply, without a form, while the user hasn't answered: the end of that reply, where
    /// the question is. Kept on the ticket from its first wake on (`ASKED_IN_WORDS`), as later replies come after it.
    fn asked_in_words(&self, slug: &str, t: &Tk) -> Option<String> {
        if crate::index::family::ask_closed(t) {
            return None;
        }
        if let Some(kept) = t.s(ASKED_IN_WORDS) {
            return Some(kept.to_string());
        }
        let said = if t.outcome_is("needs_input") { self.last_summary(slug, t) } else { String::new() };
        question_end(&said)
    }

    /// `wake`: the planner's session resumes with what happened (several events as one message). Nothing happens
    /// when the file's plan is no longer `from` (the pass goes again); true when the wake was written and sent.
    #[allow(clippy::too_many_arguments)]
    fn wake(&self, slug: &str, planner: &Arc<Tk>, from: &Map<String, Value>, mut plan: Map<String, Value>, kind: &str, events: Vec<String>, kids: &[Arc<Tk>], cards: Vec<Value>) -> bool {
        let open: Vec<crate::prompts::types::Question> = serde_json::from_value(self.open_form(planner)).unwrap_or_default();
        let asked = if planner.main && open.is_empty() { self.asked_in_words(slug, planner) } else { None };
        let form = !open.is_empty();
        let list = self.list(slug);
        let table = wake_table(kids, &list, &|id| self.is_running(slug, id));
        let pt: crate::prompts::types::Ticket = serde_json::from_value(Value::Object(planner.json.clone())).unwrap_or_default();
        let text = crate::prompts::main_role::main_wake_prompt(
            &pt,
            &crate::prompts::main_role::MainWake {
                kind: kind.into(),
                events,
                table,
                board: slug.into(),
                group: Some(!planner.main),
                open: Some(open),
                asked: asked.clone(),
            },
        );
        let (sig, no_progress, _) = progress_step(&plan, &family_sig(kids.iter().map(|k| &**k)));
        let wakeups = plan.get("wakeups").and_then(Value::as_f64).unwrap_or(0.0) + 1.0;
        plan.insert("inbox".into(), json!([]));
        plan.insert("awaiting".into(), kind.into());
        plan.insert("wakeups".into(), ckanban_core::jsnum::num(wakeups));
        plan.insert("progressSig".into(), sig.into());
        plan.insert("noProgress".into(), ckanban_core::jsnum::num(no_progress));
        if !self.save_plan(slug, &planner.id, from, plan) {
            return false;
        }
        self.add_results(slug, &planner.id, cards);
        if asked.as_deref() != planner.s(ASKED_IN_WORDS) {
            // Only while this wake is the last word: the user's answer may have come in just now, and it clears `awaiting`.
            let _ = self.change(slug, &planner.id, |meta| {
                let waits = plan_in(meta).is_some_and(|p| p.get("awaiting").and_then(Value::as_str) == Some(kind));
                Ok(waits.then(|| one(ASKED_IN_WORDS, asked.map(Value::from).unwrap_or(Value::Null))))
            });
        }
        let runs = self.runs();
        // A fresh chat would lose the open form.
        if !form {
            runs.auto_fresh(slug, &planner.id);
        }
        if planner.main {
            if planner.status == "done" && self.open_steps(slug, &planner.id) {
                self.unpark_main(slug, &planner.id, "its steps are still at work", false);
            }
            runs.wake(slug, &planner.id, text, None);
            return true;
        }
        let back = if planner.status == "in_progress" { "review".to_string() } else { planner.status.clone() };
        runs.wake(slug, &planner.id, text, Some(back));
        true
    }

    // ---- Feature status (board-features.ts) ----

    /// `facts`: the board's facts for a feature's status, its saved changes included.
    pub fn facts(&self, slug: &str, list: &BoardList, top_id: &str, pr_notes: &Map<String, Value>) -> Map<String, Value> {
        let sub = |t: &Tk| SubFacts {
            working: self.is_running(slug, &t.id) || t.status == "ready" || t.status == "in_progress" || self.family_working(slug, list, &t.id) > 0,
            headline: read_status(&self.outputs_path(slug, &t.id)).and_then(|s| s.get("next").and_then(Value::as_str).map(str::to_string)),
        };
        let mut f = status_facts(list, top_id, &|t| self.waits_on_user(slug, list, t), pr_notes, &sub);
        f.insert("changes".into(), self.saved_changes(slug, list, top_id));
        f
    }

    /// `featureStatus`: the top of id's own feature, its saved status and the board's facts.
    pub fn feature_status(&self, slug: &str, id: &str) -> Result<FeatureStatus, String> {
        let list = self.list(slug);
        let top = feature_root(&list, id).map(|i| list.tickets[i].clone()).ok_or_else(|| Self::not_found(id))?;
        let dir = self.outputs_dir(slug, &top.id);
        let saved = read_status(&dir);
        let notes = saved.as_ref().and_then(|s| s.get("prNotes")).and_then(Value::as_object).cloned().unwrap_or_default();
        let facts = self.facts(slug, &list, &top.id, &notes);
        let feature = is_feature(&list, &top);
        Ok(FeatureStatus { top, feature, saved, facts, path: status_md(&dir) })
    }

    /// `refreshStatusFile`: status.md rewritten from the saved status and the facts now.
    pub fn refresh_status_file(&self, slug: &str, id: &str) -> Option<PathBuf> {
        let _g = self.status_lock.lock();
        let f = self.feature_status(slug, id).ok()?;
        if f.saved.is_none() && !f.feature {
            return None;
        }
        let dir = self.outputs_dir(slug, &f.top.id);
        if let Err(e) = write_status(&dir, &f.top.id, &f.top.title, f.saved.as_ref(), &f.facts, false) {
            eprintln!("[board] status of {slug}/{}: {e}", f.top.id);
        }
        Some(f.path)
    }

    /// `updateStatus` (update_status): only the sections the patch names change, on the top of id's family.
    pub fn update_status(&self, slug: &str, id: &str, patch: &[(String, Option<String>)], pr_notes: Option<&[(String, Option<String>)]>) -> Result<(FeatureStatus, String), String> {
        let _g = self.status_lock.lock();
        let list = self.list(slug);
        let top = feature_root(&list, id).map(|i| list.tickets[i].clone()).ok_or_else(|| Self::not_found(id))?;
        let dir = self.outputs_dir(slug, &top.id);
        let at = now();
        let rows = feature_rows(&list, &top.id);
        let sig = family_sig(rows.iter().skip(1).map(|r| list.at(r.idx)));
        let saved = apply_patch(read_status(&dir), patch, pr_notes, &at, &sig);
        let notes = saved.get("prNotes").and_then(Value::as_object).cloned().unwrap_or_default();
        let facts = self.facts(slug, &list, &top.id, &notes);
        let markdown = write_status(&dir, &top.id, &top.title, Some(&saved), &facts, true).map_err(|e| e.to_string())?;
        self.patch(slug, &top.id, one("statusAt", at.into()))?;
        Ok((self.feature_status(slug, &top.id)?, markdown))
    }

    /// `addStatusNote` ("Add a note"): saved in the status under its date.
    pub fn add_status_note(&self, slug: &str, id: &str, text: &str) -> Result<FeatureStatus, String> {
        let note = slice16(js_trim(text), STATUS_NOTE_MAX).to_string();
        if note.is_empty() {
            return Err("the note is empty".into());
        }
        let _g = self.status_lock.lock();
        let list = self.list(slug);
        let top = feature_root(&list, id).map(|i| list.tickets[i].clone()).ok_or_else(|| Self::not_found(id))?;
        let dir = self.outputs_dir(slug, &top.id);
        let at = now();
        let mut saved = read_status(&dir).unwrap_or_default();
        saved.insert("updatedAt".into(), at.clone().into());
        let mut notes = saved.get("notes").and_then(Value::as_array).cloned().unwrap_or_default();
        notes.push(json!({ "at": at, "text": note, "delivered": false }));
        saved.insert("notes".into(), Value::Array(notes));
        let pr = saved.get("prNotes").and_then(Value::as_object).cloned().unwrap_or_default();
        let facts = self.facts(slug, &list, &top.id, &pr);
        write_status(&dir, &top.id, &top.title, Some(&saved), &facts, true).map_err(|e| e.to_string())?;
        self.patch(slug, &top.id, one("statusAt", at.into()))?;
        self.feature_status(slug, &top.id)
    }

    /// `land_milestone`'s record: the milestone in the status (last 20), statusAt and a comment.
    pub fn record_milestone(&self, slug: &str, id: &str, text: &str, landed: &str) -> Result<(), String> {
        let _g = self.status_lock.lock();
        let t = self.get(slug, id).ok_or_else(|| Self::not_found(id))?;
        let dir = self.outputs_dir(slug, id);
        let mut saved = read_status(&dir).unwrap_or_default();
        saved.insert("updatedAt".into(), now().into());
        let mut ms = saved.get("milestones").and_then(Value::as_array).cloned().unwrap_or_default();
        ms.push(json!({ "at": now(), "summary": text, "landed": landed }));
        let keep = ms.len().saturating_sub(20);
        saved.insert("milestones".into(), Value::Array(ms[keep..].to_vec()));
        let list = self.list(slug);
        let pr = saved.get("prNotes").and_then(Value::as_object).cloned().unwrap_or_default();
        let facts = self.facts(slug, &list, id, &pr);
        write_status(&dir, id, &t.title, Some(&saved), &facts, true).map_err(|e| e.to_string())?;
        self.patch(slug, id, one("statusAt", now().into()))?;
        self.note(slug, id, &format!("Milestone landed: {text} ({landed})."));
        Ok(())
    }

    /// `savedChanges`: a feature's saved changes from the cache (null until first built); rebuilt in the background
    /// when the family changed or after CHANGES_TTL_MS.
    fn saved_changes(&self, slug: &str, list: &BoardList, top_id: &str) -> Value {
        let Some(top) = list.get(top_id) else { return Value::Null };
        if !(is_feature(list, top) || top.is("statusAt")) {
            return Value::Null;
        }
        let key = format!("{slug}\u{0}{top_id}");
        let rows = feature_rows(list, top_id);
        let sig = family_sig(rows.iter().map(|r| list.at(r.idx)));
        let (stale, value) = match self.changes.lock().get(&key) {
            Some(c) => (c.sig != sig || now_ms() - c.at > CHANGES_TTL_MS, c.value.clone()),
            None => (true, Value::Null),
        };
        if stale && !self.stopping() && self.changes_checks.lock().insert(key.clone()) {
            let me = self.me.clone();
            let (slug, top_id) = (slug.to_string(), top_id.to_string());
            std::thread::spawn(move || {
                if let Some(me) = me.upgrade() {
                    me.build_changes(&slug, &top_id, &key, sig);
                    me.changes_checks.lock().remove(&key);
                }
            });
        }
        value
    }

    fn build_changes(&self, slug: &str, top_id: &str, key: &str, sig: String) {
        let prev = self.changes.lock().get(key).map(|c| c.value.clone()).unwrap_or(Value::Null);
        let value = self.read_changes(slug, top_id).unwrap_or_else(|| prev.clone());
        self.changes.lock().insert(key.to_string(), ChangesEntry { at: now_ms(), sig, value: value.clone() });
        if value == prev || value.is_null() || self.stopping() {
            return;
        }
        let Some(top) = self.get(slug, top_id) else { return };
        if let Some(file) = value.get("file").and_then(Value::as_str) {
            let _ = std::fs::write(file, saved_changes_markdown(&top.title, &value));
        }
        self.refresh_status_file(slug, top_id);
        let _ = self.patch(slug, top_id, one("statusAt", now().into()));
    }

    /// `readChanges`: with version history, the entries carrying "Ckanban-Feature: <topId>" on the base branch (and
    /// its remote copy) and the main ticket's copy, newest first; without, the files the family's tickets edited.
    /// None when it can't tell (a failing git): the last list stays.
    fn read_changes(&self, slug: &str, top_id: &str) -> Option<Value> {
        let profile = self.profile(slug)?;
        let path = PathBuf::from(profile.get("path").and_then(Value::as_str)?);
        let list = self.list(slug);
        let top = list.get(top_id)?.clone();
        let full = self.outputs_dir(slug, top_id).join(SAVED_CHANGES_FILE);
        let with_file = |kind: &str, items: Vec<Value>| -> Value {
            let mut m = Map::new();
            m.insert("kind".into(), kind.into());
            let more = items.len() > super::status::CHANGES_SHOWN;
            m.insert("items".into(), Value::Array(items));
            if more {
                m.insert("file".into(), full.to_string_lossy().into_owned().into());
            }
            Value::Object(m)
        };
        let repo = wait(crate::git::repo::repo_kind(&path, false));
        use crate::git::repo::RepoKind;
        if matches!(repo, RepoKind::Local | RepoKind::Remote) {
            let base = profile.get("baseBranch").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("main").to_string();
            // A branch name is a ref, never an option: one starting with "-" is left out of the git arguments.
            let mut refs: Vec<String> = vec![base.clone()].into_iter().filter(|r| !r.starts_with('-')).collect();
            if repo == RepoKind::Remote {
                refs.push(format!("origin/{base}"));
            }
            let grep = format!("--grep=^{FEATURE_TRAILER}: {top_id}$");
            let branch = top.s("branch").filter(|s| !s.is_empty() && !s.starts_with('-')).map(str::to_string);
            if refs.is_empty() && branch.is_none() {
                // Nothing left to read (git log would read the current branch instead).
                return None;
            }
            let mut args = vec!["log".to_string(), "--ignore-missing".into(), "--format=%H%x09%h%x09%s".into(), grep.clone()];
            args.extend(refs.iter().cloned());
            args.extend(branch.iter().cloned());
            args.push("--".into());
            let out = git(&path, &args)?;
            let all: Vec<(String, String, String)> = out
                .split('\n')
                .filter(|l| !js_trim(l).is_empty())
                .map(|l| {
                    let mut p = l.split('\t');
                    let full = p.next().unwrap_or("").to_string();
                    let id = p.next().unwrap_or("").to_string();
                    (full, id, js_trim(&p.collect::<Vec<_>>().join("\t")).to_string())
                })
                .collect();
            let dropped = match &branch {
                Some(b) => copy_duplicates(&path, &grep, &refs, b, &all),
                None => HashSet::new(),
            };
            let items: Vec<Value> = all.iter().filter(|c| !dropped.contains(&c.0)).map(|(_, id, text)| json!({ "id": id, "text": text })).collect();
            return Some(if items.is_empty() { Value::Null } else { with_file("history", items) });
        }
        let mut files: Vec<String> = Vec::new();
        let mut seen = HashSet::new();
        for r in feature_rows(&list, top_id) {
            let t = list.at(r.idx);
            if r.depth == 0 || !t.main {
                let log = self.tickets.ticket_dir(slug, &t.id).join("activity.jsonl");
                for f in self.digests.get_now(&log).edited {
                    if seen.insert(f.clone()) {
                        files.push(f);
                    }
                }
            }
        }
        let p = path.to_string_lossy();
        let root = if p.ends_with('/') { p.to_string() } else { format!("{p}/") };
        let mut items: Vec<String> = files.into_iter().map(|f| f.strip_prefix(&root).map(str::to_string).unwrap_or(f)).collect();
        items.sort_by(|a, b| crate::runs::js::cmp16(a, b));
        let items: Vec<Value> = items.into_iter().map(|t| json!({ "text": t })).collect();
        Some(if items.is_empty() { Value::Null } else { with_file("files", items) })
    }
}

/// Waits for an async check from any thread: inside the runtime (a hook's future, an async caller) on a thread of its
/// own, so the runtime's thread is never asked to block on itself.
fn wait<T: Send>(f: impl std::future::Future<Output = T> + Send) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => std::thread::scope(|s| s.spawn(|| h.block_on(f)).join().expect("the check's thread")),
        Err(_) => crate::tickets::writer::block(f),
    }
}

/// `git <args>` in dir: its output, None when it fails or takes longer than 20 s.
fn git(dir: &Path, args: &[String]) -> Option<String> {
    let mut cmd = std::process::Command::new(crate::git::cmd::git_bin());
    cmd.args(args);
    limited(cmd, dir)
}

/// The command's output in dir, None when it fails or takes longer than 20 s (Bun's `runCmd` timeout). It runs in a
/// process group of its own, so a hung pipeline (sh and the gits under it) is killed whole.
fn limited(mut cmd: std::process::Command, dir: &Path) -> Option<String> {
    use std::os::unix::process::CommandExt;
    let mut child = cmd
        .current_dir(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = std::io::Read::read_to_end(&mut out, &mut s);
        s
    });
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let bytes = reader.join().ok()?;
                return st.success().then(|| String::from_utf8_lossy(&bytes).into_owned());
            }
            Ok(None) if start.elapsed() > std::time::Duration::from_secs(20) => {
                // SAFETY: kill(2) on the group this child leads; no memory is touched.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(_) => return None,
        }
    }
}

/// `copyDuplicates`: entries only on the main ticket's copy whose change is already on the base branch (same patch,
/// or same subject line). Empty when unsure.
fn copy_duplicates(cwd: &Path, grep: &str, base_refs: &[String], branch: &str, all: &[(String, String, String)]) -> HashSet<String> {
    let mut dropped = HashSet::new();
    let mut args = vec!["log".to_string(), "--ignore-missing".into(), "--format=%H".into(), grep.into(), branch.into(), "--not".into()];
    args.extend(base_refs.iter().cloned());
    args.push("--".into());
    let Some(out) = git(cwd, &args) else { return dropped };
    let copy_only: HashSet<String> = out.split('\n').map(|l| js_trim(l).to_string()).filter(|l| !l.is_empty()).collect();
    let on_base: Vec<&(String, String, String)> = all.iter().filter(|c| !copy_only.contains(&c.0)).collect();
    if copy_only.is_empty() || on_base.is_empty() {
        return dropped;
    }
    let subjects: HashSet<&str> = on_base.iter().map(|c| c.2.as_str()).collect();
    for c in all {
        if copy_only.contains(&c.0) && subjects.contains(c.2.as_str()) {
            dropped.insert(c.0.clone());
        }
    }
    let rest: Vec<String> = all.iter().filter(|c| copy_only.contains(&c.0) && !dropped.contains(&c.0)).map(|c| c.0.clone()).collect();
    if rest.is_empty() {
        return dropped;
    }
    let mut sh = vec![
        "-c".to_string(),
        "git log --no-walk=unsorted -p --no-color --format=\"commit %H\" \"$@\" | git patch-id --stable".into(),
        "sh".into(),
    ];
    sh.extend(on_base.iter().map(|c| c.0.clone()));
    sh.extend(rest.iter().cloned());
    let mut cmd = std::process::Command::new("sh");
    cmd.args(&sh);
    let Some(text) = limited(cmd, cwd) else { return dropped };
    let by_commit: HashMap<String, String> = text
        .split('\n')
        .filter_map(|l| {
            let p: Vec<&str> = js_trim(l).split(' ').collect();
            (p.len() == 2).then(|| (p[1].to_string(), p[0].to_string()))
        })
        .collect();
    let base_patches: HashSet<&String> = on_base.iter().filter_map(|c| by_commit.get(&c.0)).collect();
    for sha in rest {
        if by_commit.get(&sha).is_some_and(|p| base_patches.contains(p)) {
            dropped.insert(sha);
        }
    }
    dropped
}

/// The parent a ticket hangs under now (for callers outside: `parentLink(t)?.id`).
pub fn parent_id_of(list: &BoardList, t: &Tk) -> Option<String> {
    parent_in(list, t).map(|(p, _)| list.at(p).id.clone())
}

#[cfg(test)]
mod one_session_tests {
    use super::*;
    use crate::core::{Core, Services};

    fn setup(profile_extra: Value) -> (tempfile::TempDir, Arc<Core>, Arc<Families>) {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let mut profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        profile.as_object_mut().unwrap().extend(profile_extra.as_object().unwrap().clone());
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let core = Core::new(d.path(), Services::stand_ins());
        let f = Families::new(core.tickets.clone(), core.reads.clone());
        (d, core, f)
    }

    fn make(core: &Core, title: &str, fields: Value) -> String {
        let mut m = Map::new();
        m.insert("title".into(), title.into());
        m.insert("body".into(), "".into());
        let id = core.tickets.create("b", m).unwrap().id.clone();
        core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
        id
    }

    #[test]
    fn a_main_ticket_with_no_tasks_turns_plain_keeps_the_board_effort_and_ignores_an_old_main_model() {
        let (_d, core, f) = setup(json!({ "mainModel": "opus", "model": "sonnet", "effort": "high" }));
        let id = make(&core, "Small", json!({ "main": true, "status": "in_progress", "plan": { "state": "running" }, "statusAt": "2026-12-04T00:00:00.000Z", "startSha": "abc", "sessionId": "s-1", "worktree": "/tmp/w", "branch": "ck/x" }));
        let t = f.make_one_session("b", &id).unwrap();
        assert!(!t.main);
        for k in ["plan", "statusAt", "startSha"] {
            assert!(!t.is(k), "{k} is cleared");
        }
        // The old main ticket model counts for nothing: its run takes the desk teammate's, else the board's.
        assert_eq!(t.s("model"), None);
        assert_eq!(t.s("effort"), Some("high"));
        assert!(t.is("oneSessionStart"));
        // Same session and the same copy of the project.
        assert_eq!((t.s("sessionId"), t.s("worktree"), t.s("branch")), (Some("s-1"), Some("/tmp/w"), Some("ck/x")));
        let notes: Vec<String> = core.tickets.comments("b", &id).iter().filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string)).collect();
        assert!(notes.iter().any(|n| n == ONE_SESSION_NOTE), "{notes:?}");
    }

    #[test]
    fn its_own_model_and_effort_stay_and_nothing_is_written_without_a_board_choice() {
        let (_d, core, f) = setup(json!({ "mainModel": "opus", "effort": "high" }));
        let own = make(&core, "Own", json!({ "main": true, "model": "haiku", "effort": "low" }));
        let t = f.make_one_session("b", &own).unwrap();
        assert_eq!((t.s("model"), t.s("effort")), (Some("haiku"), Some("low")));
        let (_d2, core2, f2) = setup(json!({}));
        let bare = make(&core2, "Bare", json!({ "main": true }));
        let t = f2.make_one_session("b", &bare).unwrap();
        assert!(!t.main && !t.is("model") && !t.is("effort"));
    }

    #[test]
    fn a_main_ticket_with_tasks_or_a_plain_ticket_is_refused() {
        let (_d, core, f) = setup(json!({ "mainModel": "opus" }));
        let main = make(&core, "Big", json!({ "main": true, "plan": { "state": "running" } }));
        make(&core, "Task", json!({ "tool": true, "kind": "build", "parentId": main, "status": "ready" }));
        let e = f.make_one_session("b", &main).unwrap_err();
        assert!(e.contains("already has tickets in its family"), "{e}");
        assert_eq!(f.one_session_refused("b", &main), Some(e));
        let t = core.tickets.get("b", &main).unwrap();
        assert!(t.main && t.is("plan") && !t.is("model") && !t.is("oneSessionStart"));
        assert!(core.tickets.comments("b", &main).iter().all(|c| c.get("text").and_then(Value::as_str) != Some(ONE_SESSION_NOTE)));
        let plain = make(&core, "Plain", json!({}));
        assert!(f.make_one_session("b", &plain).unwrap_err().contains("not a main ticket"));
    }

    #[test]
    fn a_sub_feature_is_refused_and_a_switch_clears_the_saved_request() {
        let (_d, core, f) = setup(json!({}));
        let top = make(&core, "Top", json!({ "main": true }));
        let sub = make(&core, "Sub", json!({ "main": true, "partOf": top }));
        let e = f.make_one_session("b", &sub).unwrap_err();
        assert!(e.contains("is part of another feature"), "{e}");
        assert!(core.tickets.get("b", &sub).unwrap().main);
        let asked = make(&core, "Asked", json!({ "main": true, "oneSessionAsked": true }));
        let t = f.make_one_session("b", &asked).unwrap();
        assert!(!t.main && !t.is("oneSessionAsked"));
    }

    #[test]
    fn build_replay_reuses_the_saved_task_even_after_completion() {
        let (_d, core, _) = setup(json!({}));
        struct Hooks;
        impl crate::tickets::hooks::BoardHooks for Hooks {
            fn place_in_feature(&self, _: &str, _: &mut Map<String, Value>) -> Result<(), String> { Ok(()) }
        }
        core.tickets.set_hooks(Arc::new(Hooks));
        let main = make(&core, "Feature", json!({"main": true, "status":"in_progress"}));
        let task = |key: Value| core.tickets.create("b", json!({
            "title":"Build", "body":"Do it", "tool":true, "parentId":main, "kind":"build", "planKey":key
        }).as_object().unwrap().clone()).unwrap().id.clone();
        let (a,b) = std::thread::scope(|s| {
            let other = s.spawn(|| task(json!("first")));
            (task(json!("first")), other.join().unwrap())
        });
        assert_eq!(a,b);
        core.tickets.patch("b",&a,one("status","done".into())).unwrap();
        assert_eq!(task(json!("first")),a);
        assert_ne!(task(json!("second")),a);
        let unkeyed = task(Value::Null);
        assert_ne!(unkeyed, a);
        assert_eq!(task(Value::Null), unkeyed);
    }

    #[test]
    fn legacy_planning_keeps_the_next_build_paused_until_start() {
        for finished in ["done", "review"] {
            let (_dir, core, f) = setup(json!({}));
            let main = make(&core, "Main", json!({"main":true,"status":"planning","plan":{"state":"running"}}));
            make(&core, "Built", json!({"tool":true,"kind":"build","parentId":main,"status":finished,"outcome":"done","runCount":1}));
            let pending = make(&core, "Next", json!({"tool":true,"kind":"build","parentId":main,"status":"backlog"}));
            assert!(!core.tickets.get("b", &main).unwrap().is("reopenedFrom"));
            f.advance_plans("b");
            assert_eq!(core.tickets.get("b", &main).unwrap().status, "planning");
            assert!(core.tickets.check_start("b", &core.tickets.get("b", &pending).unwrap()).is_err());
            core.tickets.update("b", &main, &one("status", "ready".into()), true).unwrap();
            assert_eq!(core.tickets.get("b", &main).unwrap().status, "ready");
            assert!(core.tickets.check_start("b", &core.tickets.get("b", &pending).unwrap()).is_err());
            // The main run takes its slot before its children can start.
            core.tickets.update_quiet("b", &main, one("status", "in_progress".into())).unwrap();
            f.advance_plans("b");
            assert_eq!(core.tickets.get("b", &pending).unwrap().status, "ready");
            assert!(core.tickets.check_start("b", &core.tickets.get("b", &pending).unwrap()).is_ok());
        }
    }

    #[test]
    fn interrupted_creation_manual_planning_survives_restart_and_plan_pass() {
        let (dir, core, _) = setup(json!({}));
        let main = make(&core, "Main", json!({"main":true,"status":"in_progress","plan":{"state":"running"}}));
        make(&core, "Built", json!({"tool":true,"kind":"build","parentId":main,"status":"done"}));
        let pending = make(&core, "Next", json!({"tool":true,"kind":"build","parentId":main,"status":"backlog"}));
        core.tickets.update("b", &main, &one("status", "planning".into()), true).unwrap();
        let core = Core::new(dir.path(), Services::stand_ins());
        let f = Families::new(core.tickets.clone(), core.reads.clone());
        let saved = core.tickets.list("b");
        f.sync_build("b", &saved, saved.get(&main).unwrap());
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "planning");
        assert!(core.tickets.check_start("b", &core.tickets.get("b", &pending).unwrap()).is_err());
    }

    #[test]
    fn a_running_main_can_finish_its_stop_in_planning_before_the_move_returns() {
        let (_dir, core, f) = setup(json!({}));
        let main = make(&core, "Main", json!({"main":true,"status":"in_progress"}));
        make(&core, "Built", json!({"tool":true,"kind":"build","parentId":main,"status":"done"}));
        core.tickets.update_quiet("b", &main, one("status", "planning".into())).unwrap();
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "planning");
    }

    #[test]
    fn interrupted_creation_first_task_dispatches_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        #[derive(Default)]
        struct Runs(AtomicUsize);
        impl PlanRuns for Runs {
            fn dispatch(&self, _: &str) { self.0.fetch_add(1, Ordering::SeqCst); }
        }
        for (group, kind) in [(false, "explore"), (false, "review"), (true, "build")] {
            let (_dir, core, f) = setup(json!({}));
            let runs = Arc::new(Runs::default());
            f.set_runs(runs.clone());
            let parent = make(&core, "Parent", if group {
                let top = make(&core, "Main", json!({"main":true,"status":"in_progress"}));
                json!({"tool":true,"kind":"group","status":"in_progress","parentId":top})
            } else {
                json!({"main":true,"status":"planning"})
            });
            let id = make(&core, "Task", json!({"tool":true,"kind":kind,"parentId":parent,"status":"backlog"}));
            f.advance_plans("b");
            f.advance_plans("b");
            assert_eq!(core.tickets.get("b", &id).unwrap().status, "ready", "{kind}");
            assert_eq!(runs.0.load(Ordering::SeqCst), 1);
            assert_eq!(core.tickets.get("b", &parent).unwrap().status, if group { "in_progress" } else { "planning" });
        }
    }

    #[test]
    fn interrupted_creation_retry_repairs_only_missing_plans() {
        use crate::tickets::{hooks::{BoardHooks, RunState}, routes::{Reply, Req, Writes}};
        struct Hooks;
        impl BoardHooks for Hooks {
            fn run_state(&self, _: &str, _: &str) -> RunState {
                RunState { active: true, ..Default::default() }
            }
            fn place_in_feature(&self, _: &str, _: &mut Map<String, Value>) -> Result<(), String> { Ok(()) }
        }
        let (_dir, core, f) = setup(json!({}));
        core.tickets.set_hooks(Arc::new(Hooks));
        let writes = Writes::new(core.tickets.clone(), core.reads.clone(), Arc::new(crate::api::StandIn), Arc::new(|_, _| Ok(vec![])));
        writes.set_families(f);
        for (plan, status, want) in [(None, "backlog", "ready"), (Some("paused"), "backlog", "backlog"), (Some("done"), "done", "done")] {
            let parent = make(&core, "Parent", json!({"main":true,"status":"planning","plan":plan.map(|state| json!({"state":state}))}));
            let id = make(&core, "Task", json!({"tool":true,"kind":"explore","parentId":parent,"planKey":"first","status":status}));
            let req = Req {
                method: "POST".into(), path: "/api/profiles/b/tickets".into(), query: String::new(),
                run: Some(format!("b/{parent}")), huddle: false, source: None, agent: None, agent_id: None,
                content_type: "application/json".into(), file_name: None,
                body: json!({"title":"Task","kind":"explore","planKey":"first"}).to_string().into_bytes(),
                user: Arc::new(|| false), from_user: Arc::new(|| false),
                live: Some(crate::runloop::live_pass::Live { board: "b".into(), id: parent.clone(), seat: crate::runloop::live_pass::Seat::Run, named: false }),
            };
            let Some(Reply::Json(code, body)) = writes.answer(&req) else { panic!("expected a task") };
            assert_eq!(code, 200, "{body}");
            assert_eq!(body["id"], id);
            assert_eq!(body["reused"], true);
            assert_eq!(core.tickets.list("b").direct_tasks(&parent).count(), 1);
            assert_eq!(core.tickets.get("b", &id).unwrap().status, want);
            assert_eq!(core.tickets.get("b", &parent).unwrap().plan_state(), plan.or(Some("running")));
        }
    }

    #[test]
    fn build_recovery_repairs_closed_and_missing_plans_only_for_saved_work() {
        let (_d, core, f) = setup(json!({}));
        for (kind,status,want) in [("build","done","review"),("fix","in_progress","in_progress"),("build","backlog","planning"),("explore","done","planning")] {
            let main = make(&core, kind, json!({"main":true,"status":"planning","plan": if status=="done" {json!({"state":"done"})} else {Value::Null}}));
            make(&core,"Task",json!({"tool":true,"kind":kind,"parentId":main,"status":status}));
            f.advance_plans("b");
            assert_eq!(core.tickets.get("b",&main).unwrap().status,want);
        }
    }

    #[test]
    fn build_question_moves_to_review_until_reply() {
        let (_d, core, f) = setup(json!({}));
        let main = make(&core,"Feature", json!({"main":true,"status":"in_progress","outcome":"needs_input","plan":{"state":"running"}}));
        make(&core,"Task",json!({"tool":true,"kind":"build","status":"in_progress","parentId":main}));
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b",&main).unwrap().status,"review");
        core.tickets.patch("b", &main, one("outcome", "done".into())).unwrap();
        // A pass that read the reply cannot override a later move by the user.
        let answered = core.tickets.list("b");
        core.tickets.patch("b", &main, one("status", "backlog".into())).unwrap();
        f.sync_build("b", &answered, answered.get(&main).unwrap());
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "backlog");
        core.tickets.patch("b", &main, one("status", "review".into())).unwrap();
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b",&main).unwrap().status,"in_progress");
    }

    #[test]
    fn a_finished_build_leaves_planning_and_in_progress_but_preserves_ready() {
        let (_d, core, f) = setup(json!({}));
        let fin = |status: &str| {
            let main = make(&core, status, json!({ "main": true, "status": status, "plan": { "state": "running" } }));
            make(&core, "Task", json!({ "tool": true, "kind": "build", "parentId": main, "status": "done" }));
            main
        };
        let stale = fin("in_progress");
        let review = fin("review");
        let planning = fin("planning");
        let ready = fin("ready");
        f.advance_plans("b");
        for (id, want) in [(&stale, "review"), (&review, "review"), (&planning, "review"), (&ready, "ready")] {
            let t = core.tickets.get("b", id).unwrap();
            assert_eq!(t.plan_state(), Some("done"), "{want}");
            assert_eq!(t.status, want);
        }
        let moved = |id: &str| core.tickets.comments("b", id).iter().any(|c| c.get("text").and_then(Value::as_str).is_some_and(|t| t.contains("moved to Review")));
        assert!(moved(&stale) && !moved(&review));
    }
}

/// A main ticket parked in Done that hosts schedules' and automations' tasks: it stays in Done while they end well,
/// goes to Review (remembering it came from Done) when one needs the user, and back to Done once nothing waits.
#[cfg(test)]
mod done_main_tests {
    use super::*;
    use crate::core::{Core, Services};

    fn setup() -> (tempfile::TempDir, Arc<Core>, Arc<Families>) {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let core = Core::new(d.path(), Services::stand_ins());
        let f = Families::new(core.tickets.clone(), core.reads.clone());
        (d, core, f)
    }

    fn make(core: &Core, title: &str, fields: Value) -> String {
        let mut m = Map::new();
        m.insert("title".into(), title.into());
        m.insert("body".into(), "".into());
        let id = core.tickets.create("b", m).unwrap().id.clone();
        core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
        id
    }

    fn task(core: &Core, main: &str, title: &str, fields: Value) -> String {
        let mut m = json!({ "tool": true, "kind": "build", "parentId": main, "runCount": 1, "runEndedAt": "2026-12-05T01:00:00.000Z" });
        m.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        make(core, title, m)
    }

    fn notes(core: &Core, id: &str) -> Vec<String> {
        core.tickets.comments("b", id).iter().filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string)).collect()
    }

    fn done_main(core: &Core) -> String {
        make(core, "WhatsApp desk", json!({ "main": true, "status": "done", "plan": { "state": "running" }, "runEndedAt": "2026-12-04T00:00:00.000Z" }))
    }

    #[test]
    fn a_done_main_stays_done_when_its_schedule_and_automation_tasks_end_well() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let s = task(&core, &main, "Morning check", json!({ "scheduleId": "s1", "status": "review", "outcome": "done" }));
        let a = task(&core, &main, "WhatsApp desk: 3 unread", json!({ "source": { "provider": "x", "loopId": "l1" }, "status": "done", "outcome": "done" }));
        f.advance_plans("b");
        f.after_run_end("b", &s);
        f.after_run_end("b", &a);
        f.advance_plans("b");
        let t = core.tickets.get("b", &main).unwrap();
        assert_eq!(t.status, "done");
        assert!(!t.is(WOKE_FROM_DONE));
        // Its plan closes quietly: nothing left to run, no card moved.
        assert_eq!(t.plan_state(), Some("done"));
        assert!(notes(&core, &main).iter().all(|n| !n.contains("Review")), "{:?}", notes(&core, &main));
    }

    #[test]
    fn a_done_main_still_starts_its_loop_tasks_but_not_its_other_tasks() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        // In Backlog without waiting for a start (moved back there by hand): the plan starts it as in Review.
        let lp = task(&core, &main, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "backlog", "runCount": 0, "runEndedAt": null }));
        let plain = task(&core, &main, "Build", json!({ "status": "backlog", "runCount": 0, "runEndedAt": null }));
        // Waits in Backlog for the user or the main ticket: a move by hand starts it, as in Review.
        let waits = task(&core, &main, "Waiting item", json!({ "source": { "loopId": "l1" }, "status": "backlog", "waitsForStart": true, "runCount": 0, "runEndedAt": null }));
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b", &lp).unwrap().status, "ready");
        assert_eq!(core.tickets.get("b", &plain).unwrap().status, "backlog");
        assert_eq!(core.tickets.get("b", &waits).unwrap().status, "backlog");
        let moved = core.tickets.update("b", &waits, json!({ "status": "ready" }).as_object().unwrap(), true).unwrap();
        assert_eq!(moved.status, "ready");
        assert!(!moved.is("waitsForStart"));
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
    }

    #[test]
    fn a_loop_task_that_needs_the_user_moves_its_done_main_to_review_and_the_card_names_it() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let q = task(&core, &main, "WhatsApp desk: 3 unread", json!({ "source": { "loopId": "l1" }, "status": "review", "outcome": "needs_input" }));
        f.after_run_end("b", &q);
        let t = core.tickets.get("b", &main).unwrap();
        assert_eq!(t.status, "review");
        assert!(t.is(WOKE_FROM_DONE));
        assert!(notes(&core, &main).contains(&"Back to Review: the run \"WhatsApp desk: 3 unread\" needs you.".to_string()));
        let list = f.list("b");
        let a = f.attention("b", &list, &t).unwrap();
        assert_eq!(a.step_id.as_deref(), Some(q.as_str()));
        assert!(a.label.contains("WhatsApp desk: 3 unread"), "{}", a.label);
        // Nothing more happens to the main ticket on a later look while the task still asks.
        assert!(!f.settle_woken("b", &main));
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "review");
    }

    #[test]
    fn a_stopped_tasks_card_and_wake_line_say_why_it_stopped() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let made = "Task of t_1 (\"Desk\"), made by the schedule \"Morning check\".";
        let offline = "Could not start: Couldn't reach the online copy of your project.";
        let card = |outcome: &str, rows: &[&str]| {
            let id = task(&core, &main, "Morning check", json!({ "status": "review", "outcome": outcome }));
            for r in rows {
                core.tickets.note("b", &id, r);
            }
            (id.clone(), f.result_card("b", &id).unwrap()["summary"].as_str().unwrap().to_string())
        };
        let own = "Blocked: the WhatsApp tab shows the login screen.\n\nSign in there.";
        let long = format!("Run failed (exit 1): The model is not supported.\n\n{}", "at line 1\n".repeat(90));
        let gave_up = "The done check failed 3 times (it ended with code 1), so the ticket came back to you: bun test";
        let limit = "Usage limit hit: 5-hour limit\nIt resets at 17:00.";
        for (outcome, rows, want) in [
            ("blocked", vec![made, offline], offline),
            ("blocked", vec![made, "Posted 2 replies.", offline, "Planner moved it to review."], offline),
            ("blocked", vec![made, "Posted 2 replies.", "Moved it to done by its own run (the run ended done)."], "Posted 2 replies."),
            ("blocked", vec![offline, own, "Planner moved it to done."], own),
            ("failed", vec!["Posted 2 replies.", &long], "Run failed (exit 1): The model is not supported."),
            ("failed", vec![made, "Planner moved it to done."], ""),
            // A finished check and a limit are reasons too.
            ("blocked", vec!["All done.", gave_up], gave_up),
            ("limit", vec!["Posted 2 replies.", limit], limit),
            // Any other end: an old stop is no result.
            ("done", vec!["Posted 2 replies.", offline, "Run failed (exit 1): x"], "Posted 2 replies."),
            ("needs_input", vec!["Which price?", limit, gave_up, "PR merged."], "Which price?"),
        ] {
            assert_eq!(card(outcome, &rows).1, want, "{outcome}: {rows:?}");
        }
        // The line that wakes the main ticket's AI says the same.
        let (id, _) = card("blocked", &[made, offline]);
        f.advance_plans("b");
        let plan = core.tickets.get("b", &main).unwrap().get("plan").cloned().unwrap();
        let line = plan["inbox"].as_array().unwrap().iter().filter_map(Value::as_str).find(|l| l.contains(&id)).unwrap().to_string();
        assert!(line.contains(&format!("outcome blocked; summary: {offline};")), "{line}");
    }

    #[test]
    fn a_blocked_loop_task_found_by_the_plan_wakes_a_done_main_too() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        task(&core, &main, "Nightly report", json!({ "scheduleId": "s1", "status": "review", "outcome": "blocked" }));
        f.advance_plans("b");
        let t = core.tickets.get("b", &main).unwrap();
        assert_eq!(t.status, "review");
        assert!(t.is(WOKE_FROM_DONE));
        // The plan recorded the event for the main ticket's wake, as in Review.
        assert!(t.get("plan").and_then(|p| p.get("inbox")).and_then(Value::as_array).is_some_and(|i| i.len() == 1));
    }

    #[test]
    fn a_hand_parked_done_main_with_ordinary_results_stays_done() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let b = task(&core, &main, "Build", json!({ "status": "review", "outcome": "blocked" }));
        f.advance_plans("b");
        f.after_run_end("b", &b);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
    }

    /// A main ticket in Done since 01:00 on 5 Dec, its plan in `state`.
    fn finished_main(core: &Core, state: &str) -> String {
        let id = make(core, "Shop page", json!({ "main": true, "status": "done", "outcome": "done", "runEndedAt": "2026-12-05T00:50:00.000Z", "plan": { "state": state } }));
        // The move itself writes the time now.
        core.tickets.patch("b", &id, json!({ "doneAt": "2026-12-05T01:00:00.000Z" }).as_object().unwrap().clone()).unwrap();
        id
    }

    fn late(fields: Value) -> Value {
        let mut m = json!({ "kind": "test", "status": "done", "runEndedAt": "2026-12-05T01:02:00.000Z" });
        m.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        m
    }

    fn inbox(core: &Core, id: &str) -> Vec<String> {
        let t = core.tickets.get("b", id).unwrap();
        t.get("plan").and_then(|p| p.get("inbox")).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    }

    /// What the end of a run does (`runloop/board.rs`): the plans move on, then the main ticket is looked at.
    fn run_ended(f: &Families, id: &str) {
        f.advance_after_run("b", id, true);
        f.after_run_end("b", id);
    }

    #[test]
    fn a_late_problem_brings_a_finished_main_back_and_tells_its_ai() {
        for state in ["running", "done"] {
            for (fields, why) in [
                (json!({ "outcome": "done", "verdict": "problem" }), "found a problem"),
                (json!({ "outcome": "needs_input", "status": "review" }), "needs you"),
                (json!({ "outcome": "blocked", "status": "review" }), "needs you"),
                (json!({ "outcome": "failed", "status": "review" }), "needs you"),
            ] {
                let (_d, core, f) = setup();
                let main = finished_main(&core, state);
                let k = task(&core, &main, "Check the live page", late(fields.clone()));
                run_ended(&f, &k);
                let t = core.tickets.get("b", &main).unwrap();
                assert_eq!(t.status, "review", "{state} {fields}");
                assert!(t.is(WOKE_FROM_DONE));
                assert!(notes(&core, &main).contains(&format!("Back to Review: the run \"Check the live page\" {why}.")), "{:?}", notes(&core, &main));
                assert_eq!(t.plan_state(), Some("running"), "{state} {fields}");
                assert_eq!(inbox(&core, &main).iter().filter(|l| l.contains(&k)).count(), 1, "{state} {fields}: {:?}", inbox(&core, &main));
                // Not back to Done before its AI has read it.
                assert!(!f.settle_woken("b", &main), "{state} {fields}");
            }
        }
    }

    #[test]
    fn a_finished_main_brought_back_by_a_problem_rests_in_done_again_once_its_ai_dealt_with_it() {
        let (_d, core, f) = setup();
        let main = finished_main(&core, "done");
        let k = task(&core, &main, "Check the live page", late(json!({ "outcome": "done", "verdict": "problem" })));
        run_ended(&f, &k);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "review");
        let mut plan = core.tickets.get("b", &main).unwrap().get("plan").cloned().unwrap();
        plan["inbox"] = json!([]);
        core.tickets.patch("b", &main, json!({ "plan": plan, "outcome": "done", "runEndedAt": "2026-12-05T01:10:00.000Z" }).as_object().unwrap().clone()).unwrap();
        run_ended(&f, &main);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
        // The same result doesn't bring it back a second time, also after a reply in the task's own chat.
        core.tickets.patch("b", &k, json!({ "runEndedAt": "2030-01-01T00:00:00.000Z" }).as_object().unwrap().clone()).unwrap();
        run_ended(&f, &k);
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
    }

    #[test]
    fn a_finished_main_stays_done_after_a_good_an_old_or_a_stopped_result() {
        for state in ["running", "done"] {
            for fields in [
                json!({ "outcome": "done", "verdict": "passed" }),
                json!({ "outcome": "done" }),
                json!({ "outcome": "stopped", "status": "review" }),
                json!({ "outcome": "stopped", "status": "review", "verdict": "problem" }),
                // Only a test gives a verdict.
                json!({ "outcome": "done", "verdict": "problem", "kind": "build" }),
                json!({ "outcome": "limit", "limit": { "auto": true }, "status": "review" }),
                // Known when the user marked it done.
                json!({ "outcome": "done", "verdict": "problem", "runEndedAt": "2026-12-05T00:58:00.000Z" }),
                json!({ "outcome": "blocked", "status": "review", "runEndedAt": "2026-12-05T00:58:00.000Z" }),
            ] {
                let (_d, core, f) = setup();
                let main = finished_main(&core, state);
                let k = task(&core, &main, "Check the live page", late(fields.clone()));
                run_ended(&f, &k);
                f.advance_plans("b");
                let t = core.tickets.get("b", &main).unwrap();
                assert_eq!(t.status, "done", "{state} {fields}");
                assert!(!t.is(WOKE_FROM_DONE));
                assert!(notes(&core, &main).iter().all(|n| !n.starts_with("Back to")), "{state} {fields}");
            }
        }
    }

    #[test]
    fn a_late_problem_does_not_start_steps_the_user_left_undone() {
        for state in ["running", "done"] {
            let (_d, core, f) = setup();
            let main = finished_main(&core, state);
            let left = task(&core, &main, "Second page", json!({ "status": "backlog", "runCount": 0, "runEndedAt": null }));
            let k = task(&core, &main, "Check the live page", late(json!({ "outcome": "done", "verdict": "problem" })));
            run_ended(&f, &k);
            f.advance_plans("b");
            assert_eq!(core.tickets.get("b", &main).unwrap().status, "review", "{state}");
            assert_eq!(core.tickets.get("b", &left).unwrap().status, "backlog", "{state}");
            assert!(!f.settle_woken("b", &main), "{state}");
        }
    }

    #[test]
    fn a_late_problem_in_a_group_reaches_the_main_ticket() {
        let (_d, core, f) = setup();
        let main = finished_main(&core, "done");
        let group = task(&core, &main, "Texts", json!({ "status": "done", "outcome": "done", "plan": { "state": "done" } }));
        let k = task(&core, &group, "Check the texts", late(json!({ "outcome": "done", "verdict": "problem" })));
        run_ended(&f, &k);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "review");
        assert!(inbox(&core, &main).iter().any(|l| l.contains(&k)), "{:?}", inbox(&core, &main));
        assert!(!f.settle_woken("b", &main));
        // Paused, it is still unread.
        let mut plan = core.tickets.get("b", &main).unwrap().get("plan").cloned().unwrap();
        plan["state"] = json!("paused");
        core.tickets.patch("b", &main, json!({ "plan": plan }).as_object().unwrap().clone()).unwrap();
        assert!(!f.settle_woken("b", &main));
        // Read and marked done again: a later reply in the task's chat doesn't bring the same result back.
        plan["state"] = json!("done");
        plan["inbox"] = json!([]);
        core.tickets.patch("b", &main, json!({ "plan": plan, "status": "done" }).as_object().unwrap().clone()).unwrap();
        core.tickets.patch("b", &k, json!({ "runEndedAt": "2030-01-01T00:00:00.000Z" }).as_object().unwrap().clone()).unwrap();
        run_ended(&f, &k);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
    }

    #[test]
    fn a_problem_from_before_done_does_not_hold_a_woken_main_in_review() {
        let (_d, core, f) = setup();
        let main = finished_main(&core, "done");
        task(&core, &main, "Old check", late(json!({ "outcome": "done", "verdict": "problem", "runEndedAt": "2026-12-05T00:58:00.000Z" })));
        core.tickets.patch("b", &main, json!({ "status": "review", "wokeFromDone": "2026-12-05T02:00:00.000Z" }).as_object().unwrap().clone()).unwrap();
        assert!(f.settle_woken("b", &main));
    }

    #[test]
    fn a_stuck_plan_of_a_done_main_reaches_review() {
        let (_d, core, f) = setup();
        let main = make(&core, "M", json!({ "main": true, "status": "done", "outcome": "blocked", "plan": { "state": "running", "awaiting": "event" } }));
        task(&core, &main, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "done", "outcome": "done" }));
        f.advance_plans("b");
        let t = core.tickets.get("b", &main).unwrap();
        assert_eq!(t.plan_state(), Some("stuck"));
        assert_eq!(t.status, "review");
        assert!(notes(&core, &main).iter().any(|n| n == "Back to Review: its plan is stuck."));
        assert!(!f.settle_woken("b", &main));
    }

    #[test]
    fn the_woken_main_goes_back_to_done_once_nothing_waits_and_a_review_main_stays() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let q = task(&core, &main, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "review", "outcome": "needs_input" }));
        f.after_run_end("b", &q);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "review");
        // The main ticket's wake ran and ended; the task got its answer and finished well.
        core.tickets.patch("b", &main, json!({ "plan": { "state": "running", "inbox": [] }, "outcome": "done", "runEndedAt": "2026-12-05T02:00:00.000Z" }).as_object().unwrap().clone()).unwrap();
        core.tickets.patch("b", &q, json!({ "status": "done", "outcome": "done" }).as_object().unwrap().clone()).unwrap();
        f.after_run_end("b", &main);
        let t = core.tickets.get("b", &main).unwrap();
        assert_eq!(t.status, "done");
        assert!(!t.is(WOKE_FROM_DONE));
        assert!(notes(&core, &main).iter().any(|n| n.starts_with("Back to Done:")));

        // A main ticket that was in Review before the task asked stays in Review.
        let review = make(&core, "R", json!({ "main": true, "status": "review", "outcome": "done", "plan": { "state": "running" } }));
        let q2 = task(&core, &review, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "review", "outcome": "needs_input" }));
        f.after_run_end("b", &q2);
        core.tickets.patch("b", &q2, json!({ "status": "done", "outcome": "done" }).as_object().unwrap().clone()).unwrap();
        f.after_run_end("b", &q2);
        f.after_run_end("b", &review);
        assert_eq!(core.tickets.get("b", &review).unwrap().status, "review");
    }

    #[test]
    fn a_woken_main_holds_review_for_its_own_questions_and_open_work_and_a_move_by_hand_clears_the_mark() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let q = task(&core, &main, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "review", "outcome": "needs_input" }));
        f.after_run_end("b", &q);
        core.tickets.patch("b", &q, json!({ "status": "done", "outcome": "done" }).as_object().unwrap().clone()).unwrap();
        core.tickets.patch("b", &main, json!({ "plan": { "state": "running", "inbox": [] } }).as_object().unwrap().clone()).unwrap();
        // Its own run asks the user.
        core.tickets.patch("b", &main, json!({ "outcome": "needs_input" }).as_object().unwrap().clone()).unwrap();
        assert!(!f.settle_woken("b", &main));
        // It made an ordinary task that hasn't run yet: a Done main ticket wouldn't start it.
        core.tickets.patch("b", &main, json!({ "outcome": "done" }).as_object().unwrap().clone()).unwrap();
        let build = task(&core, &main, "Build", json!({ "status": "backlog", "runCount": 0 }));
        assert!(!f.settle_woken("b", &main));
        core.tickets.patch("b", &build, json!({ "status": "done", "outcome": "done" }).as_object().unwrap().clone()).unwrap();
        // The user moves it by hand: the mark goes and it stays where it was put.
        let moved = core.tickets.update("b", &main, json!({ "status": "planning" }).as_object().unwrap(), true).unwrap();
        assert!(!moved.is(WOKE_FROM_DONE));
        assert!(!f.settle_woken("b", &main));
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "planning");
    }

    #[test]
    fn a_done_main_whose_own_run_was_stopped_stays_done_and_an_ordinary_stuck_main_too() {
        let (_d, core, f) = setup();
        // The user moved it to Done (or pressed Stop) while its wake ran: the plan goes stuck, the card stays.
        let main = make(&core, "M", json!({ "main": true, "status": "done", "outcome": "stopped", "plan": { "state": "running", "awaiting": "event" } }));
        task(&core, &main, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "done", "outcome": "done" }));
        // An ordinary main ticket (no schedule or automation tasks) whose plan gets stuck in Done stays there as before.
        let plain = make(&core, "P", json!({ "main": true, "status": "done", "outcome": "blocked", "plan": { "state": "running", "awaiting": "event" } }));
        task(&core, &plain, "Build", json!({ "status": "done", "outcome": "done" }));
        f.advance_plans("b");
        for id in [&main, &plain] {
            let t = core.tickets.get("b", id).unwrap();
            assert_eq!(t.plan_state(), Some("stuck"));
            assert_eq!(t.status, "done");
            assert!(!t.is(WOKE_FROM_DONE));
            assert!(notes(&core, id).iter().all(|n| !n.starts_with("Back to Review")), "{:?}", notes(&core, id));
        }
    }

    #[test]
    fn failed_and_hand_limit_loop_tasks_wake_a_done_main_and_an_auto_limit_does_not() {
        for (fields, wakes) in [
            (json!({ "outcome": "failed" }), true),
            (json!({ "outcome": "limit", "limit": { "auto": false } }), true),
            (json!({ "outcome": "limit" }), true),
            (json!({ "outcome": "limit", "limit": { "auto": true } }), false),
        ] {
            let (_d, core, f) = setup();
            let main = done_main(&core);
            let mut m = json!({ "scheduleId": "s1", "status": "review" });
            m.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            let k = task(&core, &main, "Nightly report", m);
            f.after_run_end("b", &k);
            f.advance_plans("b");
            let t = core.tickets.get("b", &main).unwrap();
            assert_eq!(t.status == "review", wakes, "{fields}");
            assert_eq!(t.is(WOKE_FROM_DONE), wakes, "{fields}");
        }
    }

    #[test]
    fn a_loop_task_that_needs_the_user_wakes_a_done_main_while_its_plan_is_paused() {
        let (_d, core, f) = setup();
        let main = make(&core, "M", json!({ "main": true, "status": "done", "plan": { "state": "paused" } }));
        let q = task(&core, &main, "Desk item", json!({ "source": { "loopId": "l1" }, "status": "review", "outcome": "needs_input" }));
        // The paused plan's pass does nothing; the run's end does it.
        f.advance_plans("b");
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
        f.after_run_end("b", &q);
        let t = core.tickets.get("b", &main).unwrap();
        assert_eq!(t.status, "review");
        assert!(t.is(WOKE_FROM_DONE));
    }

    #[test]
    fn a_woken_main_holds_review_while_a_loop_task_waits_to_be_started() {
        let (_d, core, f) = setup();
        let main = done_main(&core);
        let waits = task(&core, &main, "Waiting item", json!({ "source": { "loopId": "l1" }, "status": "backlog", "waitsForStart": true, "runCount": 0, "runEndedAt": null }));
        assert!(f.wake_from_done("b", &main, "the automation \"W\" added a task that waits for you to start it"));
        assert!(notes(&core, &main).contains(&"Back to Review: the automation \"W\" added a task that waits for you to start it.".to_string()));
        assert!(!f.settle_woken("b", &main));
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "review");
        // The user starts it: nothing else waits, so the main ticket goes back to Done.
        core.tickets.update("b", &waits, json!({ "status": "ready" }).as_object().unwrap(), true).unwrap();
        f.settle_main_of("b", &waits);
        assert_eq!(core.tickets.get("b", &main).unwrap().status, "done");
    }
}

//! The helper's board side without the AI (`src/helper/core.ts` `HelperCore`): wait records, the message store, the
//! channels and the routing switch. Helper on (a runner plugged in and healthy): new waits become records and go to
//! the runner. Helper off or failing: the board sends each wait directly, stored as a message and marked told.
//!
//! The stores sit behind one lock taken for each step, never across a send (an await), the same interleaving as
//! Bun's event loop: a send in progress lets other steps run, and each step re-reads what it needs.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use ckanban_core::time::{iso, parse_date};
use parking_lot::{Mutex, MutexGuard, RwLock};
use serde_json::{Map, Value, json};

use crate::index::attention::{old_snooze_over, snooze_until, ticket_attention};
use super::board::HelperBoard;
use super::channels::{Sender, send_all};
use super::messages::{self, MessageStore, Msg, NewMessage};
use super::notify_settings::{enabled, helper_on, read_notify};
use super::text::{clock_time, cut1, direct_label, usage_limit_line};
use super::waits::{self, NewWait, Rec, WaitStore, WaitsStart, is_open, pending, rb, ro, rs};

pub const URGENT_RECENT_MS: f64 = 24.0 * 3_600_000.0;
pub const LIMIT_BATCH_MS: f64 = 60_000.0;
/// Reminders the board plans for an urgent notify_user it sent itself (helper on): minutes after the alert, by day.
/// At night (when the user allowed night alerts) each gap is six times longer (30 and 90 minutes).
pub const DIRECT_REMIND_MIN: [f64; 2] = [5.0, 15.0];

/// Why the runner hears about a record.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Reason {
    New,
    Urgent,
    Seeded,
    Restart,
    Message,
}

/// The runner, as the core sees it (`HelperSink`).
pub trait HelperSink: Send + Sync {
    fn healthy(&self) -> bool;
    fn last_success_at(&self) -> Option<f64>;
    fn on_wait(&self, rec: &Rec, reason: Reason);
    fn morning(&self, now: f64) -> Option<f64>;
    fn night_allowed(&self) -> bool;
}

/// What a send carries (`OutBody`): the fields of the out message but `url`, `messageId` and `ticket`; `url` None is
/// the stored message's own page.
#[derive(Clone, Debug, Default)]
pub struct OutBody {
    pub fields: Map<String, Value>,
    pub url: Option<String>,
}

impl OutBody {
    pub fn new(level: &str, title: &str, body: &str, text: &str, url: Option<String>) -> Self {
        let mut f = Map::new();
        f.insert("level".into(), level.into());
        f.insert("title".into(), title.into());
        f.insert("body".into(), body.into());
        f.insert("text".into(), text.into());
        OutBody { fields: f, url }
    }
    pub fn with(mut self, k: &str, v: impl Into<Value>) -> Self {
        self.fields.insert(k.into(), v.into());
        self
    }
}

pub struct Stores {
    pub waits: WaitStore,
    pub messages: MessageStore,
    limit_window: Option<(f64, Vec<String>, Vec<String>)>,
}

pub struct HelperCore {
    pub root: PathBuf,
    /// Reminders the night holds (`reminders`).
    pub skip_held_reminder: std::sync::OnceLock<Arc<dyn Fn(&Value) -> bool + Send + Sync>>,
    pub(super) held_reminders: super::reminders::Held,
    st: Mutex<Stores>,
    pub board: Arc<dyn HelperBoard>,
    pub sender: Arc<dyn Sender>,
    sink: RwLock<Option<Weak<dyn HelperSink>>>,
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
    /// One read-modify-write of notify.json at a time (Settings).
    pub notify_write: Mutex<()>,
    /// Woken by every message or wait record write: the open-alert count may have changed (`recount_alerts`).
    pub alerts_dirty: Arc<tokio::sync::Notify>,
    /// The open-alert count last told (`messages.updated`), and who to tell.
    alerts_last: Mutex<Option<usize>>,
    on_alerts: Option<messages::Unread>,
    /// Why nobody can do the alerts job now (`set_alerts_job`); None: somebody does it.
    job_off: RwLock<Option<String>>,
    /// The AI the alerts job runs on now ("claude"), for the settings that only count on one.
    job_ai: RwLock<Option<String>>,
    /// The @handle of who does it, without the @: `by.name` is a personal teammate's permanent code, never shown.
    job_handle: RwLock<Option<String>>,
    /// The teammate in whose chat on the Chat page a ticket's question stands (board, ticket), when an alert opens it there.
    pub asks_in: std::sync::OnceLock<Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>>,
    /// When the user last sent a ticket message, on any board (`user_typed`).
    typed_at: Mutex<Option<f64>>,
}

/// How long after the user's own message a night alert counts as "they were awake".
const AWAKE_MS: f64 = 30.0 * 60_000.0;

/// `tapTicket`: the one ticket an urgent alert or reminder is about.
pub fn tap_ticket(m: &Msg) -> Value {
    let level = rs(m, "level");
    if level != "urgent" && level != "reminder" {
        return Value::Null;
    }
    let mut seen: Vec<(String, &Value)> = Vec::new();
    for it in messages::items(m) {
        let k = format!("{}/{}", super::text::s(it, "board"), super::text::s(it, "ticketId"));
        if let Some(e) = seen.iter_mut().find(|(x, _)| *x == k) {
            e.1 = it;
        } else {
            seen.push((k, it));
        }
    }
    if seen.len() != 1 {
        return Value::Null;
    }
    let it = seen[0].1;
    json!({ "board": super::text::s(it, "board"), "ticketId": super::text::s(it, "ticketId") })
}

/// Where a tap on a summary or digest goes: the board page (`#/<board>`) when all its tickets are on one board, else
/// `#/` (the page opens the board last used). None for every other message (urgent and reminders open their ticket,
/// the rest their message page).
pub fn tap_page(m: &Msg) -> Option<String> {
    if !matches!(rs(m, "level"), "summary" | "digest") {
        return None;
    }
    let mut rows: Vec<&Value> = messages::items(m).iter().collect();
    if let Some(s) = m.get("summary").filter(|s| s.is_object()) {
        for k in ["new", "still", "checkins"] {
            rows.extend(s.get(k).and_then(Value::as_array).into_iter().flatten());
        }
    }
    let mut boards: Vec<&str> = rows.iter().map(|i| super::text::s(i, "board")).filter(|b| !b.is_empty()).collect();
    boards.sort();
    boards.dedup();
    Some(match boards.as_slice() {
        [one] => format!("#/{}", crate::tickets::files::encode_uri_component(one)),
        _ => "#/".into(),
    })
}

/// A personal teammate's permanent code (its `name`), which nobody should read.
fn is_code(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// "@scout" of a stored message's `by`: its name, or its label when the name is a code (as the page's
/// `alertsMateText.ts`). For who does the job now, ask `HelperCore::job_name`.
pub fn handle(by: Option<&Value>) -> Option<String> {
    let text = |k: &str| by?.get(k)?.as_str().filter(|n| !n.is_empty());
    let name = text("name")?;
    let shown = if is_code(name) { text("label")? } else { name };
    Some(format!("@{shown}"))
}

/// The same words at the start of a sentence.
pub fn first_up(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

impl HelperCore {
    /// `on_alerts`: the open-alert count changed (see `recount_alerts`).
    pub fn new(root: &Path, board: Arc<dyn HelperBoard>, sender: Arc<dyn Sender>, now: Arc<dyn Fn() -> f64 + Send + Sync>, on_alerts: Option<messages::Unread>, on_closed: Option<waits::Closed>) -> Arc<Self> {
        let dirty = Arc::new(tokio::sync::Notify::new());
        let mut w = WaitStore::new(root, now.clone());
        w.on_closed = on_closed;
        let d = dirty.clone();
        w.on_saved = Some(Arc::new(move || d.notify_one()));
        let d = dirty.clone();
        let m = MessageStore::new(root, now.clone(), Some(Arc::new(move || d.notify_one())));
        Arc::new(HelperCore {
            root: root.to_path_buf(),
            skip_held_reminder: Default::default(),
            held_reminders: Default::default(),
            st: Mutex::new(Stores { waits: w, messages: m, limit_window: None }),
            board,
            sender,
            sink: RwLock::new(None),
            now,
            notify_write: Mutex::new(()),
            alerts_dirty: dirty,
            alerts_last: Mutex::new(None),
            on_alerts,
            job_off: RwLock::new(None),
            job_ai: RwLock::new(None),
            job_handle: RwLock::new(None),
            asks_in: Default::default(),
            typed_at: Mutex::new(None),
        })
    }

    /// The alerts that still wait. The stores are copied under the lock (only the alert messages and the wait
    /// records, both capped), and the rest is worked out after it is let go.
    pub fn alerts(&self) -> super::alerts::Alerts {
        let (newest, recs) = self.alert_inputs();
        let board = self.board.clone();
        let title = move |b: &str, t: &str| board.ticket(b, t).map(|x| x.title.clone());
        let board = self.board.clone();
        super::alerts::compute(&newest, &recs, self.now(), &title, &|b: &str| board.board_name(b))
    }

    /// How many alerts wait: `unread` in every `/api/messages` answer. Reads ticket files: call it off the
    /// async runtime (`spawn_blocking`).
    pub fn open_alerts(&self) -> usize {
        let (newest, recs) = self.alert_inputs();
        let board = self.board.clone();
        super::alerts::count(&newest, &recs, self.now(), &move |b: &str, t: &str| board.ticket(b, t).map(|x| x.title.clone()))
    }

    /// The alert messages and the wait records, copied under the lock (both capped).
    fn alert_inputs(&self) -> (Vec<Msg>, Vec<Rec>) {
        let mut st = self.lock();
        let recs: Vec<Rec> = st.waits.all().cloned().collect();
        (st.messages.alert_parts(), recs)
    }

    /// Works the count out again and tells `on_alerts` when it changed. Slow-ish (index reads): call it off the
    /// runtime; the helper's recount task does, a moment after each write.
    pub fn recount_alerts(&self) {
        let n = self.open_alerts();
        let changed = {
            let mut last = self.alerts_last.lock();
            let changed = *last != Some(n);
            *last = Some(n);
            changed
        };
        if changed && let Some(f) = &self.on_alerts {
            f(n);
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, Stores> {
        self.st.lock()
    }

    pub fn set_sink(&self, sink: Weak<dyn HelperSink>) {
        *self.sink.write() = Some(sink);
    }

    fn sink(&self) -> Option<Arc<dyn HelperSink>> {
        self.sink.read().as_ref().and_then(Weak::upgrade)
    }

    fn now(&self) -> f64 {
        (self.now)()
    }

    pub fn settings(&self) -> Value {
        read_notify(&self.root)
    }

    /// The helper setting is on, a runner is plugged in, and a teammate can do the job. Without one nothing is asked of an
    /// AI: each wait reaches the user by itself, as with the setting off.
    pub fn plugged(&self, settings: &Value) -> bool {
        helper_on(settings) && self.sink().is_some() && self.job_off.read().is_none()
    }

    /// Who does the alerts job now: `by` goes on every message (`{ name, label, face }`; an `ai` and a `handle` on it
    /// are kept apart, so the stored form never changes), `off` is why nobody can. The board looks again every few seconds and after each change of the jobs.
    /// True when any of it is new.
    pub fn set_alerts_job(&self, mut by: Option<Value>, off: Option<String>) -> bool {
        let mut take = |k: &str| by.as_mut()?.as_object_mut()?.shift_remove(k)?.as_str().map(str::to_string);
        let (ai, handle) = (take("ai"), take("handle"));
        let put = |at: &RwLock<Option<String>>, v: Option<String>| {
            let mut at = at.write();
            let new = *at != v;
            *at = v;
            new
        };
        let mut new = put(&self.job_off, off);
        new |= put(&self.job_ai, ai);
        new |= put(&self.job_handle, handle);
        let mut st = self.lock();
        new |= st.messages.by != by;
        st.messages.by = by;
        new
    }

    pub fn job_off(&self) -> Option<String> {
        self.job_off.read().clone()
    }

    pub fn job_ai(&self) -> Option<String> {
        self.job_ai.read().clone()
    }

    /// The teammate that tells the user now (`{ name, label, face }`).
    pub fn job_by(&self) -> Option<Value> {
        self.lock().messages.by.clone()
    }

    /// Its "@handle"; None before the board knows who does it, or while only its code is known.
    pub fn job_name(&self) -> Option<String> {
        let known = self.job_handle.read().clone();
        let name = known.or_else(|| self.job_by()?.get("name")?.as_str().map(str::to_string))?;
        (!name.is_empty() && !is_code(&name)).then(|| format!("@{name}"))
    }

    /// Its name in a sentence: "@scout", or "your teammate" when that isn't known.
    pub fn who(&self) -> String {
        self.job_name().unwrap_or_else(|| "your teammate".into())
    }

    /// The user sent a ticket message now (their own words or a form's answers; never an AI's, a ticket's or a remote
    /// agent's message). Kept in memory only: after a restart nobody knows, and the morning question asks as before.
    pub fn user_typed(&self) {
        *self.typed_at.lock() = Some(self.now());
    }

    /// The user sent a ticket message in the 30 minutes before `at`, so an alert then woke nobody.
    pub fn user_awake_at(&self, at: f64) -> bool {
        self.typed_at.lock().is_some_and(|t| at - t <= AWAKE_MS)
    }

    /// Waits go to the helper now (on, plugged in, healthy).
    pub fn active(&self, settings: &Value) -> bool {
        self.plugged(settings) && self.sink().is_some_and(|s| s.healthy())
    }

    fn emit(&self, rec: &Rec, reason: Reason) {
        if let Some(s) = self.sink() {
            s.on_wait(rec, reason);
        }
    }

    pub fn link(&self, slug: &str, id: Option<&str>) -> String {
        let enc = crate::tickets::files::encode_uri_component;
        format!("{}/#/{}{}", self.board.base_url(), enc(slug), id.filter(|i| !i.is_empty()).map(|i| format!("/{}", enc(i))).unwrap_or_default())
    }

    pub fn message_link(&self, id: &str) -> String {
        format!("{}/#/~messages/{}", self.board.base_url(), crate::tickets::files::encode_uri_component(id))
    }

    /// The message item for a record: its ticket title and board name as the board knows them now.
    pub fn item(&self, rec: &Rec) -> Value {
        let (board, id) = (rs(rec, "board"), rs(rec, "ticketId"));
        let title = self.board.ticket(board, id).map(|t| t.title.clone()).unwrap_or_else(|| id.to_string());
        json!({ "key": rs(rec, "key"), "board": board, "boardName": self.board.board_name(board), "ticketId": id, "title": title, "question": rs(rec, "question") })
    }

    /// Until when the ticket is snoozed, also while it works: nothing of it reaches the user before, but what is urgent
    /// and new, which ends the snooze first (`watch.rs`).
    pub fn snoozed_until(&self, slug: &str, id: &str) -> Option<String> {
        let t = self.board.ticket(slug, id)?;
        let until = snooze_until(&t, self.now())?.to_string();
        if t.get("snooze").and_then(|z| z.get("key")).is_none() {
            return Some(until);
        }
        let s = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.board.session(s));
        let (list, host) = (self.board.list(slug), self.board.host(slug, id));
        let a = ticket_attention(&list, &t, s.as_ref(), self.board.running(slug, id), host.as_ref(), &|x| self.board.running(slug, x), &|| self.board.schedule_ids(slug))?;
        (!old_snooze_over(&t, s.as_ref(), &a, host.as_ref())).then_some(until)
    }

    fn rec_snoozed(&self, r: &Rec) -> bool {
        self.snoozed_until(rs(r, "board"), rs(r, "ticketId")).is_some()
    }

    /// A ticket waits (or a new question on a waiting ticket): open a record and hand it to the runner, or send it.
    pub async fn route(self: &Arc<Self>, w: NewWait) -> Rec {
        let settings = self.settings();
        let key = waits::record_key(&w.board, &w.ticket_id, &w.identity);
        let seen = self.seen_at(&w.board, &w.ticket_id);
        let (rec, existed, was_urgent) = {
            let mut st = self.lock();
            let before = st.waits.get(&key).cloned();
            let existed = before.as_ref().is_some_and(is_open);
            let was_urgent = existed && before.as_ref().is_some_and(|b| rb(b, "urgent"));
            (st.waits.add_seen(&w, false, None, seen), existed, was_urgent)
        };
        // Put off by the user: it stays untold, and goes out when the snooze ends (`tick`, or the helper's next look).
        let snoozed = self.snoozed_until(&w.board, &w.ticket_id).is_some();
        // A message to send is shown whole, with its Send: nobody has to word or group it first. At night it waits like
        // any other question.
        if !snoozed && super::waits::send_cards_of(&w.identity).is_some() && self.night_hold(&settings).is_none() {
            if ro(&rec, "toldAt").is_none() {
                self.send_message_alerts(&rec, &settings).await;
            }
            return rec;
        }
        if self.active(&settings) {
            if !existed {
                self.emit(&rec, if w.kind == "message" { Reason::Message } else { Reason::New });
            } else if rb(&rec, "urgent") && !was_urgent {
                self.emit(&rec, Reason::Urgent);
            }
            return rec;
        }
        if ro(&rec, "toldAt").is_some() || snoozed {
            return rec;
        }
        if self.plugged(&settings) && self.hold_for_morning(vec![rec.clone()]).is_empty() {
            return rec;
        }
        if rs(&rec, "kind") == "limit" {
            self.direct_limit(&rec).await;
        } else {
            self.send_direct(&[rs(&rec, "key").to_string()], "direct").await;
        }
        rec
    }

    /// Start-up for one ticket: what waits now, given how the waits file was found.
    pub fn reconcile(&self, board: &str, ticket: &str, w: Option<&NewWait>, identity: Option<&str>, steps: &[NewWait], from_step: bool) {
        let plugged = self.plugged(&self.settings());
        if let Some(w) = w
            && from_step
            && w.identity != "questions"
        {
            let from_key = format!("{board}/{ticket}|questions");
            let moved = {
                let mut st = self.lock();
                let from = st.waits.get(&from_key).cloned();
                st.waits.rekey(&from_key, w).map(|m| (m, from))
            };
            if let Some((moved, from)) = moved
                && plugged
                && rb(&moved, "urgent")
                && !from.as_ref().is_some_and(|f| rb(f, "urgent"))
                && ro(&moved, "toldAt").is_none()
            {
                self.emit(&moved, Reason::Urgent);
            }
        }
        let keep: HashSet<String> = identity.into_iter().chain(steps.iter().map(|s| s.identity.as_str())).filter(|i| !i.is_empty()).map(|i| format!("{board}/{ticket}|{i}")).collect();
        {
            let mut st = self.lock();
            for r in st.waits.open_for(board, Some(ticket)) {
                if rs(&r, "kind") == "message" {
                    continue;
                }
                let k = rs(&r, "key").to_string();
                if !keep.contains(&k) {
                    st.waits.close(&[k], if rs(&r, "kind") == "questions" { "answered" } else { "cleared" });
                }
            }
        }
        let mut seen: HashSet<String> = HashSet::new();
        for x in w.into_iter().chain(steps.iter()) {
            if !seen.insert(x.identity.clone()) {
                continue;
            }
            self.open_at_start(x, plugged);
        }
    }

    /// When the user last opened the ticket (its `seenAt`, written only by the user's board, at most every 5
    /// minutes), from the ticket index: no file read.
    fn seen_at(&self, board: &str, ticket: &str) -> Option<f64> {
        self.board.ticket(board, ticket).and_then(|t| t.json.get("seenAt").and_then(Value::as_str).and_then(parse_date))
    }

    fn open_at_start(&self, w: &NewWait, plugged: bool) {
        let seen = self.seen_at(&w.board, &w.ticket_id);
        let rec = {
            let mut st = self.lock();
            if waits::closed_null(st.waits.get(&waits::record_key(&w.board, &w.ticket_id, &w.identity))) {
                return;
            }
            if st.waits.start == WaitsStart::Missing {
                let rec = st.waits.add_seen(w, plugged, if plugged { None } else { Some("seed") }, seen);
                if plugged {
                    if !st.waits.first_summary_pending() {
                        st.waits.set_first_summary_pending(true);
                    }
                    Some((rec, Reason::Seeded))
                } else {
                    None
                }
            } else {
                let rec = st.waits.add_seen(w, false, if plugged { None } else { Some("restart") }, seen);
                plugged.then_some((rec, Reason::Restart))
            }
        };
        if let Some((rec, reason)) = rec {
            self.emit(&rec, reason);
        }
    }

    /// Start-up is done: the waits file exists from now on.
    pub fn started(&self) {
        self.lock().waits.save();
    }

    /// The ticket no longer waits on these.
    pub fn settled(&self, board: &str, ticket: &str, identity: Option<&str>, steps: &[String]) {
        let keep: HashSet<String> = identity.into_iter().chain(steps.iter().map(String::as_str)).filter(|i| !i.is_empty()).map(|i| format!("{board}/{ticket}|{i}")).collect();
        let mut st = self.lock();
        for r in st.waits.open_for(board, Some(ticket)) {
            let k = rs(&r, "key").to_string();
            if keep.contains(&k) || (rs(&r, "kind") == "message" && identity.is_some()) {
                continue;
            }
            st.waits.close(&[k], if rs(&r, "kind") == "questions" { "answered" } else { "cleared" });
        }
    }

    pub fn step_settled(&self, board: &str, ticket: &str, identity: &str, current: Option<&str>) {
        if Some(identity) == current {
            return;
        }
        self.lock().waits.close(&[format!("{board}/{ticket}|{identity}")], "answered");
    }

    /// The ticket (or, without one, the board) was deleted.
    pub fn deleted(&self, board: &str, ticket: Option<&str>) {
        let mut st = self.lock();
        let keys: Vec<String> = st.waits.open_for(board, ticket).iter().map(|r| rs(r, "key").to_string()).collect();
        st.waits.close(&keys, "deleted");
    }

    /// The user opened the ticket; returns whether a reminder was pending (markSeen then records the open at once).
    pub fn opened(&self, board: &str, ticket: &str) -> bool {
        self.opened_how(board, ticket, false)
    }

    /// `opened`, knowing whether it was the page's own automatic "seen" (auto), which leaves urgent alerts the board
    /// sent itself as they are. An urgent alert the board sent itself that this open closed gets a line in its
    /// ticket's history.
    pub fn opened_how(&self, board: &str, ticket: &str, auto: bool) -> bool {
        let (pending, closed) = {
            let mut st = self.lock();
            let pending = st.waits.has_pending_reminder(board, ticket);
            let before: Vec<String> = st.waits.open_for(board, Some(ticket)).iter().filter(|r| waits::direct_urgent(r)).map(|r| rs(r, "key").to_string()).collect();
            st.waits.opened_how(board, ticket, auto);
            let closed: Vec<Rec> = before.iter().filter_map(|k| st.waits.get(k)).filter(|r| !is_open(r)).cloned().collect();
            (pending, closed)
        };
        for r in closed {
            let from = ro(&r, "from").unwrap_or(rs(&r, "ticketId"));
            self.board.add_comment(board, from, &format!("You opened the urgent alert: {}", rs(&r, "question")));
        }
        pending
    }

    /// The task's sign-in pause in this browser ended (the user signed in, the 30-minute
    /// stop, or its run ended): its sign-in alert moves to Handled and its reminders stop. It closes "cleared", which
    /// every place shows as "No longer waiting" (not "opened": the user didn't open the ticket). `browser` None: the
    /// ticket waits on no sign-in at all, so every sign-in alert of the ticket settles, old `|signin` ones included.
    /// Nothing when there is no open sign-in alert.
    pub fn sign_in_ended(&self, board: &str, ticket: &str, browser: Option<&str>) {
        let mut st = self.lock();
        let keys: Vec<String> = match browser {
            Some(b) => vec![waits::record_key(board, ticket, &waits::sign_in_identity(b))],
            None => st.waits.open_for(board, Some(ticket)).iter().map(|r| rs(r, "key").to_string()).filter(|k| waits::is_sign_in_key(k)).collect(),
        };
        let keys: Vec<String> = keys.into_iter().filter(|k| st.waits.get(k).is_some_and(is_open)).collect();
        if !keys.is_empty() {
            st.waits.close(&keys, "cleared");
        }
    }

    /// A visit no longer waits for a sign-in in this browser (None: in any): its alert moves to Handled.
    pub fn trip_sign_in_ended(&self, slug: &str, id: &str, browser: Option<&str>) {
        let visit = format!("{slug}/{id}");
        let is = |m: &Msg| m.get("signIn").is_some_and(|s| super::text::s(s, "visit") == visit && browser.is_none_or(|b| super::text::s(s, "browserId") == b));
        self.lock().messages.end_ticketless(is);
    }

    /// The board starts: no visit waits for a sign-in yet. One that still needs it says so again.
    pub fn trip_sign_ins_over(&self) {
        self.lock().messages.end_ticketless(|m| m.get("signIn").is_some_and(|s| !super::text::s(s, "visit").is_empty()));
    }

    /// The board sees a browser signed in to this site again: its "Browser logged out" alert moves to Handled.
    pub fn browser_signed_in(&self, browser: &str, site: &str) {
        let is = |m: &Msg| m.get("signIn").is_some_and(|s| super::text::s(s, "browserId") == browser && super::text::s(s, "site") == site);
        self.lock().messages.end_ticketless(is);
    }

    /// An automation makes tickets again, or was saved or deleted: its alert moves to Handled.
    pub fn automation_over(&self, board: &str, id: &str) {
        let is = |m: &Msg| m.get("automation").is_some_and(|a| super::text::s(a, "board") == board && super::text::s(a, "loopId") == id);
        self.lock().messages.end_ticketless(is);
    }

    /// Night and the user didn't allow urgent alerts at night (helper.json `nightOptIn`): when the morning starts.
    /// None by day, when night alerts are allowed, or when the helper isn't on (no night hours then, as before).
    pub fn night_hold(&self, settings: &Value) -> Option<f64> {
        self.night_hold_at(settings, self.now())
    }

    /// `night_hold` for a time to come, as the settings are now.
    pub fn night_hold_at(&self, settings: &Value, ms: f64) -> Option<f64> {
        if !self.plugged(settings) {
            return None;
        }
        let sink = self.sink()?;
        sink.morning(ms).filter(|_| !sink.night_allowed())
    }

    /// An urgent notify_user the board sent itself, with the helper on: the send is the alert's first step (sent,
    /// so the helper counts it as alerted and never sends it again), then two reminders the helper fires unless the
    /// user opens the ticket or taps Stop reminders / Not urgent first.
    pub fn plan_direct_reminders(&self, key: &str, message_id: &str, used: &str, settings: &Value) {
        let on: Vec<String> = enabled(settings);
        let Some(first) = on.first() else { return };
        let now = self.now();
        let night = self.sink().and_then(|s| s.morning(now)).is_some();
        let gap = if night { 6.0 } else { 1.0 };
        let channel = if on.iter().any(|c| c == "push") { "push" } else { first.as_str() };
        let at = iso(now);
        let mut plan = vec![json!({ "channel": used, "dueAt": at, "sentAt": at, "messageId": message_id })];
        plan.extend(DIRECT_REMIND_MIN.iter().map(|m| json!({ "channel": channel, "dueAt": iso(now + m * gap * 60_000.0) })));
        let until = now + super::decide::REMIND_MAX_MIN * 60_000.0;
        self.lock().waits.update(key, vec![("remindersStopped", Value::Null), ("remindUntil", iso(until).into()), ("reminders", Value::Array(plan))]);
    }

    /// Where each ticket of a message stands now, keyed by itemStateKey.
    pub fn item_states(&self, m: &Msg) -> Map<String, Value> {
        let mut out = Map::new();
        let mut rows: Vec<&Value> = messages::items(m).iter().collect();
        if let Some(s) = m.get("summary").filter(|s| s.is_object()) {
            for k in ["new", "still", "checkins"] {
                rows.extend(s.get(k).and_then(Value::as_array).map(|a| a.iter().collect::<Vec<_>>()).unwrap_or_default());
            }
        }
        let st = self.lock();
        for i in rows {
            let k = super::text::item_state_key(i);
            if out.contains_key(&k) {
                continue;
            }
            let rec = i.get("key").and_then(Value::as_str).filter(|k| !k.is_empty()).and_then(|key| st.waits.for_message(key, rs(m, "id"), rs(m, "at")));
            let why = rec.as_ref().and_then(|r| ro(r, "closedWhy"));
            let gone = self.board.ticket(super::text::s(i, "board"), super::text::s(i, "ticketId")).is_none();
            let v = if gone || why == Some("deleted") {
                json!({ "state": "removed", "at": if why == Some("deleted") { rec.as_ref().and_then(|r| r.get("closedAt").cloned()).unwrap_or(Value::Null) } else { Value::Null } })
            } else if let Some(r) = rec.as_ref().filter(|r| ro(r, "closedAt").is_some()) {
                let how = match why {
                    Some("opened") => "seen",
                    Some("answered") => "answered",
                    _ => "done",
                };
                json!({ "state": "answered", "at": r.get("closedAt").cloned().unwrap_or(Value::Null), "how": how })
            } else if let Some(o) = rec.as_ref().and_then(|r| waits::opened_after(r, rs(m, "at"))) {
                // Still open (a review or question the user hasn't acted on), but opened after this message: settled for it.
                json!({ "state": "answered", "at": o, "how": "seen", "openedAt": o })
            } else {
                json!({ "state": "open" })
            };
            out.insert(k, v);
        }
        out
    }

    /// The Messages screen's "Needs you" ids over the newest-first list.
    pub fn needs_you(&self, newest: &[Msg]) -> HashSet<String> {
        let st = self.lock();
        let mut by_base: HashMap<String, Vec<&Rec>> = HashMap::new();
        for r in st.waits.all() {
            let base = rs(r, "key").split('#').next().unwrap_or("").to_string();
            by_base.entry(base).or_default().push(r);
        }
        let board = self.board.clone();
        messages::needs_you_ids(newest, &mut |key, m| {
            let base = key.split('#').next().unwrap_or("");
            let list = by_base.get(base)?;
            let rec = waits::record_for_message(list.iter().copied(), key, rs(m, "id"), rs(m, "at"))?;
            if !is_open(rec) || waits::opened_after(rec, rs(m, "at")).is_some() || waits::tapped_since(rec, rs(m, "at")).is_some() || board.ticket(rs(rec, "board"), rs(rec, "ticketId")).is_none() {
                return None;
            }
            Some(rs(rec, "key").to_string())
        })
    }

    /// A message with its tickets' states.
    pub fn with_states(&self, m: &Msg) -> Value {
        let mut v = m.clone();
        let states = self.item_states(m);
        // Its tickets stopped one by one: the last tap, once none of them waits any more.
        if m.get("tapped").is_none_or(Value::is_null) {
            let st = self.lock();
            let mut last: Option<(&str, f64)> = None;
            let mut waits = false;
            for i in messages::items(m).iter().filter(|i| states.get(&super::text::item_state_key(i)).is_some_and(|s| s["state"] == "open")) {
                let rec = i.get("key").and_then(Value::as_str).and_then(|k| st.waits.for_message(k, rs(m, "id"), rs(m, "at")));
                match rec.as_ref().and_then(|r| waits::tapped_since(r, rs(m, "at"))) {
                    Some(t) => last = Some(last.filter(|l| l.1 >= t.1).unwrap_or(t)),
                    None => waits = true,
                }
            }
            if let Some((how, at)) = last.filter(|_| !waits) {
                v.insert("tapped".into(), json!({ "how": how, "at": iso(at) }));
            }
        }
        v.insert("itemState".into(), Value::Object(states));
        Value::Object(v)
    }

    pub fn add_message(&self, m: NewMessage) -> Msg {
        self.lock().messages.add(m)
    }

    pub fn message(&self, id: &str) -> Option<Msg> {
        self.lock().messages.get(id)
    }

    /// The teammate whose chat a tap on this alert opens: the one that asks there about its ticket. None: the ticket.
    pub async fn tap_chat(&self, m: &Msg) -> Option<String> {
        let (of, t) = (self.asks_in.get()?.clone(), tap_ticket(m));
        let (board, id) = (t["board"].as_str()?.to_string(), t["ticketId"].as_str()?.to_string());
        tokio::task::spawn_blocking(move || of(&board, &id)).await.ok().flatten()
    }

    /// Stores the message and sends it.
    pub async fn send(&self, m: NewMessage, out: OutBody, only: Option<&[String]>) -> (Msg, Vec<Value>) {
        let message = self.add_message(m);
        let results = self.deliver(&message, &out, only, None).await;
        (message, results)
    }

    /// Sends a stored message. only: these channels at once; chain: one at a time until one reaches the user.
    pub async fn deliver(&self, message: &Msg, out: &OutBody, only: Option<&[String]>, chain: Option<&[String]>) -> Vec<Value> {
        let mut full = out.fields.clone();
        let id = rs(message, "id").to_string();
        full.insert("url".into(), out.url.clone().unwrap_or_else(|| self.message_link(&id)).into());
        full.insert("messageId".into(), id.clone().into());
        full.insert("ticket".into(), tap_ticket(message));
        if let Some(page) = tap_page(message) {
            full.insert("tapPage".into(), page.into());
        }
        if let Some(bot) = self.tap_chat(message).await {
            full.insert("tapChat".into(), bot.into());
        }
        let settings = self.settings();
        let record = |results: &[Value]| {
            let at = iso(self.now());
            let sends: Vec<Value> = results
                .iter()
                .filter(|r| !crate::runs::js::truthy(r.get("skipped")))
                .map(|r| {
                    let mut s = Map::new();
                    s.insert("channel".into(), r.get("channel").cloned().unwrap_or(Value::Null));
                    s.insert("at".into(), at.clone().into());
                    s.insert("ok".into(), r.get("ok").cloned().unwrap_or(Value::Bool(false)));
                    if let Some(d) = r.get("devices").filter(|d| !d.is_null()) {
                        s.insert("devices".into(), d.clone());
                    }
                    s.insert("error".into(), r.get("error").cloned().unwrap_or(Value::Null));
                    Value::Object(s)
                })
                .collect();
            self.lock().messages.record_sends(&id, sends);
        };
        let Some(chain) = chain else {
            let results = send_all(&self.sender, &full, &settings, only).await;
            record(&results);
            return results;
        };
        let mut all = Vec::new();
        for name in chain {
            let results = send_all(&self.sender, &full, &settings, Some(std::slice::from_ref(name))).await;
            record(&results);
            let ok = results.iter().any(|r| r.get("ok") == Some(&Value::Bool(true)));
            all.extend(results);
            if ok {
                break;
            }
        }
        all
    }

    /// The ticket counts as urgent at night.
    pub fn urgent_for_night(&self, st: &mut Stores, rec: &Rec) -> bool {
        if rb(rec, "urgent") {
            return true;
        }
        let since = self.now() - URGENT_RECENT_MS;
        st.messages.list_newest(false).iter().any(|m| {
            matches!(rs(m, "level"), "urgent" | "reminder")
                && parse_date(rs(m, "at")).is_some_and(|a| a >= since)
                && messages::items(m).iter().any(|i| super::text::s(i, "board") == rs(rec, "board") && super::text::s(i, "ticketId") == rs(rec, "ticketId"))
        })
    }

    /// Night: only urgent records go out now (returned), the rest wait for the morning.
    pub fn hold_for_morning(&self, recs: Vec<Rec>) -> Vec<Rec> {
        let sink = self.sink();
        let Some(morning) = sink.as_ref().and_then(|s| s.morning(self.now())) else { return recs };
        let allowed = sink.as_ref().is_some_and(|s| s.night_allowed());
        let at = iso(morning);
        let now_iso = iso(self.now());
        let mut now_list = Vec::new();
        let mut held = 0;
        let mut st = self.lock();
        for r in recs {
            let urgent = self.urgent_for_night(&mut st, &r);
            if urgent && allowed {
                now_list.push(r);
            } else {
                let mut patch = vec![("fallbackAt", Value::Null), ("digestAt", Value::String(at.clone()))];
                if urgent && ro(&r, "nightHeldAt").is_none() {
                    patch.push(("nightHeldAt", now_iso.clone().into()));
                }
                st.waits.update(rs(&r, "key"), patch);
                held += 1;
            }
        }
        if held > 0 {
            eprintln!("helper: night: holding {held} wait{} for the morning ({} at the latest)", if held == 1 { "" } else { "s" }, clock_time(&at));
        }
        now_list
    }

    /// "Held overnight: Billing, marked urgent 22:35" for records held overnight while urgent, or None.
    pub fn held_overnight_line(&self, recs: &[Rec]) -> Option<String> {
        let held: Vec<&Rec> = recs.iter().filter(|r| ro(r, "nightHeldAt").is_some() && ro(r, "toldAt").is_none()).collect();
        if held.is_empty() {
            return None;
        }
        let parts: Vec<String> = held.iter().map(|r| format!("{}, marked urgent {}", super::text::s(&self.item(r), "title"), clock_time(rs(r, "nightHeldAt")))).collect();
        Some(format!("Held overnight: {}", parts.join("; ")))
    }

    pub fn mark_told(&self, keys: &[String], via: &str, message_id: Option<&str>) {
        self.lock().waits.mark_told(keys, via, message_id);
    }

    /// Sends these open, untold records directly, one message per ticket, and marks them told.
    pub async fn send_direct(&self, keys: &[String], level: &str) {
        for key in keys {
            // Checked and told under one lock: a tick or route meanwhile can't send it a second time.
            let rec = {
                let mut st = self.lock();
                let Some(rec) = st.waits.get(key).cloned() else { continue };
                if !is_open(&rec) || ro(&rec, "toldAt").is_some() {
                    continue;
                }
                st.waits.mark_told(std::slice::from_ref(key), "direct", None);
                rec
            };
            let it = self.item(&rec);
            let label = direct_label(rs(&rec, "kind"), rs(&rec, "question"), rs(&rec, "label"));
            let (board, ticket) = (rs(&rec, "board"), rs(&rec, "ticketId"));
            let (title, board_name) = (super::text::s(&it, "title").to_string(), super::text::s(&it, "boardName").to_string());
            let url = self.link(board, Some(ticket));
            let notify = json!({ "board": board, "boardName": board_name, "ticketId": ticket, "title": title, "kind": rs(&rec, "kind"), "label": label, "url": url });
            let q = if rs(&rec, "question").is_empty() { rs(&rec, "label") } else { rs(&rec, "question") };
            let mut parts = vec![format!("{title} ({board_name})"), q.to_string()];
            if let Some(why) = ro(&rec, "why") {
                parts.push(format!("Why: {why}"));
            }
            let text = parts.join("\n\n");
            let urgent = rb(&rec, "urgent");
            let lvl = if urgent { "urgent" } else { level };
            let mut m = NewMessage::new(lvl, cut1(&format!("{label}: {title}")), text.clone());
            m.why = rec.get("why").and_then(Value::as_str).map(str::to_string);
            m.items = vec![it];
            let out = OutBody::new(lvl, &title, &label, &text, Some(url)).with("notify", notify).with("urgent", urgent).with("everyDevice", urgent);
            let (message, _) = self.send(m, out, None).await;
            self.lock().waits.update(key, vec![("messageId", message.get("id").cloned().unwrap_or(Value::Null))]);
        }
    }

    async fn direct_limit(&self, rec: &Rec) {
        let now = self.now();
        let key = rs(rec, "key").to_string();
        {
            let mut st = self.lock();
            if let Some(w) = st.limit_window.as_mut()
                && now - w.0 < LIMIT_BATCH_MS
            {
                w.2.push(key.clone());
                st.waits.mark_told(std::slice::from_ref(&key), "direct", None);
                return;
            }
            st.limit_window = Some((now, vec![key.clone()], Vec::new()));
        }
        self.send_direct(&[key], "direct").await;
    }

    async fn flush_limits(&self) {
        let w = {
            let mut st = self.lock();
            match &st.limit_window {
                Some(w) if self.now() - w.0 >= LIMIT_BATCH_MS => st.limit_window.take(),
                _ => None,
            }
        };
        let Some((_, sent, batch)) = w else { return };
        if batch.is_empty() {
            return;
        }
        let recs: Vec<Rec> = {
            let st = self.lock();
            sent.iter().chain(batch.iter()).filter_map(|k| st.waits.get(k).cloned()).collect()
        };
        let mut resets: Vec<String> = recs
            .iter()
            .filter_map(|r| self.board.ticket(rs(r, "board"), rs(r, "ticketId")))
            .filter_map(|t| t.get("limit").and_then(|l| l.get("resetAt")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string))
            .collect();
        resets.sort_by(|a, b| crate::runs::js::cmp16(a, b));
        let line = usage_limit_line(recs.len(), resets.last().map(String::as_str));
        let items: Vec<Value> = recs.iter().map(|r| self.item(r)).collect();
        let text = std::iter::once(line.clone()).chain(items.iter().map(|i| format!("- {} ({})", super::text::s(i, "title"), super::text::s(i, "boardName")))).collect::<Vec<_>>().join("\n");
        let first_board = recs.first().map(|r| rs(r, "board").to_string()).unwrap_or_default();
        let url = self.link(&first_board, None);
        let names = cut1(&items.iter().map(|i| super::text::s(i, "title")).collect::<Vec<_>>().join(", "));
        let board_name = items.first().map(|i| super::text::s(i, "boardName").to_string()).unwrap_or_else(|| "ckanban".into());
        let notify = json!({ "board": first_board, "boardName": board_name, "ticketId": "", "title": line, "kind": "message", "label": names, "url": url });
        let mut m = NewMessage::new("direct", line.clone(), text.clone());
        m.items = items;
        let out = OutBody::new("direct", &line, &names, &text, Some(url)).with("tag", "usage-limit").with("notify", notify);
        let (message, _) = self.send(m, out, None).await;
        let mut st = self.lock();
        for k in &batch {
            st.waits.update(k, vec![("messageId", message.get("id").cloned().unwrap_or(Value::Null))]);
        }
    }

    /// Once a second: the merged usage-limit line, the 5-minute fallback and the 4-hour fallback digest.
    pub async fn tick(&self) {
        self.flush_limits().await;
        self.morning_reminders().await;
        let now = self.now();
        let last = self.sink().and_then(|s| s.last_success_at());
        let open: Vec<Rec> = self.lock().waits.open().into_iter().filter(|r| ro(r, "toldAt").is_none()).collect();
        let due: Vec<Rec> = open
            .into_iter()
            .filter(|r| ro(r, "fallbackAt").is_some() && waits::rms(r, "fallbackAt") <= now && last.is_none_or(|l| l < waits::rms(r, "queuedAt")))
            .filter(|r| !self.rec_snoozed(r))
            .collect();
        let fallback = if due.is_empty() { due } else { self.hold_for_morning(due) };
        if !fallback.is_empty() {
            eprintln!("helper: no run in 5 minutes, sending {} directly", fallback.len());
            let keys: Vec<String> = fallback.iter().map(|r| rs(r, "key").to_string()).collect();
            self.send_direct(&keys, "fallback").await;
        }
        // Apart, so the lock isn't held while the snoozes are read.
        let open = self.lock().waits.open();
        let due: Vec<Rec> = open
            .into_iter()
            .filter(|r| ro(r, "toldAt").is_none() && ro(r, "seenInChatAt").is_none() && ro(r, "digestAt").is_some() && waits::rms(r, "digestAt") <= now)
            .filter(|r| !self.rec_snoozed(r))
            .collect();
        let digest = if due.is_empty() { due } else { self.hold_for_morning(due) };
        if !digest.is_empty() {
            eprintln!("helper: missed {} waits for 4 hours, sending a digest", digest.len());
            self.digest(digest, "fallback", &format!("{} didn't tell you about these in time, so the board sends them itself.", first_up(&self.who()))).await;
        }
    }

    /// One direct message naming several records; marks them told.
    pub async fn digest(&self, recs: Vec<Rec>, level: &str, why: &str) -> Option<Msg> {
        let fresh: Vec<Rec> = {
            let st = self.lock();
            recs.iter().filter_map(|r| st.waits.get(rs(r, "key")).cloned().or_else(|| Some(r.clone()))).filter(|r| is_open(r) && ro(r, "toldAt").is_none()).collect()
        };
        if fresh.is_empty() {
            return None;
        }
        // Before the told mark: the line names waits held overnight that no message told yet.
        let overnight = self.held_overnight_line(&fresh);
        // Claimed under one lock: only the records still untold now are this digest's.
        let (fresh, keys) = {
            let mut st = self.lock();
            let fresh: Vec<Rec> = fresh.into_iter().filter(|r| st.waits.get(rs(r, "key")).is_none_or(|x| is_open(x) && ro(x, "toldAt").is_none())).collect();
            let keys: Vec<String> = fresh.iter().map(|r| rs(r, "key").to_string()).collect();
            st.waits.mark_told(&keys, "digest", None);
            (fresh, keys)
        };
        if fresh.is_empty() {
            return None;
        }
        let items: Vec<Value> = fresh.iter().map(|r| self.item(r)).collect();
        let first = &fresh[0];
        let dl = |r: &Rec| direct_label(rs(r, "kind"), rs(r, "question"), rs(r, "label"));
        let one = fresh.len() == 1;
        let title0 = super::text::s(&items[0], "title").to_string();
        let one_line = if one { cut1(&format!("{}: {title0}", dl(first))) } else { format!("{} tickets wait on you", fresh.len()) };
        let mut lines: Vec<String> = overnight.iter().cloned().collect();
        lines.push(one_line.clone());
        lines.extend(items.iter().zip(&fresh).map(|(it, r)| format!("- {} ({}): {}", super::text::s(it, "title"), super::text::s(it, "boardName"), dl(r))));
        let text = lines.join("\n");
        let url = if one { self.link(rs(first, "board"), Some(rs(first, "ticketId"))) } else { self.link(rs(first, "board"), None) };
        let ntitle = if one { title0.clone() } else { "ckanban".into() };
        let nlabel = if one { dl(first) } else { one_line.clone() };
        let notify = json!({ "board": rs(first, "board"), "boardName": super::text::s(&items[0], "boardName"), "ticketId": if one { rs(first, "ticketId") } else { "" }, "title": ntitle, "kind": "message", "label": nlabel, "url": url });
        let urgent = fresh.iter().any(|r| rb(r, "urgent"));
        let mut m = NewMessage::new(level, one_line.clone(), text.clone());
        m.why = Some(why.to_string());
        m.items = items;
        if let Some(o) = &overnight {
            m.held_overnight = Some(o.clone());
            m.night_ask = !self.sink().is_some_and(|s| s.night_allowed());
        }
        let out = OutBody::new(level, &ntitle, &nlabel, &text, Some(url)).with("tag", "ckanban-digest").with("notify", notify).with("urgent", urgent);
        let (message, _) = self.send(m, out, None).await;
        {
            let mut st = self.lock();
            for k in &keys {
                st.waits.update(k, vec![("messageId", message.get("id").cloned().unwrap_or(Value::Null))]);
            }
        }
        Some(message)
    }

    /// The helper setting changed. Off: pending reminders stop and what it held goes out as one digest. On: what is
    /// already open counts as told.
    pub async fn switched(&self, on: bool) {
        let open = self.lock().waits.open();
        if on {
            let keys: Vec<String> = open.iter().filter(|r| ro(r, "toldAt").is_none()).map(|r| rs(r, "key").to_string()).collect();
            self.mark_told(&keys, "direct", None);
            return;
        }
        {
            let mut st = self.lock();
            for r in &open {
                if pending(r) {
                    st.waits.stop_reminders(rs(r, "key"), "off");
                }
            }
        }
        let held: Vec<Rec> = open.into_iter().filter(|r| ro(r, "toldAt").is_none() && !self.rec_snoozed(r)).collect();
        if !held.is_empty() {
            self.digest(held, "digest", &format!("{} stopped watching your alerts; these were waiting for the next message.", first_up(&self.who()))).await;
        }
    }
}

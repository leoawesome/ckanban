//! What waits on the user, followed ticket by ticket (the watching half of `src/helper/notify.ts` `Notifier`): at
//! start a stock-take reconciled with the waits file, then ticket, session and huddle changes, each turned into one
//! wait when its new state has held for 5 seconds (`TransitionTracker`); a main ticket's steps' questions are waits of
//! their own. Also `notify_user` (`Notifier.message`): a ticket's Claude telling the user something itself.
//!
//! Bus events only mark tickets to look at (cheap, on the emitter's thread); the looking happens on the 1-second
//! tick, off the runtime.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use ckanban_core::time::iso;
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::core::{HelperCore, OutBody};
use super::messages::NewMessage;
use super::notify_settings::kind_on;
use super::waits::{NewWait, is_open, record_key, rs, send_identity, sign_in_identity, wait_identity};
use crate::bus::BusEvent;
use crate::index::attention::{Hush, form_beside_plan, snooze_until, step_wait, stuck_on_questions, ticket_attention, tracking_on, tracking_quiet};
use crate::index::family::{feature_rows, form_closed};
use crate::index::store::BoardList;
use crate::index::ticket::Tk;
use crate::runs::js;
use crate::tickets::send_cards;

pub const DEBOUNCE_MS: f64 = 5000.0;
pub const CLAUDE_MESSAGE_MAX: usize = 200;
pub const CLAUDE_MESSAGE_GAP_MS: f64 = 10.0 * 60_000.0;

/// One notification per transition into a state, once the state has held for the debounce (`TransitionTracker`).
#[derive(Default)]
pub struct Tracker {
    states: HashMap<String, (Option<String>, Option<String>, f64)>,
    order: Vec<String>,
    debounce: f64,
}

impl Tracker {
    pub fn new(debounce: f64) -> Self {
        Tracker { debounce, ..Default::default() }
    }

    fn put(&mut self, key: &str, v: (Option<String>, Option<String>, f64)) {
        if !self.states.contains_key(key) {
            self.order.push(key.to_string());
        }
        self.states.insert(key.to_string(), v);
    }

    pub fn seed(&mut self, key: &str, kind: Option<String>, now: f64) {
        self.put(key, (kind.clone(), kind, now));
    }

    pub fn observe(&mut self, key: &str, kind: Option<String>, now: f64) -> Option<String> {
        if !self.states.contains_key(key) {
            self.put(key, (None, kind.clone(), now));
        }
        let s = self.states.get_mut(key).expect("present");
        if s.1 != kind {
            s.1 = kind;
            s.2 = now;
        }
        if s.1 == s.0 || now - s.2 < self.debounce {
            return None;
        }
        s.0 = s.1.clone();
        s.0.clone()
    }

    /// `observe`, or taken as known at once (`seed`): then there is nothing to tell.
    fn observe_or_seed(&mut self, known: bool, key: &str, kind: Option<String>, now: f64) -> Option<String> {
        if known {
            self.seed(key, kind, now);
            return None;
        }
        self.observe(key, kind, now)
    }

    /// The settled state: None when never seen, Some(None) when settled on "not waiting".
    pub fn settled_of(&self, key: &str) -> Option<Option<String>> {
        self.states.get(key).map(|s| s.0.clone())
    }

    pub fn unsettled(&self) -> Vec<String> {
        self.order.iter().filter(|k| self.states.get(*k).is_some_and(|s| s.1 != s.0)).cloned().collect()
    }

    pub fn forget(&mut self, key: &str) {
        self.states.remove(key);
        self.order.retain(|k| k != key);
    }
}

struct StepAsk {
    step_id: String,
    wait: NewWait,
    with_you: bool,
}

#[derive(Default)]
struct WatchState {
    tracker: Tracker,
    /// Tickets kept quiet by Tracking only at the last look: turning it off shows what they wait on without an alert.
    tracked: HashSet<String>,
    step_keys: HashMap<String, Vec<String>>,
    dirty: Vec<String>,
    events: Vec<Arc<BusEvent>>,
    started: bool,
    /// Messages the user sent from an alert whose outcome isn't known yet, by "board/ticket/card" (`send_alerts.rs`).
    from_alert: HashSet<String>,
    /// The ones that went out since the last tick, for a "Sent" alert.
    went_out: Vec<super::send_alerts::WentOut>,
    /// The question forms the user skipped, by "board/ticket" (`note_skips`).
    skipped: HashMap<String, HashSet<String>>,
    /// Whose skipped form the user brought back since the last look: "board/ticket", or "board/main~step".
    came_back: HashSet<String>,
}

impl WatchState {
    /// Keeps which forms of the ticket the user skipped. True when one of those marks is gone: only the user's "Answer
    /// after all" takes one off, so the question that waits again is no news to them.
    fn note_skips(&mut self, key: &str, t: &serde_json::Map<String, Value>) -> bool {
        let now: HashSet<String> = t
            .get("closedForms")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(_, c)| c.get("by").and_then(Value::as_str) == Some("user"))
            .map(|(form, _)| form.clone())
            .collect();
        let back = self.skipped.remove(key).is_some_and(|had| had.iter().any(|f| !now.contains(f)));
        if !now.is_empty() {
            self.skipped.insert(key.to_string(), now);
        }
        back
    }
}

pub struct Watcher {
    core: Arc<HelperCore>,
    st: Mutex<WatchState>,
}

fn add_dirty(d: &mut Vec<String>, k: String) {
    if !d.contains(&k) {
        d.push(k);
    }
}

/// `mainTicketOf`: the nearest main ticket above (not the ticket itself), else the family's top.
pub fn main_ticket_of(list: &BoardList, id: &str) -> Option<Arc<Tk>> {
    let mut seen = HashSet::new();
    let mut cur = list.get(id).cloned();
    let mut top = cur.clone();
    while let Some(c) = cur {
        if !seen.insert(c.id.clone()) {
            break;
        }
        if c.main && c.id != id {
            return Some(c);
        }
        top = Some(c.clone());
        cur = c.parent_link().and_then(|(p, _)| list.get(p).cloned());
    }
    top.filter(|t| t.id != id)
}

/// What `notify_user` answers (`MessageResult`) or why it is refused (status, message).
pub type MessageOutcome = Result<Value, (u16, String)>;

impl Watcher {
    pub fn new(core: Arc<HelperCore>) -> Arc<Self> {
        Arc::new(Watcher { core, st: Mutex::new(WatchState { tracker: Tracker::new(DEBOUNCE_MS), ..Default::default() }) })
    }

    /// A board event (from the bus): kept for the next tick.
    pub fn on_event(&self, e: &Arc<BusEvent>) {
        if matches!(e.ty.as_str(), "ticket.updated" | "session.updated" | "huddle.updated" | "ticket.deleted" | "profile.updated") {
            self.st.lock().events.push(e.clone());
        }
    }

    fn take_events(&self) {
        let events = std::mem::take(&mut self.st.lock().events);
        for e in events {
            let b = &e.body;
            let profile = b.get("profile").and_then(Value::as_str).unwrap_or("").to_string();
            match e.ty.as_str() {
                "ticket.updated" => {
                    let Some(t) = b.get("ticket") else { continue };
                    let id = t.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let mut st = self.st.lock();
                    add_dirty(&mut st.dirty, format!("{profile}/{id}"));
                    let mut back = false;
                    if let Some(t) = t.as_object() {
                        back = st.note_skips(&format!("{profile}/{id}"), t);
                        if back {
                            st.came_back.insert(format!("{profile}/{id}"));
                        }
                        let WatchState { from_alert, went_out, .. } = &mut *st;
                        super::send_alerts::follow(&profile, &id, t, from_alert, went_out);
                    }
                    if js::truthy(t.get("tool")) {
                        drop(st);
                        if let Some(main) = main_ticket_of(&self.core.board.list(&profile), &id) {
                            let mut st = self.st.lock();
                            add_dirty(&mut st.dirty, format!("{profile}/{}", main.id));
                            if back {
                                st.came_back.insert(format!("{profile}/{}~{id}", main.id));
                            }
                        }
                    }
                }
                "session.updated" => {
                    let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    add_dirty(&mut self.st.lock().dirty, format!("{profile}/{id}"));
                    if self.core.board.ticket(&profile, &id).is_some_and(|t| t.tool)
                        && let Some(main) = main_ticket_of(&self.core.board.list(&profile), &id)
                    {
                        add_dirty(&mut self.st.lock().dirty, format!("{profile}/{}", main.id));
                    }
                }
                "huddle.updated" => {
                    if let Some(host) = b.get("huddle").and_then(|h| h.get("hostTicket")).and_then(Value::as_str).filter(|h| !h.is_empty()) {
                        add_dirty(&mut self.st.lock().dirty, format!("{profile}/{host}"));
                    }
                }
                "ticket.deleted" => {
                    let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let key = format!("{profile}/{id}");
                    {
                        let mut st = self.st.lock();
                        st.tracker.forget(&key);
                        st.skipped.remove(&key);
                        for sid in st.step_keys.remove(&key).unwrap_or_default() {
                            st.tracker.forget(&format!("{key}~{sid}"));
                        }
                        let mains: Vec<String> = st.step_keys.iter().filter(|(k, ids)| k.starts_with(&format!("{profile}/")) && ids.contains(&id)).map(|(k, _)| k.clone()).collect();
                        for k in mains {
                            add_dirty(&mut st.dirty, k);
                        }
                    }
                    self.core.deleted(&profile, Some(&id));
                }
                "profile.updated" => {
                    if b.get("profile").is_some_and(Value::is_null)
                        && let Some(slug) = b.get("slug").and_then(Value::as_str)
                    {
                        self.core.deleted(slug, None);
                    }
                }
                _ => {}
            }
        }
    }

    /// A ticket's session summary. Not for Done and Backlog tickets, which can't wait on the user (`ownAttention`):
    /// the start-up stock-take over a big board then reads no transcript of them (the satellite never had them). A main
    /// ticket whose plan stopped on its question waits in Backlog too.
    fn session_of(&self, t: &Tk) -> Option<Value> {
        if t.status == "done" || t.status == "backlog" && !stuck_on_questions(t) {
            return None;
        }
        t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.core.board.session(s))
    }

    fn step_question(&self, slug: &str, main_id: &str, step: &Tk, label: &str, since: &str) -> NewWait {
        let s = self.session_of(step);
        let form = open_form(step, s.as_ref());
        let ask = form.as_ref().filter(|f| !f.is_empty()).and_then(|_| s.as_ref().and_then(|s| s.get("openAsk")).cloned());
        let identity = wait_identity("questions", Some(&format!("{}\n{}", step.id, form.clone().unwrap_or_default())));
        NewWait {
            board: slug.into(),
            ticket_id: main_id.into(),
            kind: "questions".into(),
            identity,
            question: form.unwrap_or_else(|| label.to_string()),
            label: label.into(),
            since: since.into(),
            urgent: ask.as_ref().is_some_and(|a| js::truthy(a.get("urgent"))),
            why: ask.as_ref().and_then(|a| a.get("why")).and_then(Value::as_str).map(str::to_string),
        }
    }

    /// What the ticket waits on now, as a wait (`waitOf`).
    fn wait_of(&self, slug: &str, id: &str) -> Option<NewWait> {
        let t = self.core.board.ticket(slug, id)?;
        let s = self.session_of(&t);
        let list = self.core.board.list(slug);
        let board = self.core.board.clone();
        let running = board.running(slug, id);
        let host = board.host(slug, id);
        let att = ticket_attention(&list, &t, s.as_ref(), running, host.as_ref(), &|x| board.running(slug, x), &|| board.schedule_ids(slug));
        // Its teammate on the Chat page looks at it first; the ticket is marked again when it is left to the user.
        if att.is_some() && crate::index::view::with_teammate(slug, id) {
            return None;
        }
        if att.as_ref().is_none_or(|a| a.step_id.is_some())
            && let Some(w) = self.still_asked(slug, &t, s.as_ref(), running)
        {
            return Some(w);
        }
        let att = att?;
        if att.kind == "questions"
            && let Some(step) = att.step_id.as_deref().and_then(|sid| board.ticket(slug, sid))
        {
            let mut w = self.step_question(slug, id, &step, &att.label, &att.since);
            w.label = att.label.clone();
            return Some(w);
        }
        // Messages for someone else that wait for the user's Send.
        if att.kind == "questions"
            && send_cards::waiting_label(&t.json, running).as_deref() == Some(att.label.as_str())
            && let Some(cards) = send_cards::waiting_key(&t.json)
        {
            return Some(NewWait {
                board: slug.into(),
                ticket_id: id.into(),
                kind: att.kind.clone(),
                identity: send_identity(&cards),
                question: super::send_alerts::question(&t.json, &att.label),
                label: att.label.clone(),
                since: att.since.clone(),
                urgent: false,
                why: None,
            });
        }
        Some(own_wait(slug, &t, s.as_ref(), &att.kind, &att.label, &att.since))
    }

    /// A main ticket's form stays open while its plan goes on, and each finished task wakes the main ticket for a
    /// moment (the card then says it works). The question alerted before that run is still the same one, also when the
    /// run asks it again: its wait goes on, so a feature of ten tasks doesn't alert ten times for one question.
    fn still_asked(&self, slug: &str, t: &Tk, s: Option<&Value>, running: bool) -> Option<NewWait> {
        if !(running || t.status == "in_progress") || !form_beside_plan(t, s) || !Hush::of(t).shows_form(s) {
            return None;
        }
        let w = own_wait(slug, t, s, "questions", "", "");
        let key = record_key(slug, &t.id, &w.identity);
        let st = self.core.lock();
        let r = st.waits.get(&key).filter(|r| is_open(r))?;
        Some(NewWait { label: rs(r, "label").into(), since: rs(r, "since").into(), ..w })
    }

    /// On a main ticket: each tool ticket waiting on a question, as a wait under the main ticket (`stepAsks`).
    fn step_asks(&self, slug: &str, id: &str) -> Vec<StepAsk> {
        let Some(t) = self.core.board.ticket(slug, id) else { return Vec::new() };
        if !t.main || t.status == "done" || t.status == "backlog" || crate::index::view::with_teammate(slug, id) {
            return Vec::new();
        }
        // On Tracking only: not what the user let go.
        let hush = Hush::of(&t);
        let list = self.core.board.list(slug);
        let board = &self.core.board;
        let plan = t.get("plan");
        let plan_state = plan.and_then(|p| p.get("state")).and_then(Value::as_str);
        let inbox = plan.and_then(|p| p.get("inbox")).and_then(Value::as_array).is_some_and(|a| !a.is_empty());
        let handling = board.running(slug, id) || (matches!(plan_state, Some("running" | "finishing")) && (js::truthy(plan.and_then(|p| p.get("awaiting"))) || inbox));
        let ended = t.s("runEndedAt").unwrap_or("").to_string();
        let mut out = Vec::new();
        for r in feature_rows(&list, id) {
            let rt = list.at(r.idx);
            if rt.id == id || !rt.hidden_tool() {
                continue;
            }
            let Some(sw) = step_wait(rt, board.running(slug, &rt.id)) else { continue };
            if sw.attention != "questions" || !hush.shows(&sw.since) {
                continue;
            }
            if !sw.with_you && (handling || js::cmp16(&sw.since, &ended).is_le()) {
                continue;
            }
            out.push(StepAsk { step_id: rt.id.clone(), wait: self.step_question(slug, id, rt, &sw.label, &sw.since), with_you: sw.with_you });
        }
        out
    }

    /// The urgent questions open on the ticket now, by identity: a snooze keeps them, so only a new one ends it.
    pub fn urgent_now(&self, slug: &str, id: &str) -> Vec<String> {
        let mut out: Vec<String> = self.wait_of(slug, id).into_iter().chain(self.step_asks(slug, id).into_iter().map(|a| a.wait)).filter(|w| w.urgent).map(|w| w.identity).collect();
        out.dedup();
        out
    }

    /// A question marked urgent that wasn't open when the user snoozed the ticket ends its snooze, before it is told.
    fn end_for_urgent<'a>(&self, slug: &str, id: &str, waits: impl Iterator<Item = &'a NewWait>) {
        let Some(t) = self.core.board.ticket(slug, id) else { return };
        if snooze_until(&t, (self.core.now)()).is_none() {
            return;
        }
        let known = t.get("snooze").and_then(|z| z.get("urgent")).and_then(Value::as_array);
        let new = |w: &NewWait| w.urgent && !known.is_some_and(|k| k.iter().any(|x| x.as_str() == Some(&w.identity)));
        if waits.into_iter().any(new) {
            self.core.board.set_snooze(slug, id, None);
        }
    }

    /// An urgent alert raised on the ticket, or on a task for its main ticket: the snooze of both is over.
    fn end_for_alert(&self, slug: &str, id: &str) {
        let main = self.core.board.ticket(slug, id).filter(|t| t.tool).and_then(|_| main_ticket_of(&self.core.board.list(slug), id));
        for id in main.iter().map(|m| m.id.as_str()).chain([id]) {
            if self.core.board.ticket(slug, id).is_some_and(|t| js::truthy(t.get("snooze"))) {
                self.core.board.set_snooze(slug, id, None);
            }
        }
    }

    /// A snooze saved by an older version that still holds goes on by today's rule (`old_snooze_over`).
    fn renew_snooze(&self, slug: &str, t: &Tk) {
        if t.get("snooze").and_then(|z| z.get("key")).is_some()
            && let Some(until) = self.core.snoozed_until(slug, &t.id)
        {
            self.core.board.set_snooze(slug, &t.id, Some(json!({ "until": until, "urgent": self.urgent_now(slug, &t.id) })));
        }
    }

    /// The start-up stock-take: what already waits, reconciled with the waits file. Blocking (every ticket).
    pub fn stock_take(&self) {
        let now = (self.core.now)();
        for (slug, _) in self.core.board.profiles() {
            let list = self.core.board.list(&slug);
            for t in list.tickets.iter() {
                let id = t.id.clone();
                let w = self.wait_of(&slug, &id);
                let asks = self.step_asks(&slug, &id);
                self.renew_snooze(&slug, t);
                self.end_for_urgent(&slug, &id, w.iter().chain(asks.iter().filter(|a| a.with_you).map(|a| &a.wait)));
                {
                    let mut st = self.st.lock();
                    let WatchState { from_alert, went_out, .. } = &mut *st;
                    super::send_alerts::follow(&slug, &id, &t.json, from_alert, went_out);
                    let key = format!("{slug}/{id}");
                    st.note_skips(&key, &t.json);
                    if tracking_quiet(t) {
                        st.tracked.insert(key.clone());
                    }
                    st.tracker.seed(&key, w.as_ref().map(|w| w.identity.clone()), now);
                    for a in &asks {
                        st.tracker.seed(&format!("{key}~{}", a.step_id), Some(a.wait.identity.clone()), now);
                    }
                    if !asks.is_empty() {
                        st.step_keys.insert(key, asks.iter().map(|a| a.step_id.clone()).collect());
                    }
                }
                let settings = self.core.settings();
                let on = kind_on(&settings, "questions");
                let steps: Vec<NewWait> = if on { asks.iter().filter(|a| a.with_you || Some(&a.wait.identity) == w.as_ref().map(|w| &w.identity)).map(|a| a.wait.clone()).collect() } else { Vec::new() };
                let from_step = w.as_ref().is_some_and(|w| asks.iter().any(|a| a.wait.identity == w.identity));
                let shown = w.as_ref().filter(|w| kind_on(&settings, &w.kind));
                self.core.reconcile(&slug, &id, shown, w.as_ref().map(|w| w.identity.as_str()), &steps, from_step);
            }
        }
        self.core.started();
        self.st.lock().started = true;
    }

    /// Look again at changed tickets and those still settling; route what changed (blocking part of the tick).
    /// Returns the waits to route.
    pub fn look(&self) -> Vec<NewWait> {
        if !self.st.lock().started {
            return Vec::new();
        }
        self.take_events();
        let now = (self.core.now)();
        let keys: Vec<String> = {
            let mut st = self.st.lock();
            let mut keys = Vec::new();
            let dirty = std::mem::take(&mut st.dirty);
            for k in dirty.into_iter().chain(st.tracker.unsettled()) {
                let base = k.split('~').next().unwrap_or("").to_string();
                if !keys.contains(&base) {
                    keys.push(base);
                }
            }
            keys
        };
        let mut fire = Vec::new();
        for key in keys {
            let (slug, id) = key.split_once('/').unwrap_or((key.as_str(), ""));
            let w = self.wait_of(slug, id);
            let asks = self.step_asks(slug, id);
            let t = self.core.board.ticket(slug, id);
            // The user's own press brought these questions back: known already, shown in Need me without an alert.
            let back: HashSet<String> = {
                let mut st = self.st.lock();
                let steps = format!("{key}~");
                let (back, rest) = std::mem::take(&mut st.came_back).into_iter().partition(|k| *k == key || k.starts_with(&steps));
                st.came_back = rest;
                back
            };
            let known = w.as_ref().is_some_and(|w| {
                w.kind == "questions" && (back.contains(&key) || asks.iter().any(|a| a.wait.identity == w.identity && back.contains(&format!("{key}~{}", a.step_id))))
            });
            // Its record opens again as told: without one, `still_asked` loses the question at the ticket's next short run.
            if known && let Some(w) = &w {
                self.core.lock().waits.add(w, false, Some("seed"));
            }
            if self.tracking_turned_off(&key, t.as_deref(), w.as_ref(), &asks, now) {
                continue;
            }
            let (before, identity, after) = {
                let mut st = self.st.lock();
                let before = st.tracker.settled_of(&key);
                let identity = st.tracker.observe_or_seed(known, &key, w.as_ref().map(|w| w.identity.clone()), now);
                (before, identity, st.tracker.settled_of(&key))
            };
            let step_ids: Vec<String> = asks.iter().map(|a| a.wait.identity.clone()).collect();
            if before.is_some() && before != after {
                self.core.settled(slug, id, after.clone().flatten().as_deref(), &step_ids);
            }
            if identity.is_some()
                && let Some(w) = &w
            {
                fire.push(w.clone());
            }
            fire.extend(self.observe_steps(&key, slug, id, &asks, &back, after.flatten(), now));
            // Once it has held as long as an alert must, and before the alert is routed.
            let holds: Vec<&NewWait> = {
                let st = self.st.lock();
                let held = |k: &str, w: &NewWait| st.tracker.settled_of(k).flatten().as_deref() == Some(&w.identity);
                let steps = asks.iter().filter(|a| a.with_you && held(&format!("{key}~{}", a.step_id), &a.wait)).map(|a| &a.wait);
                w.iter().filter(|w| held(&key, w)).chain(steps).collect()
            };
            self.end_for_urgent(slug, id, holds.into_iter());
        }
        let settings = self.core.settings();
        fire.into_iter().filter(|w| kind_on(&settings, &w.kind) && self.core.board.ticket(&w.board, &w.ticket_id).is_some() && self.core.board.has_profile(&w.board)).collect()
    }

    /// Messages sent from an alert that went out since the last call.
    pub fn went_out(&self) -> Vec<super::send_alerts::WentOut> {
        std::mem::take(&mut self.st.lock().went_out)
    }

    /// Tracking only, per look: remembers a quiet tracked ticket; when the user or the AI turns tracking off, what it
    /// waits on now is taken as already known (shown in Need me, never alerted: no replay of what came up while it
    /// was on). A follow-up or a question keeps tracking on and alerts as usual. True: nothing to route.
    fn tracking_turned_off(&self, key: &str, t: Option<&Tk>, w: Option<&NewWait>, asks: &[StepAsk], now: f64) -> bool {
        let mut st = self.st.lock();
        if t.is_some_and(tracking_quiet) {
            st.tracked.insert(key.to_string());
            return false;
        }
        if t.is_some_and(tracking_on) || !st.tracked.remove(key) {
            return false;
        }
        st.tracker.seed(key, w.map(|w| w.identity.clone()), now);
        for a in asks {
            st.tracker.seed(&format!("{key}~{}", a.step_id), Some(a.wait.identity.clone()), now);
        }
        true
    }

    fn observe_steps(&self, key: &str, slug: &str, id: &str, asks: &[StepAsk], back: &HashSet<String>, current: Option<String>, now: f64) -> Vec<NewWait> {
        let mut fire = Vec::new();
        let mut known = self.st.lock().step_keys.get(key).cloned().unwrap_or_default();
        for a in asks {
            if !known.contains(&a.step_id) {
                known.push(a.step_id.clone());
            }
        }
        for sid in known.clone() {
            let sk = format!("{key}~{sid}");
            let a = asks.iter().find(|x| x.step_id == sid);
            let (before, identity, after, unsettled) = {
                let mut st = self.st.lock();
                let before = st.tracker.settled_of(&sk);
                let identity = st.tracker.observe_or_seed(a.is_some() && back.contains(&sk), &sk, a.map(|a| a.wait.identity.clone()), now);
                let after = st.tracker.settled_of(&sk);
                (before, identity, after, st.tracker.unsettled().contains(&sk))
            };
            if let Some(Some(b)) = &before
                && before != after
            {
                self.core.step_settled(slug, id, b, current.as_deref());
            }
            if identity.is_some()
                && let Some(a) = a.filter(|a| a.with_you)
            {
                fire.push(a.wait.clone());
            }
            if a.is_none() && after.clone().flatten().is_none() && !unsettled {
                self.st.lock().tracker.forget(&sk);
                known.retain(|x| *x != sid);
            }
        }
        let mut st = self.st.lock();
        if known.is_empty() {
            st.step_keys.remove(key);
        } else {
            st.step_keys.insert(key.to_string(), known);
        }
        fire
    }

    /// notify_user: a ticket's Claude tells the user something in its own words (`Notifier.message`).
    pub async fn message(&self, slug: &str, id: &str, raw: &str, urgent: bool, why: Option<&str>) -> MessageOutcome {
        let text = js::trim(&js::squash_ws(raw)).to_string();
        if text.is_empty() {
            return Err((400, "message is required: what you need from the user, in one short sentence".into()));
        }
        let n = js::len16(&text);
        if n > CLAUDE_MESSAGE_MAX {
            return Err((400, format!("message is too long ({n} characters, max {CLAUDE_MESSAGE_MAX}): keep it to one short ask")));
        }
        let board = self.core.board.clone();
        let (Some(t), true) = (board.ticket(slug, id), board.has_profile(slug)) else { return Err((404, format!("ticket {id} not found"))) };
        let now = (self.core.now)();
        // Urgent alerts have no gap: the user wants every one. The gap starts only when a message went out or was
        // handed to the helper (set below), never on a refused or failed one.
        if !urgent
            && let Some(last) = self.core.lock().waits.last_notify_user(slug, id)
            && now - last < CLAUDE_MESSAGE_GAP_MS
        {
            let next = iso(last + CLAUDE_MESSAGE_GAP_MS);
            return Err((429, format!("a message was already sent for this ticket in the last {} minutes; the next one is allowed after {next}", (CLAUDE_MESSAGE_GAP_MS / 60_000.0) as u64)));
        }
        let none = json!({ "delivered": false, "devices": 0, "onScreen": 0, "webhook": false, "banner": false, "error": null });
        let settings = self.core.settings();
        if !kind_on(&settings, "message") {
            let mut v = none;
            v["reason"] = "off".into();
            return Ok(v);
        }
        // A task's message opens its main ticket, where the user follows the work.
        let main = if t.tool { main_ticket_of(&board.list(slug), id) } else { None };
        let target = main.filter(|m| m.id != id).unwrap_or_else(|| t.clone());
        // Tracking only: words of its own don't bring the ticket back. A question it ends with does, and alerts by itself.
        if tracking_quiet(&target) {
            let mut v = none;
            v["reason"] = "tracking".into();
            return Ok(v);
        }
        if urgent {
            self.end_for_alert(slug, id);
        }
        let label = if target.id == id { text.clone() } else { format!("{}: {text}", t.title) };
        let why = why.map(js::trim).filter(|w| !w.is_empty()).map(str::to_string);
        let wait = NewWait {
            board: slug.into(),
            ticket_id: target.id.clone(),
            kind: "message".into(),
            identity: wait_identity("message", Some(&label)),
            question: label.clone(),
            label: label.clone(),
            since: iso(now),
            urgent,
            why: why.clone(),
        };
        // The user put the ticket off: told when the snooze ends.
        if !urgent && let Some(until) = self.core.snoozed_until(slug, &target.id) {
            self.core.route(wait).await;
            self.core.lock().waits.set_notify_user(slug, id, now);
            board.add_comment(slug, id, &format!("Kept until the snooze ends: {text}"));
            let mut v = none;
            v["reason"] = "snoozed".into();
            v["heldUntil"] = until.into();
            return Ok(v);
        }
        // An urgent one at night, when the user didn't allow night alerts: held for the morning the way the helper
        // holds any urgent wait (it goes out when the night ends).
        if urgent && let Some(morning) = self.core.night_hold(&settings) {
            let rec = self.core.route(wait).await;
            self.core.lock().waits.update(rs(&rec, "key"), vec![("from", id.into())]);
            let at = super::text::clock_ms(morning);
            board.add_comment(slug, id, &format!("Urgent alert held until {at} (night): {text}"));
            let mut v = none;
            v["urgent"] = true.into();
            v["reason"] = "night".into();
            v["heldUntil"] = iso(morning).into();
            v["heldUntilClock"] = at.into();
            return Ok(v);
        }
        if !urgent && self.core.active(&settings) {
            self.core
                .route(NewWait {
                    board: slug.into(),
                    ticket_id: target.id.clone(),
                    kind: "message".into(),
                    identity: wait_identity("message", Some(&label)),
                    question: label.clone(),
                    label: label.clone(),
                    since: iso(now),
                    urgent,
                    why,
                })
                .await;
            self.core.lock().waits.set_notify_user(slug, id, now);
            board.add_comment(slug, id, &format!("Passed to {}: {text}", self.core.who()));
            let mut v = none;
            v["delivered"] = true.into();
            v["reason"] = Value::Null;
            v["helper"] = true.into();
            return Ok(v);
        }
        let board_name = board.board_name(slug);
        let url = self.core.link(slug, Some(&target.id));
        let notify = json!({ "board": slug, "boardName": board_name, "ticketId": target.id, "title": target.title, "kind": "message", "label": label, "url": url });
        let mut item = json!({ "board": slug, "boardName": board_name, "ticketId": target.id, "title": target.title, "question": label });
        // An urgent one is an alert about its ticket: it gets a wait record (already told, so no fallback or digest),
        // which keeps it in the Inbox until the user opens the ticket, taps Stop reminders or Not urgent, or the ticket goes.
        // The board sends it itself, helper on or off: the record is told ("direct") before the send, so the helper
        // never sends it again, and `from` is the ticket whose history gets the "opened" line.
        let rec_key = urgent.then(|| {
            let mut st = self.core.lock();
            let rec = st.waits.add(&wait, false, Some("direct"));
            let key = rs(&rec, "key").to_string();
            // An open record with this text from before (passed to the helper, untold): told now, by this send.
            st.waits.mark_told(std::slice::from_ref(&key), "direct", None);
            st.waits.update(&key, vec![("from", Value::from(id))]);
            key
        });
        if let Some(k) = &rec_key {
            item["key"] = k.clone().into();
        }
        let full = format!("{} ({board_name})\n\n{label}{}", target.title, why.as_ref().map(|w| format!("\n\nWhy: {w}")).unwrap_or_default());
        let level = if urgent { "urgent" } else { "message" };
        let mut m = NewMessage::new(level, js::head16(&format!("{}: {label}", target.title), 240).to_string(), full.clone());
        m.why = why.clone();
        m.items = vec![item];
        let mut out = OutBody::new(level, &target.title, &label, &full, Some(url)).with("notify", notify);
        if urgent {
            // Every device, also one with the board on screen: an urgent alert always reaches the phone.
            out = out.with("urgent", true).with("everyDevice", true);
        }
        let (message, results) = self.core.send(m, out, None).await;
        if let Some(k) = &rec_key {
            self.core.lock().waits.update(k, vec![("messageId", message.get("id").cloned().unwrap_or(Value::Null))]);
            let used = results.iter().find(|r| r.get("ok") == Some(&Value::Bool(true))).and_then(|r| r.get("channel").and_then(Value::as_str));
            // With the helper on, its timer fires reminders until the user opens the ticket (helper off: none, as before).
            if let Some(used) = used
                && self.core.plugged(&settings)
            {
                self.core.plan_direct_reminders(k, rs(&message, "id"), used, &settings);
            }
        }
        let find = |c: &str| results.iter().find(|r| r.get("channel").and_then(Value::as_str) == Some(c));
        let ok = |r: Option<&Value>| r.is_some_and(|r| r.get("ok") == Some(&Value::Bool(true)));
        let numf = |r: Option<&Value>, k: &str| r.and_then(|r| r.get(k)).and_then(Value::as_f64).unwrap_or(0.0);
        let (hook, push, mac) = (find("webhook"), find("push"), find("mac"));
        let banner = ok(mac) && mac.and_then(|m| m.get("devices")).is_none_or(Value::is_null);
        let error = first_error(&results);
        let devices = numf(push, "devices") + numf(mac, "devices");
        let on_screen = numf(push, "onScreen") + numf(mac, "onScreen");
        let delivered = banner || ok(hook) || devices > 0.0;
        let phones = numf(push, "devices");
        if urgent {
            let wher = urgent_places(phones, numf(mac, "devices"), banner, ok(hook));
            let line = if delivered { format!("Urgent alert sent to {wher}: {text}") } else { format!("Urgent alert not sent ({}): {text}", error.as_deref().unwrap_or("no phone set up")) };
            board.add_comment(slug, id, &line);
        } else if delivered {
            self.core.lock().waits.set_notify_user(slug, id, now);
            board.add_comment(slug, id, &format!("Sent you a notification: {text}"));
        }
        let mut v = serde_json::Map::new();
        if urgent {
            v.insert("urgent".into(), true.into());
            v.insert("phones".into(), ckanban_core::jsnum::num(phones));
            v.insert("macBrowser".into(), ckanban_core::jsnum::num(numf(mac, "devices")));
        }
        v.insert("delivered".into(), delivered.into());
        v.insert("devices".into(), ckanban_core::jsnum::num(devices));
        v.insert("onScreen".into(), ckanban_core::jsnum::num(on_screen));
        v.insert("webhook".into(), ok(hook).into());
        v.insert("banner".into(), banner.into());
        v.insert("error".into(), error.clone().map(Value::String).unwrap_or(Value::Null));
        let reason = if delivered {
            Value::Null
        } else if on_screen > 0.0 {
            "on-screen".into()
        } else if error.is_some() {
            Value::Null
        } else {
            "nowhere".into()
        };
        v.insert("reason".into(), reason);
        Ok(Value::Object(v))
    }

    /// A board browser was logged out: an urgent message on every channel (`browserLoggedOut`). It carries the browser
    /// and site as a sign-in alert does (`signIn`), so it ends when the board sees them signed in again
    /// (`HelperCore::browser_signed_in`).
    pub async fn browser_logged_out(&self, id: &str, name: &str, site: &str, slug: Option<&str>, boards: &[String]) -> Option<String> {
        let body = format!("{name} is logged out of {site}. Open Browsers to sign in again.");
        let used = if boards.is_empty() { String::new() } else { format!("\n\nUsed by: {}.", boards.join(", ")) };
        let text = format!("{body}{used}\n\nOn a phone, the Browsers window shows the login page so you can sign in from there.");
        let url = format!("{}?browsers", match slug {
            Some(s) => self.core.link(s, None),
            None => format!("{}/#/", self.core.board.base_url()),
        });
        let mut m = NewMessage::new("urgent", body.clone(), text.clone());
        m.sign_in = Some(json!({ "browserId": id, "browserName": name, "site": site }));
        let out = OutBody::new("urgent", "Browser logged out", &body, &text, Some(url)).with("urgent", true).with("everyDevice", true).with("tag", format!("browser-{name}"));
        let (_, results) = self.core.send(m, out, None).await;
        first_error(&results)
    }

    /// A task has waited 2 minutes in a sign-in pause: its tab in a board browser reached a site's sign-in page and it
    /// waits for the user (every channel that is on). A click opens the ticket, where the banner has
    /// "Sign in". None: sent; Some: the first channel error.
    ///
    /// It is an alert about its task, like an urgent notify_user: a wait record `<slug>/<id>|signin:<browserId>` (one
    /// per browser, so two pauses on one ticket are two alerts; already told, so
    /// no fallback, digest or helper send) names the task on the message's item, and the message carries
    /// `signIn: {browserId, browserName, site}` for its card's buttons. It waits in the Inbox until the
    /// pause ends (`HelperCore::sign_in_ended`) or the user opens the task or taps Stop reminders / Not urgent.
    ///
    /// `still` says whether the pause still waits: the 2-minute tick and this call are apart, so a pause that ended
    /// in between sends nothing, and one that ends while the alert is made (its end found no record yet) settles it.
    pub async fn sign_in_waiting(&self, slug: &str, id: &str, browser_id: &str, browser: &str, site: &str, still: &(dyn Fn() -> bool + Sync)) -> Option<String> {
        if !still() {
            return None;
        }
        self.end_for_alert(slug, id);
        let title = self.core.board.ticket(slug, id).map(|t| t.title.clone()).unwrap_or_default();
        let board_name = self.core.board.board_name(slug);
        let body = format!("A task is waiting for you: sign in to {site} in the board browser \"{browser}\".");
        let task = if title.is_empty() { String::new() } else { format!("\n\nTask: {title}") };
        let text = format!("{body}{task}\n\nOpen the task and press Sign in, sign in there, then close the window: the task carries on. It stops by itself after 30 minutes.");
        let wait = NewWait {
            board: slug.into(),
            ticket_id: id.into(),
            kind: "message".into(),
            identity: sign_in_identity(browser_id),
            question: body.clone(),
            label: body.clone(),
            since: iso((self.core.now)()),
            urgent: true,
            why: None,
        };
        let key = {
            let mut st = self.core.lock();
            let rec = st.waits.add(&wait, false, Some("direct"));
            let key = rs(&rec, "key").to_string();
            st.waits.mark_told(std::slice::from_ref(&key), "direct", None);
            st.waits.update(&key, vec![("from", Value::from(id))]);
            key
        };
        let mut m = NewMessage::new("urgent", body.clone(), text.clone());
        m.items = vec![json!({ "key": key, "board": slug, "boardName": board_name, "ticketId": id, "title": title })];
        m.sign_in = Some(json!({ "browserId": browser_id, "browserName": browser, "site": site }));
        let out = OutBody::new("urgent", "Sign-in needed", &body, &text, Some(self.core.link(slug, Some(id)))).with("urgent", true).with("tag", format!("sign-in-{slug}-{id}"));
        let (message, results) = self.core.send(m, out, None).await;
        self.core.lock().waits.update(&key, vec![("messageId", message.get("id").cloned().unwrap_or(Value::Null))]);
        if !still() {
            self.core.sign_in_ended(slug, id, Some(browser_id));
        }
        first_error(&results)
    }

    /// The same for a teammate's visit from its chat on the Chat page: there is no ticket, so the alert stands by itself,
    /// opens that chat (its line has "Sign in") and ends with the pause (`HelperCore::trip_sign_in_ended`).
    pub async fn trip_sign_in_waiting(&self, bot: &str, slug: &str, id: &str, browser_id: &str, browser: &str, site: &str, still: &(dyn Fn() -> bool + Sync)) -> Option<String> {
        if !still() {
            return None;
        }
        let body = format!("A visit to {} is waiting for you: sign in to {site} in the board browser \"{browser}\".", self.core.board.board_name(slug));
        let text = format!("{body}\n\nOpen the chat and press Sign in, sign in there, then close the window: it carries on. It stops by itself after 30 minutes.");
        let mut m = NewMessage::new("urgent", body.clone(), text.clone());
        m.sign_in = Some(json!({ "browserId": browser_id, "browserName": browser, "site": site, "chat": bot, "visit": format!("{slug}/{id}") }));
        let url = format!("{}/#/~chat/{}", self.core.board.base_url(), crate::tickets::files::encode_uri_component(bot));
        let out = OutBody::new("urgent", "Sign-in needed", &body, &text, Some(url)).with("urgent", true).with("tag", format!("sign-in-{slug}-{id}"));
        let (_, results) = self.core.send(m, out, None).await;
        if !still() {
            self.core.trip_sign_in_ended(slug, id, Some(browser_id));
        }
        first_error(&results)
    }

    /// `#/<board>?automation=<id>`: opens the automation, and what a message keeps about it.
    fn automation(&self, slug: &str, id: &str, name: &str) -> (String, Value) {
        let url = format!("{}?automation={}", self.core.link(slug, None), crate::tickets::files::encode_uri_component(id));
        (url, json!({ "board": slug, "boardName": self.core.board.board_name(slug), "loopId": id, "name": name }))
    }

    /// An automation found something, but its ticket could not be made: urgent, like `browser_logged_out`. It ends
    /// when a ticket is made again or the automation is saved (`HelperCore::automation_over`). `why` is masked.
    pub async fn automation_no_ticket(&self, slug: &str, id: &str, name: &str, why: &str) -> Option<String> {
        let (url, about) = self.automation(slug, id, name);
        let full = format!("Automation \"{name}\" found something, but its ticket could not be made: {why}");
        let body = super::text::cut1(&full);
        // The one line may cut the reason: the text then has all of it.
        let reason = if body == full { String::new() } else { format!("\n\nReason: {why}") };
        let text = format!("{body}{reason}\n\nBoard: {}. The automation keeps trying, but what it found may be gone by the next check.", about_board(&about));
        let mut m = NewMessage::new("urgent", body.clone(), text.clone());
        m.automation = Some(about);
        let out = OutBody::new("urgent", "Automation couldn't make its ticket", &body, &text, Some(url)).with("urgent", true).with("everyDevice", true).with("tag", format!("automation-{slug}-{id}"));
        let (_, results) = self.core.send(m, out, None).await;
        first_error(&results)
    }

    /// An automation's check keeps failing: an ordinary message, sent as `job_failed` is. `error` is masked.
    pub async fn automation_failing(&self, slug: &str, id: &str, name: &str, count: u64, error: &str) -> Option<String> {
        if !kind_on(&self.core.settings(), "failed") {
            return None;
        }
        let (url, about) = self.automation(slug, id, name);
        let title = format!("Automation \"{name}\" keeps failing");
        let body = format!("Its last {count} checks failed. The last error: {error}");
        let text = format!("{title} ({})\n\n{body}", about_board(&about));
        let mut m = NewMessage::new("message", super::text::cut1(&format!("{title}: {body}")), text.clone());
        m.automation = Some(about);
        let out = OutBody::new("message", &title, &body, &text, Some(url));
        let (_, results) = self.core.send(m, out, None).await;
        first_error(&results)
    }

    /// A one-time job failed after the ticket that scheduled it was deleted: there is no ticket to note it on, so the
    /// user hears it the way a failed run is told (every channel that is on, when "failed" alerts are on). A click
    /// opens the board. None: sent (or "failed" alerts are off); Some: the first channel error.
    pub async fn job_failed(&self, slug: &str, title: &str, body: &str) -> Option<String> {
        if !kind_on(&self.core.settings(), "failed") {
            return None;
        }
        let board_name = self.core.board.board_name(slug);
        let text = format!("{title} ({board_name})\n\n{body}");
        let m = NewMessage::new("message", js::head16(&format!("{title}: {body}"), 240).to_string(), text.clone());
        let out = OutBody::new("message", title, body, &text, Some(self.core.link(slug, None)));
        let (_, results) = self.core.send(m, out, None).await;
        first_error(&results)
    }
}

fn about_board(about: &Value) -> &str {
    about["boardName"].as_str().unwrap_or("")
}

/// Where an urgent alert went, in words: "1 phone and the Mac banner".
pub fn urgent_places(phones: f64, mac_browser: f64, banner: bool, webhook: bool) -> String {
    let mut p: Vec<String> = Vec::new();
    if phones > 0.0 {
        p.push(if phones == 1.0 { "1 phone".into() } else { format!("{phones} phones") });
    }
    if mac_browser > 0.0 {
        p.push("the browser on this Mac".into());
    }
    if banner {
        p.push("the Mac banner".into());
    }
    if webhook {
        p.push("the webhook".into());
    }
    match p.len() {
        0 => "nowhere".into(),
        1 => p.remove(0),
        n => format!("{} and {}", p[..n - 1].join(", "), p[n - 1]),
    }
}

/// The first error worth showing (not the Mac banner, not "no phone turned push on").
pub(super) fn first_error(results: &[Value]) -> Option<String> {
    results
        .iter()
        .find(|r| r.get("channel").and_then(Value::as_str) != Some("mac") && !js::truthy(r.get("empty")) && r.get("error").and_then(Value::as_str).is_some_and(|e| !e.is_empty()))
        .and_then(|r| r.get("error").and_then(Value::as_str).map(str::to_string))
}

/// A ticket's own wait of this kind: a question is known by its form's words when there is one.
fn own_wait(slug: &str, t: &Tk, s: Option<&Value>, kind: &str, label: &str, since: &str) -> NewWait {
    let form = if kind == "questions" { open_form(t, s) } else { None };
    let ask = form.as_ref().filter(|f| !f.is_empty()).and_then(|_| s.and_then(|s| s.get("openAsk")));
    NewWait {
        board: slug.into(),
        ticket_id: t.id.clone(),
        kind: kind.into(),
        identity: wait_identity(kind, form.as_deref()),
        question: form.unwrap_or_else(|| label.to_string()),
        label: label.into(),
        since: since.into(),
        urgent: ask.is_some_and(|a| js::truthy(a.get("urgent"))),
        why: ask.and_then(|a| a.get("why")).and_then(Value::as_str).map(str::to_string),
    }
}

/// The ticket's open form as one question per line, or None (also when it was closed without an answer).
fn open_form(t: &Tk, s: Option<&Value>) -> Option<String> {
    if form_closed(t, s) {
        return None;
    }
    let f = s?.get("openForm")?.as_array().filter(|a| !a.is_empty())?;
    Some(f.iter().map(|q| match q.get("question") {
        Some(Value::String(s)) => s.clone(),
        None | Some(Value::Null) => String::new(),
        Some(v) => js::to_string(v),
    }).collect::<Vec<_>>().join("\n"))
}

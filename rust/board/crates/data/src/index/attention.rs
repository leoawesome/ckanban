//! Whether a ticket waits on the user, and why: the pure part of `src/helper/attention.ts` with the step rules of
//! `src/board/main-ticket.ts` (`stepWait`, `stepName`) and `src/board/plan.ts` (`isComplete`, `planActive`). One rule
//! for the card's "Your turn", the counts and the Inbox.

use std::collections::HashSet;

use ckanban_core::jsnum::{js_string, truthy};
use ckanban_core::time::parse_date;
use serde_json::{Map, Value};

use super::family::{ask_closed, feature_rows, form_closed};
use super::store::BoardList;
use super::text::{clip, js_trim};
use super::ticket::Tk;
use crate::tickets::send_cards;

pub const STUCK_ON_QUESTIONS: &str = "there are questions for you";

#[derive(Clone, Debug, PartialEq)]
pub struct Attention {
    pub kind: String,
    pub label: String,
    pub since: String,
    pub step: Option<String>,
    pub step_id: Option<String>,
}

impl Attention {
    fn new(kind: &str, label: impl Into<String>, since: impl Into<String>) -> Attention {
        Attention { kind: kind.into(), label: label.into(), since: since.into(), step: None, step_id: None }
    }
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("kind".into(), self.kind.clone().into());
        m.insert("label".into(), self.label.clone().into());
        m.insert("since".into(), self.since.clone().into());
        if let Some(s) = &self.step {
            m.insert("step".into(), s.clone().into());
        }
        if let Some(s) = &self.step_id {
            m.insert("stepId".into(), s.clone().into());
        }
        Value::Object(m)
    }
}

/// Why a tool ticket waits (`StepWait`).
#[derive(Clone, Debug, PartialEq)]
pub struct StepWait {
    pub id: String,
    pub label: String,
    pub attention: &'static str,
    pub since: String,
    pub with_you: bool,
}

impl StepWait {
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("id".into(), self.id.clone().into());
        m.insert("label".into(), self.label.clone().into());
        m.insert("attention".into(), self.attention.into());
        m.insert("since".into(), self.since.clone().into());
        if self.with_you {
            m.insert("withYou".into(), true.into());
        }
        Value::Object(m)
    }
}

fn get<'a>(v: Option<&'a Value>, k: &str) -> Option<&'a Value> {
    v.and_then(|x| x.get(k))
}
fn get_str<'a>(v: Option<&'a Value>, k: &str) -> Option<&'a str> {
    get(v, k).and_then(Value::as_str)
}
/// `a || b || ...` over text values: the first truthy one.
fn first_truthy<'a>(vals: &[Option<&'a Value>]) -> String {
    for v in vals {
        if truthy(*v) {
            return match v {
                Some(Value::String(s)) => s.clone(),
                Some(x) => x.to_string(),
                None => String::new(),
            };
        }
    }
    String::new()
}
/// `x ?? ""` as text.
fn or_empty(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.as_f64().map(js_string).unwrap_or_default(),
        Some(x) => x.to_string(),
    }
}
fn num_text(v: Option<&Value>) -> String {
    match v {
        Some(Value::Number(n)) => n.as_f64().map(js_string).unwrap_or_default(),
        Some(Value::String(s)) => s.clone(),
        None => "undefined".into(),
        Some(x) => x.to_string(),
    }
}

pub fn plan_active(t: &Tk) -> bool {
    matches!(t.plan_state(), Some("running") | Some("finishing"))
}

/// `isComplete`: Done, or finished in Review without a PR; never while its own plan runs.
pub fn is_complete(t: &Tk) -> bool {
    !plan_active(t) && (t.status == "done" || (t.status == "review" && t.outcome_is("done") && !t.is("prUrl")))
}

/// The ticket's own huddle works on its own (`huddleBusy`).
pub fn huddle_busy(h: Option<&Value>) -> bool {
    h.is_some_and(|h| h.get("working").and_then(Value::as_f64).unwrap_or(0.0) > 0.0 || truthy(h.get("queued")))
}

/// What the ticket's huddle asks of the user (`huddleAsk`).
pub fn huddle_ask(h: Option<&Value>) -> Option<String> {
    let h = h?;
    // A requested close: the room says what it asks (`closeAsk`, `huddles::closing::close_ask`); nothing while
    // its timed close counts down. States without `closeAsk` (older callers) keep the plain ask.
    match h.get("closeAsk") {
        Some(Value::String(ask)) if !ask.is_empty() => return Some(ask.clone()),
        None if truthy(h.get("closeRequest")) => return Some("Huddle asks to close".into()),
        _ => {}
    }
    let tagged = h.get("tagged").and_then(Value::as_f64).unwrap_or(0.0);
    if tagged > 0.0 {
        return Some(format!("Huddle: {} for you", js_string(tagged)));
    }
    let l = h.get("learnings").and_then(Value::as_f64).unwrap_or(0.0);
    if l > 0.0 {
        return Some(format!("Review {} learning{}", js_string(l), if l == 1.0 { "" } else { "s" }));
    }
    None
}

/// `lastChange`.
pub fn last_change(t: &Tk, s: Option<&Value>) -> String {
    first_truthy(&[get(get(s, "lastMessage"), "at"), get(s, "updatedAt"), t.get("lastRunAt"), t.get("updatedAt"), t.get("createdAt")])
}

const KIND_WORDS: [(&str, &str); 6] = [("explore", "Research"), ("design", "Design"), ("build", "Build"), ("test", "Test"), ("review", "Review"), ("fix", "Fix")];

/// `stepName`: the title, led by its kind unless the title already says it.
pub fn step_name(t: &Tk) -> String {
    let word = t.kind.as_deref().and_then(|k| KIND_WORDS.iter().find(|(x, _)| *x == k)).map(|(_, w)| *w);
    match word {
        Some(w) if !t.title.to_lowercase().starts_with(&w.to_lowercase()) => format!("{w}: {}", t.title),
        _ => t.title.clone(),
    }
}

/// The board's done check failed twice and handed the ticket back (`doneChecks`' newest entry).
pub fn check_gave_up(t: &Tk) -> bool {
    t.get("doneChecks").and_then(Value::as_array).and_then(|l| l.last()).and_then(|e| e.get("state")).and_then(Value::as_str) == Some("gaveUp")
}

/// `youWaiting`: a tool ticket that talks to the user (`Tk::with_you`) waits for their answer.
pub fn you_waiting(t: &Tk, running: bool) -> bool {
    if !t.with_you() || running || !t.outcome_is("needs_input") || ask_closed(t) {
        return false;
    }
    if matches!(t.status.as_str(), "done" | "ready" | "in_progress" | "backlog") {
        return false;
    }
    !matches!(t.get("queued"), Some(Value::Array(a)) if !a.is_empty())
}

fn since_of(t: &Tk) -> String {
    match t.get("runEndedAt") {
        None | Some(Value::Null) => or_empty(t.get("updatedAt")),
        v => or_empty(v),
    }
}

/// `stepWait`.
pub fn step_wait(t: &Tk, running: bool) -> Option<StepWait> {
    if you_waiting(t, running) {
        return Some(StepWait { id: t.id.clone(), label: format!("{} needs you", step_name(t)), attention: "questions", since: since_of(t), with_you: true });
    }
    if running || matches!(t.status.as_str(), "done" | "ready" | "in_progress" | "backlog") {
        return None;
    }
    let since = since_of(t);
    let at = |why: String, attention: &'static str| Some(StepWait { id: t.id.clone(), label: format!("{} {why}", step_name(t)), attention, since: since.clone(), with_you: false });
    if t.outcome_is("needs_input") && !ask_closed(t) {
        return at("asks a question".into(), "questions");
    }
    let err = t.s("error").unwrap_or("");
    let why = js_trim(err).split('\n').filter(|l| !js_trim(l).is_empty()).last().map(|l| js_trim(l).to_string());
    if t.outcome_is("failed") {
        return at(match why {
            Some(w) => format!("failed: {}", clip(&w, 80)),
            None => "failed".into(),
        }, "failed");
    }
    if t.outcome_is("blocked") {
        return at(if check_gave_up(t) { "failed its done check twice".into() } else { "is blocked".into() }, "blocked");
    }
    if t.outcome_is("limit") && !truthy(get(t.get("limit"), "auto")) {
        return at("hit the usage limit".into(), "limit");
    }
    None
}

/// `oldestStep`: a main ticket's oldest tool ticket waiting on a decision ("with you" ones first).
pub fn oldest_step(list: &BoardList, main_id: &str, running: &dyn Fn(&str) -> bool) -> Option<StepWait> {
    oldest_step_of(list, main_id, running, &Hush::default())
}

/// `oldest_step`, without what the user let go on the main ticket.
fn oldest_step_of(list: &BoardList, main_id: &str, running: &dyn Fn(&str) -> bool, hush: &Hush) -> Option<StepWait> {
    let mut best: Option<StepWait> = None;
    let mut you: Vec<StepWait> = Vec::new();
    for r in feature_rows(list, main_id) {
        let t = list.at(r.idx);
        if t.id == main_id || !t.tool {
            continue;
        }
        match step_wait(t, running(&t.id)).filter(|w| hush.shows(&w.since)) {
            Some(w) if w.with_you => you.push(w),
            Some(w) => {
                if best.as_ref().is_none_or(|b| w.since < b.since) {
                    best = Some(w);
                }
            }
            None => {}
        }
    }
    if !you.is_empty() {
        you.sort_by(|a, b| a.since.cmp(&b.since));
        let n = you.len();
        let mut first = you.swap_remove(0);
        if n > 1 {
            first.label = format!("{n} tasks need you");
        }
        return Some(first);
    }
    best
}

#[derive(Default)]
pub struct Opts<'a> {
    pub managed: bool,
    pub plan_complete: Option<bool>,
    pub huddle: Option<&'a Value>,
    pub step: Option<StepWait>,
    pub schedules: Option<HashSet<String>>,
    pub hush: Hush,
}

/// What Tracking only keeps quiet on a ticket: everything but what the ticket has asked since the user let it be. The
/// default hushes nothing.
#[derive(Clone, Debug, Default)]
pub struct Hush {
    /// None: not quiet. Else what came up at this time or before was let go ("": nothing was).
    let_go: Option<String>,
}

impl Hush {
    /// Tracked, and no follow-up breaks through. An AI that turns tracking on (`by: "run"`) lets nothing go for the user.
    pub fn of(t: &Tk) -> Hush {
        let tr = t.get("tracking");
        let since = if get_str(tr, "by") == Some("run") { "" } else { get_str(tr, "since").unwrap_or("") };
        Hush { let_go: tracking_quiet(t).then(|| since.to_string()) }
    }
    fn on(&self) -> bool {
        self.let_go.is_some()
    }
    /// Whether something the ticket has asked since `at` shows.
    pub fn shows(&self, at: &str) -> bool {
        self.let_go.as_deref().is_none_or(|x| at > x)
    }
    /// The same for the open form.
    pub fn shows_form(&self, s: Option<&Value>) -> bool {
        self.shows(get_str(s, "openFormAt").unwrap_or(""))
    }
    /// The same for a card or a box of the chat.
    fn shows_card(&self, s: Option<&Value>, uuid: &str) -> bool {
        self.shows(get_str(get(s, "pendingAt"), uuid).or_else(|| get_str(get(s, "lastMessage"), "at")).unwrap_or(""))
    }
}

fn pending_unanswered(s: Option<&Value>, list: &str, t: &Tk, cards: &str, hush: &Hush) -> bool {
    match get(s, list) {
        Some(Value::Array(a)) => a.iter().any(|id| {
            let key = match id {
                Value::String(x) => x.clone(),
                x => x.to_string(),
            };
            !truthy(t.get(cards).and_then(|c| c.get(&key))) && hush.shows_card(s, &key)
        }),
        _ => false,
    }
}

/// The questions form open in its chat, as the badge's words.
pub fn form_waiting(t: &Tk, s: Option<&Value>) -> Option<String> {
    let q = if form_closed(t, s) { 0.0 } else { get(s, "openQuestions").and_then(Value::as_f64).unwrap_or(0.0) };
    (q > 0.0).then(|| format!("Answer {} question{}", js_string(q), if q == 1.0 { "" } else { "s" }))
}

/// A box in its chat that still waits: keys to add, a service to connect.
pub(super) fn box_waiting(t: &Tk, s: Option<&Value>, hush: &Hush) -> Option<&'static str> {
    if pending_unanswered(s, "pendingKeys", t, "keyCards", hush) {
        return Some("Add keys");
    }
    pending_unanswered(s, "pendingConnects", t, "connectCards", hush).then_some("Connect a service")
}

/// A main ticket's plan that stopped because the main ticket asked the user something.
pub fn stuck_on_questions(t: &Tk) -> bool {
    t.main && t.plan_state() == Some("stuck") && get_str(t.get("plan"), "reason") == Some(STUCK_ON_QUESTIONS)
}

/// A main ticket whose plan goes on, or is paused, while its own form is open: the question shows on its card, and its
/// alert stays the same one while the main ticket's own runs come and go (`helper/watch.rs`).
pub fn form_beside_plan(t: &Tk, s: Option<&Value>) -> bool {
    t.main && matches!(t.plan_state(), Some("running") | Some("finishing") | Some("paused")) && form_waiting(t, s).is_some()
}

/// Finished work whose follow-up waits for the board's restart: its teammate looks at it live and closes it by itself, so
/// there is nothing to check yet. Only the plain "Ready for review" stays away; a question, a failure or a missed
/// follow-up asks as ever, and so does an open pull request. The page's twin: `columns.ts waitsForRestart`.
pub fn waits_for_restart(t: &Tk) -> bool {
    let f = t.get("followUp");
    t.status == "review" && t.outcome_is("done") && !t.is("prUrl") && get_str(get(f, "wait"), "kind") == Some("restart") && !truthy(get(f, "missedAt"))
}

/// The check the ticket comes back for by itself (`followUp`), unless it was missed.
pub fn next_check(t: &Tk) -> Option<&Value> {
    t.get("followUp").filter(|f| truthy(Some(f)) && !truthy(f.get("missedAt")))
}

/// Whether the teammate's last reply asks the user something: in words, in bold (how it marks what the user must do) or
/// with suggested answers. "Check for an answer" asks nothing. When in doubt it does: a missed question is worse.
pub fn reply_asks(s: Option<&Value>) -> bool {
    said_or_offered(s, |x| super::ask::asked(x).is_some())
}

fn said_or_offered(s: Option<&Value>, asks: fn(&str) -> bool) -> bool {
    let last = get(s, "lastMessage");
    let offers = |r: &Value| r.as_str().is_some_and(|r| !is_reply(r, &["check for an answer"]));
    get_str(last, "role") == Some("assistant")
        && (get(s, "replies").and_then(Value::as_array).is_some_and(|r| r.iter().any(offers))
            || get_str(last, "text").is_some_and(|x| asks(&super::ask::without_result(x))))
}

fn is_reply(r: &str, words: &[&str]) -> bool {
    let r = r.trim().trim_end_matches(['.', '!']);
    words.iter().any(|w| r.eq_ignore_ascii_case(w))
}

/// Whether the last reply asks a question in its words or offers answers. Stricter than `reply_asks`: bold words alone
/// also only report, and on Tracking only a reply without a question stays quiet. So does a report with an "Ok" to tap:
/// a reply that waits for that ok ends as a question (`needs_input`), which shows without this.
fn reply_questions(s: Option<&Value>) -> bool {
    let ok = |r: &Value| r.as_str().is_some_and(|r| is_reply(r, &["ok", "okay", "thanks", "got it"]));
    if get(s, "replies").and_then(Value::as_array).is_some_and(|r| r.iter().any(ok)) {
        let last = get(s, "lastMessage");
        return get_str(last, "role") == Some("assistant") && get_str(last, "text").is_some_and(|x| super::ask::asks_question(&super::ask::without_result(x)));
    }
    said_or_offered(s, super::ask::asks_question)
}

/// A card wrote its plan into the ticket (`cardWrite`), and it wasn't undone.
pub(super) fn plan_written(t: &Tk) -> bool {
    let card = t.get("cardWrite");
    truthy(get(card, "before")) || truthy(get(card, "same"))
}

/// In Planning with nothing open: it comes back by itself at its next check. An older plan the user talked over since
/// doesn't wait for its start any more; the one its newest card wrote does.
fn only_waits_for_its_check(t: &Tk, s: Option<&Value>) -> bool {
    next_check(t).is_some() && !reply_asks(s) && !plan_waits(t, s)
}

/// The plan its newest card wrote waits for its start.
fn plan_waits(t: &Tk, s: Option<&Value>) -> bool {
    plan_written(t) && truthy(get(s, "pendingProposal"))
}

fn own_attention(t: &Tk, s: Option<&Value>, running: bool, o: &Opts) -> Option<Attention> {
    let missed = get(t.get("followUp"), "missedAt");
    let hush = &o.hush;
    if truthy(missed) && !running && !hush.on() {
        return Some(Attention::new("blocked", "Missed follow-up", or_empty(missed)));
    }
    if t.status == "done" {
        return None;
    }
    let since = last_change(t, s);
    let st = t.get("stalled");
    if truthy(st) && running && hush.shows(get_str(st, "at").unwrap_or("")) {
        return Some(Attention::new("stalled", format!("Stalled · no output for {} min", num_text(get(st, "minutes"))), or_empty(get(st, "at"))));
    }
    // A message for someone else waits for the user's Send, also while the run goes on.
    if let Some(label) = send_cards::waiting_label(&t.json, running).filter(|_| hush.shows(&send_cards::asked_at(&t.json))) {
        return Some(Attention::new("questions", label, since));
    }
    if send_cards::on_its_way(&t.json) {
        return None;
    }
    let closed_ask = get_str(t.get("plan"), "reason") == Some(STUCK_ON_QUESTIONS) && ask_closed(t);
    if t.plan_state() == Some("stuck") && (!o.plan_complete.unwrap_or(false) || t.main) && !closed_ask && hush.shows(get_str(t.get("plan"), "stuckAt").unwrap_or("")) {
        // The question itself is what the user can act on. A run that goes on meanwhile (a follow-up, another ticket's
        // message) cleared the outcome without answering it: the user's own message sets the plan going again.
        if stuck_on_questions(t) {
            let words = (running || t.outcome_is("needs_input")).then(|| "Needs your answer".to_string());
            if let Some(label) = form_waiting(t, s).or_else(|| box_waiting(t, s, hush).map(String::from)).or(words) {
                return Some(Attention::new("questions", label, since));
            }
        }
        return Some(Attention::new("blocked", "Plan stuck", or_empty(t.get("updatedAt"))));
    }
    if running || t.status == "in_progress" {
        return None;
    }
    if !o.managed && t.status != "backlog" && form_beside_plan(t, s) && hush.shows_form(s) {
        return form_waiting(t, s).map(|label| Attention::new("questions", label, since));
    }
    if o.managed || matches!(t.plan_state(), Some("running") | Some("finishing") | Some("paused")) {
        return None;
    }
    if t.status == "backlog" {
        return None;
    }
    let hs = match get(o.huddle, "since") {
        None | Some(Value::Null) => since.clone(),
        v => or_empty(v),
    };
    if let Some(ask) = huddle_ask(o.huddle).filter(|_| hush.shows(get_str(o.huddle, "latest").unwrap_or(&hs))) {
        return Some(Attention::new("huddle", ask, hs));
    }
    if huddle_busy(o.huddle) {
        return None;
    }
    let ended = hush.shows(t.s("runEndedAt").unwrap_or(""));
    if t.outcome_is("failed") && ended {
        return Some(Attention::new("failed", "Run failed", since));
    }
    if t.outcome_is("limit") && ended {
        return if truthy(get(t.get("limit"), "auto")) { None } else { Some(Attention::new("limit", "Limit hit", since)) };
    }
    if t.outcome_is("blocked") && ended {
        let label = if check_gave_up(t) { "Done check failed" } else { "Blocked" };
        return Some(Attention::new("blocked", label, since));
    }
    if let Some(label) = form_waiting(t, s).filter(|_| hush.shows_form(s)).or_else(|| box_waiting(t, s, hush).map(String::from)) {
        return Some(Attention::new("questions", label, since));
    }
    if t.outcome_is("needs_input") && !ask_closed(t) && ended {
        return Some(Attention::new("questions", "Needs your answer", since));
    }
    if let Some(label) = card_shows(t, s, o.schedules.as_ref(), hush) {
        return Some(Attention::new("proposal", label, since));
    }
    let said = || hush.shows(get_str(get(s, "lastMessage"), "at").unwrap_or(""));
    // Kept quiet otherwise, but a question in its words is one.
    if t.status == "review" && (hush.on() || waits_for_restart(t)) {
        return (reply_questions(s) && !ask_closed(t) && said()).then(|| Attention::new("questions", "Needs your answer", since));
    }
    if t.status == "review" {
        return Some(Attention::new("review", if t.outcome_is("stopped") { "Stopped" } else { "Ready for review" }, since));
    }
    let last = get(s, "lastMessage");
    // A question from before its last check (`ASKED_IN_WORDS`) is open whatever that check said.
    let quiet = || if hush.on() { !(reply_questions(s) || plan_waits(t, s)) || !said() } else { only_waits_for_its_check(t, s) };
    let replied = || get_str(last, "role") == Some("assistant") && !truthy(get(last, "peerReply")) && !t.is("interrupted") && !quiet();
    if t.status == "planning" && (t.is(crate::families::plan::ASKED_IN_WORDS) || replied()) {
        return Some(Attention::new("reply", "New reply", since));
    }
    None
}

/// A card in the chat (a proposal, a teammate, a squad...) that still waits for the user, as the badge's words.
/// `schedules`: the board's schedule ids, so a delete card for one that is gone doesn't count (None: every card does).
pub fn card_waiting(t: &Tk, s: Option<&Value>, schedules: Option<&HashSet<String>>) -> Option<&'static str> {
    card_shows(t, s, schedules, &Hush::default())
}

fn card_shows(t: &Tk, s: Option<&Value>, schedules: Option<&HashSet<String>>, hush: &Hush) -> Option<&'static str> {
    if proposal_pending(t, s) && hush.shows_card(s, get_str(s, "pendingProposalId").unwrap_or("")) {
        return Some("Review proposal");
    }
    if pending_unanswered(s, "pendingTeammates", t, "teammateCards", hush) {
        return Some("Review proposed teammate");
    }
    if pending_unanswered(s, "pendingSquads", t, "squadCards", hush) {
        return Some("Review proposed squad");
    }
    if pending_unanswered(s, "pendingAutomations", t, "automationCards", hush) {
        return Some("Review proposed automation");
    }
    if let Some(Value::Array(a)) = get(s, "pendingScheduleDeletes") {
        let waiting = a.iter().any(|c| {
            let uuid = or_empty(c.get("uuid"));
            let id = or_empty(c.get("id"));
            !truthy(t.get("scheduleDeleteCards").and_then(|m| m.get(&uuid))) && schedules.is_none_or(|s| s.contains(&id)) && hush.shows_card(s, &uuid)
        });
        if waiting {
            return Some("Confirm deleting a schedule");
        }
    }
    pending_unanswered(s, "pendingHelperRules", t, "helperRuleCards", hush).then_some("Review a suggestion for your alerts")
}

/// Something in the ticket itself still waits for the user, also where its alerts stay quiet (let go with Tracking only, a
/// running plan, a task): a question, a form, a box, a card, a message to send, a failed or blocked run. Not for alerts and
/// counts (`ticket_attention`): it only keeps a merged pull request from closing the ticket.
pub fn asks_user(t: &Tk, s: Option<&Value>, schedules: &dyn Fn() -> HashSet<String>) -> bool {
    let has_deletes = matches!(get(s, "pendingScheduleDeletes"), Some(Value::Array(a)) if !a.is_empty());
    t.outcome_is("failed")
        || t.outcome_is("blocked")
        || (t.outcome_is("needs_input") && !ask_closed(t))
        || send_cards::waiting_label(&t.json, false).is_some()
        || send_cards::on_its_way(&t.json)
        || form_waiting(t, s).is_some()
        || box_waiting(t, s, &Hush::default()).is_some()
        || card_waiting(t, s, has_deletes.then(schedules).as_ref()).is_some()
}

/// A proposal card still waits for the user. In Backlog and Planning a card writes the ticket by itself
/// (`tickets/proposal_write.rs`); it waits only when it didn't: the description was edited by hand before it arrived
/// (`cardWrite.skipped`), or it moves the ticket in its family. A card that wrote the ticket, that the user undid, or
/// whose text the ticket changed from since it wrote, asks nothing.
pub(super) fn proposal_pending(t: &Tk, s: Option<&Value>) -> bool {
    let p = get(s, "pendingProposal");
    if !truthy(p) {
        return false;
    }
    let w = t.get("cardWrite");
    if let Some(id) = get_str(s, "pendingProposalId").filter(|id| get_str(get(w, "skipped"), "uuid") != Some(id)) {
        let this = |k: &str| get_str(w, k) == Some(id);
        if (this("uuid") && truthy(get(w, "before"))) || this("undone") {
            return false;
        }
    }
    if let Some(to) = get(p, "partOf") {
        let now = t.part_of.as_deref().filter(|x| !x.is_empty()).or(t.parent_id.as_deref().filter(|x| !x.is_empty()));
        if to.as_str() != now {
            return true;
        }
    }
    let title = get(p, "title");
    let desc = get(p, "description");
    let same_title = !truthy(title) || title.and_then(Value::as_str) == Some(t.title.as_str());
    let same_body = !truthy(desc) || desc.and_then(Value::as_str).map(js_trim) == Some(js_trim(&t.body));
    !(same_title && same_body)
}

/// `attentionFor`.
pub fn attention_for(t: &Tk, s: Option<&Value>, running: bool, o: &Opts) -> Option<Attention> {
    if t.tool {
        return None;
    }
    let own = own_attention(t, s, running, o);
    let Some(step) = &o.step else { return own };
    if !t.main || t.status == "done" || t.status == "backlog" {
        return own;
    }
    let soft = |a: &Option<Attention>| a.as_ref().is_some_and(|a| a.kind != "review" && a.kind != "reply");
    if step.with_you {
        return if soft(&own) {
            own
        } else {
            Some(Attention { kind: "questions".into(), label: step.label.clone(), since: step.since.clone(), step: Some(step.attention.into()), step_id: Some(step.id.clone()) })
        };
    }
    if let Some(a) = &own {
        // Its own open form, or the question that stopped its plan, stays on the card: only the user can answer it.
        let asks = a.kind == "questions" && (form_waiting(t, s).is_some() || stuck_on_questions(t));
        if !asks && matches!(a.kind.as_str(), "questions" | "blocked" | "failed") {
            return Some(Attention { label: step.label.clone(), step: Some(step.attention.into()), ..a.clone() });
        }
    }
    if running || soft(&own) {
        return own;
    }
    let unseen = step.since.as_str() > t.s("runEndedAt").unwrap_or("");
    let plan = t.get("plan");
    let will_wake = matches!(t.plan_state(), Some("running") | Some("finishing"))
        && (truthy(get(plan, "awaiting")) || matches!(get(plan, "inbox"), Some(Value::Array(a)) if !a.is_empty()));
    if unseen && !will_wake {
        return Some(Attention { kind: step.attention.into(), label: step.label.clone(), since: step.since.clone(), step: Some(step.attention.into()), step_id: Some(step.id.clone()) });
    }
    own
}

/// `ticketAttention`: attentionFor with its options read from the board.
pub fn ticket_attention(
    list: &BoardList,
    t: &Tk,
    s: Option<&Value>,
    running: bool,
    huddle: Option<&Value>,
    is_running: &dyn Fn(&str) -> bool,
    schedules: &dyn Fn() -> HashSet<String>,
) -> Option<Attention> {
    if t.tool {
        return None;
    }
    let hush = Hush::of(t);
    let managed = t.parent_id.as_deref().and_then(|p| list.get(p)).is_some_and(|p| plan_active(p));
    let plan_complete = (t.plan_state() == Some("stuck")).then(|| {
        let kids: Vec<_> = list.tickets.iter().filter(|k| k.parent_id.as_deref() == Some(t.id.as_str())).collect();
        !kids.is_empty() && kids.iter().all(|k| is_complete(k))
    });
    let step = if t.main { oldest_step_of(list, &t.id, is_running, &hush) } else { None };
    let has_deletes = matches!(get(s, "pendingScheduleDeletes"), Some(Value::Array(a)) if !a.is_empty());
    attention_for(t, s, running, &Opts { managed, plan_complete, huddle, step, schedules: has_deletes.then(schedules), hush })
}

/// Tracking only (`tracking: {on, since, by?, wokeAt?, seenAt?}`): the ticket stays on the board for an offline job, and
/// no edit, run, message or move brings it back to the user. What it asks them does, until they answer (`Hush`).
pub fn tracking_on(t: &Tk) -> bool {
    truthy(get(t.get("tracking"), "on"))
}

/// A follow-up that came due on a tracked ticket (its wake, `tracking.wokeAt`, or a missed one, `followUp.missedAt`)
/// and that the user hasn't opened since: then it asks as any other ticket, also with work to check. Opening the ticket
/// (`tracking.seenAt`, written by `POST .../seen`) or turning tracking on again quiets it.
pub fn tracking_break(t: &Tk) -> Option<String> {
    let tr = t.get("tracking");
    let woke = get_str(tr, "wokeAt").unwrap_or("").max(get_str(t.get("followUp"), "missedAt").unwrap_or(""));
    let quiet_since = get_str(tr, "seenAt").unwrap_or("").max(get_str(tr, "since").unwrap_or(""));
    (!woke.is_empty() && woke > quiet_since).then(|| woke.to_string())
}

/// The ticket is tracked and no follow-up breaks through: only what it asks the user shows (`Hush`).
pub fn tracking_quiet(t: &Tk) -> bool {
    tracking_on(t) && tracking_break(t).is_none()
}

/// When the ticket's snooze ends; None: it has none, or its time has come. It lasts until then whatever the ticket does;
/// what ends it early takes it off the ticket (`Tickets::end_snooze`).
pub fn snooze_until(t: &Tk, now: f64) -> Option<&str> {
    get_str(t.get("snooze"), "until").filter(|u| parse_date(u).is_some_and(|u| u > now))
}

/// A snooze saved before 28 Dec 2026 has a `key` and ended with any change of it; one that had ended that way stays
/// ended. The helper's stock-take at the start turns the ones that still hold into today's kind.
pub fn old_snooze_over(t: &Tk, s: Option<&Value>, a: &Attention, huddle: Option<&Value>) -> bool {
    get_str(t.get("snooze"), "key").is_some_and(|k| k != old_snooze_key(t, s, a, huddle))
}

fn old_snooze_key(t: &Tk, s: Option<&Value>, a: &Attention, huddle: Option<&Value>) -> String {
    let asks = if a.kind == "huddle" { format!("{}|{}", a.since, or_empty(get(huddle, "latest"))) } else { String::new() };
    [a.kind.clone(), a.label.clone(), or_empty(get(get(s, "lastMessage"), "at")), or_empty(t.get("lastRunAt")), or_empty(t.get("outcome")), asks].join("|")
}

/// `withSnooze`: (attention, snoozed) where snoozed is `{attention, until}`.
pub fn with_snooze(t: &Tk, s: Option<&Value>, a: Option<Attention>, now: f64, huddle: Option<&Value>) -> (Option<Attention>, Option<(Attention, String)>) {
    match (a, snooze_until(t, now)) {
        (Some(a), Some(until)) if !old_snooze_over(t, s, &a, huddle) => (None, Some((a, until.to_string()))),
        (a, _) => (a, None),
    }
}

/// `userWaitReason`: why a plan child waits on the user.
pub fn user_wait_reason(t: &Tk, s: Option<&Value>) -> Option<String> {
    if t.status == "done" {
        return None;
    }
    let closed = ask_closed(t);
    let q = if form_closed(t, s) { 0.0 } else { get(s, "openQuestions").and_then(Value::as_f64).unwrap_or(0.0) };
    if q > 0.0 {
        return Some(format!("{} question{} for you", js_string(q), if q == 1.0 { "" } else { "s" }));
    }
    if t.status == "planning" {
        return Some("in Planning".into());
    }
    if t.outcome_is("needs_input") && !closed {
        return Some("has questions for you".into());
    }
    if proposal_pending(t, s) {
        return Some("proposal to apply".into());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::family::tests::{board, tk};
    use serde_json::json;

    #[test]
    fn own_attention_rules() {
        let none = |_: &str| false;
        let l = board(vec![]);
        let at = |t: Value, s: Option<Value>| ticket_attention(&l, &tk(t), s.as_ref(), false, None, &none, &HashSet::new).map(|a| a.label);
        assert_eq!(at(json!({"id": "a", "status": "review", "updatedAt": "u"}), None).as_deref(), Some("Ready for review"));
        assert_eq!(at(json!({"id": "a", "status": "review", "outcome": "failed"}), None).as_deref(), Some("Run failed"));
        // The user stopped its run: nothing is ready to check.
        assert_eq!(at(json!({"id": "a", "status": "review", "outcome": "stopped"}), None).as_deref(), Some("Stopped"));
        // An old ticket stopped at the spending cap (gone since 2026-12-22) reads as plainly blocked.
        assert_eq!(at(json!({"id": "a", "status": "review", "outcome": "blocked", "capHit": {"capUsd": 5}}), None).as_deref(), Some("Blocked"));
        assert_eq!(at(json!({"id": "a", "status": "review"}), Some(json!({"openQuestions": 2}))).as_deref(), Some("Answer 2 questions"));
        assert_eq!(at(json!({"id": "a", "status": "done", "followUp": {"missedAt": "m"}}), None).as_deref(), Some("Missed follow-up"));
        assert_eq!(at(json!({"id": "a", "status": "backlog"}), None), None);
        assert_eq!(at(json!({"id": "a", "status": "review", "tool": true}), None), None);
        assert_eq!(
            at(json!({"id": "a", "status": "planning"}), Some(json!({"lastMessage": {"role": "assistant", "at": "x"}}))).as_deref(),
            Some("New reply")
        );
        // Whoever answers, on whatever AI: the same words.
        let reply = Some(json!({"lastMessage": {"role": "assistant", "at": "x"}}));
        assert_eq!(at(json!({"id": "a", "status": "planning", "conversationProvider": "codex"}), reply).as_deref(), Some("New reply"));
    }

    // Bug t_20261226_5bmk: finished work that only waits for the board's restart said "Ready for review".
    #[test]
    fn finished_work_that_waits_for_the_restart_asks_nothing() {
        let l = board(vec![]);
        let at = |more: Value, s: Option<Value>, host: Option<Value>| {
            let mut t = json!({"id": "a", "status": "review", "outcome": "done", "followUp": {"dueAt": "2026-12-27T02:00:00.000Z", "note": "check", "wait": {"kind": "restart"}}});
            t.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            ticket_attention(&l, &tk(t), s.as_ref(), false, host.as_ref(), &|_| false, &HashSet::new).map(|a| a.label)
        };
        assert_eq!(at(json!({}), None, None), None);
        assert_eq!(at(json!({"tryIt": {"text": "After the restart, open the cart"}}), None, None), None);
        // What only the user can do still shows, also while it waits.
        assert_eq!(at(json!({}), Some(json!({"openQuestions": 1})), None).as_deref(), Some("Answer 1 question"));
        assert_eq!(at(json!({"outcome": "needs_input"}), None, None).as_deref(), Some("Needs your answer"));
        assert_eq!(at(json!({"outcome": "blocked"}), None, None).as_deref(), Some("Blocked"));
        assert_eq!(at(json!({"outcome": "failed"}), None, None).as_deref(), Some("Run failed"));
        assert_eq!(at(json!({"outcome": "stopped"}), None, None).as_deref(), Some("Stopped"));
        assert_eq!(at(json!({}), Some(json!({"pendingKeys": ["k"]})), None).as_deref(), Some("Add keys"));
        assert_eq!(at(json!({}), None, Some(json!({"tagged": 1}))).as_deref(), Some("Huddle: 1 for you"));
        assert_eq!(at(json!({"prUrl": "https://github.com/a/b/pull/7"}), None, None).as_deref(), Some("Ready for review"));
        // After the restart the follow-up is gone: a failed check, or work to look at, reaches the user.
        assert_eq!(at(json!({"followUp": null, "outcome": "blocked"}), None, None).as_deref(), Some("Blocked"));
        assert_eq!(at(json!({"followUp": null}), None, None).as_deref(), Some("Ready for review"));
        assert_eq!(at(json!({"followUp": {"wait": {"kind": "restart"}, "missedAt": "m"}}), None, None).as_deref(), Some("Missed follow-up"));
        // Another wait or only a time may need the user meanwhile (a pull request to merge): as before.
        assert_eq!(at(json!({"followUp": {"wait": {"kind": "pr"}}}), None, None).as_deref(), Some("Ready for review"));
        assert_eq!(at(json!({"followUp": {"dueAt": "2026-12-27T02:00:00.000Z"}}), None, None).as_deref(), Some("Ready for review"));
    }

    /// A ticket in Planning with a check of its own to come: (what it is asked with, the reply and what the chat holds).
    fn checks(more: Value, reply: &str, chat: Value) -> Option<String> {
        let mut t = json!({"id": "a", "status": "planning", "sessionId": "s", "followUp": {"dueAt": "2026-12-28T08:00:00.000Z", "note": "check"}});
        t.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let mut s = json!({"lastMessage": {"role": "assistant", "at": "2026-12-28T05:00:00.000Z", "text": reply}});
        s.as_object_mut().unwrap().extend(chat.as_object().unwrap().clone());
        ticket_attention(&board(vec![]), &tk(t), Some(&s), false, None, &|_| false, &HashSet::new).map(|a| a.label)
    }
    const WAITS: &str = "The baker hasn't answered [your question](https://chat.example/p1?thread=2&cid=3) yet. I'll look again at 16:00.\n\nCKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":\"https://x.example/?a=b? \"}";

    // Bug t_20261228_3avn: a ticket that only waits for its own next check stood under Needs you, with Start work.
    #[test]
    fn a_planned_ticket_that_waits_for_its_own_check_asks_nothing() {
        let old_plan = json!({"uuid": "p1", "before": {"title": "x", "body": ""}});
        assert_eq!(checks(json!({}), WAITS, json!({})), None);
        // A plan from days ago, talked over since: no card waits for its start.
        assert_eq!(checks(json!({"cardWrite": old_plan}), WAITS, json!({})), None);
        assert_eq!(checks(json!({}), WAITS, json!({"replies": ["Check for an answer"]})), None);
        // Tracking only, just woken by its check, which set the next one.
        let woke = json!({"on": true, "since": "2026-12-01T00:00:00.000Z", "wokeAt": "2026-12-28T05:00:00.000Z"});
        assert_eq!(checks(json!({"tracking": woke}), WAITS, json!({})), None);
        // Without a check to come the ordinary rule is back.
        assert_eq!(checks(json!({"followUp": null}), WAITS, json!({})).as_deref(), Some("New reply"));
        assert_eq!(checks(json!({"followUp": {"dueAt": "2026-12-28T04:00:00.000Z", "missedAt": "m"}}), WAITS, json!({})).as_deref(), Some("Missed follow-up"));
    }

    #[test]
    fn a_planned_ticket_with_a_check_to_come_still_asks_what_is_open() {
        let label = |more: Value, reply: &str, chat: Value| checks(more, reply, chat).unwrap_or_default();
        for asks in ["No answer yet.\n\n**Shall I write to the owner?**", "No answer yet. Shall I write to the owner?", "还没有回复。要我再问一次吗？", "**Send me the price list** and I go on."] {
            assert_eq!(label(json!({}), asks, json!({})), "New reply", "{asks}");
        }
        assert_eq!(label(json!({}), WAITS, json!({"replies": ["go ahead", "Check for an answer"]})), "New reply");
        // Asked before the check, no answer since: it stays, whatever the check's own reply says, also when that was cut off.
        assert_eq!(label(json!({"askedInWords": "Shall I write to the owner?"}), WAITS, json!({})), "New reply");
        assert_eq!(label(json!({"askedInWords": "Shall I write?", "interrupted": {"partial": "I"}}), WAITS, json!({})), "New reply");
        assert_eq!(label(json!({}), WAITS, json!({"openQuestions": 1})), "Answer 1 question");
        assert_eq!(label(json!({}), WAITS, json!({"pendingTeammates": ["t"]})), "Review proposed teammate");
        assert_eq!(label(json!({}), WAITS, json!({"pendingKeys": ["k"]})), "Add keys");
        assert_eq!(label(json!({}), WAITS, json!({"pendingConnects": ["k"]})), "Connect a service");
        // The plan its card wrote still waits for Start work.
        let plan = json!({"pendingProposal": {"title": "a"}, "pendingProposalId": "p1"});
        assert_eq!(label(json!({"cardWrite": {"uuid": "p1", "before": {"title": "x", "body": ""}}}), WAITS, plan.clone()), "New reply");
        assert_eq!(checks(json!({"cardWrite": {"undone": "p1"}}), WAITS, plan), None);
        for (outcome, says) in [("failed", "Run failed"), ("blocked", "Blocked"), ("limit", "Limit hit"), ("needs_input", "Needs your answer")] {
            assert_eq!(label(json!({"outcome": outcome}), WAITS, json!({})), says);
        }
    }

    #[test]
    fn a_proposal_asks_only_when_its_card_did_not_write_the_ticket() {
        let none = |_: &str| false;
        let l = board(vec![]);
        let at = |t: Value, s: Value| ticket_attention(&l, &tk(t), Some(&s), false, None, &none, &HashSet::new).map(|a| a.label);
        let card = |id: &str, extra: Value| {
            let mut p = json!({"title": "New", "description": "New body"});
            p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!({"pendingProposal": p, "pendingProposalId": id})
        };
        let before = json!({"title": "Old", "body": "Old body", "important": false});
        // Written by itself: the ticket says it, nothing to review.
        let written = json!({"id": "a", "title": "New", "body": "New body", "status": "planning", "cardWrite": {"uuid": "c1", "text": "k", "before": before}});
        assert_eq!(at(written, card("c1", json!({}))), None);
        // Undone by the user, or changed after it wrote: no alert either.
        let undone = json!({"id": "a", "title": "Old", "body": "Old body", "status": "planning", "cardWrite": {"undone": "c1", "text": "k"}});
        assert_eq!(at(undone, card("c1", json!({}))), None);
        let changed = json!({"id": "a", "title": "New", "body": "My edit", "status": "planning", "cardWrite": {"uuid": "c1", "text": "k", "before": before}});
        assert_eq!(at(changed, card("c1", json!({}))), None);
        // Skipped after a hand edit: still asks.
        let edited = json!({"id": "a", "title": "Old", "body": "My edit", "status": "planning", "cardWrite": {"uuid": "c0", "text": "k", "before": before, "skipped": {"uuid": "c1", "why": "edited"}}});
        assert_eq!(at(edited, card("c1", json!({}))).as_deref(), Some("Review proposal"));
        // A card that moves the ticket in its family is never written by itself: asks, even with the same text.
        let same = json!({"id": "a", "title": "New", "body": "New body", "status": "planning"});
        assert_eq!(at(same.clone(), card("c2", json!({"partOf": "m"}))).as_deref(), Some("Review proposal"));
        assert_eq!(at(json!({"id": "a", "title": "New", "body": "New body", "status": "planning", "partOf": "m"}), card("c2", json!({"partOf": "m"}))), None);
        // An older summary with no card id: the text decides, as before.
        assert_eq!(at(json!({"id": "a", "title": "Old", "body": "Old body", "status": "planning"}), json!({"pendingProposal": {"title": "New", "description": "x"}})).as_deref(), Some("Review proposal"));
        // Other proposals keep their alert.
        assert_eq!(at(same, json!({"pendingTeammates": ["t1"]})).as_deref(), Some("Review proposed teammate"));
    }

    #[test]
    fn a_requested_close_asks_only_what_the_room_says() {
        assert_eq!(huddle_ask(Some(&json!({"closeRequest": true}))).as_deref(), Some("Huddle asks to close"));
        // Counting down (or kept open): nothing, and "N for you" / learnings still show.
        assert_eq!(huddle_ask(Some(&json!({"closeRequest": true, "closeAsk": null}))), None);
        assert_eq!(huddle_ask(Some(&json!({"closeRequest": true, "closeAsk": null, "tagged": 2}))).as_deref(), Some("Huddle: 2 for you"));
        assert_eq!(huddle_ask(Some(&json!({"closeRequest": true, "closeAsk": null, "learnings": 1}))).as_deref(), Some("Review 1 learning"));
        let held = json!({"closeRequest": true, "closeAsk": "Huddle stays open: a hand-in waits for your decision", "tagged": 1});
        assert_eq!(huddle_ask(Some(&held)).as_deref(), Some("Huddle stays open: a hand-in waits for your decision"));
    }

    /// Tracked since 1 Dec, with its last run and reply on 5 Dec.
    fn tracked(tracking: Value, more: Value, chat: Value) -> Option<String> {
        let mut tr = json!({"on": true, "since": "2026-12-01T00:00:00.000Z"});
        tr.as_object_mut().unwrap().extend(tracking.as_object().unwrap().clone());
        let mut t = json!({"id": "a", "status": "review", "outcome": "done", "runEndedAt": "2026-12-05T00:00:00.000Z", "updatedAt": "2026-12-20T00:00:00.000Z", "tracking": tr});
        t.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let mut s = json!({"lastMessage": {"role": "assistant", "at": "2026-12-05T00:00:00.000Z", "text": "**The quote is saved** in the folder."}});
        s.as_object_mut().unwrap().extend(chat.as_object().unwrap().clone());
        ticket_attention(&board(vec![]), &tk(t), Some(&s), false, None, &|_| false, &HashSet::new).map(|a| a.label)
    }
    const LATER: &str = "2026-12-10T00:00:00.000Z";

    #[test]
    fn tracking_only_keeps_a_ticket_quiet_until_a_follow_up_comes_due() {
        // An edit, a run, a reply that asks nothing, a move.
        for more in [json!({}), json!({"title": "New", "updatedAt": LATER}), json!({"outcome": "stopped"}), json!({"status": "planning"}), json!({"status": "in_progress"}), json!({"status": "backlog", "outcome": "needs_input"})] {
            assert_eq!(tracked(json!({}), more.clone(), json!({})), None, "{more}");
        }
        assert_eq!(tracked(json!({}), json!({}), json!({"replies": ["Check for an answer"]})), None);
        // An "Ok" to tap under a plain report asks nothing; a real question beside it still does.
        assert_eq!(tracked(json!({}), json!({}), json!({"replies": ["Ok", "No more reminders"]})), None);
        assert_eq!(tracked(json!({}), json!({"outcome": "needs_input"}), json!({"replies": ["Ok", "No more reminders"]})).as_deref(), Some("Needs your answer"));
        // A follow-up woke it: its request shows until the user opens the ticket.
        assert_eq!(tracked(json!({"wokeAt": "2026-12-06T00:00:00.000Z"}), json!({}), json!({})).as_deref(), Some("Ready for review"));
        assert_eq!(tracked(json!({"wokeAt": "2026-12-06T00:00:00.000Z", "seenAt": "2026-12-06T00:01:00.000Z"}), json!({}), json!({})), None);
        // A missed follow-up breaks through too.
        let missed = json!({"followUp": {"dueAt": "2026-12-06T00:00:00.000Z", "missedAt": "2026-12-07T00:00:00.000Z"}});
        assert_eq!(tracked(json!({}), missed.clone(), json!({})).as_deref(), Some("Missed follow-up"));
        assert_eq!(tracked(json!({"seenAt": LATER}), missed, json!({})), None);
    }

    // Bug of 31 Dec 2026: a tracked ticket asked the user something, and nothing showed it.
    #[test]
    fn a_tracked_ticket_shows_what_it_asks() {
        let at = "2026-12-05T00:00:00.000Z";
        let words = |text: &str| json!({"lastMessage": {"role": "assistant", "at": at, "text": text}});
        for (label, more, chat) in [
            ("Needs your answer", json!({"outcome": "needs_input"}), json!({})),
            ("Needs your answer", json!({}), words("The numbers are right. Should I fix the four words?")),
            ("Needs your answer", json!({}), json!({"replies": ["go ahead"]})),
            ("New reply", json!({"status": "planning"}), words("No answer yet. Shall I write to the owner?")),
            ("Answer 2 questions", json!({}), json!({"openQuestions": 2, "openFormId": "f", "openFormAt": at})),
            ("Add keys", json!({}), json!({"pendingKeys": ["k"], "pendingAt": {"k": at}})),
            ("Review proposed teammate", json!({}), json!({"pendingTeammates": ["c"], "pendingAt": {"c": at}})),
            ("Send to Mei Ling?", json!({"sendCards": [{"id": "x", "state": "waiting", "to": "Mei Ling", "where": "WhatsApp", "text": "Hi", "at": at}]}), json!({})),
            ("Run failed", json!({"outcome": "failed"}), json!({})),
            ("Blocked", json!({"outcome": "blocked"}), json!({})),
            ("Limit hit", json!({"outcome": "limit"}), json!({})),
            ("Plan stuck", json!({"main": true, "plan": {"state": "stuck", "reason": "x", "stuckAt": at}}), json!({})),
        ] {
            let on = |tracking: Value| tracked(tracking, more.clone(), chat.clone());
            assert_eq!(on(json!({})).as_deref(), Some(label), "{more} {chat}");
            // Opening the ticket answers nothing.
            assert_eq!(on(json!({"wokeAt": "2026-12-04T00:00:00.000Z", "seenAt": LATER})).as_deref(), Some(label), "opened: {more} {chat}");
            // Open already when the user put it on Tracking only: they let it go. An AI can't let it go for them.
            assert_eq!(on(json!({"since": LATER})), None, "let go: {more} {chat}");
            assert_eq!(on(json!({"since": LATER, "by": "run"})).as_deref(), Some(label), "by a run: {more} {chat}");
        }
        // A question let go doesn't hide the next one, and an edit doesn't bring it back.
        let old = json!({"openQuestions": 1, "openFormId": "f", "openFormAt": "2026-11-30T00:00:00.000Z"});
        assert_eq!(tracked(json!({}), json!({}), old.clone()), None);
        assert_eq!(tracked(json!({}), json!({"outcome": "needs_input"}), old).as_deref(), Some("Needs your answer"));
    }

    #[test]
    fn a_tracked_main_ticket_shows_what_its_tasks_ask() {
        let task = |id: &str, ended: &str| json!({"id": id, "title": id, "status": "review", "tool": true, "parentId": "m", "partOf": "m", "outcome": "needs_input", "runEndedAt": ended});
        let at = |tasks: Vec<Value>| {
            let m = json!({"id": "m", "title": "Shop", "status": "review", "main": true, "outcome": "done", "runEndedAt": "2026-12-02T00:00:00.000Z", "tracking": {"on": true, "since": "2026-12-03T00:00:00.000Z"}});
            let l = board([vec![m], tasks].concat());
            ticket_attention(&l, l.get("m").unwrap(), None, false, None, &|_| false, &HashSet::new).map(|a| a.label)
        };
        assert_eq!(at(vec![task("Oven", "2026-12-02T12:00:00.000Z")]), None);
        assert_eq!(at(vec![task("Oven", "2026-12-02T12:00:00.000Z"), task("Shelf", LATER)]).as_deref(), Some("Shelf asks a question"));
    }

    #[test]
    fn finished_work_that_waits_for_the_restart_still_asks_its_question() {
        let at = |text: &str| {
            let t = json!({"id": "a", "status": "review", "outcome": "done", "followUp": {"dueAt": LATER, "wait": {"kind": "restart"}}});
            let s = json!({"lastMessage": {"role": "assistant", "at": "2026-12-05T00:00:00.000Z", "text": text}});
            ticket_attention(&board(vec![]), &tk(t), Some(&s), false, None, &|_| false, &HashSet::new).map(|a| a.label)
        };
        assert_eq!(at("**It is on main.** I look at it live after the restart."), None);
        assert_eq!(at("It is on main. Shall I write the news post too?").as_deref(), Some("Needs your answer"));
    }

    /// A main ticket's own question and what its card says: (kind, label).
    fn main_asks(more: Value, s: Value, running: bool, host: Option<Value>, others: Vec<Value>) -> Option<(String, String)> {
        let mut m = json!({"id": "m", "title": "Shop", "status": "review", "main": true, "createdAt": "1", "runEndedAt": "2", "updatedAt": "9"});
        m.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let l = board([vec![m], others].concat());
        ticket_attention(&l, l.get("m").unwrap(), Some(&s), running, host.as_ref(), &|_| false, &HashSet::new).map(|a| {
            assert_ne!(a.kind == "questions" && a.since == "9", true, "a question waits since it was asked, not since the last save");
            (a.kind, a.label)
        })
    }
    fn says(kind: &str, label: &str) -> Option<(String, String)> {
        Some((kind.into(), label.into()))
    }
    fn form(n: usize) -> Value {
        json!({"openQuestions": n, "openFormId": "f1", "openForm": vec![json!({"question": "Which?"}); n], "lastMessage": {"role": "assistant", "at": "3"}})
    }
    fn blocked_task() -> Value {
        json!({"id": "s", "title": "checkout", "status": "review", "tool": true, "parentId": "m", "createdAt": "2", "outcome": "blocked", "runEndedAt": "5"})
    }

    #[test]
    fn a_plan_stopped_by_a_question_shows_the_question() {
        let stuck = |more: Value| {
            let mut m = json!({"outcome": "needs_input", "plan": {"state": "stuck", "reason": STUCK_ON_QUESTIONS}});
            m.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            m
        };
        let said = json!({"lastMessage": {"role": "assistant", "at": "3"}});
        let ask = |more: Value, s: &Value| main_asks(stuck(more), s.clone(), false, None, vec![]);
        assert_eq!(ask(json!({}), &form(1)), says("questions", "Answer 1 question"));
        assert_eq!(ask(json!({}), &form(2)), says("questions", "Answer 2 questions"));
        let keys = json!({"pendingKeys": ["k1"], "lastMessage": {"role": "assistant", "at": "3"}});
        assert_eq!(ask(json!({}), &keys), says("questions", "Add keys"));
        let connect = json!({"pendingConnects": ["c1"], "lastMessage": {"role": "assistant", "at": "3"}});
        assert_eq!(ask(json!({}), &connect), says("questions", "Connect a service"));
        // Asked in words, with reply buttons or not.
        assert_eq!(ask(json!({}), &said), says("questions", "Needs your answer"));
        // In Backlog and while a meeting runs the wait stays, as "Plan stuck" did.
        assert_eq!(ask(json!({"status": "backlog"}), &form(1)), says("questions", "Answer 1 question"));
        assert_eq!(main_asks(stuck(json!({})), said.clone(), false, Some(json!({"working": 2})), vec![]), says("questions", "Needs your answer"));
        // A follow-up's run doesn't answer it (the user's own message sets the plan going again).
        assert_eq!(main_asks(stuck(json!({"outcome": null, "status": "in_progress"})), said.clone(), true, None, vec![]), says("questions", "Needs your answer"));
        // A blocked task beside it: its own question stays.
        assert_eq!(main_asks(stuck(json!({})), form(1), false, None, vec![blocked_task()]), says("questions", "Answer 1 question"));
        // Nothing to answer, or stopped by something else: as before.
        assert_eq!(ask(json!({"outcome": "done"}), &said), says("blocked", "Plan stuck"));
        let gone = json!({"outcome": "needs_input", "plan": {"state": "stuck", "reason": "the run that plans the steps is blocked"}});
        assert_eq!(main_asks(gone, form(1), false, None, vec![]), says("blocked", "Plan stuck"));
        // Closed without an answer: nothing asks for it any more.
        let skipped = json!({"closedForms": {"f1": {"at": "3", "by": "user", "run": "2"}}});
        assert_eq!(ask(skipped, &form(1)), says("review", "Ready for review"));
    }

    #[test]
    fn an_open_form_shows_while_the_plan_goes_on() {
        let at = |state: &str, more: Value, s: Value, running: bool, others: Vec<Value>| {
            let mut m = json!({"outcome": "done", "plan": {"state": state}});
            m.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            main_asks(m, s, running, None, others)
        };
        for state in ["running", "finishing", "paused"] {
            assert_eq!(at(state, json!({}), form(1), false, vec![]), says("questions", "Answer 1 question"), "{state}");
            assert_eq!(at(state, json!({}), form(2), false, vec![]), says("questions", "Answer 2 questions"), "{state}");
            // Asked in words, keys, or nothing at all: quiet, as before.
            assert_eq!(at(state, json!({"outcome": "needs_input"}), json!({"pendingKeys": ["k1"]}), false, vec![]), None, "{state}");
            assert_eq!(at(state, json!({}), json!({}), false, vec![]), None, "{state}");
            // Its own run works, it sits in Backlog, or the form was skipped.
            assert_eq!(at(state, json!({}), form(1), true, vec![]), None, "{state}");
            assert_eq!(at(state, json!({"status": "backlog"}), form(1), false, vec![]), None, "{state}");
            assert_eq!(at(state, json!({"closedForms": {"f1": {"at": "3", "by": "user", "run": "2"}}}), form(1), false, vec![]), None, "{state}");
            assert_eq!(at(state, json!({}), form(1), false, vec![blocked_task()]), says("questions", "Answer 1 question"), "{state}");
        }
        // Not a main ticket: its main ticket's plan has it in hand.
        assert_eq!(at("running", json!({"main": false}), form(1), false, vec![]), None);
        // A sub-feature: its own form shows, unless the feature above runs and has it in hand (as before).
        let sub = |up: &str| {
            let l = board(vec![
                json!({"id": "up", "title": "Site", "status": "review", "main": true, "createdAt": "1", "plan": {"state": up}}),
                json!({"id": "m", "title": "Shop", "status": "review", "main": true, "partOf": "up", "parentId": "up", "createdAt": "2", "plan": {"state": "running"}}),
            ]);
            ticket_attention(&l, l.get("m").unwrap(), Some(&form(1)), false, None, &|_| false, &HashSet::new).map(|a| a.label)
        };
        assert_eq!(sub("done").as_deref(), Some("Answer 1 question"));
        assert_eq!(sub("running"), None);
    }

    #[test]
    fn steps_and_snooze() {
        let l = board(vec![
            json!({"id": "m", "title": "Main", "status": "review", "main": true, "createdAt": "1", "runEndedAt": "2"}),
            json!({"id": "s", "title": "checkout", "kind": "test", "status": "review", "tool": true, "parentId": "m", "createdAt": "2", "outcome": "failed", "error": "boom\nlast line\n", "runEndedAt": "5"}),
        ]);
        let none = |_: &str| false;
        let m = l.get("m").unwrap();
        let a = ticket_attention(&l, m, None, false, None, &none, &HashSet::new).unwrap();
        assert_eq!((a.kind.as_str(), a.label.as_str(), a.step_id.as_deref()), ("failed", "Test: checkout failed: last line", Some("s")));
        let t = tk(json!({"id": "z", "status": "review", "snooze": {"until": "9999-12-31T23:59:59.000Z", "key": "review|Ready for review||||"}}));
        let (a, z) = with_snooze(&t, None, Some(Attention::new("review", "Ready for review", "u")), 0.0, None);
        assert!(a.is_none() && z.is_some());
        // Saved by an older version: something had ended it, so it stays over.
        let (a, z) = with_snooze(&t, None, Some(Attention::new("questions", "Answer 1 question", "u")), 0.0, None);
        assert!(a.is_some() && z.is_none());
        // Today's lasts until its time, whatever the ticket needs meanwhile.
        let t = tk(json!({"id": "z", "status": "review", "outcome": "failed", "lastRunAt": "2026-12-28T10:00:00.000Z", "snooze": {"until": "1970-01-01T00:00:01.000Z", "urgent": []}}));
        let (a, z) = with_snooze(&t, None, Some(Attention::new("questions", "Answer 1 question", "u")), 999.0, None);
        assert!(a.is_none() && z.is_some_and(|z| z.0.kind == "questions" && z.1 == "1970-01-01T00:00:01.000Z"));
        let (a, z) = with_snooze(&t, None, Some(Attention::new("questions", "Answer 1 question", "u")), 1001.0, None);
        assert!(a.is_some() && z.is_none());
    }
}

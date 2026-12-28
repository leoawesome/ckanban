//! The plan engine's pure decisions (`src/board/plan.ts`) and the main-ticket helpers the engine uses
//! (`src/board/main-ticket.ts`): what a running plan does next, a wake's family table, the "finished" line, the
//! no-progress count and the family's signature.

use std::sync::Arc;

use serde_json::{Map, Value};

use crate::git::pr::ticket_prs;
use crate::index::attention::{is_complete, plan_active};
use crate::index::family::{family_state, group_summary};
use crate::index::store::BoardList;
use crate::index::text::{clip, js_trim, squash_spaces};
use crate::index::ticket::Tk;
use crate::runs::result::MAX_IDEAS;
use crate::tickets::writer::resolve_deps;

/// How a stuck plan's reason starts when the main ticket's own run ended badly (questions have their own reason).
pub const OWN_RUN: &str = "the run that plans the steps";
/// Unfinished tasks named in the line of a resumed plan.
const OPEN_SHOWN: usize = 8;
/// Result cards kept per ticket.
pub const RESULTS_KEEP: usize = 60;
/// No-progress wakes in a row before a main ticket's plan is stuck.
pub const NO_PROGRESS_WAKES: f64 = 3.0;
/// A "finished" line's share for ideas: each reason, and all of them together.
const IDEA_WHY_MAX: usize = 200;
const IDEAS_MAX: usize = 1200;
/// The tool ticket's report, in its outputs folder.
pub const REPORT_FILE: &str = "report.md";
/// The main ticket's research notes in its outputs folder, handed to its tasks by path.
pub const NOTES_FILE: &str = "notes.md";

/// A value as a JS template literal shows it (`${v}`): undefined, null, numbers as JS writes them.
pub fn tpl(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => ckanban_core::jsnum::js_string(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { tpl(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `x ?? ""` for a field shown in text.
pub fn or_empty(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        v => tpl(v),
    }
}

/// `childrenOf`: a planner's children, oldest first.
pub fn children(list: &BoardList, planner: &str) -> Vec<Arc<Tk>> {
    crate::tickets::writer::children_of(list, planner).into_iter().cloned().collect()
}

/// `planProblem`: why a set of children can't be planned, or None when it can.
pub fn plan_problem(children: &[Arc<Tk>]) -> Option<String> {
    if children.is_empty() {
        return Some("this ticket has no tool tickets to run".into());
    }
    for t in children {
        let missing = resolve_deps(t, children).1;
        if !missing.is_empty() {
            let names: Vec<String> = missing.iter().map(|m| format!("\"{m}\"")).collect();
            return Some(format!("\"{}\" depends on unknown ticket {}", t.title, names.join(", ")));
        }
    }
    crate::tickets::writer::find_cycle(children).map(|c| format!("dependency cycle: {}", c.join(" → ")))
}

/// A fix task that applies a review task's findings: a tool ticket of kind `fix` whose `dependsOn` names a sibling of kind `review`,
/// or whose description names one by id (a fix the main ticket made after the review finished has no `dependsOn`
/// and points at the review's report instead).
pub fn follows_review(t: &Tk, list: &BoardList) -> bool {
    let Some(parent) = t.parent_id.as_deref() else { return false };
    if !t.tool || t.kind.as_deref() != Some("fix") {
        return false;
    }
    let siblings = crate::tickets::writer::children_of(list, parent);
    let reviews: Vec<&Arc<Tk>> = siblings.iter().copied().filter(|s| s.id != t.id && s.kind.as_deref() == Some("review")).collect();
    if reviews.is_empty() {
        return false;
    }
    let owned: Vec<Arc<Tk>> = siblings.iter().map(|s| Arc::clone(s)).collect();
    resolve_deps(t, &owned).0.iter().any(|d| d.kind.as_deref() == Some("review")) || reviews.iter().any(|r| t.body.contains(r.id.as_str()))
}

/// The main ticket's field that says a task needing the user moved it from Done to Review (an ISO time). When the
/// woken main ticket has nothing left for the user, it goes back to Done and the field is cleared; a move by hand
/// clears it too.
pub const WOKE_FROM_DONE: &str = "wokeFromDone";

/// A schedule's or automation's task (`scheduleId` or `source.loopId`).
pub fn loop_task(t: &Tk) -> bool {
    t.is("scheduleId") || t.get("source").and_then(|s| s.get("loopId")).is_some_and(|v| ckanban_core::jsnum::truthy(Some(v)))
}

/// `resultWakesMain`: every result wakes the main ticket, except a schedule's or automation's task that just finished.
pub fn result_wakes_main(t: &Tk) -> bool {
    if !loop_task(t) {
        return true;
    }
    ["needs_input", "blocked", "failed", "limit"].iter().any(|o| t.outcome_is(o))
}

/// A schedule's or automation's task that ended needing the user: questions, blocked, failed, or the usage limit
/// when the board won't continue it by itself. Its main ticket in Done goes back to Review for it.
pub fn loop_task_needs_user(t: &Tk) -> bool {
    loop_task(t) && t.status != "backlog" && t.status != "planning" && result_wakes_main(t) && !waits_on_limit(t)
}

/// Any other task whose run went wrong after its main ticket went to Done: it asked, got blocked or failed, or a test
/// found a problem. Nobody would hear of it, so the main ticket goes back to Review for it. Not a run the user stopped,
/// a good result, or one from before the move to Done. Gives the note's words.
pub fn late_problem(main: &Tk, t: &Tk) -> Option<&'static str> {
    let (Some(ended), Some(done)) = (t.s("runEndedAt"), main.s("doneAt")) else { return None };
    // Both are ISO times in UTC, which compare as text.
    if main.status != "done" || ended <= done {
        return None;
    }
    trouble(t)
}

/// An ordinary task whose last run went wrong, whenever that was; in the words of `late_problem`.
pub fn trouble(t: &Tk) -> Option<&'static str> {
    if !t.tool || loop_task(t) || t.status == "backlog" || t.status == "planning" {
        return None;
    }
    if ["needs_input", "blocked", "failed"].iter().any(|o| t.outcome_is(o)) {
        return Some("needs you");
    }
    (t.outcome_is("done") && t.kind.as_deref() == Some("test") && t.s("verdict") == Some("problem")).then_some("found a problem")
}

/// The end of a "finished" line: what the newest run noticed but left alone (`runloop::ideas`), "" when nothing. A task
/// has no card that offers them, so its main ticket would not hear of them otherwise.
fn left_alone(t: &Tk) -> String {
    // The ticket keeps earlier runs' ideas too. A run's end time is written first and its ideas after, so the newest
    // run's are those not before it; both are ISO times in UTC, which compare as text.
    let Some(ended) = t.s("runEndedAt") else { return String::new() };
    let text = |i: &Value, key: &str| js_trim(&squash_spaces(i.get(key).and_then(Value::as_str).unwrap_or(""))).to_string();
    let items: Vec<String> = t
        .get("ideas")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|i| i.get("at").and_then(Value::as_str).is_some_and(|at| at >= ended))
        .take(MAX_IDEAS)
        .enumerate()
        .map(|(n, i)| {
            let (title, why) = (text(i, "title"), text(i, "why"));
            if why.is_empty() { format!("{}) {title}", n + 1) } else { format!("{}) {title}: {}", n + 1, clip(&why, IDEA_WHY_MAX)) }
        })
        .collect();
    if items.is_empty() { String::new() } else { clip(&format!("; noticed but left alone: {}", items.join(" ")), IDEAS_MAX) }
}

/// `finishedLine`: the "finished" event a parent gets for a tool ticket's result.
pub fn finished_line(t: &Tk, summary: &str, report: Option<&str>) -> String {
    let outcome = match t.get("outcome") {
        Some(Value::String(o)) if o == "needs_input" => "questions".to_string(),
        None | Some(Value::Null) => "done".to_string(),
        v => tpl(v),
    };
    let verdict = match (t.kind.as_deref(), t.get("verdict")) {
        (Some("test"), Some(v)) if ckanban_core::jsnum::truthy(Some(v)) => format!("; verdict {}", tpl(Some(v))),
        _ => String::new(),
    };
    let one = js_trim(&squash_spaces(summary)).to_string();
    let s = if one.is_empty() { "(none)".to_string() } else { one };
    format!(
        "finished: {} \"{}\"; outcome {outcome}{verdict}; summary: {}; report: {}{}",
        t.id,
        t.title,
        clip(&s, 1200),
        report.unwrap_or("no report"),
        left_alone(t)
    )
}

/// `waitsOnLimit`: hit the usage limit, and the board continues it once the limit resets.
pub fn waits_on_limit(t: &Tk) -> bool {
    t.outcome_is("limit") && t.get("limit").and_then(|l| l.get("auto")).is_some_and(|a| ckanban_core::jsnum::truthy(Some(a)))
}

/// A task in Backlog that waits for the user or its main ticket to start it (`waitsForStart`).
pub fn waits_to_start(t: &Tk) -> bool {
    t.status == "backlog" && t.is("waitsForStart")
}

/// A task's newest result as a plan remembers it (`plan.seen`); None when it has none its main ticket should hear of.
pub fn result_sig(t: &Tk) -> Option<String> {
    let ended = ["done", "failed", "blocked", "needs_input", "limit"].iter().any(|o| t.outcome_is(o));
    (ended && t.status != "backlog" && t.status != "planning" && result_wakes_main(t))
        .then(|| format!("{}:{}:{}", tpl(t.get("runCount")), tpl(t.get("outcome")), or_empty(t.get("prUrl"))))
}

pub struct PlanEvent {
    pub child_id: String,
    pub sig: String,
    pub line: String,
    pub result: bool,
}

pub struct PlanStep {
    pub start: Vec<String>,
    pub events: Vec<PlanEvent>,
    pub all_complete: bool,
    pub active: usize,
    pub awaiting_merge: usize,
    pub dead_end: Option<String>,
    pub user_wait: Vec<(String, String)>,
}

/// `planStep`: what a running plan does next. waiting_on_user: why a child waits on the user (`Board.userWait`);
/// summary and report: a child's last result and report file.
pub fn plan_step(
    plan: &Map<String, Value>,
    children: &[Arc<Tk>],
    running: &dyn Fn(&str) -> bool,
    waiting_on_user: &dyn Fn(&Tk) -> Option<String>,
    summary: &dyn Fn(&Tk) -> String,
    report: &dyn Fn(&Tk) -> Option<String>,
) -> PlanStep {
    let seen = plan.get("seen").and_then(Value::as_object);
    let mut events = Vec::new();
    let (mut active, mut awaiting_merge) = (0, 0);
    for t in children {
        let busy = running(&t.id) || t.status == "ready" || t.status == "in_progress" || waits_on_limit(t) || plan_active(t);
        if busy {
            active += 1;
            continue;
        }
        if t.with_you() && t.outcome_is("needs_input") && t.status != "done" {
            active += 1;
            continue;
        }
        let ev = result_sig(t).map(|sig| {
            let line = finished_line(t, &summary(t), report(t).as_deref());
            PlanEvent { child_id: t.id.clone(), sig, line, result: true }
        });
        match ev {
            Some(ev) if seen.and_then(|s| s.get(&t.id)).and_then(Value::as_str) != Some(ev.sig.as_str()) => events.push(ev),
            // A finished task's link stays on it: only one still open waits for its merge.
            Some(_) if t.is("prUrl") && t.outcome_is("done") && !is_complete(t) => awaiting_merge += 1,
            _ => {}
        }
    }
    let all_complete = !children.is_empty() && children.iter().all(|t| is_complete(t));
    let mut user_wait: Vec<(String, String)> = Vec::new();
    for t in children {
        if is_complete(t) || running(&t.id) || t.status == "ready" || t.status == "in_progress" || t.tool {
            continue;
        }
        if let Some(reason) = waiting_on_user(t) {
            user_wait.push((t.id.clone(), reason));
        }
    }
    let mut start = Vec::new();
    for t in children {
        if t.status != "backlog" || running(&t.id) || waits_to_start(t) || user_wait.iter().any(|(id, _)| *id == t.id) {
            continue;
        }
        let (deps, missing) = resolve_deps(t, children);
        if missing.is_empty() && deps.iter().all(|d| is_complete(d)) {
            start.push(t.id.clone());
        }
    }
    let mut dead_end = None;
    if !all_complete && active == 0 && start.is_empty() && events.is_empty() && awaiting_merge == 0 {
        let label = |t: &Tk| format!("\"{}\"", t.title);
        let you: Vec<String> = user_wait
            .iter()
            .filter_map(|(id, why)| children.iter().find(|c| c.id == *id).map(|c| format!("{} ({why})", label(c))))
            .collect();
        let open: Vec<String> = children
            .iter()
            .filter(|t| !is_complete(t) && !user_wait.iter().any(|(id, _)| *id == t.id) && !waits_to_start(t))
            .map(|t| {
                let outcome = match t.get("outcome") {
                    Some(v) if ckanban_core::jsnum::truthy(Some(v)) => format!(", {}", tpl(Some(v))),
                    _ => String::new(),
                };
                format!("{} ({}{outcome})", label(t), t.status)
            })
            .collect();
        let list = |xs: &[String]| {
            let head = xs.iter().take(8).cloned().collect::<Vec<_>>().join(", ");
            if xs.len() > 8 { format!("{head} and {} more", xs.len() - 8) } else { head }
        };
        if !you.is_empty() || !open.is_empty() {
            let mut parts = Vec::new();
            if !you.is_empty() {
                parts.push(format!("waiting for you: {}", list(&you)));
            }
            if !open.is_empty() {
                parts.push(format!("{}: {}", if you.is_empty() { "nothing can run; not done yet" } else { "also not done" }, list(&open)));
            }
            dead_end = Some(parts.join("; "));
        }
    }
    PlanStep { start, events, all_complete, active, awaiting_merge, dead_end, user_wait }
}

/// Why a stuck main ticket's plan may run again, as the note's words; None while its reason still holds. Only for
/// a main ticket whose own run isn't going. `main_asks`: the main ticket's chat has an open questions form it hasn't
/// closed; `kid_waits`: a task waits on the user; `step`: what the plan would do next; `sig`: the family's signature
/// now. Unknown reasons stay stuck (the user's chat or Resume plan clears them, as before).
pub fn stuck_cleared(plan: &Map<String, Value>, main: &Tk, main_asks: bool, kids: &[Arc<Tk>], kid_waits: &dyn Fn(&Tk) -> bool, step: &PlanStep, sig: &str) -> Option<&'static str> {
    let reason = plan.get("reason").and_then(Value::as_str).unwrap_or("");
    let closed = crate::index::family::ask_closed(main);
    let main_holds = main_asks
        || (main.outcome_is("needs_input") && !closed)
        || ["blocked", "failed", "stopped", "limit"].iter().any(|o| main.outcome_is(o));
    // Whatever the reason, nothing may still wait on the user, and the plan must not hit the same dead end at once.
    if main_holds || kids.iter().any(|k| !is_complete(k) && kid_waits(k)) || (step.dead_end.is_some() && step.start.is_empty()) {
        return None;
    }
    if reason == crate::index::attention::STUCK_ON_QUESTIONS {
        Some("Plan running again: nothing is waiting on you.")
    } else if reason.starts_with(OWN_RUN) {
        Some("Plan running again: a later run of this ticket ended well.")
    } else if reason.starts_with("waiting for you:") || reason.starts_with("nothing can run") {
        Some("Plan running again: the blocked task was resolved.")
    } else if reason.contains("wakes in a row without any tool ticket changing") {
        (plan.get("progressSig").and_then(Value::as_str) != Some(sig)).then_some("Plan running again: a tool ticket changed.")
    } else {
        None
    }
}

/// The ticket field with the question a main ticket asked in its reply, kept while its tasks' results wake it, or a ticket in
/// Planning while its own checks do: the user's own message, a new question or `close_question` clears it, and in Planning
/// turning Tracking only on.
pub const ASKED_IN_WORDS: &str = "askedInWords";

/// A plan stuck only on the main ticket's question, whose tasks' results still wake the main ticket. Not one whose own
/// run went wrong meanwhile: that needs the user first.
pub fn wakes_beside_question(plan: &Map<String, Value>, main: &Tk) -> bool {
    main.main
        && plan.get("reason").and_then(Value::as_str) == Some(crate::index::attention::STUCK_ON_QUESTIONS)
        && !["blocked", "failed", "stopped", "limit"].iter().any(|o| main.outcome_is(o))
}

/// How a main ticket's own run made its plan stuck, for `resumed_line`; None when the plan is stuck for another reason.
fn own_run_ended(reason: &str) -> Option<&'static str> {
    if reason == crate::index::attention::STUCK_ON_QUESTIONS {
        return Some("ended with questions for the user");
    }
    let how = reason.strip_prefix(OWN_RUN)?.trim_start();
    Some(match how {
        "hit the usage limit" => "hit the usage limit",
        "is blocked" => "ended blocked",
        "stopped" => "was stopped",
        _ => "failed",
    })
}

/// What a plan remembers of its tasks' results when it is resumed from "Stuck": finished tasks stay seen, the others'
/// results come again. One whose result already waits in the inbox stays seen too, or it would be there twice.
pub fn seen_after_stuck(plan: &Map<String, Value>, kids: &[Arc<Tk>]) -> Map<String, Value> {
    let waiting: Vec<&str> = plan.get("inbox").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    let mut seen = plan.get("seen").and_then(Value::as_object).cloned().unwrap_or_default();
    seen.retain(|id, _| kids.iter().any(|k| k.id == *id && (is_complete(k) || waiting.iter().any(|l| l.starts_with(&format!("finished: {id} "))))));
    seen
}

/// The one line a plan resumed from "Stuck" (for `reason`) puts in its inbox when nothing else would wake its main
/// ticket: `step` is what the resumed `plan` does next. None when a result does, when a task starts or works, or when
/// everything is finished and the plan just ends. A plan stuck on the main ticket's own run always needs the wake: that
/// run may have ended before it dealt with what it was told.
pub fn resumed_line(plan: &Map<String, Value>, reason: &str, main: bool, kids: &[Arc<Tk>], step: &PlanStep) -> Option<String> {
    let told = plan.get("inbox").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) || !step.events.is_empty();
    // A finished group gets its last wake anyway.
    if told || (step.all_complete && !main) {
        return None;
    }
    let own = own_run_ended(reason);
    if own.is_none() && (step.all_complete || step.active > 0 || !step.start.is_empty()) {
        return None;
    }
    let open: Vec<String> = kids
        .iter()
        .filter(|t| !is_complete(t))
        .map(|t| {
            let how = if let Some((_, why)) = step.user_wait.iter().find(|(id, _)| *id == t.id) {
                why.clone()
            } else if waits_to_start(t) {
                "waits to be started".into()
            } else {
                match t.s("outcome").filter(|o| !o.is_empty()) {
                    Some(o) => format!("{}, {o}", t.status),
                    None => t.status.clone(),
                }
            };
            format!("{} \"{}\" ({how})", t.id, t.title)
        })
        .collect();
    let rest = if open.is_empty() {
        "Every task is finished.".to_string()
    } else {
        let more = if open.len() > OPEN_SHOWN { format!(" and {} more (get_family lists them)", open.len() - OPEN_SHOWN) } else { String::new() };
        format!("Not finished: {}{more}", open.iter().take(OPEN_SHOWN).cloned().collect::<Vec<_>>().join(", "))
    };
    Some(match own {
        Some(how) => format!("The plan was resumed after your last run {how}, and there is no new result: go on from there (get_family lists the results you had). {rest}"),
        None => format!("The plan was resumed, but nothing can start by itself and there is no new result. {rest}"),
    })
}

/// `kid_waits` for `stuck_cleared`: a task not at work whose last run ended asking, blocked or failed, or that waits
/// on the user for another reason (`user_wait`).
pub fn kid_waits_on_user(t: &Tk, running: bool, user_wait: Option<String>) -> bool {
    if running || t.status == "ready" || t.status == "in_progress" || plan_active(t) {
        return false;
    }
    ["needs_input", "blocked", "failed"].iter().any(|o| t.outcome_is(o)) || user_wait.is_some()
}

/// `progressStep`: (progressSig, noProgress, stuck) for a wake about to happen, sig being the family's signature.
pub fn progress_step(plan: &Map<String, Value>, sig: &str) -> (String, f64, bool) {
    let same = plan.get("progressSig").and_then(Value::as_str) == Some(sig);
    let no_progress = if same { plan.get("noProgress").and_then(Value::as_f64).unwrap_or(0.0) + 1.0 } else { 0.0 };
    (sig.to_string(), no_progress, no_progress >= NO_PROGRESS_WAKES)
}

/// `familySig`: who is in the family, each one's column, outcome, verdict and pull request states.
pub fn family_sig<'a>(rows: impl IntoIterator<Item = &'a Tk>) -> String {
    let mut parts: Vec<String> = rows
        .into_iter()
        .map(|t| {
            let prs: Vec<String> = ticket_prs(&Value::Object(t.json.clone())).iter().map(|p| or_empty(p.get("state"))).collect();
            format!("{}:{}:{}:{}:{}", t.id, t.status, or_empty(t.get("outcome")), or_empty(t.get("verdict")), prs.join(","))
        })
        .collect();
    // JS's default sort: by UTF-16 code units.
    parts.sort_by(|a, b| crate::runs::js::cmp16(a, b));
    parts.join("|")
}

/// `wakeTable`: the family table of a wake, collapsed to what works, failed or waits, one row per group.
pub fn wake_table(kids: &[Arc<Tk>], all: &BoardList, running: &dyn Fn(&str) -> bool) -> String {
    let mut lines = Vec::new();
    let mut finished = 0;
    for t in kids {
        let own: Vec<&Arc<Tk>> =
            all.tickets.iter().filter(|c| c.parent_id.as_deref() == Some(t.id.as_str()) || c.part_of.as_deref() == Some(t.id.as_str())).collect();
        if !own.is_empty() || matches!(t.kind.as_deref(), Some("group" | "round")) {
            let states: Vec<(Option<&str>, &str)> = own.iter().map(|c| (c.kind.as_deref(), family_state(c, running(&c.id), false))).collect();
            let mut parts = vec![group_summary(&states)];
            let count = |s: &str| states.iter().filter(|(_, x)| *x == s).count();
            let (working, failed, in_review) = (count("working"), count("failed"), count("in_review"));
            if working > 0 {
                parts.push(format!("{working} working"));
            }
            if in_review > 0 {
                parts.push(format!("{in_review} in review"));
            }
            if failed > 0 {
                parts.push(format!("{failed} failed"));
            }
            let busy = running(&t.id) || t.status == "ready" || t.status == "in_progress";
            lines.push(format!("- {} {}: {}{}", t.id, t.title, parts.join(", "), if busy { " (group working)" } else { "" }));
            continue;
        }
        let state = family_state(t, running(&t.id), false);
        if matches!(state, "done" | "passed" | "problem") {
            finished += 1;
            continue;
        }
        let why = if t.outcome_is("needs_input") {
            "asking a question".to_string()
        } else if state == "waiting" {
            match t.get("dependsOn").and_then(Value::as_array).filter(|d| !d.is_empty()) {
                Some(d) => format!("waiting for {}", d.iter().map(|x| tpl(Some(x))).collect::<Vec<_>>().join(", ")),
                None => "waiting to start".into(),
            }
        } else {
            state.replacen('_', " ", 1)
        };
        let kind = t.kind.as_deref().map(|k| format!(" ({k})")).unwrap_or_default();
        lines.push(format!("- {} \"{}\"{kind}: {why}", t.id, t.title));
    }
    if finished > 0 {
        lines.push(format!("- {finished} other tool ticket{} finished (get_family lists them)", if finished == 1 { "" } else { "s" }));
    }
    if lines.is_empty() { "- (no tool tickets yet)".into() } else { lines.join("\n") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::family::tests::tk;
    use serde_json::json;

    fn kid(id: &str, extra: Value) -> Arc<Tk> {
        let mut m = json!({ "id": id, "title": id, "status": "backlog", "createdAt": "2026-01-01", "parentId": "m", "tool": true });
        if let (Value::Object(m), Value::Object(e)) = (&mut m, extra) {
            m.extend(e);
        }
        tk(m)
    }

    #[test]
    fn steps_start_in_dependency_order() {
        let kids = vec![kid("a", json!({ "planKey": "a" })), kid("b", json!({ "dependsOn": ["a"] }))];
        let plan = Map::new();
        let s = plan_step(&plan, &kids, &|_| false, &|_| None, &|_| String::new(), &|_| None);
        assert_eq!(s.start, vec!["a".to_string()]);
        assert!(s.dead_end.is_none());
        let kids = vec![kid("a", json!({ "status": "done", "outcome": "done", "runCount": 1 })), kid("b", json!({ "dependsOn": ["a"] }))];
        let s = plan_step(&plan, &kids, &|_| false, &|_| None, &|_| "ok".into(), &|_| None);
        assert_eq!(s.start, vec!["b".to_string()]);
        assert_eq!(s.events.len(), 1);
        assert_eq!(s.events[0].sig, "1:done:");
        assert_eq!(s.events[0].line, "finished: a \"a\"; outcome done; summary: ok; report: no report");
        assert_eq!(plan_problem(&[]).as_deref(), Some("this ticket has no tool tickets to run"));
        assert_eq!(plan_problem(&[kid("x", json!({ "dependsOn": ["zz"] }))]).as_deref(), Some("\"x\" depends on unknown ticket \"zz\""));
    }

    #[test]
    fn stuck_cleared_by_reason() {
        let main = |o: &str| tk(json!({ "id": "m", "title": "m", "status": "review", "main": true, "outcome": o }));
        let kids = vec![kid("a", json!({ "status": "in_progress" }))];
        let plan = |reason: &str, sig: &str| {
            let mut p = Map::new();
            p.insert("reason".into(), reason.into());
            p.insert("progressSig".into(), sig.into());
            p
        };
        let no = |_: &Tk| false;
        let step = |p: &Map<String, Value>| plan_step(p, &kids, &|_| false, &|_| None, &|_| String::new(), &|_| None);
        let check = |p: Map<String, Value>, o: &str, asks: bool| stuck_cleared(&p, &main(o), asks, &kids, &no, &step(&p), "sig");
        assert_eq!(check(plan("the run that plans the steps failed", ""), "failed", false), None);
        assert_eq!(check(plan("the run that plans the steps failed", ""), "done", false), Some("Plan running again: a later run of this ticket ended well."));
        assert_eq!(check(plan(crate::index::attention::STUCK_ON_QUESTIONS, ""), "done", true), None);
        assert_eq!(check(plan("3 wakes in a row without any tool ticket changing; waiting events: x", "sig"), "done", false), None);
        assert_eq!(check(plan("3 wakes in a row without any tool ticket changing; waiting events: x", "old"), "done", false), Some("Plan running again: a tool ticket changed."));
        assert_eq!(check(plan("something else", ""), "done", false), None);
        let waits = |_: &Tk| true;
        let p = plan("waiting for you: \"a\" (has questions for you)", "");
        assert_eq!(stuck_cleared(&p, &main("done"), false, &kids, &waits, &step(&p), "sig"), None);
        assert!(kid_waits_on_user(&kid("b", json!({ "status": "review", "outcome": "failed" })), false, None));
        assert!(!kid_waits_on_user(&kid("b", json!({ "status": "ready", "outcome": "failed" })), false, None));
    }

    #[test]
    fn dead_end_and_sig() {
        let kids = vec![kid("a", json!({ "status": "review", "outcome": "failed", "runCount": 1 }))];
        let mut plan = Map::new();
        plan.insert("seen".into(), json!({ "a": "1:failed:" }));
        let s = plan_step(&plan, &kids, &|_| false, &|_| None, &|_| String::new(), &|_| None);
        assert_eq!(s.dead_end.as_deref(), Some("nothing can run; not done yet: \"a\" (review, failed)"));
        assert_eq!(family_sig(kids.iter().map(|k| &**k)), "a:review:failed::");
        let (_, n, stuck) = progress_step(&Map::new(), "x");
        assert_eq!((n, stuck), (0.0, false));
    }

    #[test]
    fn a_fix_after_a_review_follows_it() {
        let review = kid("t_r", json!({ "kind": "review", "planKey": "review", "status": "done" }));
        let board = |fix: Arc<Tk>, extra: Vec<Arc<Tk>>| {
            let mut tickets: Vec<Value> = vec![Value::Object(review.json.clone()), Value::Object(fix.json.clone())];
            tickets.extend(extra.iter().map(|t| Value::Object(t.json.clone())));
            crate::index::family::tests::board(tickets)
        };
        // dependsOn names the review (by key or id).
        let fix = kid("t_f", json!({ "kind": "fix", "dependsOn": ["review"] }));
        assert!(follows_review(&fix, &board(fix.clone(), vec![])));
        // Made after the review finished: no dependsOn, the description points at the review's report.
        let fix = kid("t_f", json!({ "kind": "fix", "body": "Fix the findings in tickets/t_r/outputs/report.md" }));
        assert!(follows_review(&fix, &board(fix.clone(), vec![])));
        // Legacy flags do not change dependencies.
        let fix = kid("t_f", json!({ "kind": "fix", "dependsOn": ["review"], "important": true }));
        assert!(follows_review(&fix, &board(fix.clone(), vec![])));
        // A fix that follows a build, not a review.
        let build = kid("t_b", json!({ "kind": "build", "planKey": "build" }));
        let fix = kid("t_f", json!({ "kind": "fix", "dependsOn": ["build"], "body": "Fix t_b" }));
        assert!(!follows_review(&fix, &board(fix.clone(), vec![build])));
        // A build task that depends on the review isn't a fix.
        let next = kid("t_f", json!({ "kind": "build", "dependsOn": ["review"] }));
        assert!(!follows_review(&next, &board(next.clone(), vec![])));
        // A review in another family doesn't count.
        let other = kid("t_f", json!({ "kind": "fix", "parentId": "other", "body": "see t_r" }));
        assert!(!follows_review(&other, &board(other.clone(), vec![])));
    }
}

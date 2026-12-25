//! What follow-ups wait for, on the board (the pure part is `followup_wait.rs`): what `follow_up` with `waitsFor` saves
//! or answers at once, what has happened (asked by the 30-second follow-up watcher, for tickets that wait only) and the
//! looks at pull requests. No AI looks at anything here.

use std::collections::BTreeMap;
use std::sync::Arc;

use futures_util::StreamExt;
use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, corrupt, obj};
use super::followup::{format_at, iso_ms, log_follow_up};
use super::followup_wait::{Ask, Event, named, pr_already, pr_failed, pr_now, pr_step, pr_wait, words};
use crate::git::pr_look::Look;
use crate::index::ticket::Tk;
use crate::runs::js;
use crate::tickets::writer::block;

/// Pull requests looked at side by side.
const LOOKS_AT_ONCE: usize = 4;
/// Tickets followed from one wait to the next when looking for a circle.
const CHAIN_MAX: usize = 100;
/// A look answered this recently was made since the board started or the computer woke.
const LOOK_FRESH_MS: f64 = 5.0 * 60_000.0;

/// `follow_up`'s answer when what it waits for has happened already: nothing is set.
pub enum Asked {
    Already(Event),
    /// The wait to save, and what the AI should know about how things stand now.
    Wait(Value, String),
}

/// A ticket's pull request wait, as one round of looks found it.
struct Waiter {
    slug: String,
    id: String,
    set_at: String,
}

fn bad(msg: impl Into<String>) -> RunError {
    RunError { status: 400, message: msg.into() }
}

/// The follow-up's wait, when it has one.
pub(super) fn wait_of(f: &Value) -> Option<&Value> {
    f.get("wait").filter(|w| w.is_object())
}

fn kind(w: &Value) -> &str {
    w.get("kind").and_then(Value::as_str).unwrap_or("")
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn pending(t: &Tk) -> Option<&Value> {
    t.get("followUp").filter(|f| js::truthy(Some(f)) && !js::truthy(f.get("missedAt")))
}

/// What an earlier look found on a pull request that is to be told now.
fn happened(w: &Value) -> Option<Event> {
    w.get("happened").filter(|h| !s(h, "what").is_empty()).map(|h| Event { what: s(h, "what").into(), at: s(h, "at").into() })
}

/// When a run of this ticket last ended failed or blocked ("": none since the board keeps it). A chat reply that puts
/// the old outcome back doesn't change it.
fn bad_end(t: &Tk) -> &str {
    t.s("badEndAt").unwrap_or("")
}

/// A patch that ends a run failed or blocked says when (`badEndAt`), unless it only puts an old outcome back.
pub(super) fn mark_bad_end(p: &mut Map<String, Value>, now: f64) {
    if matches!(p.get("outcome").and_then(Value::as_str), Some("failed" | "blocked")) && !p.contains_key("badEndAt") {
        p.insert("badEndAt".into(), json!(ckanban_core::time::iso(now)));
    }
}

/// Its last run failed or ended blocked: the words after its name.
fn ended_badly(t: &Tk) -> Option<&'static str> {
    match t.s("outcome") {
        Some("failed") => Some("failed"),
        Some("blocked") => Some("ended blocked"),
        _ => None,
    }
}

impl RunLoop {
    /// What `ask` means for ticket `id` now. A pull request is looked at here, so call it without the board's locks.
    pub(super) fn ask_wait(&self, slug: &str, id: &str, ask: &Ask) -> Result<Asked, RunError> {
        let now = ckanban_core::time::iso(self.now());
        match ask {
            Ask::Restart => {
                let since = format_at(&ckanban_core::time::iso(self.started_ms));
                let note = if self.restart_wanted() {
                    "A restart is asked for and comes once nothing runs.".to_string()
                } else {
                    format!("Nobody has asked for a restart yet, and the board last started {since}. If that was the restart you need, it is done: carry on and call cancel_follow_up.")
                };
                Ok(Asked::Wait(json!({ "kind": "restart" }), note))
            }
            Ask::Ticket { board, id: other } => self.ask_ticket_wait(slug, id, board.as_deref().unwrap_or(slug), other),
            Ask::Pr { url, number, events } => {
                self.offers_pr(slug)?;
                Ok(match block(self.opts.gh.look(url)) {
                    Ok(l) => match pr_already(&l, *number, events, &now) {
                        Some(e) => Asked::Already(e),
                        None => Asked::Wait(pr_wait(url, *number, events, Some(&l), &now), pr_now(&l, format_at)),
                    },
                    Err(why) => {
                        let mut w = pr_wait(url, *number, events, None, &now);
                        w["blind"] = json!(why);
                        w["told"] = json!(true);
                        Asked::Wait(w, format!("The board can't look at pull request {number} now ({why}). It keeps trying, but plan for the set time."))
                    }
                })
            }
        }
    }

    /// Pull requests are there only for a board whose folder has version history, on a computer with GitHub's `gh`.
    fn offers_pr(&self, slug: &str) -> Result<(), RunError> {
        let kept = self.board_path(slug).is_some_and(|p| block(crate::git::repo::repo_kind(std::path::Path::new(&p), false)) != crate::git::repo::RepoKind::Plain);
        let gh = crate::provider::claude::install::which("gh", &std::env::var("PATH").unwrap_or_default()).is_some();
        if kept && gh {
            return Ok(());
        }
        Err(bad("this board can't wait for a pull request (its folder has no version history, or GitHub's gh isn't on this computer): leave waitsFor out and come back at a time"))
    }

    fn ask_ticket_wait(&self, slug: &str, id: &str, board: &str, other: &str) -> Result<Asked, RunError> {
        if board == slug && other == id {
            return Err(bad("a ticket can't wait for itself"));
        }
        let t = self
            .boards()
            .iter()
            .any(|b| b == board)
            .then(|| self.get(board, other))
            .flatten()
            .ok_or_else(|| bad(format!("there is no ticket {other} on board {board} to wait for (another board's ticket needs board)")))?;
        let title = t.s("title").unwrap_or(other).to_string();
        if t.status == "done" {
            return Ok(Asked::Already(self.done_event(&t, &title)));
        }
        if self.waits_back((board, other), (slug, id)) {
            return Err(bad(format!("{} already waits for this ticket (itself or through others), so the two would wait for each other. Come back at a time instead, or let that one go first", named(&title))));
        }
        // Also while a run of it goes: a reply in its chat may put back how the run before ended.
        let w = json!({ "kind": "ticket", "board": board, "id": other, "title": title, "seen": bad_end(&t) });
        let mut note = String::new();
        if let Some(how) = ended_badly(&t) {
            note = format!("{} {how} already and isn't Done. You are woken when it is Done, or when a new run of it fails or ends blocked.", named(&title));
        }
        Ok(Asked::Wait(w, note))
    }

    /// Whether `from` waits for `to`, itself or through other tickets: by a follow-up, or because it starts only after
    /// it (`dependsOn`).
    fn waits_back(&self, from: (&str, &str), to: (&str, &str)) -> bool {
        let mut seen: Vec<(String, String)> = Vec::new();
        let mut next = vec![(from.0.to_string(), from.1.to_string())];
        while let Some(at) = next.pop() {
            if (at.0.as_str(), at.1.as_str()) == to {
                return true;
            }
            if seen.contains(&at) || seen.len() >= CHAIN_MAX {
                continue;
            }
            if let Some(t) = self.get(&at.0, &at.1).filter(|t| t.status != "done" || seen.is_empty()) {
                if let Some(w) = pending(&t).and_then(wait_of).filter(|w| kind(w) == "ticket") {
                    next.push((s(w, "board").into(), s(w, "id").into()));
                }
                let deps = t.get("dependsOn").and_then(Value::as_array);
                next.extend(deps.into_iter().flatten().filter_map(Value::as_str).map(|d| (at.0.clone(), d.to_string())));
            }
            seen.push(at);
        }
        false
    }

    fn done_event(&self, t: &Tk, title: &str) -> Event {
        let at = t.s("statusAt").map(str::to_string).unwrap_or_else(|| ckanban_core::time::iso(self.now()));
        Event { what: format!("{} is done", named(title)), at }
    }

    /// What this follow-up waits for has happened. From the board's own memory and the one ticket named: cheap enough
    /// for every look of the watcher.
    pub(super) fn wait_event(&self, f: &Value) -> Option<Event> {
        let w = wait_of(f)?;
        match kind(w) {
            "restart" => (self.started_ms > iso_ms(s(f, "setAt"))).then(|| Event { what: "The board restarted".into(), at: ckanban_core::time::iso(self.started_ms) }),
            "ticket" => self.ticket_event(w),
            "pr" => happened(w),
            _ => None,
        }
    }

    fn ticket_event(&self, w: &Value) -> Option<Event> {
        let (board, id) = (s(w, "board"), s(w, "id"));
        let now = || ckanban_core::time::iso(self.now());
        let Some(t) = self.get(board, id) else {
            // A file that can't be read right now isn't a deleted ticket.
            let gone = !board.is_empty() && !id.is_empty() && matches!(self.tickets.ticket_dir(board, id).try_exists(), Ok(false));
            return gone.then(|| Event { what: format!("{} was deleted", named(s(w, "title"))), at: now() });
        };
        if corrupt(&t) {
            return None;
        }
        let title = t.s("title").unwrap_or(id);
        if t.status == "done" {
            return Some(self.done_event(&t, title));
        }
        let how = ended_badly(&t)?;
        if self.is_running(board, id) || t.status == "in_progress" || s(w, "seen") == bad_end(&t) {
            return None;
        }
        Some(Event { what: format!("{} {how}", named(title)), at: t.s("runEndedAt").map(str::to_string).unwrap_or_else(now) })
    }

    /// A run that carries on after the restart its follow-up waits for hears it here, instead of being woken for the
    /// same restart once more when it ends. The words for its prompt, and which follow-up they are of (`setAt`) for
    /// `restart_told` once the AI has them: a run that never starts leaves the follow-up as it was.
    pub(super) fn restart_reached_run(&self, t: &Tk) -> Option<(String, String)> {
        let f = pending(t).filter(|f| wait_of(f).is_some_and(|w| kind(w) == "restart"))?;
        let e = self.wait_event(f)?;
        let words = format!("{} ({}), which your follow-up waited for, so that follow-up is over. Your note for it: \"{}\"", e.what, format_at(&e.at), js::trim(s(f, "note")));
        Some((words, s(f, "setAt").to_string()))
    }

    /// The run started with the words of `restart_reached_run`: that follow-up is over.
    pub(super) fn restart_told(&self, slug: &str, id: &str, set_at: &str) {
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        let Some(f) = pending(&t).filter(|f| s(f, "setAt") == set_at) else { return };
        let Some(e) = self.wait_event(f) else { return };
        let log = log_follow_up(&Self::log_of(&t), self.woke_entry(f, Some(&e)));
        self.patch_quiet(slug, id, obj(json!({ "followUp": null, "followUpLog": log })));
    }

    /// The board was off or asleep past this pull request wait's time and no look has answered since, or the last one
    /// noticed something the next one tells: not missed yet.
    pub(super) fn look_first(&self, slug: &str, id: &str, f: &Value) -> bool {
        let Some(w) = wait_of(f).filter(|w| kind(w) == "pr") else { return false };
        let fresh = self.pr_looks.lock().get(&Self::key(slug, id)).is_some_and(|at| self.now() - at < LOOK_FRESH_MS);
        !fresh || (w.get("noticed").is_some() && w.get("blind").is_none())
    }

    /// The log's line of a wake: what it waited for (`waited`) and what woke it (`event`; none: its time came).
    pub(super) fn woke_entry(&self, f: &Value, e: Option<&Event>) -> Value {
        let mut m: Map<String, Value> = obj(json!({ "at": ckanban_core::time::iso(self.now()), "kind": "woke", "dueAt": s(f, "dueAt"), "note": f.get("note").cloned().unwrap_or(Value::Null) }));
        // For the same follow-up once more, when a usage limit cuts off the run it starts (`follow_up_again`).
        for k in ["setAt", "cancelOnReply", "event"] {
            if let Some(v) = f.get(k) {
                m.insert(k.into(), v.clone());
            }
        }
        if let Some(w) = wait_of(f) {
            m.insert("waited".into(), json!(kind(w)));
        }
        if let Some(e) = e {
            m.insert("event".into(), json!(e.what));
        }
        Value::Object(m)
    }

    /// The wake prompt's lines on the wait.
    pub(super) fn waited(&self, f: &Value, e: Option<&Event>) -> crate::prompts::types::Waited {
        crate::prompts::types::Waited {
            words: wait_of(f).and_then(words),
            event: e.map(|e| format!("{} ({})", e.what, format_at(&e.at))).or_else(|| f.get("event").and_then(Value::as_str).map(str::to_string)),
            blind: wait_of(f).map(|w| s(w, "blind").to_string()).filter(|b| !b.is_empty()),
        }
    }

    /// The pull requests follow-ups wait for, each once, with the tickets that wait for it. A ticket that works now is
    /// left out: it hears of the pull request at the first look after its run.
    fn pr_waits(&self) -> BTreeMap<String, Vec<Waiter>> {
        let mut out: BTreeMap<String, Vec<Waiter>> = BTreeMap::new();
        for slug in self.boards() {
            for t in &self.tickets.list(&slug).tickets {
                let Some(f) = pending(t) else { continue };
                let Some(w) = wait_of(f).filter(|w| kind(w) == "pr" && happened(w).is_none()) else { continue };
                if self.is_running(&slug, &t.id) || t.status == "in_progress" {
                    continue;
                }
                out.entry(s(w, "url").to_string()).or_default().push(Waiter { slug: slug.clone(), id: t.id.clone(), set_at: s(f, "setAt").into() });
            }
        }
        out
    }

    /// One round of looks at the pull requests follow-ups wait for.
    pub async fn pr_look_round(self: Arc<Self>) {
        let me = self.clone();
        let waits = tokio::task::spawn_blocking(move || {
            let now = me.now();
            me.pr_looks.lock().retain(|_, at| now - *at < LOOK_FRESH_MS);
            me.pr_waits()
        })
        .await
        .unwrap_or_default();
        futures_util::stream::iter(waits)
            .for_each_concurrent(LOOKS_AT_ONCE, |(url, who)| {
                let me = self.clone();
                async move {
                    let look = me.opts.gh.look(&url).await;
                    let _ = tokio::task::spawn_blocking(move || {
                        for w in &who {
                            me.pr_looked(w, &url, &look);
                        }
                    })
                    .await;
                }
            })
            .await;
    }

    /// Saves what a look says on a ticket that still waits as it did when the round began. Nothing new: no write.
    fn pr_looked(&self, who: &Waiter, url: &str, look: &Result<Look, String>) {
        let (slug, id) = (who.slug.as_str(), who.id.as_str());
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        let Some(f) = pending(&t).filter(|f| s(f, "setAt") == who.set_at) else { return };
        let Some(w) = wait_of(f).filter(|w| kind(w) == "pr" && s(w, "url") == url) else { return };
        if self.is_running(slug, id) || t.status == "in_progress" {
            return;
        }
        let next = match look {
            Ok(l) => pr_step(w, l, sent_by_board(&t, url, l), &ckanban_core::time::iso(self.now())),
            Err(why) => {
                let (next, tell) = pr_failed(w, why);
                if tell {
                    self.cant_look(slug, id, w, why, s(f, "dueAt"));
                }
                next
            }
        };
        self.pr_looks.lock().insert(Self::key(slug, id), self.now());
        if next == *w {
            return;
        }
        let mut f = f.clone();
        f["wait"] = next;
        self.patch_quiet(slug, id, obj(json!({ "followUp": f })));
    }

    pub(super) fn cant_look(&self, slug: &str, id: &str, w: &Value, why: &str, due: &str) {
        self.note(slug, id, &format!("The board can't look at {}: {why}. This ticket comes back at the set time, {}.", words(w).unwrap_or_default(), format_at(due)));
    }
}

/// The failed checks of this pull request go to the ticket's AI by themselves (`git::pr`), now or at its next look.
fn sent_by_board(t: &Tk, url: &str, l: &Look) -> bool {
    let own = t.s("prUrl").filter(|p| crate::git::pr_look::pr_link(p).is_some_and(|(u, _)| u == url));
    let Some(own) = own.filter(|_| t.status == "review") else { return false };
    let mut pr = l.pr.clone();
    pr["url"] = json!(own);
    let json = Value::Object(t.json.clone());
    let sent = t.get("prAutoFix").is_some_and(|a| s(a, "url") == own && !l.head().is_empty() && s(a, "sentHead") == l.head());
    sent || crate::git::pr::auto_fix_due(&json, &pr)
}

#[cfg(test)]
mod tests {
    use super::super::test_board::{Board, board, open, ticket};
    use super::*;

    const SET: &str = "2026-12-01T10:00:00.000Z";
    const LONG: &str = "2099-01-01T10:00:00.000Z";

    fn waiting(b: &Board, wait: Value, due: &str) -> String {
        ticket(b, "Waiter", json!({ "status": "review", "followUp": { "dueAt": due, "note": "go on", "cancelOnReply": true, "setAt": SET, "wait": wait } }))
    }
    fn event(b: &Board, id: &str) -> Option<String> {
        let t = b.runs.get("b", id).unwrap();
        b.runs.wait_event(t.get("followUp").unwrap()).map(|e| e.what)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_follow_up_saved_before_waits_only_has_its_time() {
        let b = board();
        let old = ticket(&b, "Old", json!({ "status": "review", "followUp": { "dueAt": LONG, "note": "n", "cancelOnReply": true, "setAt": SET } }));
        let due = ticket(&b, "Due", json!({ "status": "review", "followUp": { "dueAt": SET, "note": "n", "cancelOnReply": true, "setAt": SET } }));
        let odd = waiting(&b, json!({ "kind": "from a newer board" }), LONG);
        assert_eq!((event(&b, &old), event(&b, &odd)), (None, None));
        assert_eq!(b.runs.due_follow_ups("b"), [due.clone()]);
        // Long past its time: missed, as before.
        let t = b.runs.wake_follow_up("b", &due, false).unwrap();
        assert!(js::truthy(t.get("followUp").and_then(|f| f.get("missedAt"))));
        assert!(b.runs.due_follow_ups("b").is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_restart_counts_from_when_the_wait_was_set() {
        let b = board();
        let before = waiting(&b, json!({ "kind": "restart" }), LONG);
        // Its time passed long ago while the board was off: the restart still wakes it, it isn't "missed".
        let late = waiting(&b, json!({ "kind": "restart" }), SET);
        let after = waiting(&b, json!({ "kind": "restart" }), LONG);
        let f = json!({ "dueAt": LONG, "note": "n", "setAt": ckanban_core::time::iso(b.runs.started_ms), "wait": { "kind": "restart" } });
        b.runs.patch("b", &after, obj(json!({ "followUp": f }))).unwrap();
        let mut due = b.runs.due_follow_ups("b");
        due.sort();
        let mut want = vec![before, late.clone()];
        want.sort();
        assert_eq!(due, want);
        let _ = b.runs.wake_follow_up("b", &late, false);
        assert!(!js::truthy(b.runs.get("b", &late).unwrap().get("followUp").and_then(|f| f.get("missedAt"))));
        // The same board opened again (a restart) reaches the last one too.
        let profile = json!({ "name": "B", "slug": "b", "workspace": "folder", "createdAt": SET });
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let (_core, runs) = open(&b.runs.root, profile);
        assert!(runs.due_follow_ups("b").contains(&after));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_run_that_carries_on_after_the_restart_hears_it_once() {
        let b = board();
        let id = waiting(&b, json!({ "kind": "restart" }), LONG);
        let reached = |id: &str| b.runs.restart_reached_run(&b.runs.get("b", id).unwrap());
        let (told, set_at) = reached(&id).unwrap();
        assert!(b.runs.get("b", &id).unwrap().is("followUp"), "the run hasn't started");
        // One set since then stays.
        b.runs.restart_told("b", &id, "2026-12-01T09:00:00.000Z");
        assert!(b.runs.get("b", &id).unwrap().is("followUp"));
        b.runs.restart_told("b", &id, &set_at);
        assert!(told.starts_with("The board restarted (") && told.contains("\"go on\""), "{told}");
        let t = b.runs.get("b", &id).unwrap();
        assert!(!t.is("followUp"));
        assert_eq!(t.get("followUpLog").unwrap()[0]["event"], "The board restarted");
        assert_eq!(reached(&id), None);
        // A wait for something else stays.
        let other = waiting(&b, json!({ "kind": "ticket", "board": "b", "id": id, "title": "Waiter" }), LONG);
        assert_eq!(reached(&other), None);
        assert!(b.runs.get("b", &other).unwrap().is("followUp"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_ticket_done_failed_again_or_gone() {
        let b = board();
        let other = ticket(&b, "Other", json!({ "status": "review", "outcome": "blocked", "runEndedAt": SET, "runCount": 1 }));
        let set = |id: &str| b.runs.set_follow_up("b", id, Some("4h"), None, Some("n"), None, Some(&json!({ "ticket": other })));
        let id = ticket(&b, "Waiter", json!({ "status": "review" }));
        // Blocked already: said, and only a new end counts.
        let Ok(super::super::followups::FollowSet::Set(_, stands)) = set(&id) else { panic!() };
        assert!(stands.contains("ended blocked already"), "{stands}");
        assert_eq!(event(&b, &id), None);
        let patch = |v: Value| b.runs.patch("b", &other, obj(v)).unwrap();
        patch(json!({ "status": "in_progress", "outcome": null, "runCount": 2 }));
        assert_eq!(event(&b, &id), None);
        patch(json!({ "status": "review", "outcome": "failed", "runEndedAt": "2026-12-01T12:00:00.000Z" }));
        assert_eq!(event(&b, &id).as_deref(), Some("“Other” failed"));
        patch(json!({ "outcome": "done" }));
        assert_eq!(event(&b, &id), None, "in Review it isn't finished");
        patch(json!({ "status": "done" }));
        assert_eq!(event(&b, &id).as_deref(), Some("“Other” is done"));
        assert!(matches!(set(&id), Ok(super::super::followups::FollowSet::Already(_))));
        std::fs::remove_dir_all(b.runs.tickets.ticket_dir("b", &other)).unwrap();
        assert_eq!(event(&b, &id).as_deref(), Some("“Other” was deleted"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_pull_request_is_looked_at_before_a_late_wait_is_missed() {
        let b = board();
        let url = "https://github.com/o/r/pull/7";
        let wait = |more: Value| {
            let mut w = json!({ "kind": "pr", "url": url, "number": 7, "events": ["review", "merge"], "base": { "reviewsTo": SET, "checksDone": null } });
            w.as_object_mut().unwrap().extend(obj(more));
            w
        };
        let missed = |id: &str| js::truthy(b.runs.get("b", id).unwrap().get("followUp").and_then(|f| f.get("missedAt")));
        let who = |id: &str| Waiter { slug: "b".into(), id: id.into(), set_at: SET.into() };
        let look = |v: Value| Ok(crate::git::pr_look::parse_look(url, &v, SET));
        // The board comes back long after its time: nothing is said before a look has answered.
        let id = waiting(&b, wait(json!({})), SET);
        b.runs.wake_follow_up("b", &id, false).unwrap();
        assert!(!missed(&id));
        // A review is there: the look after this one tells it.
        let reviewed = json!({ "state": "OPEN", "headRefOid": "c1", "reviews": [{ "author": { "login": "ann" }, "state": "APPROVED", "submittedAt": "2026-12-01T12:00:00Z" }] });
        b.runs.pr_looked(&who(&id), url, &look(reviewed.clone()));
        b.runs.wake_follow_up("b", &id, false).unwrap();
        assert!(!missed(&id));
        b.runs.pr_looked(&who(&id), url, &look(reviewed));
        assert_eq!(event(&b, &id).as_deref(), Some("Pull request 7 was approved by ann"));
        // Nothing new, or it can't be looked at: missed, as any other.
        let quiet = waiting(&b, wait(json!({})), SET);
        b.runs.pr_looked(&who(&quiet), url, &look(json!({ "state": "OPEN", "headRefOid": "c1" })));
        b.runs.wake_follow_up("b", &quiet, false).unwrap();
        assert!(missed(&quiet));
        let blind = waiting(&b, wait(json!({ "blind": "no access", "told": true, "noticed": SET })), SET);
        b.runs.pr_looked(&who(&blind), url, &Err("no access".into()));
        b.runs.wake_follow_up("b", &blind, false).unwrap();
        assert!(missed(&blind));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_odd_saved_event_wakes_nobody() {
        let b = board();
        for odd in [Value::Null, json!({}), json!("merged"), json!({ "what": "" })] {
            let id = waiting(&b, json!({ "kind": "pr", "url": "https://github.com/o/r/pull/7", "number": 7, "happened": odd }), LONG);
            assert_eq!(event(&b, &id), None);
        }
        assert_eq!(b.runs.pr_waits().values().map(Vec::len).sum::<usize>(), 4, "still looked at");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_circle_of_waits_is_refused() {
        let b = board();
        let [a, c, d] = ["A", "C", "D"].map(|t| ticket(&b, t, json!({ "status": "review" })));
        let set = |id: &str, on: &str| b.runs.set_follow_up("b", id, Some("4h"), None, Some("n"), None, Some(&json!({ "ticket": on })));
        assert!(set(&a, &c).is_ok() && set(&c, &d).is_ok());
        assert!(set(&d, &a).err().unwrap().message.contains("wait for each other"));
        // One that starts only after this one waits for it too.
        let next = ticket(&b, "Next", json!({ "status": "ready", "dependsOn": [d] }));
        assert!(set(&d, &next).err().unwrap().message.contains("wait for each other"));
        assert!(set(&d, &d).is_err());
    }

    #[test]
    fn failed_checks_the_board_sends_are_known_as_such() {
        let url = "https://github.com/o/r/pull/7";
        let l = crate::git::pr_look::parse_look(url, &json!({ "state": "OPEN", "headRefOid": "c1", "statusCheckRollup": [{ "name": "t", "status": "COMPLETED", "conclusion": "FAILURE" }] }), SET);
        let sent = |v: Value| {
            sent_by_board(&Tk::from_json(v.as_object().unwrap().clone(), false), url, &l)
        };
        assert!(sent(json!({ "status": "review", "prUrl": url })));
        assert!(sent(json!({ "status": "review", "prUrl": url, "prAutoFix": { "url": url, "tries": 2, "sentHead": "c1" } })));
        assert!(!sent(json!({ "status": "review", "prUrl": url, "prAutoFix": { "url": url, "tries": 2, "sentHead": "c0" } })), "no tries left: it is told here");
        assert!(!sent(json!({ "status": "done", "prUrl": url })));
        assert!(!sent(json!({ "status": "review", "prUrl": "https://github.com/o/r/pull/8" })));
    }
}

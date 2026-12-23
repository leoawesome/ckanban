//! A learning call that fails loses nothing: the messages stay unread and the ticket waits on the pile's `retry` list
//! for the hourly job. Until Dec 2026 they were marked as read before the call.

use super::tests::{lesson, World, SLUG};
use super::*;

const SAID: &str = "always use inches, never decimal feet";
const RULE: &str = "Give sizes in inches.";

fn world() -> World {
    World::new("", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }))
}

/// A standing rule, so one reading saves it.
fn standing() -> Value {
    let mut a = lesson(RULE, "", SAID);
    a["lessons"][0]["standing"] = "always".into();
    a
}

/// The user's correction on `id`, and a learning call that ends with `answer` (`!` first: it fails).
async fn read(w: &World, id: &str, answer: &str) {
    w.correct(id, "2026-11-18T10:00:00.000Z", SAID);
    w.ticket(id, "2026-11-18T12:00:00.000Z");
    w.answers.lock().push(answer.into());
    w.learner.scan_ticket(SLUG, id).await.unwrap();
}

/// The hourly job, an hour later.
async fn hour(w: &World) {
    *w.now.lock() += 3_600_000.0;
    w.learner.retry_failed().await;
}

fn learn_calls(w: &World) -> usize {
    w.calls.lock().iter().filter(|(s, _)| *s == *learn::LEARN_SYSTEM).count()
}

fn waiting(w: &World) -> Vec<String> {
    w.learner.read_pile()["retry"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default()
}

fn marked(w: &World, id: &str) -> usize {
    w.learner.read_pile()["scanned"][format!("{SLUG}/{id}")].as_array().map_or(0, Vec::len)
}

fn saved(w: &World) -> Vec<String> {
    w.rules().into_iter().map(|r| r.text).collect()
}

#[tokio::test]
async fn a_call_that_fails_and_then_works_saves_the_lesson_once() {
    let w = world();
    read(&w, "t_a", "!API Error: 500").await;
    assert_eq!((saved(&w).len(), marked(&w, "t_a")), (0, 0), "nothing was read yet");
    w.answers.lock().push(standing().to_string());
    hour(&w).await;
    assert_eq!(saved(&w), [RULE]);
    assert_eq!((marked(&w, "t_a"), waiting(&w).len()), (1, 0));
    // Neither the hourly job nor a change of the ticket reads it again, and it stays one correction.
    hour(&w).await;
    w.ticket("t_a", "2026-11-19T12:00:00.000Z");
    w.learner.scan_ticket(SLUG, "t_a").await.unwrap();
    assert_eq!(learn_calls(&w), 2);
    let pile = w.learner.read_pile();
    assert_eq!(learn::candidates(&pile).len(), 1);
    assert_eq!(learn::candidates(&pile)[0]["sources"].as_array().unwrap().len(), 1);
    assert_eq!(w.learner.changes().len(), 1);
}

#[tokio::test]
async fn a_failed_call_is_made_again_after_a_restart_and_only_by_the_hourly_job() {
    let mut w = world();
    read(&w, "t_a", "!API Error: 500").await;
    w.restart();
    assert!(w.learner.settled_while_down().is_empty(), "the hourly job has it");
    w.answers.lock().push(standing().to_string());
    hour(&w).await;
    w.restart();
    assert!(w.learner.settled_while_down().is_empty());
    hour(&w).await;
    assert_eq!((saved(&w), learn_calls(&w)), (vec![RULE.to_string()], 2));
}

/// The board stopped while the call was running: neither read nor on the list, so the start check finds it.
#[tokio::test]
async fn a_call_cut_off_by_a_stop_is_made_again_at_the_start() {
    let mut w = world();
    w.correct("t_a", "2026-11-18T10:00:00.000Z", SAID);
    w.ticket("t_a", "2026-11-18T12:00:00.000Z");
    asking(&mut w, Arc::new(|_| Box::pin(std::future::pending())));
    assert!(tokio::time::timeout(Duration::from_millis(500), w.learner.scan_ticket(SLUG, "t_a")).await.is_err(), "still asking");
    w.restart();
    assert_eq!(w.learner.settled_while_down(), [(SLUG.to_string(), "t_a".to_string())]);
}

/// One message on one ticket is one correction: a lesson that isn't a standing rule still waits for a second ticket.
#[tokio::test]
async fn a_message_read_after_a_failure_never_counts_as_a_repeat() {
    let w = world();
    read(&w, "t_a", "!API Error: 500").await;
    w.answers.lock().push(lesson(RULE, "", SAID).to_string());
    hour(&w).await;
    let id = s(&learn::candidates(&w.learner.read_pile())[0], "id").to_string();
    w.answers.lock().push(lesson(RULE, &id, SAID).to_string());
    w.ticket("t_a", "2026-11-19T12:00:00.000Z");
    w.learner.scan_ticket(SLUG, "t_a").await.unwrap();
    hour(&w).await;
    let pile = w.learner.read_pile();
    let c = &learn::candidates(&pile)[0];
    assert_eq!((s(c, "state"), learn::source_count(c), c["sources"].as_array().unwrap().len()), ("watching", 1, 1));
    assert!(saved(&w).is_empty());
}

#[tokio::test]
async fn a_limit_or_nobody_for_the_job_uses_up_no_try_and_other_errors_end_after_five() {
    let w = world();
    read(&w, "t_a", "!You've hit your individual spend limit · run /usage-credits · your weekly limit resets 3am").await;
    for _ in 0..7 {
        w.answers.lock().push("!You've hit your individual spend limit · your weekly limit resets 3am".into());
        hour(&w).await;
    }
    *w.held.lock() = true;
    for _ in 0..7 {
        w.answers.lock().push("!Codex could not finish this job.".into());
        hour(&w).await;
    }
    assert_eq!((learn_calls(&w), marked(&w, "t_a"), waiting(&w)), (15, 0, vec!["bb/t_a".to_string()]));
    *w.held.lock() = false;
    for n in 1..=5 {
        assert_eq!(marked(&w, "t_a"), 0, "before try {n}");
        // An answer that isn't the JSON asked for is an error like any other.
        w.answers.lock().push(if n == 2 { "Sorry, I can't." } else { "!API Error: 400 invalid request" }.into());
        hour(&w).await;
    }
    assert_eq!((learn_calls(&w), marked(&w, "t_a"), waiting(&w).len()), (20, 1, 0), "given up");
    hour(&w).await;
    assert_eq!(learn_calls(&w), 20);
    assert!(w.learner.settled_while_down().is_empty());
}

#[tokio::test]
async fn an_empty_answer_is_an_answer() {
    for empty in [r#"{"lessons":[],"facts":[]}"#, r#"{"lessons":[]}"#, "{}"] {
        let w = world();
        read(&w, "t_a", empty).await;
        assert_eq!((marked(&w, "t_a"), waiting(&w).len()), (1, 0), "{empty}");
    }
}

/// At most three tickets an hour, the one that waited longest first; one that is gone leaves the list.
#[tokio::test]
async fn a_long_list_is_worked_through_a_few_at_a_time() {
    let w = world();
    for i in 0..8 {
        read(&w, &format!("t_{i}"), "!API Error: 500").await;
    }
    assert_eq!(waiting(&w).len(), 8);
    // Too soon after the failure (the first look comes a minute after a start).
    w.learner.retry_failed().await;
    assert_eq!(learn_calls(&w), 8);
    std::fs::remove_dir_all(w.root.join("profiles").join(SLUG).join("tickets/t_1")).unwrap();
    w.answers.lock().push("!API Error: 500".into());
    hour(&w).await;
    assert_eq!(learn_calls(&w), 11);
    assert_eq!(waiting(&w), ["bb/t_4", "bb/t_5", "bb/t_6", "bb/t_7", "bb/t_0"], "2 and 3 worked, 0 is last now");
    hour(&w).await;
    assert_eq!(waiting(&w), ["bb/t_7", "bb/t_0"]);
    hour(&w).await;
    assert_eq!((learn_calls(&w), waiting(&w).len()), (16, 0));
}

/// Something else changed on the ticket: the list keeps it. A new message is read at once, with the old one.
#[tokio::test]
async fn a_change_of_the_ticket_makes_no_extra_try_but_a_new_message_does() {
    let w = world();
    read(&w, "t_a", "!API Error: 500").await;
    w.ticket("t_a", "2026-11-18T13:00:00.000Z");
    w.learner.scan_ticket(SLUG, "t_a").await.unwrap();
    assert_eq!(learn_calls(&w), 1);
    w.correct("t_a", "2026-11-18T14:00:00.000Z", "and round to the nearest half inch");
    w.scan("t_a", "2026-11-18T15:00:00.000Z", standing()).await;
    let prompt = w.calls.lock().iter().rfind(|(s, _)| *s == *learn::LEARN_SYSTEM).unwrap().1.clone();
    let said = prompt.split("The conversation:").next().unwrap();
    assert!(said.contains(SAID) && said.contains("nearest half inch"), "{said}");
    assert_eq!((saved(&w), marked(&w, "t_a"), waiting(&w).len()), (vec![RULE.to_string()], 2, 0));
}

/// A pile from before the list loads as it is, and gets no new field until a call fails.
#[tokio::test]
async fn an_old_pile_loads_unchanged() {
    let old = json!({ "candidates": [], "scanned": { "bb/t_old": ["msg:u_1", "reopen"] }, "since": "2026-01-01T00:00:00.000Z", "tidyAt": "2026-11-17T00:00:00.000Z", "later": 1 });
    let w = World::new("", old.clone());
    w.learner.retry_failed().await;
    assert_eq!(w.learner.read_pile(), old);
    read(&w, "t_a", r#"{"lessons":[]}"#).await;
    let now = w.learner.read_pile();
    assert_eq!((&now["scanned"]["bb/t_old"], &now["later"], now.get("retry")), (&old["scanned"]["bb/t_old"], &old["later"], None));
}

/// The board's real check behind `held`: nobody who may do it, the AI signed out or at its limit. Else a failure is a try.
#[test]
fn a_small_job_waits_for_somebody_who_can_do_it_now() {
    use crate::provider::choice::{self, AiInfo};
    struct Ais(bool, bool);
    impl crate::team::ai::AiSource for Ais {
        fn ais(&self) -> Vec<AiInfo> {
            let mut list = choice::offline_ais();
            for a in &mut list {
                (a.ready, a.at_limit) = (self.0, self.1);
            }
            list
        }
    }
    let d = tempfile::tempdir().unwrap();
    let write = |f: &str, v: Value| {
        let p = d.path().join(f);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, v.to_string()).unwrap();
    };
    write("profiles/a/profile.json", json!({ "name": "a", "slug": "a", "path": "/tmp/x", "createdAt": "2026-11-01T00:00:00.000Z" }));
    let mate = |name: &str, ai: &str| json!({ "name": name, "prompt": "Help.", "provider": ai, "providerPicked": true, "aiOf": ai });
    write("huddle-presets.json", json!([mate("claude", "claude"), mate("gem", "gemini"), mate("hoot", "codex")]));
    write(crate::team::moving::MOVED_FILE, json!({ "version": 1, "at": "2026-11-01T00:00:00.000Z", "boards": ["a"], "left": [] }));
    for (who, ready, limit, held) in [("claude", true, false, false), ("hoot", true, false, false), ("gem", true, false, true), ("claude", false, false, true), ("hoot", true, true, true)] {
        write("teammates.json", json!({ "default": who, "jobs": { "small": who } }));
        let team = crate::team::Team::new(d.path());
        team.set_ais(Arc::new(Ais(ready, limit)));
        assert_eq!(super::super::small_job_held(Some(&team), "a"), held, "{who}, ready {ready}, at limit {limit}");
    }
}

/// The learner on the same files with another stand-in for the AI.
fn asking(w: &mut World, side: SideFn) {
    let real = w.learner.clone();
    let o = LearnerOptions {
        side,
        sessions: w.chats.clone(),
        runs: real.o.runs.clone(),
        now: real.o.now.clone(),
        new_id: real.o.new_id.clone(),
        settle_ms: 0,
        tidy_check_ms: 0,
        user_rules: None,
        cleaner: real.o.cleaner.clone(),
        held: real.o.held.clone(),
    };
    w.learner = Learner::new(&w.root, Index::new(&w.root), Arc::new(Bus::new()), o);
}

fn repeat_calls(w: &World) -> usize {
    w.calls.lock().iter().filter(|(s, _)| *s == *learn::REPEAT_SYSTEM).count()
}

fn first(w: &World) -> Value {
    learn::candidates(&w.learner.read_pile())[0].clone()
}

/// A lesson of ticket `t_<n>` that is ready to be saved and still waits.
fn ready(n: usize, text: &str) -> Value {
    let at = "2026-11-17T09:00:00.000Z";
    json!({
        "id": format!("c{n}"), "kind": "ticket", "text": text, "general": true, "standing": true, "replies": true,
        "dest": { "kind": "rules", "slug": SLUG }, "firstAt": at, "lastAt": at, "state": "watching",
        "sources": [{ "kind": "ticket", "slug": SLUG, "id": format!("t_{n}"), "title": "Work", "by": "you", "at": at, "quote": text, "key": format!("bb/t_{n}") }],
    })
}

fn with_ready(list: Vec<Value>) -> World {
    World::new("", json!({ "candidates": list, "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }))
}

/// As if the board had stopped after the memory was written and before the pile was.
fn pile_not_written(w: &World) {
    let mut pile = w.learner.read_pile();
    let c = learn::candidates_mut(&mut pile)[0].as_object_mut().unwrap();
    c.shift_remove("changeId");
    c.insert("state".into(), "watching".into());
    w.learner.write_pile(&pile);
}

/// The messages are marked and the lesson is ready, and the board stops while it is checked for repeats.
#[tokio::test]
async fn a_stop_while_a_ready_lesson_is_checked_saves_it_later_and_once() {
    let mut w = world();
    w.correct("t_a", "2026-11-18T10:00:00.000Z", SAID);
    w.ticket("t_a", "2026-11-18T12:00:00.000Z");
    asking(&mut w, Arc::new(|i| Box::pin(async move {
        if i.system == *learn::LEARN_SYSTEM {
            return SideCallResult::Ok { text: standing().to_string(), cost_usd: 0.0, model: "haiku".into(), by: None };
        }
        std::future::pending().await
    })));
    assert!(tokio::time::timeout(Duration::from_millis(1500), w.learner.scan_ticket(SLUG, "t_a")).await.is_err(), "still asking");
    assert_eq!((marked(&w, "t_a"), saved(&w).len()), (1, 0));
    w.restart();
    assert!(w.learner.settled_while_down().is_empty());
    for _ in 0..3 {
        hour(&w).await;
    }
    assert_eq!(saved(&w), [RULE]);
    assert_eq!((s(&first(&w), "state"), w.learner.changes().len(), learn_calls(&w), repeat_calls(&w)), ("saved", 1, 0, 1));
}

/// A rule, and a lesson too long for one, which is kept as a fact. The next day, so a second save would show.
#[tokio::test]
async fn a_stop_just_after_saving_doesnt_save_twice() {
    let long = "Say what you do now and when it should end. ".repeat(6).trim().to_string();
    for text in [RULE, long.as_str()] {
        let mut w = with_ready(vec![ready(1, text)]);
        w.learner.save_unless_repeat(SLUG, "t_1", &["c1".to_string()]).await;
        let change = first(&w)["changeId"].clone();
        let kept = |w: &World| (saved(w), facts::read(&facts::file(&w.learner.dir, SLUG, Scope::Repo)).unwrap());
        let was = kept(&w);
        assert_eq!((was.0.len() + was.1.len(), w.learner.changes().len()), (1, 1));
        pile_not_written(&w);
        w.restart();
        *w.now.lock() += 86_400_000.0;
        hour(&w).await;
        hour(&w).await;
        assert_eq!((kept(&w), w.learner.changes().len()), (was, 1));
        assert_eq!((s(&first(&w), "state"), &first(&w)["changeId"], repeat_calls(&w)), ("saved", &change, 1), "no second question");
    }
}

/// The log is written before the files, so its entry alone doesn't say the lesson is there.
#[tokio::test]
async fn a_stop_between_the_log_and_the_memory_still_saves_it() {
    let w = with_ready(vec![ready(1, RULE)]);
    w.learner.save_unless_repeat(SLUG, "t_1", &["c1".to_string()]).await;
    std::fs::remove_file(memory::file(&w.learner.dir, SLUG, ALL_ROLES, Scope::Repo)).unwrap();
    pile_not_written(&w);
    hour(&w).await;
    hour(&w).await;
    assert_eq!((saved(&w), s(&first(&w), "state")), (vec![RULE.to_string()], "saved"));
}

/// What the user took away again before the pile was put right doesn't come back.
#[tokio::test]
async fn a_saved_lesson_the_user_took_away_stays_away() {
    for undo in [true, false] {
        let w = with_ready(vec![ready(1, RULE)]);
        w.learner.save_unless_repeat(SLUG, "t_1", &["c1".to_string()]).await;
        if undo {
            let id = s(&w.learner.changes()[0], "id").to_string();
            w.learner.undo(&id, false).await.unwrap();
        } else {
            memory::change(&w.learner.dir, SLUG, json!({ "kind": "removed", "text": RULE }), |m| {
                m.at_mut(Scope::Repo).rules.clear();
                Ok(())
            })
            .map_err(|e| e.message)
            .unwrap();
        }
        pile_not_written(&w);
        hour(&w).await;
        assert!(saved(&w).is_empty(), "undo {undo}");
        assert_eq!((s(&first(&w), "state"), repeat_calls(&w)), (if undo { "undone" } else { "saved" }, 1));
    }
}

#[tokio::test]
async fn a_waiting_lesson_that_repeats_the_users_own_rules_is_dropped() {
    let w = with_ready(vec![ready(1, "Lead with the answer: yes or no first.")]);
    hour(&w).await;
    hour(&w).await;
    assert_eq!((s(&first(&w), "state"), saved(&w).len(), repeat_calls(&w)), ("dropped", 0, 1));
}

/// Three an hour; one that isn't ready, a meeting's and one of a board that is gone are left alone, and cost nothing.
#[tokio::test]
async fn a_few_ready_lessons_an_hour_and_nothing_for_the_others() {
    let mut others = vec![ready(1, "Once is not enough."), ready(2, "From a meeting."), ready(3, "From a board that is gone.")];
    others[0]["standing"] = false.into();
    others[1]["kind"] = "huddle".into();
    others[2]["dest"]["slug"] = "gone".into();
    let mut all = others.clone();
    all.extend((4..9).map(|n| ready(n, &format!("Lesson number {n}."))));
    let w = with_ready(all);
    for (calls, rules) in [(3, 3), (5, 5), (5, 5)] {
        hour(&w).await;
        assert_eq!((repeat_calls(&w), saved(&w).len()), (calls, rules));
    }
    assert_eq!(learn::candidates(&w.learner.read_pile())[..3], others);
    assert_eq!(w.calls.lock().len(), 5);
    assert!(!w.root.join("profiles/gone").exists());
}

/// A memory that can't be written: five tries, then the hourly job leaves the lesson alone until a new correction.
#[tokio::test]
async fn a_lesson_that_cant_be_saved_is_given_up_after_five_tries_and_comes_back_with_a_new_correction() {
    let w = with_ready(vec![ready(1, RULE)]);
    let file = memory::file(&w.learner.dir, SLUG, ALL_ROLES, Scope::Repo);
    std::fs::create_dir_all(&file).unwrap();
    hour(&w).await;
    // Too soon after the failure: the job also runs a minute after each start.
    w.learner.retry_failed().await;
    assert_eq!(repeat_calls(&w), 1);
    for _ in 0..8 {
        hour(&w).await;
    }
    assert_eq!((repeat_calls(&w), s(&first(&w), "state")), (5, "watching"));
    std::fs::remove_dir(&file).unwrap();
    hour(&w).await;
    assert_eq!((repeat_calls(&w), saved(&w).len()), (5, 0));
    w.correct("t_b", "2026-11-19T10:00:00.000Z", SAID);
    w.scan("t_b", "2026-11-19T12:00:00.000Z", lesson(RULE, "c1", SAID)).await;
    assert_eq!((saved(&w), s(&first(&w), "state"), first(&w).get("saveFailed")), (vec![RULE.to_string()], "saved", None));
}

/// The network or the service is down for a day: no try is used up, and the lesson is learned afterwards.
#[tokio::test]
async fn an_outage_uses_up_no_try() {
    let w = world();
    read(&w, "t_a", "!API Error: 529 Overloaded").await;
    for e in ["fetch failed", "getaddrinfo ENOTFOUND api.example.com", "API Error: 500 Internal server error", "Connection error."].iter().cycle().take(24) {
        w.answers.lock().push(format!("!{e}"));
        hour(&w).await;
        assert_eq!((marked(&w, "t_a"), waiting(&w).len()), (0, 1), "{e}");
    }
    assert_eq!(w.learner.read_pile()["retry"]["bb/t_a"]["tries"], 0);
    w.answers.lock().push(standing().to_string());
    hour(&w).await;
    assert_eq!((saved(&w), marked(&w, "t_a"), waiting(&w).len()), (vec![RULE.to_string()], 1, 0));
}

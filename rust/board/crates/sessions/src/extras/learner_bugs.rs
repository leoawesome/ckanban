//! Each way the memory went wrong until Dec 2026, as the user saw it: "Done?" became a lesson, a repeat made a rule
//! longer every time, and a true but narrow point was thrown away.

use super::tests::{lesson, rules_md, World, JOB_RULE, SLUG};
use super::*;
use crate::team::facts;

fn said(text: &str) -> Value {
    json!({ "role": "user", "kind": "text", "at": "2026-12-01T10:00:00.000Z", "text": text })
}

fn ended(replies: &[&str]) -> Value {
    let mut e = json!({ "role": "assistant", "kind": "text", "at": "2026-12-01T09:00:00.000Z", "text": "CKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":null,\"summary\":\"x\"}" });
    if !replies.is_empty() {
        e["replies"] = json!(replies);
    }
    e
}

/// What the learning call would be shown as corrections of a finished ticket with these messages after its run.
fn read(messages: &[&str], replies: &[&str]) -> Vec<String> {
    let mut entries = vec![ended(replies)];
    entries.extend(messages.iter().map(|m| said(m)));
    let t = json!({ "id": "t_1", "title": "T" });
    let c = lessons::corrections(t.as_object().unwrap(), &entries);
    c.messages.iter().map(|e| s(e, "text").to_string()).collect()
}

fn blank() -> Value {
    json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" })
}

/// Real messages from the log of changes that each sharpened or saved a rule.
#[test]
fn a_status_question_a_command_or_a_button_is_no_correction() {
    let noise = include_str!("fixtures/not-corrections.txt");
    let list: Vec<String> = noise.split("\n---\n").map(|m| m.trim().to_string()).filter(|m| !m.is_empty()).collect();
    assert!(list.len() >= 40, "{}", list.len());
    let refs: Vec<&str> = list.iter().map(String::as_str).collect();
    assert_eq!(read(&refs, &["Yes, keep it like this", "Undo the last change"]), Vec::<String>::new());
}

#[test]
fn a_real_correction_is_read() {
    let real = [
        "mentioned factory, not workshop.",
        "Remember, always draft me out to read first before you send anything.",
        "I don't like full suites if not necessary",
        "always restart it yourself",
        "stop doing that",
        "not done",
        "why did you send it without asking me?",
        "it's not working on my phone",
        "Do it again but never use dark photos",
    ];
    assert_eq!(read(&real, &[]), real);
}

/// Moving a ticket back or asking for follow-up work says nothing about a mistake by itself.
#[tokio::test]
async fn a_reopened_ticket_alone_is_not_read() {
    let w = World::new("", blank());
    let d = w.root.join("profiles").join(SLUG).join("tickets/t_a");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join("ticket.md"), "---\nid: t_a\ntitle: \"Work\"\nstatus: done\nsessionId: s_t_a\nreopenedFrom: review\nupdatedAt: 2026-11-18T12:00:00.000Z\n---\nbody\n").unwrap();
    w.chats.0.lock().insert("s_t_a".into(), vec![ended(&[])]);
    w.learner.scan_ticket(SLUG, "t_a").await.unwrap();
    assert!(w.calls.lock().is_empty());
}

/// The rule about reporting on a job was reworded on 17 tickets and grew each time.
#[tokio::test]
async fn a_repeat_dates_the_rule_and_never_changes_its_words() {
    let w = World::new(&rules_md(&[("Newer", "2026-11-17"), (JOB_RULE, "2026-11-10")]), blank());
    for (id, at) in [("t_a", "2026-11-18"), ("t_b", "2026-11-19"), ("t_c", "2026-11-20")] {
        w.correct(id, &format!("{at}T10:00:00.000Z"), "you did not tell me it stalled");
        w.scan(id, &format!("{at}T12:00:00.000Z"), lesson("Say when a job stalls", if id == "t_a" { "r2" } else { "r1" }, "you did not tell me it stalled")).await;
        assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].date.as_deref()), (JOB_RULE, Some(at)));
    }
    assert!(w.learner.changes().is_empty(), "nothing changed, so nothing is listed");
}

/// "We don't offer laminate" fits one project only, so it was never saved as a rule. It is a fact.
#[tokio::test]
async fn a_true_but_narrow_point_becomes_a_fact() {
    let w = World::new("", blank());
    w.correct("t_a", "2026-11-18T10:00:00.000Z", "we do not offer laminate table tops, only quartz and sintered stone");
    let answer = json!({ "lessons": [], "facts": [{
        "title": "Table tops we offer", "topic": "Products", "text": "We offer quartz and sintered stone table tops. We do not offer laminate.",
        "evidence": "we do not offer laminate table tops, only quartz and sintered stone",
    }] });
    w.scan("t_a", "2026-11-18T12:00:00.000Z", answer).await;
    let have = facts::read(&facts::file(&w.learner.dir, SLUG, Scope::Repo)).unwrap();
    assert_eq!(have.len(), 1);
    assert_eq!((have[0].title.as_str(), have[0].topic.as_str(), have[0].ticket.as_deref()), ("Table tops we offer", "Products", Some("t_a")));
    assert_eq!(have[0].text, "We offer quartz and sintered stone table tops. We do not offer laminate.");
    assert!(w.rules().is_empty());
}

/// Words the user never typed can't save anything, whatever the answer says.
#[tokio::test]
async fn a_lesson_needs_the_users_own_words() {
    let w = World::new("", blank());
    w.correct("t_a", "2026-11-18T10:00:00.000Z", "the price is wrong, it should be 300");
    let answer = json!({
        "lessons": [{ "mistake": "m", "evidence": "I already told you twice", "rule": "Listen", "for": "work", "match": "", "standing": "" }],
        "facts": [{ "title": "Marble", "topic": "Products", "text": "We sell marble.", "evidence": "we sell marble" }],
    });
    let got = w.scan("t_a", "2026-11-18T12:00:00.000Z", answer).await;
    assert!(got.is_empty() && learn::candidates(&w.learner.read_pile()).is_empty());
    assert!(facts::read(&facts::file(&w.learner.dir, SLUG, Scope::Repo)).unwrap().is_empty());
}

/// A meeting's lesson went to the one teammate that wrote it, and nobody else read it.
#[tokio::test]
async fn a_meetings_lesson_goes_to_every_teammate() {
    let w = World::new("", json!({ "candidates": [], "scanned": {} }));
    for (h, m) in [("h_1", ""), ("h_2", "id1")] {
        w.answers.lock().push(json!({ "lessons": [{ "rule": "Give a repro", "match": m }] }).to_string());
        w.learner.add_huddle_lessons(SLUG, h, "t_x", "qa-1", vec![Lesson { text: "Give a repro".into(), evidence: "#1".into(), scope: "repo" }]).await;
    }
    assert_eq!(w.rules().iter().map(|r| r.text.as_str()).collect::<Vec<_>>(), ["Give a repro"]);
    assert!(!w.root.join("profiles").join(SLUG).join("huddle-notes/qa.md").exists());
}

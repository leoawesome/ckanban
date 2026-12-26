//! Tests of `send_cards`: who may send, once, with exactly the approved text.

use super::*;
use crate::api::StandIn;
use crate::index::Index;
use ckanban_board_base::bus::Bus;

const THREAD: &str = "1766480000.123456";

struct B {
    dir: tempfile::TempDir,
    t: Arc<Tickets>,
    id: String,
}

fn m(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

fn board() -> B {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("profiles/b/tickets")).unwrap();
    std::fs::write(dir.path().join("profiles/b/profile.json"), r#"{"name":"B","slug":"b","path":"/tmp","createdAt":"x"}"#).unwrap();
    let t = Tickets::new(Index::new(dir.path()), Arc::new(Bus::new()), Arc::new(StandIn), Arc::new(|s: &str| s.to_string()));
    let id = t.create("b", m(json!({"title":"T","status":"backlog"}))).unwrap().id.clone();
    B { dir, t, id }
}

impl B {
    fn root(&self) -> &Path {
        self.dir.path()
    }
    fn offer(&self, v: Value) -> Card {
        offer(&self.t, self.root(), "b", &self.id, &m(v)).unwrap()
    }
    fn whatsapp(&self) -> Card {
        self.offer(json!({"to":"Mei Ling","where":"WhatsApp","text":"Hi, the 12th works."}))
    }
    fn slack(&self, text: &str) -> Card {
        self.offer(json!({"to":"Sam","where":"Slack","text":text,"kind":"status","slack":{"channel":"C0123456789","thread":THREAD}}))
    }
    fn send(&self, c: &Card, more: Value) -> Result<Card, Refusal> {
        let mut b = m(more);
        b.entry("version").or_insert(version(c).into());
        send(&self.t, "b", &self.id, st(c, "id"), &b).map(|r| r.1)
    }
    fn due(&self, after: f64) -> Vec<Card> {
        approve_due(&self.t, self.root(), "b", &self.id, ckanban_core::time::now_ms() + after).unwrap()
    }
    fn card(&self, c: &Card) -> Card {
        let t = self.t.get("b", &self.id).unwrap();
        cards(&t.json).into_iter().find(|x| st(x, "id") == st(c, "id")).unwrap().clone()
    }
    fn report(&self, c: &Card, v: Value) -> Result<Card, Refusal> {
        report(&self.t, self.root(), "b", &self.id, st(c, "id"), &m(v))
    }
    fn check(&self, text: &str, thread: &str) -> Option<Card> {
        check(&self.t, "b", &self.id, &m(json!({"slack":{"channel":"C0123456789","thread":thread},"text":text}))).unwrap()
    }
    fn approve(&self, c: &Card) {
        self.send(c, json!({})).unwrap();
        let ids: Vec<String> = self.due(UNDO_MS + 1.0).iter().map(|c| st(c, "id").to_string()).collect();
        handed_over(&self.t, "b", &self.id, &ids, None).unwrap();
    }
}

#[test]
fn two_taps_send_once_and_the_yes_waits_ten_seconds() {
    let b = board();
    let c = b.whatsapp();
    b.send(&c, json!({"via":"alert"})).unwrap();
    assert_eq!(b.send(&c, json!({})).unwrap_err().0, 409);
    assert!(b.due(0.0).is_empty());
    let due = b.due(UNDO_MS + 1.0);
    assert_eq!(due.len(), 1);
    assert!(yes_text(&due).contains("Hi, the 12th works."));
    assert!(yes_text(&due).contains("would carry the name of someone other than the user"));
    handed_over(&b.t, "b", &b.id, &[st(&c, "id").to_string()], None).unwrap();
    assert!(b.due(UNDO_MS + 1.0).is_empty());
    assert_eq!(b.send(&c, json!({})).unwrap_err().0, 409);
}

#[test]
fn a_yes_not_handed_over_yet_is_due_again() {
    let b = board();
    let c = b.whatsapp();
    b.send(&c, json!({})).unwrap();
    assert_eq!(b.due(UNDO_MS + 1.0).len(), 1);
    assert_eq!(b.due(UNDO_MS + 1.0).len(), 1);
    assert_eq!(b.card(&c)["tries"], 1);
}

#[test]
fn undo_takes_the_yes_back() {
    let b = board();
    let c = b.whatsapp();
    b.send(&c, json!({})).unwrap();
    undo(&b.t, "b", &b.id, st(&c, "id")).unwrap();
    assert!(b.due(UNDO_MS + 1.0).is_empty());
    assert_eq!(b.card(&c)["state"], "waiting");
    b.approve(&c);
    assert_eq!(undo(&b.t, "b", &b.id, st(&c, "id")).unwrap_err().0, 409);
}

#[test]
fn an_old_alert_does_nothing() {
    let b = board();
    let c = b.whatsapp();
    let id = st(&c, "id").to_string();
    offer(&b.t, b.root(), "b", &b.id, &m(json!({"id":id,"text":"The 13th works."}))).unwrap();
    let e = b.send(&c, json!({"via":"alert"})).unwrap_err();
    assert_eq!(e.0, 409);
    assert!(e.1.contains("changed"));
    b.report(&c, json!({"state":"withdrawn"})).unwrap();
    assert!(b.send(&b.card(&c), json!({})).unwrap_err().1.contains("withdrawn"));
}

#[test]
fn a_change_during_the_countdown_asks_again() {
    let b = board();
    let c = b.whatsapp();
    b.send(&c, json!({})).unwrap();
    offer(&b.t, b.root(), "b", &b.id, &m(json!({"id":st(&c,"id"),"text":"Other"}))).unwrap();
    assert!(b.due(UNDO_MS + 1.0).is_empty());
    assert_eq!(b.card(&c)["state"], "waiting");
}

#[test]
fn the_edited_text_is_the_approved_one() {
    let b = board();
    let c = b.whatsapp();
    b.send(&c, json!({"text":"Hi! The 12th is fine."})).unwrap();
    let due = b.due(UNDO_MS + 1.0);
    assert_eq!(due[0]["approvedText"], "Hi! The 12th is fine.");
    let sent = b.report(&c, json!({"state":"sent","text":"Hi! The 12th is  *fine*."})).unwrap();
    assert!(!sent.contains_key("sentText"));
    let rows = record_page(b.root(), None, 30).unwrap();
    assert_eq!(rows["rows"][0]["edited"], true);
}

#[test]
fn a_different_text_that_went_out_is_said() {
    let b = board();
    let c = b.whatsapp();
    b.approve(&c);
    let sent = b.report(&c, json!({"state":"sent","text":"Hi, the 21st works."})).unwrap();
    assert_eq!(sent["sentText"], "Hi, the 21st works.");
    b.report(&c, json!({"state":"sent","text":"Hi, the 21st works."})).unwrap();
    assert_eq!(record_page(b.root(), None, 30).unwrap()["rows"].as_array().unwrap().len(), 1);
}

#[test]
fn a_failed_one_can_be_tried_again() {
    let b = board();
    let c = b.whatsapp();
    b.approve(&c);
    let f = b.report(&c, json!({"state":"failed","error":"WhatsApp is signed out"})).unwrap();
    assert!(asks(&f));
    b.send(&f, json!({})).unwrap();
    let again = b.due(UNDO_MS + 1.0);
    assert_eq!(again[0]["tries"], 2);
    assert!(yes_text(&again).contains("another try"));
}

#[test]
fn only_another_text_in_the_approved_place_is_stopped() {
    let b = board();
    assert!(b.check("anything", THREAD).is_none());
    let c = b.slack("Fixed, live at 3.");
    // Not approved yet: nothing is held.
    assert!(b.check("anything", THREAD).is_none());
    b.approve(&c);
    assert!(b.check("Something else", "1766480000.999999").is_none());
    let s = b.check("Fixed, live at 4.", THREAD).unwrap();
    assert_eq!((st(&s, "state"), st(&s, "text")), ("waiting", "Fixed, live at 4."));
    assert!(b.check("Fixed, live at 4.", THREAD).is_some());
    b.approve(&s);
    assert!(b.check("Fixed, live at 4.", THREAD).is_none());
    b.report(&s, json!({"state":"sent","text":"Fixed, live at 4."})).unwrap();
    assert!(b.check("anything", THREAD).is_none());
}

#[test]
fn a_closed_card_holds_nothing() {
    let b = board();
    let c = b.slack("Fixed.");
    b.approve(&c);
    let s = b.check("Other", THREAD).unwrap();
    put_away(&b.t, "b", &b.id, st(&s, "id"), true).unwrap();
    assert!(b.check("Third", THREAD).is_none());
}

#[test]
fn always_ok_covers_status_replies_in_one_thread_until_removed() {
    let b = board();
    let c = b.slack("Fixed.");
    b.send(&c, json!({"always":true})).unwrap();
    // Undone or not over yet: no Always OK.
    assert!(rules(b.root()).is_empty());
    b.due(UNDO_MS + 1.0);
    b.report(&c, json!({"state":"sent","text":"Fixed."})).unwrap();
    let next = b.slack("Live now.");
    assert_eq!((st(&next, "state"), st(&next, "via")), ("approved", "always"));
    assert!(b.check("Another", THREAD).is_none());
    b.report(&next, json!({"state":"sent","text":"Live now."})).unwrap();
    assert_eq!(record_page(b.root(), None, 1).unwrap()["rows"][0]["via"], "always");
    let list = rules(b.root());
    assert_eq!(list[0]["used"], 1);
    let other = b.offer(json!({"to":"Sam","where":"Slack","text":"x","kind":"message","slack":{"channel":"C0123456789","thread":THREAD}}));
    assert_eq!(other["state"], "waiting");
    remove_rule(&b.t, b.root(), list[0]["id"].as_str().unwrap()).unwrap();
    assert_eq!(b.slack("Again.")["state"], "waiting");
}

#[test]
fn always_ok_is_not_for_other_messages() {
    let b = board();
    let c = b.whatsapp();
    b.send(&c, json!({"always":true})).unwrap();
    b.due(UNDO_MS + 1.0);
    assert!(rules(b.root()).is_empty());
}

#[test]
fn the_record_is_read_a_page_at_a_time() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..95 {
        append_record(d.path(), &json!({"id":i,"text":"é".repeat(500)})).unwrap();
    }
    let (mut before, mut seen) = (None, Vec::new());
    loop {
        let p = record_page(d.path(), before, 30).unwrap();
        seen.extend(p["rows"].as_array().unwrap().iter().map(|r| r["id"].as_u64().unwrap()));
        match p["before"].as_u64() {
            Some(b) => before = Some(b),
            None => break,
        }
    }
    assert_eq!(seen, (0..95).rev().collect::<Vec<_>>());
}

#[test]
fn texts_compare_as_the_chat_shows_them() {
    assert!(same_message("See https://a.co & [the plan](https://b.co)", "See <https://a.co> &amp; <https://b.co|the plan>"));
    assert!(same_message("*Done*\n\n- a", "Done - a"));
    assert!(same_message("Done", "Done\n*Sent using* @Claude"));
    assert!(!same_message("RM 1,200", "RM 1,300"));
}

#[test]
fn an_alert_from_before_a_failure_sends_nothing() {
    let b = board();
    let c = b.whatsapp();
    b.approve(&c);
    b.report(&c, json!({"state":"failed","error":"WhatsApp is signed out."})).unwrap();
    // The other phone still shows the first alert.
    assert_eq!(b.send(&c, json!({"via":"alert"})).unwrap_err().0, 409);
    // Nor any alert at all: trying again belongs on the card, which says what went wrong.
    let now = b.card(&c);
    assert!(b.send(&now, json!({"via":"alert"})).unwrap_err().1.contains("Open the ticket"));
    assert_eq!(b.send(&now, json!({})).unwrap()["state"], "counting");
}

#[test]
fn a_status_reply_that_is_always_ok_is_never_stopped_by_an_approved_one() {
    let b = board();
    let a = b.slack("Fixed on staging.");
    b.send(&a, json!({"always":true})).unwrap();
    b.due(11_000.0);
    let next = b.slack("Live now.");
    assert_eq!(next["via"], "always");
    assert!(b.check("Live now.", THREAD).is_none());
    assert!(b.check("Something else", THREAD).is_some());
}

#[test]
fn the_place_is_free_once_the_approved_text_went_out() {
    let b = board();
    let a = b.slack("Fixed on staging.");
    b.approve(&a);
    assert!(b.check("Fixed on staging.", THREAD).is_none());
    // The AI forgot to report it: later messages there go all the same.
    assert!(b.check("One more thing", THREAD).is_none());
    assert_eq!(b.card(&a)["text"], "Fixed on staging.");
}

#[test]
fn the_approved_text_may_still_go_while_another_is_asked_about() {
    let b = board();
    let a = b.slack("Fixed on staging.");
    b.approve(&a);
    assert!(b.check("Fixed on live.", THREAD).is_some());
    assert!(b.check("Fixed on staging.", THREAD).is_none());
}

#[test]
fn a_changed_card_keeps_when_it_asked_again_and_an_unchanged_one_saves_nothing() {
    let b = board();
    let c = b.whatsapp();
    let id = st(&c, "id").to_string();
    assert!(!c.contains_key("askedAt"));
    b.offer(json!({"id":id,"text":"Hi, the 12th works.","where":"WhatsApp"}));
    assert_eq!(b.card(&c), c);
    std::thread::sleep(std::time::Duration::from_millis(5));
    b.offer(json!({"id":id,"text":"Hi, the 13th works."}));
    let changed = b.card(&c);
    assert_eq!(changed["at"], c["at"]);
    assert!(st(&changed, "askedAt") > st(&c, "at"));
    // What goes out still hangs on the version he saw, wherever the card stands.
    assert_eq!(b.send(&c, json!({})).unwrap_err().0, 409);
    b.send(&changed, json!({})).unwrap();
    assert_eq!(b.send(&changed, json!({})).unwrap_err().0, 409);
    assert_eq!(b.card(&c)["askedAt"], changed["askedAt"]);
    // A Slack text held back asks again too.
    let s = b.slack("We are on it.");
    b.approve(&s);
    b.check("Fixed now.", THREAD).unwrap();
    assert!(st(&b.card(&s), "askedAt") > st(&s, "at"));
}

#[test]
fn a_failed_message_is_named_before_one_with_its_yes() {
    let c = |to: &str, state: &str| json!({"id":to,"state":state,"to":to,"where":"WhatsApp","text":"Hi"});
    let named = |list: Vec<Value>| first_line(&m(json!({"sendCards":list}))).unwrap();
    assert!(named(vec![c("Ann", "approved"), c("Ben", "failed")]).starts_with("To Ben "));
    assert!(named(vec![c("Ann", "approved"), c("Ben", "failed"), c("Cat", "waiting")]).starts_with("To Cat "));
    assert!(named(vec![c("Ann", "approved"), c("Ben", "sent")]).starts_with("To Ann "));
}

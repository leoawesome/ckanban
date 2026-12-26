//! The phone alert of a one-time reminder: on every device, with no wait record and no Inbox message, whatever ticket
//! alerts are off; held in the user's night hours (also over a restart) and then sent once.

use ckanban_board_helper::helper::reminders::reminder;
use serde_json::{Value, json};

use super::helper_urgent_message::{MIN, Rig};

fn told(rig: &Rig) -> Vec<Value> {
    rig.log.lock().iter().map(|s| s.out.clone()).collect()
}

#[tokio::test]
async fn it_goes_out_at_once_and_waits_nowhere() {
    let rig = Rig::new("reminder", true, None);
    std::fs::write(rig.dir.join("notify.json"), json!({ "mac": true, "push": true, "helper": true, "kinds": { "message": false, "failed": false } }).to_string()).unwrap();
    assert_eq!(rig.h.core.remind(reminder("p", "ab12", "j1", "Call the printer")).await, None);
    let out = told(&rig);
    assert_eq!(out.len(), 1, "{out:?}");
    assert_eq!((&out[0]["title"], &out[0]["body"]), (&json!("Reminder"), &json!("Call the printer")));
    assert_eq!((&out[0]["url"], &out[0]["everyDevice"]), (&json!("http://localhost:4000/#/~chat/ab12"), &json!(true)));
    assert_eq!(rig.h.core.open_alerts(), 0);
    let st = rig.h.core.lock();
    assert_eq!(st.waits.all().count(), 0);
    drop(st);
    assert!(rig.h.core.lock().messages.list_newest(true).is_empty());
}

#[tokio::test]
async fn a_long_one_is_cut_for_the_phone_only() {
    let rig = Rig::new("reminder-long", false, None);
    let words = "é".repeat(2000);
    rig.h.core.remind(reminder("p", "ab12", "j1", &words)).await;
    let out = told(&rig);
    assert_eq!(out[0]["text"], json!(words));
    assert_eq!(out[0]["body"].as_str().unwrap().chars().count(), 600);
}

#[tokio::test]
async fn the_night_holds_it_for_the_morning_and_its_deleted_board_drops_it() {
    let rig = Rig::new("reminder-night", true, Some(Some(false)));
    rig.h.core.remind(reminder("p", "ab12", "j1", "Call the printer")).await;
    rig.h.core.remind(reminder("gone", "ab12", "j2", "Feed the cat")).await;
    rig.tick().await;
    assert!(told(&rig).is_empty());
    let file = rig.dir.join("held-reminders.json");
    assert!(std::fs::read_to_string(&file).unwrap().contains("Call the printer"));
    rig.advance(61 * MIN);
    rig.tick().await;
    rig.tick().await;
    let out = told(&rig);
    assert_eq!(out.iter().map(|o| o["body"].clone()).collect::<Vec<_>>(), [json!("Call the printer")]);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]\n");

    let allowed = Rig::new("reminder-night-ok", true, Some(Some(true)));
    allowed.h.core.remind(reminder("p", "ab12", "j1", "Call the printer")).await;
    assert_eq!(told(&allowed).len(), 1);
}

#[tokio::test]
async fn one_held_before_a_restart_still_comes() {
    let rig = Rig::new("reminder-restart", true, None);
    std::fs::write(rig.dir.join("held-reminders.json"), json!([reminder("p", "ab12", "j1", "Call the printer")]).to_string()).unwrap();
    rig.tick().await;
    rig.tick().await;
    assert_eq!(told(&rig).len(), 1);
}

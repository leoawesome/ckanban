//! What happens to a new correction or meeting lesson when the list of lessons (`PILE_CAP`) is full.
use super::tests::{lesson, World, SLUG};
use super::*;

const SAID: &str = "always use inches, never decimal feet";
const RULE: &str = "Give sizes in inches.";

/// `n` lessons of `kind`, oldest first (`<state>0`, `<state>1`, ...), one minute apart.
fn old(kind: &str, state: &str, n: usize) -> Vec<Value> {
    let dest = if kind == "ticket" { json!({ "kind": "rules", "slug": SLUG }) } else { json!({ "kind": "notes", "role": ALL_ROLES, "scope": "repo", "slug": SLUG }) };
    (0..n)
        .map(|i| {
            let at = format!("2026-11-10T{:02}:{:02}:00.000Z", i / 60, i % 60);
            json!({
                "id": format!("{state}{i}"), "kind": kind, "text": format!("Old lesson {state} {i}"), "general": true, "dest": dest, "state": state,
                "sources": [{ "kind": kind, "slug": SLUG, "id": format!("t_o{i}"), "key": format!("{kind}:{SLUG}/t_o{i}"), "at": at, "quote": "q" }],
                "firstAt": at, "lastAt": at,
            })
        })
        .collect()
}

fn pile(cs: Vec<Value>) -> Value {
    json!({ "candidates": cs, "scanned": {}, "since": "2026-01-01T00:00:00.000Z" })
}

fn ids(w: &World) -> Vec<String> {
    learn::candidates(&w.learner.read_pile()).iter().map(|c| s(c, "id").to_string()).collect()
}

/// A correction said once, noted while the list holds `cs`.
async fn noted(cs: Vec<Value>) -> World {
    let w = World::new("", pile(cs));
    w.correct("t_a", "2026-11-18T10:00:00.000Z", "use inches please");
    w.scan("t_a", "2026-11-18T12:00:00.000Z", lesson(RULE, "", "use inches please")).await;
    w
}

/// A correction said as a standing rule ("always"): the rules saved after it.
async fn always(cs: Vec<Value>) -> usize {
    let w = World::new("", pile(cs));
    w.correct("t_a", "2026-11-18T10:00:00.000Z", SAID);
    let mut a = lesson(RULE, "", SAID);
    a["lessons"][0]["standing"] = "always".into();
    w.scan("t_a", "2026-11-18T12:00:00.000Z", a).await;
    w.rules().len()
}

#[tokio::test]
async fn always_is_saved_with_room() {
    assert_eq!(always(old("ticket", "saved", 299)).await, 1);
}

#[tokio::test]
async fn always_is_saved_when_full() {
    assert_eq!(always(old("ticket", "saved", 300)).await, 1);
}

#[tokio::test]
async fn once_is_noted_with_room() {
    let ids = ids(&noted(old("ticket", "saved", 299)).await);
    assert_eq!((ids.len(), ids[0].as_str(), ids[299].as_str()), (300, "saved0", "id1"));
}

#[tokio::test]
async fn once_is_noted_when_full_and_the_oldest_saved_one_goes() {
    let ids = ids(&noted(old("ticket", "saved", 300)).await);
    assert_eq!((ids.len(), ids[0].as_str(), ids[299].as_str()), (300, "saved1", "id1"));
}

/// 300 waiting: the oldest goes, not the new one.
#[tokio::test]
async fn with_only_waiting_ones_the_oldest_goes() {
    let ids = ids(&noted(old("ticket", "watching", 300)).await);
    assert_eq!((ids.len(), ids[0].as_str(), ids[299].as_str()), (300, "watching1", "id1"));
}

/// A mix: a saved one goes even when every waiting one is as old.
#[tokio::test]
async fn in_a_mix_a_saved_one_goes_before_any_waiting_one() {
    let mut cs = old("ticket", "watching", 298);
    cs.extend(old("ticket", "saved", 2));
    let ids = ids(&noted(cs).await);
    assert_eq!(ids.len(), 300);
    assert!(!ids.contains(&"saved0".to_string()) && ids.contains(&"saved1".to_string()));
    assert!(ids.contains(&"watching0".to_string()) && ids.contains(&"id1".to_string()));
}

/// Meeting lessons keep their order: a new one is compared with the saved ones, so waiting ones go first.
#[test]
fn a_meetings_lessons_still_drop_waiting_ones_first() {
    let mut cs = old("huddle", "saved", 2);
    cs.extend(old("huddle", "watching", 3));
    let mut p = pile(cs);
    learn::prune(&mut p, ms("2026-11-18T12:00:00.000Z"), 3);
    assert_eq!(learn::candidates(&p).iter().map(|c| s(c, "id")).collect::<Vec<_>>(), vec!["saved0", "saved1", "watching2"]);
}

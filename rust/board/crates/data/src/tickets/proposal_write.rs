//! The proposal card writes the ticket by itself (feature "Improve ux on apply ticket", t_20261205_25vm).
//!
//! When Claude's `propose_ticket` call succeeds in a run of a Backlog or Planning ticket, the run loop
//! (`runloop/once.rs`) writes the proposal's title and description into the ticket at once, on the server, so it
//! works with no browser open. What it wrote is kept in the ticket's `cardWrite`:
//! `{ uuid, at, text, title, important, before: { title, body, important }, original, keptTitle? }`
//! - `uuid`: the card that wrote it (its propose_ticket call's id, the card's id in the chat); the card shows "Ticket updated" and Undo.
//! - `text`: `text_key` of the description it wrote. A description that no longer matches was changed by someone
//!   else (the user, or Claude's update_ticket) since: the next card doesn't write, it records
//!   `skipped: { uuid, why: "edited" }` and shows "Update ticket".
//! - `title`, `important`: what the card left; Undo leaves a title changed after it alone.
//! - `before`: the title and description from just before this card, exactly as stored; Undo puts them back.
//! - `original`: the same snapshot from before the first card, kept across later cards, Undo and Restore: the newest
//!   written card's "Restore original" puts it back while the ticket is in Backlog or Planning. The first card always
//!   writes (that is how an interview's rough text becomes the plan): the board can't tell reliably whether the user
//!   edited the description between creating the ticket and the first card, so the original stays restorable instead.
//! - `title`: also tells a rename: when the ticket's title no longer matches it, the next card keeps the user's title
//!   and writes the rest; `keptTitle` then keeps it for the cards after (until Restore original brings the first title back).
//! - `same`: a card that found the ticket already saying it. A ticket with no `cardWrite` yet starts one here, so a
//!   later hand edit counts as one and Start work keeps it (`start_write`, the card route's action "auto").
//!
//! It never writes: outside Backlog and Planning, on a ticket that already did its work (those cards offer
//! follow-up work, `web/src/features/ticket/followUp.ts`), or when the proposal moves the ticket in its family
//! (`partOf`): then the card shows "Update ticket" as before.

use ckanban_core::jsnum::truthy;
use ckanban_core::ticket::Ticket;
use serde_json::{Map, Value, json};

use crate::index::text::js_trim;

/// The ticket field.
pub const FIELD: &str = "cardWrite";

/// A short key of a description (trimmed), to tell later edits: its UTF-8 length and FNV-1a hash.
pub fn text_key(body: &str) -> String {
    let t = js_trim(body);
    let mut h: u32 = 0x811c_9dc5;
    for b in t.bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{}:{h:08x}", t.len())
}

/// Why a card didn't write the ticket by itself.
#[derive(Debug, PartialEq, Eq)]
pub enum Skip {
    /// Not Backlog or Planning, or a ticket that already did its work.
    Status,
    /// The proposal moves the ticket in its family.
    Family,
    /// The description changed since the last card wrote it.
    Edited,
    /// The ticket already says this.
    Same,
}

fn s<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// The ticket's parent, as the card reads it (`parentLink`): `partOf`, else an old plan's `parentId`.
fn parent(m: &Map<String, Value>) -> Option<&str> {
    s(m, "partOf").filter(|p| !p.is_empty()).or_else(|| s(m, "parentId").filter(|p| !p.is_empty()))
}

/// `followUpState(t) !== undefined`: a plain ticket that came back from Review or Done, or ran before.
fn follow_up(m: &Map<String, Value>) -> bool {
    if truthy(m.get("main")) || truthy(m.get("tool")) {
        return false;
    }
    let was = m.get("reopenedFrom").and_then(|r| r.get("status")).and_then(Value::as_str).or_else(|| s(m, "status"));
    matches!(was, Some("done" | "review")) || m.get("runCount").and_then(Value::as_f64).is_some_and(|n| n > 0.0)
}

/// Apply proposed text, keeping a title the user renamed. Old star fields are only snapshot metadata.
fn text_patch(t: &Ticket, p: &Value, keep_title: bool) -> Map<String, Value> {
    let mut out = Map::new();
    let title = p.get("title").and_then(Value::as_str).filter(|x| !x.is_empty());
    let desc = p.get("description").and_then(Value::as_str).filter(|x| !x.is_empty());
    if let Some(x) = title.filter(|x| !keep_title && s(&t.meta, "title") != Some(*x)) {
        out.insert("title".into(), x.into());
    }
    if let Some(x) = desc.filter(|x| js_trim(x) != js_trim(&t.body)) {
        out.insert("body".into(), x.into());
    }
    out
}

/// The title and description as stored now, exactly.
fn snapshot(t: &Ticket) -> Value {
    json!({
        "title": t.meta.get("title").cloned().unwrap_or(Value::String(String::new())),
        "body": t.body,
        "important": truthy(t.meta.get("important")),
    })
}

/// `cardWrite.original`: the ticket's text from before the first card, kept across later cards, Undo and Restore.
/// A ticket with no `cardWrite` yet takes it now; one written before this was kept has none (nothing to restore).
fn original(t: &Ticket) -> Option<Value> {
    match t.meta.get(FIELD).and_then(Value::as_object) {
        None => Some(snapshot(t)),
        Some(c) => c.get("original").filter(|o| o.is_object()).cloned(),
    }
}

/// A new `cardWrite` that keeps the original.
fn record(t: &Ticket, mut c: Value) -> Value {
    if let Some(o) = original(t) {
        c["original"] = o;
    }
    c
}

/// The user renamed the ticket since the last card wrote it (or since an Undo or Restore; the title the board last
/// left is kept in `cardWrite.title`), or earlier (`keptTitle`: a rename sticks for the cards after it).
fn renamed(t: &Ticket) -> bool {
    let c = t.meta.get(FIELD);
    if c.is_none_or(Value::is_null) && super::from_link::renamed(&t.meta) {
        return true;
    }
    let left = c.and_then(|c| c.get("title")).and_then(Value::as_str);
    left.is_some_and(|l| s(&t.meta, "title").unwrap_or("") != l) || c.is_some_and(|c| truthy(c.get("keptTitle")))
}

/// The write itself, with its `cardWrite` (the snapshot for Undo). Empty when the ticket already says it.
fn written(t: &Ticket, p: &Value, uuid: &str, at: &str, keep_title: bool) -> Map<String, Value> {
    let mut out = text_patch(t, p, keep_title);
    if out.is_empty() {
        return out;
    }
    let body = out.get("body").and_then(Value::as_str).unwrap_or(&t.body).to_string();
    let title = out.get("title").or_else(|| t.meta.get("title")).cloned().unwrap_or(Value::String(String::new()));
    let important = truthy(t.meta.get("important"));
    let mut c = record(t, json!({ "uuid": uuid, "at": at, "text": text_key(&body), "title": title, "important": important, "before": snapshot(t) }));
    if keep_title {
        c["keptTitle"] = true.into();
    }
    out.insert(FIELD.into(), c);
    out
}

/// A card that found the ticket already saying it: recorded as `cardWrite.same`, so a later hand edit counts as one
/// (Start work then keeps it). A ticket with no `cardWrite` yet starts one here, with its text as the original.
fn same(t: &Ticket, uuid: &str, at: &str) -> Map<String, Value> {
    let c = match t.meta.get(FIELD).and_then(Value::as_object) {
        Some(c) => {
            let mut c = c.clone();
            c.insert("same".into(), uuid.into());
            Value::Object(c)
        }
        None => record(t, json!({ "at": at, "text": text_key(&t.body), "title": t.meta.get("title").cloned().unwrap_or(Value::String(String::new())), "important": truthy(t.meta.get("important")), "same": uuid })),
    };
    let mut out = Map::new();
    out.insert(FIELD.into(), c);
    out
}

/// What a card that just arrived writes into the ticket by itself, or why it doesn't. `p`: the parsed proposal
/// (`markers::parse_proposal`). Err(Edited) and Err(Same) come with the patch that records them. A title the user
/// renamed since the last card stays; the rest is written.
pub fn auto_write(t: &Ticket, p: &Value, uuid: &str, at: &str) -> Result<Map<String, Value>, (Skip, Map<String, Value>)> {
    let m = &t.meta;
    if !matches!(s(m, "status"), Some("backlog" | "planning")) || follow_up(m) {
        return Err((Skip::Status, Map::new()));
    }
    if let Some(to) = p.get("partOf")
        && to.as_str() != parent(m)
    {
        return Err((Skip::Family, Map::new()));
    }
    let keep_title = renamed(t);
    let last = m.get(FIELD).and_then(|c| c.get("text")).and_then(Value::as_str);
    if last.is_some_and(|k| k != text_key(&t.body)) {
        if text_patch(t, p, keep_title).is_empty() {
            return Err((Skip::Same, same(t, uuid, at)));
        }
        let mut c = m.get(FIELD).and_then(Value::as_object).cloned().unwrap_or_default();
        c.insert("skipped".into(), json!({ "uuid": uuid, "why": "edited" }));
        let mut out = Map::new();
        out.insert(FIELD.into(), Value::Object(c));
        return Err((Skip::Edited, out));
    }
    let out = written(t, p, uuid, at, keep_title);
    if out.is_empty() { Err((Skip::Same, same(t, uuid, at))) } else { Ok(out) }
}

/// The user's "Update ticket" on a card: the same write, whatever changed before (the family move is the card's
/// own step before this). Empty when the ticket already says it.
pub fn user_write(t: &Ticket, p: &Value, uuid: &str, at: &str) -> Map<String, Value> {
    written(t, p, uuid, at, false)
}

/// Start work on a card that hasn't written the ticket: the same write the card would have made by itself, so it
/// never goes over a hand edit (description or title) made since the last card. Empty when it doesn't write; a skip
/// is recorded as when the card arrived. A write keeps the `cardWrite` it replaced in `prev` (null: none), so Not now
/// in the start box, or an error, takes it back exactly (`unwrite`); the web tells its own write by `prev`.
pub fn start_write(t: &Ticket, p: &Value, uuid: &str, at: &str) -> Map<String, Value> {
    match auto_write(t, p, uuid, at) {
        Ok(mut patch) => {
            if let Some(Value::Object(c)) = patch.get_mut(FIELD) {
                // One level only: an earlier Start write's own `prev` isn't needed to take this one back.
                let mut prev = t.meta.get(FIELD).cloned().unwrap_or(Value::Null);
                if let Value::Object(p) = &mut prev {
                    p.remove("prev");
                }
                c.insert("prev".into(), prev);
            }
            patch
        }
        Err((_, patch)) => patch,
    }
}

/// Takes back Start work's write (`start_write`) after Not now or an error: the text from before it, exactly, and the
/// `cardWrite` it replaced, so the earlier card's Undo and Restore original work as before. Refused when it isn't the
/// newest write or the description changed since.
pub fn unwrite(t: &Ticket, uuid: &str) -> Result<Map<String, Value>, String> {
    // The move to Ready may have gone through after all (a lost reply): the work may already use this text.
    if !matches!(s(&t.meta, "status"), Some("backlog" | "planning")) {
        return Err("The ticket already moved on, so Start work's text stays. Edit it in the details instead.".into());
    }
    let c = t.meta.get(FIELD).filter(|c| c.get("uuid").and_then(Value::as_str) == Some(uuid) && c.get("prev").is_some());
    let (Some(c), Some(before)) = (c, c.and_then(|c| c.get("before")).and_then(Value::as_object)) else {
        return Err("Start work's change can't be taken back any more: the ticket changed since.".into());
    };
    if c.get("text").and_then(Value::as_str) != Some(text_key(&t.body).as_str()) {
        return Err("The description changed after Start work wrote it; it stays as it is.".into());
    }
    let mut out = put_back(t, c, before, false);
    out.insert(FIELD.into(), c.get("prev").cloned().unwrap_or(Value::Null));
    Ok(out)
}

/// The title and description of `snap`, exactly; a title changed after the record `c` left it stays,
/// and so does a title the user renamed earlier (keep_title).
fn put_back(t: &Ticket, c: &Value, snap: &Map<String, Value>, keep_title: bool) -> Map<String, Value> {
    let mut out = Map::new();
    // Records written before `title` was kept: restore it as before.
    if !keep_title && c.get("title").is_none_or(|w| t.meta.get("title") == Some(w)) {
        out.insert("title".into(), snap.get("title").cloned().unwrap_or(Value::String(String::new())));
    }
    out.insert("body".into(), snap.get("body").and_then(Value::as_str).unwrap_or("").into());
    out
}

/// Undo on the card `uuid`: the title and description from before it, exactly. Refused outside Backlog and
/// Planning (the work may have started from this text), when another card wrote since, or when the description
/// changed after this card wrote it (Undo would lose that change). A title changed after the card stays.
pub fn undo(t: &Ticket, uuid: &str, at: &str) -> Result<Map<String, Value>, String> {
    if !matches!(s(&t.meta, "status"), Some("backlog" | "planning")) {
        return Err("Undo works only while the ticket is in Backlog or Planning; the work may already use this text. Edit it in the details instead.".into());
    }
    let c = t.meta.get(FIELD).filter(|c| c.get("uuid").and_then(Value::as_str) == Some(uuid));
    let (Some(c), Some(before)) = (c, t.meta.get(FIELD).and_then(|c| c.get("before")).and_then(Value::as_object)) else {
        return Err("This card's change can't be undone any more: a newer card or an Undo changed the ticket since.".into());
    };
    if c.get("text").and_then(Value::as_str) != Some(text_key(&t.body).as_str()) {
        return Err("The description changed after this card wrote it, so Undo would lose that change. Edit it in the details instead.".into());
    }
    let mut out = put_back(t, c, before, false);
    let body = out.get("body").and_then(Value::as_str).unwrap_or("").to_string();
    // The restored text is the new starting point: the next card may write again. The remaining title is kept to
    // tell a later rename.
    let title = out.get("title").or_else(|| t.meta.get("title")).cloned().unwrap_or(Value::String(String::new()));
    let important = truthy(t.meta.get("important"));
    let mut rec = record(t, json!({ "at": at, "text": text_key(&body), "title": title, "important": important, "undone": uuid }));
    if truthy(c.get("keptTitle")) {
        rec["keptTitle"] = true.into();
    }
    out.insert(FIELD.into(), rec);
    Ok(out)
}

/// Whether the newest written card offers "Restore original": the text from before the first card differs from what
/// its Undo brings back (else Undo does the same). Tests only; the web decides the same in `offersRestore`.
#[cfg(test)]
pub fn restorable(c: &Value) -> bool {
    let (Some(o), Some(b)) = (c.get("original"), c.get("before")) else { return false };
    o.get("title") != b.get("title") || o.get("body") != b.get("body")
}

/// "Restore original" on the newest written card `uuid`, or the card the user just undid (its Undo brought back an
/// older card's text): the title and description from before the first card, exactly, with the same rules as
/// Undo (only in Backlog or Planning, only while that text is still there; a title changed by hand stays).
pub fn restore(t: &Ticket, uuid: &str, at: &str) -> Result<Map<String, Value>, String> {
    if !matches!(s(&t.meta, "status"), Some("backlog" | "planning")) {
        return Err("Restore works only while the ticket is in Backlog or Planning; the work may already use this text. Edit it in the details instead.".into());
    }
    let id = |k: &str, c: &Value| c.get(k).and_then(Value::as_str) == Some(uuid);
    let c = t.meta.get(FIELD).filter(|c| (id("uuid", c) && c.get("before").is_some()) || (id("undone", c) && !truthy(c.get("restored"))));
    let (Some(c), Some(o)) = (c, c.and_then(|c| c.get("original")).and_then(Value::as_object)) else {
        return Err("The original text can be brought back only from the newest card that wrote the ticket.".into());
    };
    if c.get("text").and_then(Value::as_str) != Some(text_key(&t.body).as_str()) {
        return Err("The description changed after this card wrote it, so restoring would lose that change. Edit it in the details instead.".into());
    }
    let keep_title = truthy(c.get("keptTitle"));
    let mut out = put_back(t, c, o, keep_title);
    let body = out.get("body").and_then(Value::as_str).unwrap_or("").to_string();
    let title = out.get("title").or_else(|| t.meta.get("title")).cloned().unwrap_or(Value::String(String::new()));
    let important = truthy(t.meta.get("important"));
    let mut rec = json!({ "at": at, "text": text_key(&body), "title": title, "important": important, "undone": uuid, "restored": true, "original": o });
    // The original title is back: later cards may name the ticket again, unless the user's own title stayed.
    if !out.contains_key("title") {
        rec["keptTitle"] = true.into();
    }
    out.insert(FIELD.into(), rec);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(meta: Value, body: &str) -> Ticket {
        Ticket { meta: meta.as_object().cloned().unwrap(), body: body.into() }
    }
    fn apply(t: &Ticket, p: &Map<String, Value>) -> Ticket {
        let mut n = t.clone();
        for (k, v) in p {
            if k == "body" {
                n.body = v.as_str().unwrap().into();
            } else {
                n.meta.insert(k.clone(), v.clone());
            }
        }
        n
    }
    fn prop(title: &str, desc: &str) -> Value {
        json!({ "title": title, "description": desc })
    }

    #[test]
    fn writes_in_planning_and_backlog_and_undo_restores_exactly() {
        for status in ["planning", "backlog"] {
            let t = ticket(json!({ "title": "Old", "status": status, "runCount": 0 }), "\nOld body\n\n  spaced  \n");
            let p = auto_write(&t, &prop("New", "New body"), "u1", "now").unwrap();
            assert_eq!(p["title"], "New");
            assert_eq!(p["body"], "New body");
            let after = apply(&t, &p);
            assert_eq!(after.meta[FIELD]["uuid"], "u1");
            let u = undo(&after, "u1", "later").unwrap();
            let back = apply(&after, &u);
            assert_eq!(back.body, t.body, "exact earlier text");
            assert_eq!(back.meta["title"], "Old");
            assert!(back.meta.get("important").is_none());
            // After Undo the next card writes again.
            assert!(auto_write(&back, &prop("Again", "Again body"), "u2", "x").is_ok());
            // The same card can't undo twice.
            assert!(undo(&back, "u1", "x").is_err());
        }
    }

    #[test]
    fn never_writes_review_done_in_progress_or_follow_up() {
        for status in ["review", "done", "in_progress", "ready"] {
            let t = ticket(json!({ "title": "Old", "status": status }), "b");
            assert_eq!(auto_write(&t, &prop("N", "n"), "u", "x").unwrap_err().0, Skip::Status);
        }
        let reopened = ticket(json!({ "title": "Old", "status": "planning", "reopenedFrom": { "status": "done" } }), "b");
        assert_eq!(auto_write(&reopened, &prop("N", "n"), "u", "x").unwrap_err().0, Skip::Status);
        let ran = ticket(json!({ "title": "Old", "status": "planning", "runCount": 2 }), "b");
        assert_eq!(auto_write(&ran, &prop("N", "n"), "u", "x").unwrap_err().0, Skip::Status);
        // A main ticket's card updates its own plan, also after runs.
        let main = ticket(json!({ "title": "Old", "status": "planning", "main": true, "runCount": 2 }), "b");
        assert!(auto_write(&main, &prop("N", "n"), "u", "x").is_ok());
    }

    #[test]
    fn skips_after_a_hand_edit_and_records_it() {
        let t = ticket(json!({ "title": "Old", "status": "planning" }), "Old");
        let after = apply(&t, &auto_write(&t, &prop("New", "Written"), "u1", "x").unwrap());
        let edited = Ticket { body: "Written, then my own words".into(), ..after.clone() };
        let (why, rec) = auto_write(&edited, &prop("Newer", "Newer body"), "u2", "y").unwrap_err();
        assert_eq!(why, Skip::Edited);
        assert!(!rec.contains_key("body") && !rec.contains_key("title"));
        assert_eq!(rec[FIELD]["skipped"], json!({ "uuid": "u2", "why": "edited" }));
        // Undo of the earlier card would lose the edit: refused.
        assert!(undo(&edited, "u1", "z").is_err());
        // Whitespace around the text isn't an edit.
        let spaced = Ticket { body: "\n  Written \n".into(), ..after };
        assert!(auto_write(&spaced, &prop("Newer", "Newer body"), "u2", "y").is_ok());
    }

    #[test]
    fn skips_a_family_move_and_keeps_same_parent() {
        let t = ticket(json!({ "title": "Old", "status": "planning", "partOf": "t_a" }), "b");
        assert_eq!(auto_write(&t, &json!({ "title": "N", "description": "n", "partOf": "t_b" }), "u", "x").unwrap_err().0, Skip::Family);
        assert_eq!(auto_write(&t, &json!({ "title": "N", "description": "n", "partOf": null }), "u", "x").unwrap_err().0, Skip::Family);
        assert!(auto_write(&t, &json!({ "title": "N", "description": "n", "partOf": "t_a" }), "u", "x").is_ok());
        let alone = ticket(json!({ "title": "Old", "status": "planning" }), "b");
        assert!(auto_write(&alone, &json!({ "title": "N", "description": "n", "partOf": null }), "u", "x").is_ok());
    }

    #[test]
    fn same_text_writes_nothing_and_user_write_records_undo() {
        let t = ticket(json!({ "title": "T", "status": "planning" }), "Body\n");
        assert_eq!(auto_write(&t, &prop("T", "Body"), "u", "x").unwrap_err().0, Skip::Same);
        let review = ticket(json!({ "title": "T", "status": "review", "important": true }), "Body");
        let p = user_write(&review, &prop("T2", "Body 2"), "u9", "x");
        let mut after = apply(&review, &p);
        // Undo only while it is being shaped again.
        assert!(undo(&after, "u9", "y").is_err());
        after.meta.insert("status".into(), "planning".into());
        let back = apply(&after, &undo(&after, "u9", "y").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.body.as_str(), back.meta["important"].as_bool()), (Some("T"), "Body", Some(true)));
    }

    #[test]
    fn undo_only_while_shaping_and_keeps_later_renames_and_stars() {
        let t = ticket(json!({ "title": "Old", "status": "planning" }), "Old");
        let after = apply(&t, &auto_write(&t, &json!({ "title": "New", "description": "New body", "important": true }), "u1", "x").unwrap());
        for status in ["ready", "in_progress", "review", "done"] {
            let mut moved = after.clone();
            moved.meta.insert("status".into(), status.into());
            assert!(undo(&moved, "u1", "y").is_err(), "{status}");
        }
        let mut renamed = after.clone();
        renamed.meta.insert("title".into(), "My own title".into());
        renamed.meta.insert("important".into(), false.into());
        let back = apply(&renamed, &undo(&renamed, "u1", "y").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.body.as_str(), back.meta["important"].as_bool()), (Some("My own title"), "Old", Some(false)));
        let back = apply(&after, &undo(&after, "u1", "y").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.meta.get("important")), (Some("Old"), None));
    }

    #[test]
    fn original_survives_two_cards_and_restore_brings_it_back() {
        let t = ticket(json!({ "title": "Mine", "status": "planning", "important": false }), "My own words\n  exactly ");
        let one = apply(&t, &auto_write(&t, &prop("Plan 1", "Body 1"), "u1", "a").unwrap());
        // Card 1's Undo brings back the original anyway: no separate Restore yet.
        assert!(!restorable(&one.meta[FIELD]));
        let two = apply(&one, &auto_write(&one, &json!({ "title": "Plan 2", "description": "Body 2", "important": true }), "u2", "b").unwrap());
        assert!(restorable(&two.meta[FIELD]));
        // Only the newest written card restores.
        assert!(restore(&two, "u1", "c").is_err());
        let three = apply(&two, &auto_write(&two, &prop("Plan 3", "Body 3"), "u3", "c").unwrap());
        let back = apply(&three, &restore(&three, "u3", "d").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.body.as_str(), back.meta["important"].as_bool()), (Some("Mine"), t.body.as_str(), Some(false)));
        // After Restore the next card writes again, and the original is still kept.
        assert_eq!(back.meta[FIELD]["original"]["body"], t.body.as_str());
        let four = apply(&back, &auto_write(&back, &prop("Plan 4", "Body 4"), "u4", "e").unwrap());
        assert_eq!(four.meta[FIELD]["original"]["body"], t.body.as_str());
        // Undo keeps it too.
        let undone = apply(&four, &undo(&four, "u4", "f").unwrap());
        assert_eq!(undone.meta[FIELD]["original"]["title"], "Mine");
        // Never over a hand edit, never outside Backlog/Planning.
        let edited = Ticket { body: "Body 3 plus my edit".into(), ..three.clone() };
        assert!(restore(&edited, "u3", "d").is_err());
        let mut ready = three.clone();
        ready.meta.insert("status".into(), "ready".into());
        assert!(restore(&ready, "u3", "d").is_err());
        // A title renamed by hand after the card stays.
        let mut renamed = three;
        renamed.meta.insert("title".into(), "Renamed".into());
        assert_eq!(apply(&renamed, &restore(&renamed, "u3", "d").unwrap()).meta["title"], "Renamed");
    }

    #[test]
    fn keeps_a_title_renamed_by_hand() {
        let t = ticket(json!({ "title": "Old", "status": "planning" }), "Old");
        let one = apply(&t, &auto_write(&t, &prop("Card title", "Body 1"), "u1", "a").unwrap());
        let mut renamed = one.clone();
        renamed.meta.insert("title".into(), "My title".into());
        let p = auto_write(&renamed, &prop("Card title 2", "Body 2"), "u2", "b").unwrap();
        assert!(!p.contains_key("title"));
        assert_eq!(p["body"], "Body 2");
        assert_eq!(p[FIELD]["keptTitle"], true);
        let two = apply(&renamed, &p);
        assert_eq!(two.meta["title"], "My title");
        // Undo of card 2 keeps the rename too.
        assert_eq!(apply(&two, &undo(&two, "u2", "c").unwrap()).meta["title"], "My title");
        // The next card still keeps it (cardWrite.title is the user's now) ...
        let three = auto_write(&two, &prop("Card title 3", "Body 3"), "u3", "c").unwrap();
        assert!(!three.contains_key("title"));
        // ... a card that only changes the title writes nothing.
        assert_eq!(auto_write(&two, &prop("Card title 3", "Body 2"), "u3", "c").unwrap_err().0, Skip::Same);
        // After an Undo, a rename is told too.
        let mut after_undo = apply(&one, &undo(&one, "u1", "d").unwrap());
        after_undo.meta.insert("title".into(), "Mine again".into());
        assert!(!auto_write(&after_undo, &prop("X", "Y"), "u4", "e").unwrap().contains_key("title"));
        // "Update ticket" is the user's own choice: it writes the title.
        assert_eq!(user_write(&renamed, &prop("Card title 2", "Body 2"), "u2", "b")["title"], "Card title 2");
    }

    #[test]
    fn the_first_card_keeps_the_name_the_user_gave_a_link_ticket() {
        let link = json!({ "url": "https://a.b/c", "title": "Slack link" });
        for (title, want) in [("Slack link", "Reply to Mei Ling"), ("Mei Ling", "Mei Ling")] {
            let t = ticket(json!({ "status": "planning", "title": title, "fromLink": link }), "https://a.b/c");
            let next = apply(&t, &auto_write(&t, &prop("Reply to Mei Ling", "plan"), "u1", "2026-12-22").unwrap());
            assert_eq!(next.meta["title"], want);
            let again = apply(&next, &auto_write(&next, &prop("Other", "plan 2"), "u2", "2026-12-22").unwrap());
            assert_eq!(again.meta["title"], if title == want { "Mei Ling" } else { "Other" });
        }
    }

    #[test]
    fn a_same_card_is_recorded_so_start_keeps_a_later_edit() {
        let t = ticket(json!({ "title": "T", "status": "planning" }), "Body");
        let (why, rec) = auto_write(&t, &prop("T", "Body"), "u1", "a").unwrap_err();
        assert_eq!(why, Skip::Same);
        assert_eq!(rec[FIELD]["same"], "u1");
        assert_eq!(rec[FIELD]["original"]["body"], "Body");
        let edited = Ticket { body: "Body with my edit".into(), ..apply(&t, &rec) };
        // Start work on that card writes nothing over the edit, and records why.
        let p = start_write(&edited, &prop("T", "Body"), "u1", "b");
        assert!(!p.contains_key("body") && !p.contains_key("title"));
        assert_eq!(p[FIELD]["skipped"], json!({ "uuid": "u1", "why": "edited" }));
        // A card skipped for its status, then moved back to Planning, after a written card and a hand edit: same.
        let one = apply(&t, &auto_write(&t, &prop("T1", "Body 1"), "u1", "a").unwrap());
        let edited = Ticket { body: "Body 1 plus mine".into(), ..one };
        assert!(!start_write(&edited, &prop("T2", "Body 2"), "u2", "b").contains_key("body"));
        // Unedited: Start writes the card, with Undo.
        let fresh = ticket(json!({ "title": "T", "status": "planning" }), "Rough");
        let p = start_write(&fresh, &prop("T2", "Body 2"), "u2", "b");
        assert_eq!((p["body"].as_str(), p[FIELD]["uuid"].as_str()), (Some("Body 2"), Some("u2")));
        // A same card after a write keeps that write's Undo.
        let w = apply(&fresh, &p);
        let (_, rec) = auto_write(&w, &prop("T2", "Body 2"), "u3", "c").unwrap_err();
        assert_eq!((rec[FIELD]["uuid"].as_str(), rec[FIELD]["same"].as_str()), (Some("u2"), Some("u3")));
        assert!(undo(&apply(&w, &rec), "u2", "d").is_ok());
    }

    #[test]
    fn restore_after_undoing_the_newest_card() {
        let t = ticket(json!({ "title": "Mine", "status": "planning" }), "Original");
        let one = apply(&t, &auto_write(&t, &prop("P1", "B1"), "u1", "a").unwrap());
        let two = apply(&one, &auto_write(&one, &prop("P2", "B2"), "u2", "b").unwrap());
        let undone = apply(&two, &undo(&two, "u2", "c").unwrap());
        assert_eq!(undone.body, "B1");
        let back = apply(&undone, &restore(&undone, "u2", "d").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.body.as_str()), (Some("Mine"), "Original"));
        // Once restored, not again; never over a hand edit.
        assert!(restore(&back, "u2", "e").is_err());
        let edited = Ticket { body: "B1 and mine".into(), ..undone };
        assert!(restore(&edited, "u2", "e").is_err());
    }

    #[test]
    fn restore_keeps_a_title_renamed_by_hand() {
        let t = ticket(json!({ "title": "Mine", "status": "planning" }), "Original");
        let one = apply(&t, &auto_write(&t, &prop("Card1", "B1"), "u1", "a").unwrap());
        let mut renamed = one;
        renamed.meta.insert("title".into(), "MyRename".into());
        let two = apply(&renamed, &auto_write(&renamed, &prop("Card2", "B2"), "u2", "b").unwrap());
        let back = apply(&two, &restore(&two, "u2", "c").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.body.as_str()), (Some("MyRename"), "Original"));
    }

    #[test]
    fn start_write_is_taken_back_exactly() {
        let t = ticket(json!({ "title": "Mine", "status": "planning", "partOf": "t_a" }), "Original");
        let one = apply(&t, &auto_write(&t, &prop("P1", "B1"), "u1", "a").unwrap());
        let two = apply(&one, &auto_write(&one, &prop("P2", "B2"), "u2", "b").unwrap());
        // Card 3 was skipped (family move); Start writes it, then Not now.
        let p = start_write(&two, &prop("P3", "B3"), "u3", "c");
        assert_eq!(p[FIELD]["prev"], two.meta[FIELD]);
        let three = apply(&two, &p);
        let back = apply(&three, &unwrite(&three, "u3").unwrap());
        assert_eq!((back.meta["title"].as_str(), back.body.as_str()), (Some("P2"), "B2"));
        assert_eq!(back.meta[FIELD], two.meta[FIELD], "the earlier card's record, exactly");
        assert!(undo(&back, "u2", "d").is_ok());
        assert!(restore(&back, "u2", "d").is_ok());
        // A first card: no record before, so none after.
        let p = start_write(&t, &prop("P1", "B1"), "u1", "a");
        let first = apply(&t, &p);
        assert_eq!(unwrite(&first, "u1").unwrap()[FIELD], Value::Null);
        // The card's own earlier write (no prev) isn't Start's: refused, and after a hand edit too.
        assert!(unwrite(&one, "u1").is_err());
        let edited = Ticket { body: "B3 and mine".into(), ..three };
        assert!(unwrite(&edited, "u3").is_err());
        // Not once the move to Ready went through.
        let mut ready = apply(&two, &start_write(&two, &prop("P3", "B3"), "u3", "c"));
        ready.meta.insert("status".into(), "ready".into());
        assert!(unwrite(&ready, "u3").is_err());
        // prev doesn't nest.
        let again = apply(&ready, &start_write(&ready, &prop("P4", "B4"), "u4", "d"));
        assert!(again.meta[FIELD]["prev"].get("prev").is_none());
    }

    #[test]
    fn key_is_stable() {
        assert_eq!(text_key("  abc \n"), text_key("abc"));
        assert_ne!(text_key("abc"), text_key("abd"));
        assert_eq!(text_key(""), "0:811c9dc5");
    }
}

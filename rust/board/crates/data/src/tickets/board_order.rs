//! `PUT /api/profiles`: the user's own order of the boards (`board-order.json`), saved whole in one call together with the
//! moved board's "Less used" change. `DataDir::list_profiles` reads it, so every list of boards follows.

use std::path::Path;

use ckanban_core::DataDir;
use ckanban_core::datafile::{formats, write_json};
use ckanban_core::home::BOARD_ORDER_FILE;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::routes::{Reply, Req, Writes};
use super::writer::{Refusal, bad};
use crate::team::{ai_rows, own_board};

/// One change of the order at a time. Taken before `ai_rows::PROFILE_WRITES`, never after it.
static ORDER_WRITES: Mutex<()> = Mutex::new(());

fn write(root: &Path, order: &[String]) -> Result<(), Refusal> {
    write_json(&root.join(BOARD_ORDER_FILE), &json!({ "order": order }), formats::BOARD_ORDER).map_err(|e| (500, format!("Couldn't save the order: {e}")))
}

/// The user's boards as listed now, main boards first, each with whether it is in Less used.
fn listed(data: &DataDir) -> Result<Vec<(String, bool)>, Refusal> {
    let all = data.user_boards().map_err(|e| (500, format!("Couldn't read the boards: {e}")))?;
    let mut out: Vec<(String, bool)> = all.iter().filter_map(|p| Some((p.slug()?.to_string(), p.record.get("lessUsed") == Some(&Value::Bool(true))))).collect();
    out.sort_by_key(|b| b.1);
    Ok(out)
}

/// Only `slug` goes elsewhere: into the group `low`, after the nearest board above it in the order the page sent, else
/// before the nearest one under it. So a move made on another device meanwhile stays, and so does a board this page didn't
/// know of.
fn moved_to(now: &[(String, bool)], sent: &[String], slug: &str, low: bool) -> Vec<String> {
    let rest: Vec<&(String, bool)> = now.iter().filter(|b| b.0 != slug).collect();
    let place = |s: &String| rest.iter().position(|b| b.0 == *s && b.1 == low);
    let i = sent.iter().position(|s| s == slug).unwrap_or(sent.len());
    let above = sent[..i].iter().rev().find_map(place).map(|at| at + 1);
    let under = || sent.iter().skip(i + 1).find_map(place);
    let end = || rest.iter().filter(|b| low || !b.1).count();
    let at = above.or_else(under).unwrap_or_else(end);
    let mut out: Vec<String> = rest.iter().map(|b| b.0.clone()).collect();
    out.insert(at, slug.to_string());
    out
}

/// A new board may take the slug of a deleted one: it goes last, not to that one's old place.
pub(super) fn forget_place(root: &Path, slug: &str) {
    let _l = ORDER_WRITES.lock();
    let mut order = DataDir::new(root.to_path_buf()).board_order();
    let had = order.len();
    order.retain(|s| s != slug);
    if order.len() != had
        && let Err(e) = write(root, &order)
    {
        eprintln!("[boards] {slug}: its old place stays: {}", e.1);
    }
}

/// `{order: slugs, board: slug, lessUsed?: boolean}`: `board` is the one that moved, `order` the whole order after it,
/// `lessUsed` its group when that changed.
pub(super) fn save(w: &Writes, req: &Req) -> Result<Reply, Refusal> {
    req.no_strangers("Changing the order of the boards")?;
    let b: Map<String, Value> = serde_json::from_slice(&req.body).map_err(|_| bad("invalid JSON body"))?;
    let mut sent: Vec<String> = Vec::new();
    for v in b.get("order").and_then(Value::as_array).ok_or_else(|| bad("order must be the list of the boards' slugs"))? {
        let slug = v.as_str().filter(|s| !s.is_empty()).ok_or_else(|| bad("order must be the list of the boards' slugs"))?;
        if !sent.iter().any(|s| s == slug) {
            sent.push(slug.to_string());
        }
    }
    let slug = b.get("board").and_then(Value::as_str).filter(|s| sent.iter().any(|x| x == s)).ok_or_else(|| bad("board must be the moved board's slug, one of order"))?;
    let low = match b.get("lessUsed") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_bool().ok_or_else(|| bad("lessUsed must be true or false"))?),
    };

    let root = w.tickets.root().to_path_buf();
    let data = DataDir::new(root.clone());
    if let Some(why) = data.profile(slug).and_then(|p| own_board::refusal(&p.record.0, "moved in the list of boards")) {
        return Err((409, why));
    }
    let _l = ORDER_WRITES.lock();
    let now = listed(&data)?;
    let before: Vec<String> = now.iter().map(|b| b.0.clone()).collect();
    // Deleted during the drag: there is nothing left to move.
    let (Some(was_low), Some(was)) = (now.iter().find(|b| b.0 == slug).map(|b| b.1), data.profile(slug).map(|p| p.record.0)) else {
        return Ok(Reply::Json(200, json!({ "order": before })));
    };
    let on = low.unwrap_or(was_low);
    let next = moved_to(&now, &sent, slug, on);
    let flag = |on: bool| {
        let mut p = was.clone();
        p.insert("lessUsed".into(), on.into());
        p
    };
    if on != was_low {
        ai_rows::save_profile_changes(&root, slug, &was, &flag(on)).map_err(|e| (e.status, e.message))?;
    }
    if next != data.board_order()
        && let Err(e) = write(&root, &next)
    {
        // Both or neither: the board goes back to the group it was in.
        if on != was_low
            && let Err(back) = ai_rows::save_profile_changes(&root, slug, &flag(on), &flag(was_low))
        {
            eprintln!("[boards] {slug}: it stays in its new group without the order: {}", back.message);
        }
        return Err(e);
    }
    // Every open page reads the list again on this.
    let profile = data.profile(slug).map_or(was, |p| p.record.0);
    let name = profile.get("name").and_then(Value::as_str).unwrap_or(slug).to_string();
    w.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": profile }));
    if req.live.is_some() && (on != was_low || next != before) {
        let to = if on == was_low { "elsewhere in the order" } else if on { "to Less used" } else { "to the main boards" };
        w.tickets.log_change(req.live.as_ref(), &format!("Moved the board \"{name}\" {to}"));
    }
    Ok(Reply::Json(200, json!({ "order": next })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    /// `now` with the Less used boards after "|".
    fn moved(now: &str, sent: &str, slug: &str, low: bool) -> String {
        let cut = list(now).iter().position(|s| s == "|").unwrap_or(usize::MAX);
        let now: Vec<(String, bool)> = list(now).into_iter().enumerate().filter(|(_, s)| s != "|").map(|(i, s)| (s, i > cut)).collect();
        moved_to(&now, &list(sent), slug, low).join(" ")
    }

    #[test]
    fn only_the_moved_board_goes_elsewhere() {
        assert_eq!(moved("a b c", "c a b", "c", false), "c a b");
        assert_eq!(moved("a b c", "b c a", "a", false), "b c a");
        // Another device moved c to the top before this drag of d was dropped: both moves stay.
        assert_eq!(moved("c a b d", "d a b c", "d", false), "c d a b");
        // Deleted or made during the drag: the one that is gone is passed over, the new one stays last.
        assert_eq!(moved("a b c new", "b gone a c", "a", false), "b a c new");
        assert_eq!(moved("a b c new", "b c a", "a", false), "b c a new");
    }

    #[test]
    fn a_board_enters_the_other_group_where_it_was_dropped() {
        assert_eq!(moved("a b | x y", "b a x y", "a", true), "b a x y");
        assert_eq!(moved("a b | x y", "b x a y", "a", true), "b x a y");
        assert_eq!(moved("a b | x y", "a b y x", "y", false), "a b y x");
        // The first one in the group, and the last board that leaves the main ones.
        assert_eq!(moved("a b", "b a", "a", true), "b a");
        assert_eq!(moved("a | x", "x a", "x", false), "x a");
        assert_eq!(moved("| x y", "y x", "y", false), "y x");
    }
}

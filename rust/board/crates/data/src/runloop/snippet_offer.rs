//! "Save these steps?": the way of working a user described on a ticket, and the offer to save it as a snippet when
//! they asked for the same one before.
//!
//! - `wayOfWorking` on a ticket: one plain line from a run's result line (`way`). A later result without one keeps it.
//! - `snippetOffer` on a ticket: its one offer (`propose_snippet`), `{state, name, text, earlierId, earlierTitle,
//!   earlierAt, madeAt, at?}`. `at` is set as the run that made it ends done, so the card comes after its reply.
//! - `snippet-declines.json` (data folder root): the offers the user pressed Not now on, for all boards.
//!
//! Nothing here reads a chat or another ticket's file: the earlier tickets come from the board's list in memory.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ckanban_core::datafile::{formats, write_json};
use serde_json::{Map, Value, json};

use crate::index::ticket::Tk;
use crate::runs::result::RunResult;
use crate::tickets::files;
use crate::tickets::writer::{Refusal, Tickets, bad, now};

/// The longest steps an offer may hold: general instructions, not a document.
const MAX_STEPS: usize = 4000;
/// What one look lists at most, the closest in words first; the rest is counted.
const MAX_SNIPPETS: usize = 25;
const MAX_DECLINED: usize = 20;
const MAX_EARLIER: usize = 15;
const CLIP: usize = 500;
/// Turned-down offers kept, the newest: one tap each, so this is years of them.
const MAX_KEPT: usize = 500;

/// One answer or decline at a time, so two presses (or two windows) make one snippet.
static ANSWERS: Mutex<()> = Mutex::new(());

fn st<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn is_tool(t: &Map<String, Value>) -> bool {
    ckanban_core::jsnum::truthy(t.get("tool"))
}

/// What a finished run writes on the ticket, None for nothing: its way of working (never cleared), and when its open
/// offer may show. A tool ticket's instructions come from an AI, so it keeps neither.
pub fn patch(ticket: &Map<String, Value>, result: Option<&RunResult>, at: &str) -> Option<Map<String, Value>> {
    let result = result?;
    if is_tool(ticket) {
        return None;
    }
    let mut p = Map::new();
    if let Some(way) = result.way.as_deref().filter(|w| ticket.get("wayOfWorking").and_then(Value::as_str) != Some(*w)) {
        p.insert("wayOfWorking".into(), way.into());
    }
    if result.status == "done"
        && let Some(offer) = ticket.get("snippetOffer").filter(|o| o.is_object() && o.get("at").is_none())
    {
        let mut offer = offer.clone();
        offer["at"] = at.into();
        p.insert("snippetOffer".into(), offer);
    }
    (!p.is_empty()).then_some(p)
}

fn declines_file(root: &Path) -> PathBuf {
    root.join("snippet-declines.json")
}

/// The turned-down offers, oldest first; none when the file can't be read.
pub fn declines(root: &Path) -> Vec<Value> {
    std::fs::read(declines_file(root)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// The turned-down offers, for a write that replaces the file. A file that isn't a list (damaged, or a bad edit by
/// hand) is copied beside it first, so its entries are never lost; one that can't be opened or copied refuses the write.
fn declines_to_change(root: &Path) -> Result<Vec<Value>, Refusal> {
    let file = declines_file(root);
    let refuse = |e: std::io::Error| (500, format!("Not now wasn't saved: {} can't be read ({e})", file.display()));
    let bytes = match std::fs::read(&file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r.map_err(refuse)?,
    };
    if let Ok(list) = serde_json::from_slice(&bytes) {
        return Ok(list);
    }
    let copy = root.join(format!("snippet-declines.unreadable-{}.json", now().replace(':', "-")));
    std::fs::copy(&file, &copy).map_err(refuse)?;
    eprintln!("[board] {} can't be read; kept a copy as {}", file.display(), copy.display());
    Ok(Vec::new())
}

/// Lowercase words of 4 letters or more, for ordering what a look lists.
fn words(text: &str) -> std::collections::HashSet<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() > 3).map(str::to_string).collect()
}

/// The closest to `steps` in words first; equal ones keep their order.
fn closest(mut rows: Vec<Value>, key: &str, steps: &str, max: usize) -> (Vec<Value>, usize) {
    let want = words(steps);
    rows.sort_by_cached_key(|r| std::cmp::Reverse(words(st(r, key)).intersection(&want).count()));
    let more = rows.len().saturating_sub(max);
    rows.truncate(max);
    for r in &mut rows {
        let text = st(r, key);
        if text.chars().count() > CLIP {
            r[key] = format!("{}…", text.chars().take(CLIP).collect::<String>()).into();
        }
    }
    (rows, more)
}

fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Changes when a snippet or a turned-down offer does: an offer names the code of the lists it was compared with.
fn code(snippets: &[Value], declined: &[Value]) -> String {
    let mut h = DefaultHasher::new();
    for (tag, list) in [("s", snippets), ("d", declined)] {
        for r in list {
            (tag, st(r, "name"), st(r, "text")).hash(&mut h);
        }
    }
    format!("{:08x}", h.finish() as u32)
}

/// Whether the user turned down the way of working ticket `id` of board `slug` stands for.
fn turned_down(declined: &[Value], slug: &str, id: &str) -> bool {
    declined.iter().any(|d| st(d, "board") == slug && (st(d, "ticketId") == id || st(d, "earlierId") == id))
}

fn can_offer(t: &Tk) -> Result<(), Refusal> {
    if is_tool(&t.json) {
        return Err((403, "this is a tool ticket: the user doesn't see its chat, so it offers no snippet".into()));
    }
    if t.get("snippetOffer").is_some_and(Value::is_object) {
        return Err((409, "this ticket already had its one offer; carry on without another".into()));
    }
    Ok(())
}

fn steps_of(input: &Map<String, Value>) -> Result<String, Refusal> {
    let steps = input.get("steps").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if steps.is_empty() {
        return Err(bad("steps is required: the way of working in general words"));
    }
    if steps.chars().count() > MAX_STEPS {
        return Err(bad(format!("steps is too long (max {MAX_STEPS} characters): keep only the general way of working")));
    }
    Ok(steps)
}

/// `propose_snippet`'s first call: what the offer has to be compared with. Saves nothing.
pub fn look(tickets: &Tickets, root: &Path, slug: &str, id: &str, input: &Map<String, Value>) -> Result<Value, Refusal> {
    let me = tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
    can_offer(&me)?;
    let steps = steps_of(input)?;
    // As the page's list does: on a new data folder the starters come first, so the code covers them.
    files::add_starter_snippets(root, &tickets.bus);
    let (snippets, declined) = (files::list_snippets(root, Some(slug)), declines(root));
    // The board's tickets in memory, newest first; only the few with a saved way of working are kept.
    let mut earlier: Vec<Value> = tickets
        .list(slug)
        .tickets
        .iter()
        .filter(|t| t.id != id && !is_tool(&t.json) && !turned_down(&declined, slug, &t.id))
        .filter_map(|t| {
            let way = t.get("wayOfWorking").and_then(Value::as_str).filter(|w| !w.is_empty())?;
            Some(json!({ "id": t.id, "title": t.title, "createdAt": t.get("createdAt"), "way": way }))
        })
        .collect();
    earlier.sort_by(|a, b| st(b, "createdAt").cmp(st(a, "createdAt")));
    let code = code(&snippets, &declined);
    let row = |r: &Value| json!({ "name": st(r, "name"), "text": st(r, "text") });
    let (snippets, more_snippets) = closest(snippets.iter().map(row).collect(), "text", &steps, MAX_SNIPPETS);
    let (declined, more_declined) = closest(declined.iter().rev().map(row).collect(), "text", &steps, MAX_DECLINED);
    let (earlier, more_earlier) = closest(earlier, "way", &steps, MAX_EARLIER);
    Ok(json!({
        "code": code, "earlier": earlier, "snippets": snippets, "declined": declined,
        "more": { "earlier": more_earlier, "snippets": more_snippets, "declined": more_declined },
    }))
}

/// `propose_snippet`'s second call: keeps the ticket's one offer.
pub fn offer(tickets: &Tickets, root: &Path, slug: &str, id: &str, input: &Map<String, Value>) -> Result<Value, Refusal> {
    let me = tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
    can_offer(&me)?;
    let steps = steps_of(input)?;
    let earlier_id = input.get("earlierTicket").and_then(Value::as_str).unwrap_or("").trim();
    if earlier_id.is_empty() {
        return Err(bad("earlierTicket is required: the id of the earlier ticket where the user asked for the same steps"));
    }
    if earlier_id == id {
        return Err(bad("earlierTicket must be a different ticket than this one"));
    }
    let earlier = tickets.get(slug, earlier_id).ok_or_else(|| (404, format!("earlier ticket {earlier_id} not found on this board")))?;
    if is_tool(&earlier.json) {
        return Err(bad(format!("{earlier_id} is a tool ticket: an AI wrote it, so the user didn't ask for the steps there")));
    }
    let (snippets, declined) = (files::list_snippets(root, Some(slug)), declines(root));
    if input.get("checked").and_then(Value::as_str) != Some(code(&snippets, &declined).as_str()) {
        return Err((409, "the snippets or turned-down offers weren't checked, or changed since: call it with only steps first, compare them, then send the new code as checked".into()));
    }
    let same = |r: &Value| squash(st(r, "text")) == squash(&steps);
    if let Some(s) = snippets.iter().find(|s| same(s)) {
        return Err((409, format!("the snippet @{} already holds these steps; offer nothing", st(s, "name"))));
    }
    if declined.iter().any(same) || turned_down(&declined, slug, earlier_id) {
        return Err((409, "the user already pressed Not now on an offer for this way of working; offer nothing".into()));
    }
    let (name, text, _) = files::check_snippet(root, &json!({ "name": input.get("name"), "text": steps }))?;
    let made = json!({
        "state": "open", "name": name, "text": text, "earlierId": earlier.id, "earlierTitle": earlier.title,
        "earlierAt": earlier.get("createdAt").cloned().unwrap_or(Value::Null), "madeAt": now(),
    });
    // Checked again with the write, under the board's lock: two calls at once keep one offer.
    tickets.update_with(slug, id, |meta| {
        if meta.get("snippetOffer").is_some_and(Value::is_object) {
            return Err((409, "this ticket already had its one offer; carry on without another".into()));
        }
        let mut p = Map::new();
        p.insert("snippetOffer".into(), made.clone());
        Ok(p)
    })?;
    Ok(made)
}

fn set_offer(tickets: &Tickets, slug: &str, id: &str, offer: Value) -> Result<std::sync::Arc<Tk>, Refusal> {
    let mut p = Map::new();
    p.insert("snippetOffer".into(), offer);
    tickets.patch(slug, id, p)
}

/// The user's answer. `saved` makes the snippet (for all boards, under `name` when they changed it); when one for all
/// boards already holds these steps, that one is used and the offer takes its name. `dismissed` is Not now: it hides
/// the offer and remembers it, and never deletes a snippet, even one this offer wrote before the board stopped midway
/// (the user may be using it). The same answer twice changes nothing.
pub fn answer(tickets: &Tickets, root: &Path, slug: &str, id: &str, input: &Map<String, Value>) -> Result<std::sync::Arc<Tk>, Refusal> {
    let state = match input.get("state").and_then(Value::as_str) {
        Some(s @ ("saved" | "dismissed")) => s,
        _ => return Err(bad("state must be saved or dismissed")),
    };
    let _g = ANSWERS.lock().unwrap_or_else(|e| e.into_inner());
    let t = tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
    let Some(mut offer) = t.get("snippetOffer").filter(|o| o.is_object()).cloned() else {
        return Err((404, "This ticket has no steps to save.".into()));
    };
    match st(&offer, "state") {
        was if was == state => return Ok(t),
        "saved" => return Err((409, "These steps were already saved.".into())),
        "dismissed" => return Err((409, "You already pressed Not now on these steps.".into())),
        _ => {}
    }
    if state == "saved" {
        let name = input.get("name").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty()).unwrap_or(st(&offer, "name")).to_string();
        let name = name.strip_prefix('@').unwrap_or(&name).to_string();
        let text = st(&offer, "text").to_string();
        // One that already holds these steps: another ticket's offer saved them, or this one did and the board stopped
        // before the ticket was written.
        let same = |s: &Value| squash(st(s, "text")) == squash(&text);
        let made = files::create_snippet_unless(root, &json!({ "name": name, "text": text, "scope": "global" }), same, &tickets.bus)?;
        offer["name"] = made["name"].clone();
        offer["snippetId"] = made["id"].clone();
    } else {
        let mut list = declines_to_change(root)?;
        if !turned_down(&list, slug, id) {
            list.push(json!({
                "board": slug, "ticketId": id, "earlierId": offer["earlierId"], "name": offer["name"], "text": offer["text"], "at": now(),
            }));
            let cut = list.len().saturating_sub(MAX_KEPT);
            write_json(&declines_file(root), &Value::Array(list.split_off(cut)), formats::SNIPPETS).map_err(|e| (500, e.to_string()))?;
        }
    }
    offer["state"] = state.into();
    offer["answeredAt"] = now().into();
    set_offer(tickets, slug, id, offer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::result::parse_result;

    fn map(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn a_way_is_kept_and_a_result_without_one_leaves_it() {
        let with = parse_result(r#"CKANBAN_RESULT: {"status":"done","way":" Part by part,\n until 3 clean rounds "}"#).unwrap();
        let without = parse_result(r#"CKANBAN_RESULT: {"status":"done"}"#).unwrap();
        let p = patch(&Map::new(), Some(&with), "a").unwrap();
        assert_eq!(p["wayOfWorking"], "Part by part, until 3 clean rounds");
        assert!(patch(&p, Some(&without), "b").is_none());
        assert!(patch(&p, Some(&with), "b").is_none());
        assert!(patch(&Map::new(), None, "b").is_none());
        // A tool ticket's words come from an AI.
        assert!(patch(&map(json!({ "tool": true })), Some(&with), "a").is_none());
    }

    #[test]
    fn an_offer_shows_once_its_run_ends_done() {
        let t = map(json!({ "snippetOffer": { "state": "open", "name": "x" } }));
        let asks = parse_result(r#"CKANBAN_RESULT: {"status":"questions"}"#).unwrap();
        let done = parse_result(r#"CKANBAN_RESULT: {"status":"done"}"#).unwrap();
        assert!(patch(&t, Some(&asks), "a").is_none());
        let p = patch(&t, Some(&done), "a").unwrap();
        assert_eq!(p["snippetOffer"], json!({ "state": "open", "name": "x", "at": "a" }));
        assert!(patch(&p, Some(&done), "b").is_none());
    }

    #[test]
    fn the_closest_come_first_and_long_ones_are_cut() {
        let rows = vec![json!({ "text": "Run the tests" }), json!({ "text": format!("Check every page {}", "x".repeat(600)) }), json!({ "text": "Land it" })];
        let (l, more) = closest(rows, "text", "check each page again", 2);
        assert!(st(&l[0], "text").starts_with("Check every page"));
        assert_eq!(st(&l[0], "text").chars().count(), CLIP + 1);
        assert_eq!((l.len(), more), (2, 1));
    }

    #[test]
    fn the_code_follows_both_lists() {
        let s = [json!({ "name": "a", "text": "b" })];
        assert_eq!(code(&s, &[]), code(&s, &[]));
        assert_ne!(code(&s, &[]), code(&[], &s));
        assert_ne!(code(&s, &[]), code(&[], &[]));
    }
}

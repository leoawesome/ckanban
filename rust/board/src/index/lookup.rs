//! `POST /api/tickets/lookup`: ticket ids (as found in any text) to their board, board name, title and status, for
//! the page's ticket links. Body `{"ids": [...], "board"?: "<slug>"}`; answer `{"tickets": {"<id>": {board,
//! boardName, title, status}}}`, ids not found left out.
//!
//! Never lists a board's tickets: each id is looked up by name on each board (the boards list is small). The listing
//! the index already holds answers without touching the disk; else one stat of that ticket's own `ticket.md` (and a
//! read only when it exists and isn't cached). Blocking: the caller runs it on the blocking pool, no lock held.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::store::Index;
use super::ticket::Tk;

/// At most this many ids are looked up per request; the rest are ignored.
pub const MAX_IDS: usize = 100;

/// `^t_\d{8}_[a-z0-9]+$`: a ticket id, which also keeps out anything that could leave the tickets folder.
pub fn is_ticket_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("t_") else { return false };
    let b = rest.as_bytes();
    b.len() > 9 && b[..8].iter().all(u8::is_ascii_digit) && b[8] == b'_' && b[9..].iter().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
}

/// At most this many entries of the `ids` array are read (a body may hold millions); later ones are ignored.
pub const MAX_ENTRIES: usize = 1_000;

/// The ids to look up: the strings among the first `MAX_ENTRIES` of `ids` that are ticket ids, without repeats, at
/// most `MAX_IDS`.
pub fn wanted_ids(ids: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in ids.iter().take(MAX_ENTRIES).filter_map(Value::as_str).filter(|s| is_ticket_id(s)) {
        if out.len() >= MAX_IDS {
            break;
        }
        if !out.iter().any(|x| x == s) {
            out.push(s.to_string());
        }
    }
    out
}

/// The answer for a parsed body: 400 when it has no `ids` array.
pub fn answer(index: &Index, body: &Value) -> (u16, Value) {
    let Some(ids) = body.get("ids").and_then(Value::as_array) else { return (400, json!({ "error": "ids must be an array of ticket ids" })) };
    let ids = wanted_ids(ids);
    let prefer = body.get("board").and_then(Value::as_str);
    (200, json!({ "tickets": Value::Object(find(index, &ids, prefer)) }))
}

/// Each id's ticket: on the `prefer` board when it is there, else the first board (in list order) that has it.
pub fn find(index: &Index, ids: &[String], prefer: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    if ids.is_empty() {
        return out;
    }
    let data = ckanban_core::home::DataDir::new(index.root().to_path_buf());
    // Every board's profile.json (a handful of small files), oldest first like the board list.
    let mut boards: Vec<(String, String)> = data
        .list_profiles()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| {
            let slug = p.slug()?.to_string();
            let name = p.name().as_str().map(str::to_string).unwrap_or_else(|| slug.clone());
            Some((slug, name))
        })
        .collect();
    if let Some(i) = prefer.and_then(|b| boards.iter().position(|(s, _)| s == b)) {
        let b = boards.remove(i);
        boards.insert(0, b);
    }
    let lists: Vec<_> = boards.iter().map(|(slug, _)| index.peek(slug)).collect();
    for id in ids {
        for ((slug, name), list) in boards.iter().zip(&lists) {
            let t: Option<Arc<Tk>> = match list.as_ref().and_then(|l| l.get(id)) {
                Some(t) => Some(t.clone()),
                None => index.ticket(slug, id),
            };
            if let Some(t) = t.filter(|t| !t.corrupt) {
                out.insert(id.clone(), json!({ "board": slug, "boardName": name, "title": t.title, "status": t.status }));
                break;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_ids_only() {
        assert!(is_ticket_id("t_20261023_s514"));
        assert!(is_ticket_id("t_20261023_a"));
        for bad in ["t_2026102_s514", "t_20261023_", "t_20261023_S514", "t_20261023_s5/../x", "../t_20261023_s514", "t_20261023_s514 ", "x_20261023_s514", ""] {
            assert!(!is_ticket_id(bad), "{bad}");
        }
    }

    #[test]
    fn ids_deduped_and_capped() {
        let mut ids: Vec<Value> = vec![json!("t_20260101_a"), json!("t_20260101_a"), json!(5), json!("../x")];
        ids.extend((0..150).map(|i| json!(format!("t_20260101_n{i}"))));
        let w = wanted_ids(&ids);
        assert_eq!(w.len(), MAX_IDS);
        assert_eq!(w[0], "t_20260101_a");
        assert_eq!(w[1], "t_20260101_n0");
    }

    #[test]
    fn stops_reading_after_max_entries() {
        let mut ids: Vec<Value> = vec![json!(1); MAX_ENTRIES - 1];
        ids.push(json!("t_20260101_a"));
        ids.push(json!("t_20260101_b"));
        assert_eq!(wanted_ids(&ids), vec!["t_20260101_a".to_string()]);
    }
}

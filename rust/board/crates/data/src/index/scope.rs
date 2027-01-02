//! Which tickets a board answer carries (`src/board/ticket-scope.ts`), with the Done column's order from
//! `web/src/features/board/columns.ts` and its fingerprint from `donePaging.ts`: the board's first load (unfinished
//! work with what belongs to it, see `open_work`), Done pages, the Done search, tickets by id, list_tickets' pages and the count.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use super::cmdbar::{Query, snippet_score};
use super::family::{main_of, parent_in};
use super::store::BoardList;
use super::ticket::Tk;

pub const DONE_PAGE: usize = 20;
pub const SEARCH_LIMIT: usize = 100;
pub const LIST_PAGE: usize = 100;
pub const LIST_MAX: usize = 500;

/// Each ticket's family key and the Done column, worked out once per listing (`scopeIndex`).
pub struct ScopeIndex {
    /// Family key (its top ticket's id) by ticket index.
    pub keys: Vec<String>,
    /// What the board's first load always sends (`open_work`), by ticket index.
    pub open: Vec<bool>,
    /// The Done column, in its order (indices).
    pub column: Vec<usize>,
    /// Every tag with how many cards have it, most used first: what a search by it shows (tasks without a card and
    /// suggested tags don't count). From memory, once per listing.
    pub tags: Vec<(String, usize)>,
}

impl ScopeIndex {
    pub fn build(list: &BoardList) -> ScopeIndex {
        ScopeIndex { keys: family_keys(list), open: open_work(list), column: done_column(list), tags: tag_counts(list) }
    }
}

/// `familyKeys`: each ticket's top ticket id; a loop in old data stops the walk.
fn family_keys(list: &BoardList) -> Vec<String> {
    let n = list.tickets.len();
    let mut out: Vec<Option<String>> = vec![None; n];
    for start in 0..n {
        if out[start].is_some() {
            continue;
        }
        let mut path = Vec::new();
        let mut seen = HashSet::new();
        let mut cur = start;
        let root;
        loop {
            if let Some(hit) = &out[cur] {
                root = hit.clone();
                break;
            }
            path.push(cur);
            seen.insert(cur);
            let t = list.at(cur);
            let up = t.parent_link().filter(|(id, _)| *id != t.id).and_then(|(id, _)| list.idx(id));
            match up {
                Some(u) if !seen.contains(&u) => cur = u,
                _ => {
                    root = list.at(cur).id.clone();
                    break;
                }
            }
        }
        for p in path {
            out[p] = Some(root.clone());
        }
    }
    out.into_iter().map(|k| k.unwrap_or_default()).collect()
}

/// Each unfinished ticket, everything above it, and everything under it: an unfinished feature or sub-feature is whole,
/// while a finished one with a leftover open task brings that task and the way up to it, without its finished brothers
/// (the page asks for those when one of them is opened: `familyMissing` in `donePaging.ts`). Every ticket is passed at
/// most once in each direction, so a loop in old data ends too.
fn open_work(list: &BoardList) -> Vec<bool> {
    let n = list.tickets.len();
    let (mut up, mut down) = (vec![false; n], vec![false; n]);
    let mut todo: Vec<usize> = (0..n).filter(|&i| list.at(i).status != "done").collect();
    for &i in &todo {
        let mut cur = i;
        while !up[cur] {
            up[cur] = true;
            match parent_in(list, list.at(cur)) {
                Some((p, _)) => cur = p,
                None => break,
            }
        }
    }
    let kids = list.kids();
    while let Some(i) = todo.pop() {
        if !down[i] {
            down[i] = true;
            todo.extend(kids.of(&list.at(i).id).iter().map(|&(c, _)| c));
        }
    }
    up.iter().zip(&down).map(|(u, d)| *u || *d).collect()
}

/// `waitsForSlot` for a ticket from its file.
fn waits_for_slot(t: &Tk) -> bool {
    t.status == "in_progress" && t.slot_wait.is_some() && !t.is("running")
}

/// `byPlace`: pinned first (newest pin first), then replies waiting for a slot (oldest first), then `order`.
pub fn by_place(a: &Tk, b: &Tk) -> Ordering {
    if a.pinned_at.is_some() || b.pinned_at.is_some() {
        match (&a.pinned_at, &b.pinned_at) {
            (None, _) => return Ordering::Greater,
            (_, None) => return Ordering::Less,
            (Some(x), Some(y)) => {
                let newer = y.cmp(x);
                if newer != Ordering::Equal {
                    return newer;
                }
            }
        }
    }
    match (&a.slot_wait, &b.slot_wait) {
        (Some(x), Some(y)) => x.cmp(y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        _ => a.order.partial_cmp(&b.order).unwrap_or(Ordering::Equal),
    }
}

/// The column a ticket from its file sits in (`groupByColumn`'s pick; files carry no live family counts).
pub fn column_of(t: &Tk) -> &str {
    if waits_for_slot(t) {
        return "ready";
    }
    let family_busy = t.main
        && ((t.is("familyWorking") && (t.status == "review" || t.status == "planning")) || (t.is("stepsRunning") && (t.status == "done" || t.status == "backlog")));
    if family_busy { "in_progress" } else { &t.status }
}

fn tag_counts(list: &BoardList) -> Vec<(String, usize)> {
    let mut counts = HashMap::<&str, usize>::new();
    for t in list.tickets.iter().filter(|t| !t.tags.is_empty() && t.on_board()) {
        for tag in t.tags.iter().map(String::as_str).collect::<HashSet<_>>() {
            *counts.entry(tag).or_default() += 1;
        }
    }
    let mut out: Vec<(String, usize)> = counts.into_iter().map(|(tag, n)| (tag.to_string(), n)).collect();
    out.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    out
}

/// `doneColumn`: finished tickets with a card, in the column's order.
fn done_column(list: &BoardList) -> Vec<usize> {
    let mut v: Vec<usize> = (0..list.tickets.len())
        .filter(|&i| {
            let t = list.at(i);
            t.status == "done" && t.on_board() && column_of(t) == "done"
        })
        .collect();
    v.sort_by(|&a, &b| by_place(list.at(a), list.at(b)));
    v
}

/// `doneIdsHash`: FNV-1a over the ids' UTF-16 units, a newline after each.
pub fn done_ids_hash<'a>(ids: impl Iterator<Item = &'a str>) -> String {
    let mut h: u32 = 0x811c9dc5;
    let mut n = 0;
    for id in ids {
        n += 1;
        for u in id.encode_utf16() {
            h = (h ^ u as u32).wrapping_mul(0x01000193);
        }
        h = (h ^ 10).wrapping_mul(0x01000193);
    }
    format!("{n}:{}", radix36(h))
}

fn radix36(mut x: u32) -> String {
    if x == 0 {
        return "0".into();
    }
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while x > 0 {
        out.push(digits[(x % 36) as usize]);
        x /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// A scope's answer: tickets (indices, board order) and the Done column's size.
pub struct Picked {
    pub tickets: Vec<usize>,
    pub done_total: usize,
    /// scope=board with `after`: Some(None) when that card isn't in Done now.
    pub done_head: Option<Option<String>>,
}

/// These tickets and everyone in their families, in board order.
fn with_families(list: &BoardList, wanted: impl Iterator<Item = usize>) -> Vec<usize> {
    let keys = &list.scope().keys;
    let fams: HashSet<&str> = wanted.map(|i| keys[i].as_str()).collect();
    (0..list.tickets.len()).filter(|&i| fams.contains(keys[i].as_str())).collect()
}

/// The board's first load (`boardScope`): unfinished work (`open_work`), the whole families of the tickets asked for by
/// id, and the first `done` cards of Done.
pub fn board_scope(list: &BoardList, done: f64, ids: &[String], after: Option<&str>) -> Picked {
    let column = &list.scope().column;
    let done_head = after.map(|a| column.iter().position(|&i| list.at(i).id == a).map(|h| done_ids_hash(column[..=h].iter().map(|&i| list.at(i).id.as_str()))));
    let mut picked: HashSet<usize> = with_families(list, ids.iter().filter_map(|id| list.idx(id))).into_iter().collect();
    let take = if done.is_finite() && done > 0.0 { done.floor() as usize } else if done == f64::INFINITY { usize::MAX } else { 0 };
    for &i in column.iter().take(take) {
        picked.insert(i);
    }
    Picked { tickets: (0..list.tickets.len()).filter(|i| list.scope().open[*i] || picked.contains(i)).collect(), done_total: column.len(), done_head }
}

/// A page of the Done column (`donePage`).
pub fn done_page(list: &BoardList, offset: f64, limit: f64, after: Option<&str>) -> Picked {
    let column = &list.scope().column;
    let at = after.and_then(|a| column.iter().position(|&i| list.at(i).id == a));
    let from = match at {
        Some(a) => a + 1,
        None => {
            let f = offset.floor();
            if f.is_finite() && f > 0.0 { f as usize } else { 0 }
        }
    };
    // slice(from, from + max(1, min(limit, 200))): the end is cut to a whole number.
    let n = if limit.is_nan() { 1 } else { limit.clamp(1.0, 200.0).floor() as usize };
    let tickets = column.iter().skip(from).take(n).copied().collect();
    Picked { tickets, done_total: column.len(), done_head: None }
}

/// How a ticket matches the Done search, best first; the page's `textMatch` finds the same ones.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Hit {
    ExactId,
    /// The typed text in the title.
    Text,
    /// Every typed word starts a word of the title, in any order.
    Words,
    Description,
    DescriptionWords,
    /// The typed text, in the id.
    PartOfId,
}
const HITS: [Hit; 6] = [Hit::ExactId, Hit::Text, Hit::Words, Hit::Description, Hit::DescriptionWords, Hit::PartOfId];

/// The Done search (textMatch in toolTickets.ts), with any of the tags: `SEARCH_LIMIT` cards at a time after the first `skip`, and how
/// many cards match in all. A task without a card counts as its main ticket's card (tags too), and comes along with the
/// way up to it. Better matches first, each kind in the column's order, so looser ones never push out better ones. The
/// ticket whose id is exactly the text is always on the first page. The page puts that one first (`toolTickets.ts`).
pub fn done_search(list: &BoardList, text: &str, tags: &[String], skip: f64) -> (Picked, usize) {
    let q = crate::index::text::js_trim(text).to_lowercase();
    let column = &list.scope().column;
    let picked = |tickets| Picked { tickets, done_total: column.len(), done_head: None };
    if q.is_empty() {
        return (picked(vec![]), 0);
    }
    let query = Query::new(&q);
    // Each card with its best match, and the task without a card it comes from.
    let mut cards = HashMap::<usize, (Hit, Option<usize>)>::new();
    let (mut elsewhere, mut exact) = (Vec::new(), None);
    for i in 0..list.tickets.len() {
        let t = list.at(i);
        let own = t.on_board();
        // An open task counts too: its finished main ticket's card shows for it.
        if t.status != "done" && own {
            continue;
        }
        let id = t.id.to_lowercase();
        let title = t.title.to_lowercase();
        let hit = if id == q {
            Hit::ExactId
        } else if title.contains(&q) {
            Hit::Text
        } else if query.words_match(&title) && title.encode_utf16().count() == t.title.encode_utf16().count() {
            Hit::Words
        } else if let Some(score) = snippet_score(&t.body, &query) {
            if score < 0.0 { Hit::Description } else { Hit::DescriptionWords }
        } else if id.contains(&q) {
            Hit::PartOfId
        } else {
            continue;
        };
        let card = if own { Some(i) } else { main_of(list, t).filter(|&m| list.at(m).on_board()) };
        if !list.at(card.unwrap_or(i)).has_tags(tags) {
            continue;
        }
        if hit == Hit::ExactId {
            exact = Some(i);
        }
        // An unfinished main ticket's card is in another column: not counted here, but its finished task comes along.
        if !own && t.status == "done" && card.is_none_or(|c| list.at(c).status != "done") {
            elsewhere.push(i);
        } else if let Some(c) = card {
            let via = (!own).then_some(i);
            // Its own match needs no task to explain it.
            cards.entry(c).and_modify(|x| *x = (x.0.min(hit), if own { None } else { x.1 })).or_insert((hit, via));
        }
    }
    let found: Vec<usize> = HITS.iter().flat_map(|h| column.iter().copied().filter(|i| cards.get(i).is_some_and(|c| c.0 == *h))).collect();
    let skip = skip.max(0.0) as usize;
    let page: Vec<usize> = found.iter().skip(skip).take(SEARCH_LIMIT).copied().collect();
    let mut tickets = page.clone();
    let mut sent: HashSet<usize> = page.iter().copied().collect();
    let first = if skip == 0 { &elsewhere[elsewhere.len().saturating_sub(SEARCH_LIMIT)..] } else { &[] };
    let tasks = page.iter().filter_map(|c| cards[c].1).chain(exact.filter(|_| skip == 0)).chain(first.iter().copied());
    for task in tasks {
        // Up to its card: the page finds the main ticket by walking up.
        let mut at = Some(task);
        while let Some(i) = at.filter(|&i| sent.insert(i)) {
            tickets.push(i);
            at = if list.at(i).on_board() { None } else { parent_in(list, list.at(i)).map(|(p, _)| p) };
        }
    }
    (picked(tickets), found.len())
}

/// The Done cards with any of these tags, in the column's order: `SEARCH_LIMIT` at a time after the first `skip`, and how
/// many there are in all. A tag can be on more cards than one text search answers with.
pub fn done_tagged(list: &BoardList, tags: &[String], skip: f64) -> (Picked, usize) {
    let column = &list.scope().column;
    let found: Vec<usize> = column.iter().copied().filter(|&i| !tags.is_empty() && list.at(i).has_tags(tags)).collect();
    let tickets = found.iter().skip(skip.max(0.0) as usize).take(SEARCH_LIMIT).copied().collect();
    (Picked { tickets, done_total: column.len(), done_head: None }, found.len())
}

/// These tickets with their families (`idsScope`).
pub fn ids_scope(list: &BoardList, ids: &[String]) -> Picked {
    let want: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let found: Vec<usize> = (0..list.tickets.len()).filter(|&i| want.contains(list.at(i).id.as_str())).collect();
    let tickets = if found.is_empty() { vec![] } else { with_families(list, found.into_iter()) };
    Picked { tickets, done_total: list.scope().column.len(), done_head: None }
}

pub struct ListQuery<'a> {
    pub status: Option<&'a str>,
    pub tool: bool,
    pub q: Option<&'a str>,
    pub tags: &'a [String],
    pub limit: f64,
    pub after: Option<&'a str>,
}

pub struct ListPage {
    pub tickets: Vec<usize>,
    pub total: usize,
    pub matched: usize,
    pub done_left: usize,
    pub next: Option<String>,
}

/// list_tickets' and `ticket list`'s page (`listScope`): newest first by id, going on after the last id.
pub fn list_scope(list: &BoardList, query: &ListQuery) -> ListPage {
    let q = crate::index::text::js_trim(query.q.unwrap_or("")).to_lowercase();
    let searching = !q.is_empty() || !query.tags.is_empty();
    let max = if searching { SEARCH_LIMIT } else { LIST_MAX };
    let lim = query.limit.floor();
    let limit = if lim.is_finite() && lim != 0.0 { lim } else { LIST_PAGE as f64 };
    let limit = limit.clamp(1.0, max as f64) as usize;
    let mut done_left = 0;
    let mut matched = Vec::new();
    let status = query.status.filter(|s| !s.is_empty());
    for &i in list.newest() {
        let t = list.at(i);
        if !query.tool && t.tool {
            continue;
        }
        let skip = match status {
            Some(s) => t.status != s,
            None => !searching && t.status == "done",
        };
        if skip {
            if status.is_none() && t.status == "done" {
                done_left += 1;
            }
            continue;
        }
        if !q.is_empty() && !format!("{}\n{}\n{}", t.id, t.title, t.body).to_lowercase().contains(&q) {
            continue;
        }
        if !query.tags.is_empty() && !t.has_tags(query.tags) {
            continue;
        }
        matched.push(i);
    }
    let pool: &[usize] = if searching { &matched[..matched.len().min(SEARCH_LIMIT)] } else { &matched };
    let after = query.after.filter(|a| !a.is_empty());
    let from = match after {
        Some(a) => pool.iter().position(|&i| list.at(i).id.as_str() < a),
        None => Some(0),
    };
    let (page, more) = match from {
        None => (vec![], false),
        Some(f) => (pool.iter().skip(f).take(limit).copied().collect::<Vec<_>>(), f + limit < pool.len()),
    };
    let next = if more { page.last().map(|&i| list.at(i).id.clone()) } else { None };
    ListPage { tickets: page, total: pool.len(), matched: matched.len(), done_left, next }
}

/// The board settings' count (`countScope`).
pub fn count_scope(list: &BoardList) -> (usize, usize, usize) {
    let open = list.tickets.iter().filter(|t| t.status != "done").count();
    (list.tickets.len(), open, list.scope().column.len())
}

/// Indices by id, for answers that look tickets up.
pub fn by_id(list: &BoardList, idx: &[usize]) -> HashMap<String, usize> {
    idx.iter().map(|&i| (list.at(i).id.clone(), i)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::family::tests::board;
    use serde_json::json;

    #[test]
    fn hash_like_bun() {
        // doneIdsHash(["a", "b"]) and doneIdsHash([]) as Bun computes them.
        assert_eq!(done_ids_hash(["a", "b"].into_iter()), "2:xw31f2");
        assert_eq!(done_ids_hash(std::iter::empty()), "0:ztntfp");
        assert_eq!(done_ids_hash(["t_20261116_abcd", "é😀"].into_iter()), "2:1a8wjdy");
    }

    #[test]
    fn scopes() {
        let mut v = vec![
            json!({"id": "t_1", "title": "Open", "status": "review", "order": 1, "createdAt": "1"}),
            json!({"id": "t_2", "title": "Step", "status": "done", "order": 2, "createdAt": "2", "parentId": "t_1", "tool": true}),
        ];
        for i in 0..30 {
            v.push(json!({"id": format!("t_d{i:02}"), "title": format!("Done {i}"), "status": "done", "order": i, "createdAt": "3"}));
        }
        v.push(json!({"id": "t_p", "title": "Pinned", "status": "done", "order": 99, "createdAt": "4", "pinnedAt": "2026"}));
        let l = board(v);
        let ids = |p: &[usize]| p.iter().map(|&i| l.at(i).id.clone()).collect::<Vec<_>>();
        let b = board_scope(&l, 2.0, &[], Some("t_d00"));
        assert_eq!(ids(&b.tickets), ["t_1", "t_2", "t_d00", "t_p"]);
        assert_eq!(b.done_total, 31);
        assert!(matches!(b.done_head, Some(Some(_))));
        let p = done_page(&l, 0.0, 20.0, Some("t_d00"));
        assert_eq!(l.at(p.tickets[0]).id, "t_d01");
        assert_eq!(p.tickets.len(), 20);
        assert_eq!(ids(&done_search(&l, "pinned", &[], 0.0).0.tickets), ["t_p"]);
        assert_eq!(ids(&ids_scope(&l, &["t_2".into()]).tickets), ["t_1", "t_2"]);
        let page = list_scope(&l, &ListQuery { status: None, tool: false, q: None, tags: &[], limit: 0.0, after: None });
        assert_eq!(ids(&page.tickets), ["t_1"]);
        assert_eq!(page.done_left, 31);
        assert_eq!(count_scope(&l), (33, 1, 31));
    }

    /// The ids the board's first load sends, with no Done cards asked for.
    fn first_load(l: &BoardList, ids: &[&str]) -> Vec<String> {
        let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
        board_scope(l, 0.0, &ids, None).tickets.iter().map(|&i| l.at(i).id.clone()).collect()
    }
    fn t(id: &str, status: &str, up: Option<&str>) -> serde_json::Value {
        json!({"id": id, "status": status, "createdAt": id, "main": id.starts_with('m'), "tool": !id.starts_with('m'), "parentId": up})
    }

    #[test]
    fn a_finished_feature_sends_only_its_open_task() {
        let l = board(vec![t("m", "done", None), t("a", "done", Some("m")), t("b", "backlog", Some("m")), t("c", "done", Some("m")), t("d", "done", Some("m"))]);
        assert_eq!(first_load(&l, &[]), ["m", "b"]);
        // Asked for by id: the whole family.
        assert_eq!(first_load(&l, &["a"]), ["m", "a", "b", "c", "d"]);
        assert_eq!(first_load(&l, &["m"]), ["m", "a", "b", "c", "d"]);
    }

    #[test]
    fn an_unfinished_part_of_a_finished_feature_comes_whole() {
        let l = board(vec![
            t("m", "done", None),
            t("a", "done", Some("m")),
            t("m_sub", "review", Some("m")),
            t("s1", "done", Some("m_sub")),
            t("s2", "done", Some("s1")),
            t("g", "done", Some("m")),
            t("g1", "review", Some("g")),
            t("g2", "done", Some("g")),
        ]);
        // The sub-feature with everything under it; of the finished group only the way to its open task.
        assert_eq!(first_load(&l, &[]), ["m", "m_sub", "s1", "s2", "g", "g1"]);
    }

    #[test]
    fn an_unfinished_feature_stays_whole_through_its_finished_parts() {
        let l = board(vec![t("m", "in_progress", None), t("m_sub", "done", Some("m")), t("s1", "done", Some("m_sub")), t("s2", "backlog", Some("m_sub")), t("a", "done", Some("m"))]);
        assert_eq!(first_load(&l, &[]), ["m", "m_sub", "s1", "s2", "a"]);
    }

    #[test]
    fn a_loop_in_old_data_ends_and_keeps_its_open_ticket() {
        let l = board(vec![t("a", "done", Some("b")), t("b", "review", Some("a")), t("c", "done", Some("c")), t("d", "review", Some("gone"))]);
        assert_eq!(first_load(&l, &[]), ["a", "b", "d"]);
    }

    #[test]
    fn tags_count_the_cards_a_search_by_them_shows() {
        let mut v = vec![
            json!({"id": "t_open", "status": "review", "createdAt": "1", "main": true, "tags": ["ui", "ui"], "suggestedTags": ["maybe"]}),
            json!({"id": "t_task", "status": "done", "createdAt": "2", "parentId": "t_open", "tool": true, "tags": ["post", "inner"]}),
            json!({"id": "t_card", "status": "done", "createdAt": "2", "parentId": "t_open", "tool": true, "showOnBoard": true, "tags": ["ui"]}),
            json!({"id": "t_away", "status": "done", "createdAt": "2", "partOf": "t_open", "showOnBoard": false, "tags": ["post"]}),
        ];
        for i in 0..147 {
            v.push(json!({"id": format!("t_p{i:03}"), "status": "done", "order": i, "createdAt": "3", "tags": ["post"]}));
        }
        let l = board(v);
        assert_eq!(l.scope().tags, [("post".to_string(), 147), ("ui".to_string(), 2)]);
        let post = ["post".to_string()];
        let (first, all) = done_tagged(&l, &post, 0.0);
        let (rest, _) = done_tagged(&l, &post, 100.0);
        assert_eq!((first.tickets.len(), rest.tickets.len(), all), (100, 47, 147));
        assert_eq!((l.at(first.tickets[0]).id.as_str(), l.at(rest.tickets[0]).id.as_str()), ("t_p000", "t_p100"));
        assert_eq!(done_tagged(&l, &[], 0.0).1, 0);
    }

    #[test]
    fn done_search_by_id() {
        let mut v = vec![
            json!({"id": "t_20260101_oldd", "title": "Old", "status": "done", "order": 1, "createdAt": "1"}),
            json!({"id": "t_20260102_main", "title": "Main", "status": "done", "order": 2, "createdAt": "2", "main": true}),
            json!({"id": "t_20260103_task", "title": "Task", "status": "done", "order": 3, "createdAt": "3", "partOf": "t_20260102_main", "tool": true}),
        ];
        // More newer mentions than a search answers with.
        for i in 0..120 {
            v.push(json!({"id": format!("t_20260601_{i:04}"), "title": "Later", "body": "see t_20260101_oldd and t_20260103_task", "status": "done", "order": 10 + i, "createdAt": "4"}));
        }
        let l = board(v);
        let page = |q: &str, skip: f64| done_search(&l, q, &[], skip).0.tickets.iter().map(|&i| l.at(i).id.clone()).collect::<Vec<_>>();
        let find = |q: &str| page(q, 0.0);
        let old = find("  T_20260101_OLDD ");
        assert_eq!(old[0], "t_20260101_oldd");
        assert_eq!(old[1], "t_20260601_0000");
        assert_eq!(old.len(), SEARCH_LIMIT);
        assert_eq!(page("t_20260101_oldd", 100.0).len(), 21);
        // A task without a card brings its main ticket.
        let task = find("t_20260103_task");
        assert_eq!((task[0].as_str(), task[SEARCH_LIMIT].as_str(), task.len()), ("t_20260102_main", "t_20260103_task", SEARCH_LIMIT + 1));
        // Part of an ID, and one that isn't there.
        assert_eq!(find("0101_ol"), find("t_20260101_ol"));
        assert!(find("0102_main").contains(&"t_20260102_main".to_string()));
        assert!(find("t_20260101_none").is_empty());
        // Matches on part of an ID never push out matches in the text.
        assert_eq!(find("t_2026").len(), SEARCH_LIMIT);
        assert_eq!(find("later").len(), SEARCH_LIMIT);
    }

    #[test]
    fn done_search_finds_title_words_in_any_order() {
        let l = board(vec![
            json!({"id": "t_1", "title": "Build the wedding page", "body": "a plan for guests", "status": "done", "order": 1, "createdAt": "1"}),
            json!({"id": "t_2", "title": "Homepage for a wedding", "status": "done", "order": 2, "createdAt": "2"}),
            json!({"id": "t_3", "title": "Page", "body": "for the wedding", "status": "done", "order": 3, "createdAt": "3"}),
            json!({"id": "t_4", "title": "报价表 for stone", "status": "done", "order": 4, "createdAt": "4"}),
        ]);
        let find = |q: &str| done_search(&l, q, &[], 0.0).0.tickets.iter().map(|&i| l.at(i).id.clone()).collect::<Vec<_>>();
        assert_eq!(find("page wedding"), ["t_1"]);
        assert_eq!(find("Pag  WED"), ["t_1"]);
        assert_eq!(find("wedding page"), ["t_1"]);
        // Not a word's start, not split across fields, no scattered letters.
        assert!(find("edding build").is_empty());
        assert!(find("guests wedding").is_empty());
        assert!(find("wdg pge").is_empty());
        assert_eq!(find("stone 价表"), ["t_4"]);
    }

    #[test]
    fn done_search_counts_every_match_and_pages() {
        let mut v = vec![
            json!({"id": "m_done", "title": "Feature", "status": "done", "order": 500, "createdAt": "1", "main": true, "tags": ["ui"]}),
            json!({"id": "t_group", "title": "Group", "status": "done", "createdAt": "1", "parentId": "m_done", "tool": true}),
            json!({"id": "t_task", "title": "Fix the blue lamp", "status": "done", "createdAt": "9", "parentId": "t_group", "tool": true}),
            json!({"id": "m_open", "title": "Feature two", "status": "done", "order": 501, "createdAt": "1", "main": true}),
            json!({"id": "t_open", "title": "a blue lamp to check", "status": "backlog", "createdAt": "1", "parentId": "m_open", "tool": true}),
            json!({"id": "t_task2", "title": "blue lamp again", "status": "done", "createdAt": "1", "parentId": "m_done", "tool": true}),
        ];
        for i in 0..120 {
            // Every second one only has the words the other way round.
            let title = if i % 2 == 0 { "The lamp is blue" } else { "A blue lamp" };
            v.push(json!({"id": format!("t_{i:03}"), "title": title, "status": "done", "order": i, "createdAt": "2", "tags": if i < 30 { json!(["ui"]) } else { json!([]) }}));
        }
        let l = board(v);
        let ui = ["ui".to_string()];
        let find = |tags: &[String], skip: f64| {
            let (p, n) = done_search(&l, "blue lamp", tags, skip);
            (p.tickets.iter().map(|&i| l.at(i).id.clone()).collect::<Vec<_>>(), n)
        };
        let ((first, all), (rest, again)) = (find(&[], 0.0), find(&[], 100.0));
        assert_eq!((all, again), (122, 122));
        // The text as typed comes before the words in another order.
        assert_eq!((first[0].as_str(), first[59].as_str(), first[60].as_str(), first[61].as_str(), first[62].as_str()), ("t_001", "t_119", "m_done", "m_open", "t_000"));
        // 100 cards, and the tasks two main tickets show for (one still open), with the way up to them.
        assert_eq!(first[100..], ["t_task", "t_group", "t_open"]);
        assert_eq!(rest.len(), 22);
        assert!(rest.iter().all(|id| !first.contains(id)));
        // A finished task of an unfinished main ticket comes with it, uncounted.
        let l2 = board(vec![
            json!({"id": "m", "title": "Open", "status": "review", "createdAt": "1", "main": true}),
            json!({"id": "t", "title": "blue lamp", "status": "done", "createdAt": "2", "parentId": "m", "tool": true}),
        ]);
        let (p, n) = done_search(&l2, "blue lamp", &[], 0.0);
        assert_eq!((p.tickets.iter().map(|&i| l2.at(i).id.as_str()).collect::<Vec<_>>(), n), (vec!["t", "m"], 0));
        // Tags count on the card that shows.
        let (tagged, n) = find(&ui, 0.0);
        assert_eq!((n, tagged.len()), (31, 33));
        assert_eq!(find(&ui, 100.0), (vec![], 31));
    }

    #[test]
    fn description_words_in_one_field() {
        let l = board(vec![
            json!({"id":"loose","title":"Supply","body":"Order a cake","status":"done","order":1}),
            json!({"id":"phrase","title":"Dessert","body":"Order cake","status":"done","order":2}),
            json!({"id":"title","title":"Order the cake","status":"done","order":3}),
            json!({"id":"split","title":"Order","body":"Cake","status":"done","order":4}),
            json!({"id":"han","title":"Plan","body":"新家厨房和衣柜报价","status":"done","order":5}),
        ]);

        let find = |q: &str| done_search(&l, q, &[], 0.0).0.tickets.iter().map(|&i| l.at(i).id.clone()).collect::<Vec<_>>();

        assert_eq!(find("order cake"), ["title", "phrase", "loose"]);
        assert_eq!(find("cake order"), ["title", "loose", "phrase"]);
        assert!(find("zebra invoice").is_empty());
        assert!(find("ake order").is_empty());
        assert_eq!(find("衣柜 厨房"), ["han"]);
    }
}

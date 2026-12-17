//! A deleted teammate's squad seats, put back by Undo: into the squad as it is now, and into what later deletions wrote
//! down about the same squad, so undoing several in any order gives the squad it was.
//!
//! An entry is one squad of a deletion's plan (`removal.rs`): `{board, name, was, now}`, the whole squad before and after
//! (`now` null: nobody was left, so it went), with `replaced` once the user made a new one in its place. Plain helpers, no files.

use serde_json::{Value, json};

use super::jsv::{self, Obj};
use super::presets::MAIN_PRESET;
use super::roster::roster_error;
use super::templates::MAX_ROSTER;

fn roster(squad: &Value) -> Vec<Value> {
    squad.get("roster").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn with_roster(squad: &Value, seats: Vec<Value>) -> Value {
    let mut s = squad.clone();
    s["roster"] = Value::Array(seats);
    s
}

/// What makes two seats the same one: the name they ask for, or everything for a one-off seat.
fn key(seat: &Value) -> Value {
    seat.get("preset").filter(|p| p.is_string()).unwrap_or(seat).clone()
}

/// Where in `list` the seat `was[i]` is: the second one of a name is the second one there too.
fn find(list: &[Value], was: &[Value], i: usize) -> Option<usize> {
    let k = key(&was[i]);
    let nth = was[..i].iter().filter(|s| key(s) == k).count();
    list.iter().enumerate().filter(|(_, s)| key(s) == k).nth(nth).map(|(p, _)| p)
}

/// The place of `was[i]` in `list`: right after the nearest seat that was before it, else before the nearest after it.
fn place(list: &[Value], was: &[Value], i: usize) -> usize {
    let before = (0..i).rev().find_map(|k| find(list, was, k)).map(|p| p + 1);
    before.or_else(|| (i + 1..was.len()).find_map(|k| find(list, was, k))).unwrap_or(list.len())
}

/// The seats left after entry `e`'s deletion.
fn left(e: &Value) -> Vec<Value> {
    if e["now"].is_null() {
        return roster(&e["was"]).into_iter().filter(|s| key(s) == MAIN_PRESET).collect();
    }
    roster(&e["now"])
}

/// `seats` with what entry `e`'s deletion took: each seat that went, and its name on a seat somebody else filled since.
/// Nothing twice, and a seat the user gave to somebody stays theirs. `whole`: such a filled seat that isn't there at all
/// comes back too (it went with a later deletion); else the user took it out.
fn back_in(seats: &[Value], e: &Value, whole: bool) -> Vec<Value> {
    let (was, now) = (roster(&e["was"]), left(e));
    let mut out = seats.to_vec();
    let mut left = now.iter().peekable();
    for (i, seat) in was.iter().enumerate() {
        if left.next_if(|n| *n == seat).is_some() {
            continue;
        }
        let pin = seat.get("teammate").cloned();
        let mut bare = seat.clone();
        if let Some(o) = bare.as_object_mut() {
            o.shift_remove("teammate");
        }
        let filled = pin.is_some() && left.next_if(|n| **n == bare).is_some();
        let count = |l: &[Value]| l.iter().filter(|s| key(s) == key(seat)).count();
        match find(&out, &was, i) {
            Some(p) if filled => {
                if let (Some(o), Some(pin)) = (out[p].as_object_mut(), pin)
                    && !o.contains_key("teammate")
                {
                    o.insert("teammate".into(), pin);
                }
            }
            None if filled && !whole => {}
            _ if count(&out) < count(&was) => {
                let mut seat = seat.clone();
                let host = |s: &Value| jsv::truthy(s.get("host"));
                // One seat runs a meeting: the one the user made it since.
                if host(&seat) && out.iter().any(host)
                    && let Some(o) = seat.as_object_mut()
                {
                    o.shift_remove("host");
                }
                let at = place(&out, &was, i);
                out.insert(at, seat);
            }
            _ => {}
        }
    }
    out
}

/// What a later deletion's entry `l` of the same squad reads once entry `e` is undone: as if `e` had never been.
fn later(l: &Value, e: &Value) -> Value {
    let now = back_in(&left(l), e, true);
    let mut out = l.clone();
    out["was"] = with_roster(&l["was"], back_in(&roster(&l["was"]), e, true));
    let anybody = now.iter().any(|s| key(s) != MAIN_PRESET);
    out["now"] = if anybody { with_roster(if l["now"].is_null() { &l["was"] } else { &l["now"] }, now) } else { Value::Null };
    out
}

/// Undoes entry `es[at]` of `es`, every deletion's entry of one squad's name, oldest first: the squad as it is after that
/// (`cur`: as it is now; null: not there), and the other entries changed to fit.
///
/// What the user changed since stays: the seats go back into the squad as it is, and one the user deleted or filled up
/// stays as it is. So does one the user made under the name once the squad itself had gone with a deletion: the entries
/// of the squad that went get `replaced`, and put nothing back any more.
pub fn undo(cur: &Value, es: &mut [&mut Value], at: usize) -> Value {
    let e = es[at].clone();
    if e["replaced"] == true {
        return cur.clone();
    }
    // The entries of this very squad: up to the deletion it went with.
    let went = |x: &&mut Value| x["now"].is_null();
    let first = es[..at].iter().rposition(|x| went(&x)).map_or(0, |i| i + 1);
    let end = es[at..].iter().position(|x| went(&x)).map(|i| at + i);
    let last = end.unwrap_or(es.len() - 1);
    let undone = if last == at { e["was"].clone() } else { later(es[last], &e)["now"].clone() };
    // `undone` already: the board stopped before it was written down.
    if end.is_some() && (last + 1 < es.len() || !(cur.is_null() || *cur == undone)) {
        for x in &mut es[first..=last] {
            x["replaced"] = true.into();
        }
        return cur.clone();
    }
    let next = if *cur == e["now"] {
        e["was"].clone()
    } else if *cur == es[last]["now"] {
        undone
    } else if cur.is_null() || end.is_some() {
        cur.clone()
    } else {
        let seats = back_in(&roster(cur), &e, false);
        if roster_error(Some(&json!(seats)), MAX_ROSTER, None).is_some() { cur.clone() } else { with_roster(cur, seats) }
    };
    for x in &mut es[at + 1..=last] {
        **x = later(x, &e);
    }
    next
}

/// Whether entries `a` and `b` are about the same squad.
pub fn same(a: &Value, b: &Value) -> bool {
    a["board"] == b["board"] && a["name"] == b["name"]
}

/// The squad of a level's list as `current` reads it.
pub fn as_value(s: Option<&Obj>) -> Value {
    s.map(|s| Value::Object(s.clone())).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seats(names: &str) -> Vec<Value> {
        names.chars().map(|c| json!({ "preset": c.to_string() })).collect()
    }
    fn squad(names: &str) -> Value {
        if names.is_empty() { Value::Null } else { json!({ "name": "s", "roster": seats(names) }) }
    }
    fn names(s: &Value) -> String {
        roster(s).iter().map(|s| s["preset"].as_str().unwrap()).collect()
    }
    fn entry(was: &str, now: &str) -> Value {
        json!({ "board": null, "name": "s", "was": squad(was), "now": squad(now) })
    }

    /// One entry undone with no other deletion.
    fn current(cur: &Value, e: &Value) -> Value {
        undo(cur, &mut [&mut e.clone()], 0)
    }

    /// Deletes each of `gone` in turn, then undoes them in the order `back` (positions in `gone`). `new`: the squad the
    /// user made after that many deletions. `twice`: each undo is done again before its entries are written down.
    fn play(start: &str, gone: &[char], new: Option<(usize, &str)>, back: &[usize], twice: bool) -> String {
        let mut cur = start.to_string();
        let mut log: Vec<(char, Value)> = Vec::new();
        for (i, g) in gone.iter().enumerate() {
            let next: String = cur.chars().filter(|c| c != g).collect();
            if next != cur {
                log.push((*g, entry(&cur, &next)));
            }
            cur = next;
            if let Some((_, n)) = new.filter(|(after, _)| *after == i + 1) {
                cur = n.to_string();
            }
        }
        let mut now = squad(&cur);
        for u in back {
            let Some(at) = log.iter().position(|(g, _)| *g == gone[*u]) else { continue };
            if twice {
                let mut lost = log.clone();
                now = undo(&now, &mut lost.iter_mut().map(|(_, l)| l).collect::<Vec<_>>(), at);
            }
            now = undo(&now, &mut log.iter_mut().map(|(_, l)| l).collect::<Vec<_>>(), at);
            log.remove(at);
        }
        names(&now)
    }
    fn run(start: &str, gone: &[char], back: &[usize]) -> String {
        let once = play(start, gone, None, back, false);
        assert_eq!(play(start, gone, None, back, true), once, "stopped halfway");
        once
    }

    #[test]
    fn a_squad_made_new_after_the_old_one_went_stays() {
        for twice in [false, true] {
            for back in [[0, 1], [1, 0]] {
                assert_eq!(play("ab", &['a', 'b'], Some((2, "cd")), &back, twice), "cd", "{back:?}");
                // The new one's own deletion is undone as ever.
                assert_eq!(play("a", &['a', 'b'], Some((1, "b")), &back, twice), "b", "{back:?}");
            }
            for back in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
                assert_eq!(play("abc", &['a', 'b', 'c'], Some((3, "de")), &back, twice), "de", "{back:?}");
                assert_eq!(play("ab", &['a', 'b', 'c'], Some((2, "cd")), &back, twice), "cd", "{back:?}");
            }
        }
    }

    #[test]
    fn several_deletions_undone_in_any_order_give_the_squad_it_was() {
        for gone in [['a', 'b', 'c'], ['b', 'a', 'c'], ['c', 'b', 'a'], ['b', 'c', 'a'], ['d', 'b', 'c']] {
            for back in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
                for start in ["abcd", "abc", "dabcb", "abcabc"] {
                    if gone.iter().all(|g| start.contains(*g)) {
                        assert_eq!(run(start, &gone, &back), start, "{gone:?} back as {back:?}");
                    }
                }
            }
        }
        assert_eq!(run("ab", &['a', 'b'], &[0]), "a", "the squad itself had gone");
    }

    #[test]
    fn what_the_user_changed_since_stays() {
        let e = entry("abc", "bc");
        let back = |cur: &str| names(&current(&squad(cur), &e));
        assert_eq!((back("bcd"), back("cb"), back("c"), back("d")), ("abcd".into(), "cab".into(), "ac".into(), "da".into()));
        assert_eq!(back("bca"), "bca", "back already: not twice");
        assert_eq!(current(&Value::Null, &e), Value::Null, "the user deleted the squad");
        assert_eq!(current(&squad("d"), &entry("a", "")), squad("d"), "and made a new one");
        let mut renamed = squad("bc");
        renamed["label"] = json!("Mine");
        let back = current(&renamed, &e);
        assert_eq!((names(&back), &back["label"]), ("abc".into(), &json!("Mine")));
    }

    #[test]
    fn a_seat_somebody_else_filled_gets_its_name_back_unless_the_user_gave_it_away() {
        let s = |r: Value| json!({ "name": "s", "roster": r });
        let (pinned, bare) = (json!({ "preset": "designer", "teammate": "pixel" }), json!({ "preset": "designer" }));
        let e = json!({ "name": "s", "was": s(json!([pinned, { "preset": "a" }])), "now": s(json!([bare, { "preset": "a" }])) });
        assert_eq!(current(&s(json!([bare])), &e), s(json!([pinned])));
        let other = s(json!([{ "preset": "designer", "teammate": "brush" }]));
        assert_eq!(current(&other, &e), other);
        assert_eq!(current(&s(json!([{ "preset": "a" }])), &e), s(json!([{ "preset": "a" }])), "the user took the seat out");
        // It went with a later deletion: back in its place.
        let l = json!({ "name": "s", "was": e["now"], "now": s(json!([{ "preset": "a" }])) });
        assert_eq!(undo(&l["now"], &mut [&mut e.clone(), &mut l.clone()], 0), e["was"]);
    }

    #[test]
    fn one_host_and_never_more_seats_than_a_squad_may_have() {
        let s = |r: Value| json!({ "name": "s", "roster": r });
        let e = json!({ "name": "s", "was": s(json!([{ "preset": "a", "host": true }, { "preset": "b" }])), "now": s(json!([{ "preset": "b" }])) });
        let back = current(&s(json!([{ "preset": "b", "host": true }])), &e);
        assert_eq!(back["roster"], json!([{ "preset": "a" }, { "preset": "b", "host": true }]));
        let full = s(Value::Array(vec![json!({ "preset": "b" }); MAX_ROSTER - 1]));
        assert_eq!(current(&full, &e), full);
    }
}

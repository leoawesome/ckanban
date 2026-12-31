//! Squad seats: a squad names teammates only (no model, AI or effort per seat). A seat's `preset` is a teammate name
//! or a gallery entry; `teammate` (optional) pins the exact teammate that fills it (the start form's swap).
//!
//! Who fills a seat (`fill`):
//! - a `teammate` pin the user still has;
//! - a seat naming a gallery entry (`designer`): the user's teammate made from that entry (its `gallery` link, or its
//!   own name when it has none), the one edited last when there are several; none: it is added from the gallery when
//!   the huddle starts (`Team::fill_roster`);
//! - any other name: the user's teammate of that name, else nobody (the start refuses it as an unknown teammate).
//!
//! Plain helpers; `Team::fill_roster` and `Team::templates_view` use them.

use serde_json::{Value, json};

use super::gallery;
use super::jsv::Obj;
use super::presets::MAIN_PRESET;

/// Fields a seat may carry that are never saved: `fill` is computed on read, `model` is an old seat model (squads
/// name teammates only; an old caller that still sends one is ignored). Effort overrides last one huddle.
pub const NOT_SAVED: [&str; 3] = ["fill", "model", "huddleEffort"];

/// Who fills a seat.
#[derive(Clone, Debug, PartialEq)]
pub enum Fill {
    /// The user's teammate of this name.
    Teammate(String),
    /// Nobody yet: added from this gallery entry when the huddle starts.
    Gallery(String),
    /// A name the board has no teammate or gallery entry for.
    Unknown,
}

fn name_of(t: &Obj) -> &str {
    t.get("name").and_then(Value::as_str).unwrap_or("")
}

/// The user's teammates made from gallery entry `entry`, edited last first (`updatedAt`; one without it counts as
/// oldest; a tie keeps the later one in the list first, a board's after the all-boards ones). `teammates`: the user's
/// own (no built-ins, no @main).
pub fn made_from<'a>(teammates: &'a [Obj], entry: &str) -> Vec<&'a Obj> {
    let mut out: Vec<(usize, &Obj)> = teammates.iter().enumerate().filter(|(_, t)| name_of(t) != MAIN_PRESET && gallery::made_from(t) == Some(entry)).collect();
    let at = |t: &Obj| t.get("updatedAt").and_then(Value::as_str).unwrap_or("").to_string();
    out.sort_by(|(ia, a), (ib, b)| at(b).cmp(&at(a)).then(ib.cmp(ia)));
    out.into_iter().map(|(_, t)| t).collect()
}

/// Who fills the seat named `seat` (pinned to `pick` when given). `teammates`: the user's own.
pub fn fill(teammates: &[Obj], seat: &str, pick: Option<&str>) -> Fill {
    let has = |n: &str| n != MAIN_PRESET && teammates.iter().any(|t| name_of(t) == n);
    if let Some(p) = pick.filter(|p| has(p)) {
        return Fill::Teammate(p.to_string());
    }
    if gallery::entry(seat).is_some() {
        return match made_from(teammates, seat).first() {
            Some(t) => Fill::Teammate(name_of(t).to_string()),
            None => Fill::Gallery(seat.to_string()),
        };
    }
    if has(seat) { Fill::Teammate(seat.to_string()) } else { Fill::Unknown }
}

fn text<'a>(e: &'a Obj, k: &str) -> Option<&'a str> {
    e.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// A seat as the start form shows it: `fill` = `{ state, teammate, inPlaceOf, choices }`.
/// - `state`: `teammate` (filled by `teammate`), `gallery` (added from the gallery when it starts), `missing` (no such
///   teammate) or `one-off` (a seat with a role and a prompt and no teammate: runs once with the gallery's AI).
/// - `inPlaceOf`: the gallery entry the seat names when a teammate of another name fills it ("in place of Designer").
/// - `choices`: the teammates that could fill it, edited last first: every one made from that entry (a swap sends the
///   seat back with `teammate` set to one of them).
pub fn seat_view(teammates: &[Obj], seat: &Obj) -> Obj {
    let mut out = seat.clone();
    for k in NOT_SAVED {
        out.shift_remove(k);
    }
    let fill_v = match text(seat, "preset") {
        None => json!({ "state": "one-off", "teammate": null, "inPlaceOf": null, "choices": [] }),
        Some(name) => {
            let choices: Vec<Value> = made_from(teammates, name).into_iter().map(|t| Value::from(name_of(t))).collect();
            match fill(teammates, name, text(seat, "teammate")) {
                Fill::Teammate(t) => {
                    let instead = (t != name && gallery::entry(name).is_some()).then(|| name.to_string());
                    json!({ "state": "teammate", "teammate": t, "inPlaceOf": instead, "choices": choices })
                }
                Fill::Gallery(g) => json!({ "state": "gallery", "teammate": null, "inPlaceOf": null, "choices": [], "gallery": g }),
                Fill::Unknown => json!({ "state": "missing", "teammate": null, "inPlaceOf": null, "choices": [] }),
            }
        }
    };
    out.insert("fill".into(), fill_v);
    out
}

/// A squad with every seat's `fill` (`seat_view`).
pub fn squad_view(teammates: &[Obj], squad: &Obj) -> Obj {
    let mut out = squad.clone();
    let roster: Vec<Value> = squad
        .get("roster")
        .and_then(Value::as_array)
        .map(|r| r.iter().map(|e| e.as_object().map(|o| Value::Object(seat_view(teammates, o))).unwrap_or_else(|| e.clone())).collect())
        .unwrap_or_default();
    out.insert("roster".into(), Value::Array(roster));
    out
}

/// `roster` with every seat that names `old` (as `preset` or `teammate`) naming `new` instead; None when none did.
pub fn renamed(roster: &[Value], old: &str, new: &str) -> Option<Vec<Value>> {
    let mut changed = false;
    let out = roster
        .iter()
        .map(|e| {
            let mut e = e.clone();
            if let Some(o) = e.as_object_mut() {
                for k in ["preset", "teammate"] {
                    if o.get(k).and_then(Value::as_str).map(str::trim) == Some(old) {
                        o.insert(k.into(), Value::from(new));
                        changed = true;
                    }
                }
            }
            e
        })
        .collect();
    changed.then_some(out)
}

/// `roster` once teammate `name` is deleted; None when it had no seat there. `teammates`: the user's own, `name` still
/// among them. A seat somebody else fills then too keeps its place (a pin on `name` goes); every other seat of `name`
/// goes, also one that names the gallery entry it was made from.
pub fn without(roster: &[Value], teammates: &[Obj], name: &str) -> Option<Vec<Value>> {
    let rest: Vec<Obj> = teammates.iter().filter(|t| name_of(t) != name).cloned().collect();
    let mut changed = false;
    let mut out = Vec::with_capacity(roster.len());
    for e in roster {
        let Some(seat) = e.as_object().and_then(|o| text(o, "preset")) else {
            out.push(e.clone());
            continue;
        };
        let pin = e.as_object().and_then(|o| text(o, "teammate"));
        let mine = pin == Some(name) || seat == name || fill(teammates, seat, pin) == Fill::Teammate(name.to_string());
        if !mine {
            out.push(e.clone());
            continue;
        }
        changed = true;
        if let Fill::Teammate(_) = fill(&rest, seat, pin) {
            let mut e = e.clone();
            if pin == Some(name)
                && let Some(o) = e.as_object_mut()
            {
                o.shift_remove("teammate");
            }
            out.push(e);
        }
    }
    (changed && out != roster).then_some(out)
}

/// `without` for a teammate with a permanent ID: the seats that name `id` go, and those an older version saved under one
/// of its names (`old`).
pub fn without_bot(roster: &[Value], id: &str, old: &std::collections::HashSet<&str>) -> Option<Vec<Value>> {
    let mine = |e: &Value| {
        let Some(o) = e.as_object() else { return false };
        match text(o, "botId") {
            Some(b) => b == id,
            None => text(o, "teammate").or_else(|| text(o, "preset")).is_some_and(|n| old.contains(n)),
        }
    };
    let out: Vec<Value> = roster.iter().filter(|e| !mine(e)).cloned().collect();
    (out.len() != roster.len()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(name: &str, gallery: Option<&str>, at: Option<&str>) -> Obj {
        json!({ "name": name, "gallery": gallery, "updatedAt": at }).as_object().unwrap().clone()
    }

    #[test]
    fn a_gallery_seat_is_filled_by_the_teammate_edited_last() {
        let ts = vec![
            t("designer", None, Some("2026-12-01T00:00:00.000Z")),
            t("pixel", Some("designer"), Some("2026-12-10T00:00:00.000Z")),
            t("tea-taster", None, None),
        ];
        assert_eq!(fill(&ts, "designer", None), Fill::Teammate("pixel".into()));
        // A pin wins; a pin the user no longer has falls back to the rule.
        assert_eq!(fill(&ts, "designer", Some("designer")), Fill::Teammate("designer".into()));
        assert_eq!(fill(&ts, "designer", Some("gone")), Fill::Teammate("pixel".into()));
        assert_eq!(fill(&ts, "qa", None), Fill::Gallery("qa".into()));
        assert_eq!(fill(&ts, "tea-taster", None), Fill::Teammate("tea-taster".into()));
        assert_eq!(fill(&ts, "nobody", None), Fill::Unknown);
        assert_eq!(fill(&ts, "main", Some("main")), Fill::Unknown);
    }

    #[test]
    fn a_squad_loses_the_seats_of_a_deleted_teammate() {
        let ts = vec![t("designer", None, Some("2026-12-01T00:00:00.000Z")), t("pixel", Some("designer"), Some("2026-12-10T00:00:00.000Z")), t("tea-taster", None, None), t("owl", Some("qa"), None)];
        let roster = |v: Value| v.as_array().unwrap().clone();
        // Not in it: nothing to change.
        assert_eq!(without(&roster(json!([{ "preset": "tea-taster" }])), &ts, "pixel"), None);
        assert_eq!(without(&roster(json!([{ "preset": "tea-taster", "lead": true }, { "preset": "owl" }])), &ts, "tea-taster"), Some(roster(json!([{ "preset": "owl" }]))));
        // Somebody else takes a seat that named it, and only its pin goes.
        assert_eq!(without(&roster(json!([{ "preset": "designer", "teammate": "pixel", "lead": true }])), &ts, "pixel"), Some(roster(json!([{ "preset": "designer", "lead": true }]))));
        // The same without a pin: the seat reads as before, so nothing is written.
        assert_eq!(without(&roster(json!([{ "preset": "designer" }])), &ts, "pixel"), None);
        // The gallery entry it was made from doesn't come back in its place.
        assert_eq!(without(&roster(json!([{ "preset": "qa" }])), &ts, "owl"), Some(vec![]));
    }

    #[test]
    fn a_squad_loses_the_seats_of_a_deleted_permanent_id() {
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let roster = vec![json!({ "botId": a, "handle": "pip" }), json!({ "preset": "claude" }), json!({ "preset": "qa", "teammate": "claude" }), json!({ "botId": b, "preset": "claude" }), json!({ "role": "Tester" })];
        assert_eq!(without_bot(&roster, &a, &["claude"].into()), Some(roster[3..].to_vec()));
        assert_eq!(without_bot(&roster, &"c".repeat(32), &Default::default()), None);
    }

    #[test]
    fn the_seat_view_says_in_place_of_and_lists_the_swaps() {
        let ts = vec![t("designer", None, Some("2026-12-01T00:00:00.000Z")), t("pixel", Some("designer"), Some("2026-12-10T00:00:00.000Z"))];
        let seat = |v: Value| v.as_object().unwrap().clone();
        let v = seat_view(&ts, &seat(json!({ "preset": "designer", "model": "opus", "fill": 1 })));
        assert_eq!(v["fill"], json!({ "state": "teammate", "teammate": "pixel", "inPlaceOf": "designer", "choices": ["pixel", "designer"] }));
        assert!(v.get("model").is_none());
        let v = seat_view(&ts, &seat(json!({ "preset": "designer", "teammate": "designer" })));
        assert_eq!(v["fill"]["teammate"], "designer");
        assert_eq!(v["fill"]["inPlaceOf"], Value::Null);
        assert_eq!(seat_view(&ts, &seat(json!({ "preset": "qa" })))["fill"]["state"], "gallery");
        assert_eq!(seat_view(&ts, &seat(json!({ "preset": "nope" })))["fill"]["state"], "missing");
        assert_eq!(seat_view(&ts, &seat(json!({ "role": "Tester", "prompt": "Test." })))["fill"]["state"], "one-off");
    }

    #[test]
    fn a_rename_reaches_presets_and_pins() {
        let r = vec![json!({ "preset": "pixel" }), json!({ "preset": "designer", "teammate": "pixel" }), json!({ "role": "x" })];
        let out = renamed(&r, "pixel", "brush").unwrap();
        assert_eq!(out[0]["preset"], "brush");
        assert_eq!(out[1]["teammate"], "brush");
        assert_eq!(out[1]["preset"], "designer");
        assert!(renamed(&r, "nobody", "x").is_none());
    }
}

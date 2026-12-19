//! The team routes in board mode, as `huddleConfigRoutes` in `src/api/huddle-config.ts` answers them (the
//! `/learned` part is R12's): `/api/profiles/:p/huddle-presets[/:name]`, `/huddle-templates[/:name]`, `POST /squads`
//! and `/huddle-notes[/:role/:scope]`; the memory's two parts, `/memory[/:name[/:id]]` (`memory.rs`); the teammate
//! gallery, `GET /teammate-gallery` and `POST /teammate-gallery/:name` (add a teammate from an entry); and the one
//! teammates list, `GET /teammates`, `POST /teammates/default` and `POST /teammates/first` (setup). Anyone reads; only the user changes them (a board run
//! or huddle helper, which sends `x-ckanban-run` or `x-ckanban-huddle-agent`, gets 403 and proposes instead).
//!
//! HTTP stays in the server (`rust/src/board_mode.rs`: the Host, Origin and JSON type checks, the body, masking);
//! here a request is its method, decoded path parts, `?scope=`, whether a run sent it, and its body text.

use serde_json::{Value, json};

use super::jsv;
use super::layers::Level;
use super::memory;
use super::notes::NOTES_CAP;
use super::store::{Fail, Team};
use ckanban_core::datafile::parse_json;

/// One request to a team route.
pub struct Call<'a> {
    pub method: &'a str,
    /// The decoded path parts after `/api` (`["profiles", slug, "huddle-presets", ...]`).
    pub parts: &'a [String],
    /// `url.searchParams.get("scope")`.
    pub scope: Option<String>,
    /// A board run or huddle helper sent it (`x-ckanban-run` or `x-ckanban-huddle-agent` not empty).
    pub from_run: bool,
    /// The body as sent (read only for POST, PUT and PATCH).
    pub body: &'a [u8],
}

/// The answer: status, JSON value, and whether it is a success (masked with the saved keys, as Bun's `ctx.json`).
pub struct Answer {
    pub status: u16,
    pub value: Value,
    pub success: bool,
}

fn ok(status: u16, value: Value) -> Answer {
    Answer { status, value, success: true }
}

fn fail(f: Fail) -> Answer {
    Answer { status: f.status, value: json!({ "error": f.message }), success: false }
}

fn err(status: u16, msg: &str) -> Answer {
    fail(Fail::new(status, msg))
}

/// Whether the team routes answer this request (Bun's `huddleConfigRoutes` takes it, `/learned` aside).
pub fn claims(method: &str, parts: &[String]) -> bool {
    parts.len() >= 3
        && parts[0] == "profiles"
        && (matches!(parts[2].as_str(), "huddle-roles" | "huddle-presets" | "huddle-templates" | "huddle-notes" | "memory" | "teammate-gallery") || claims_teammates(method, &parts[2..]) || (parts[2] == "squads" && parts.len() == 3 && method == "POST"))
}

/// `GET teammates`, `POST teammates/default` and `POST teammates/first`; the rest under `teammates/` belongs to other parts of the board.
fn claims_teammates(method: &str, rest: &[String]) -> bool {
    matches!((method, rest.iter().map(String::as_str).collect::<Vec<_>>().as_slice()), ("GET", ["teammates"]) | ("POST", ["teammates", "default" | "first" | "create"]))
}

/// `body(req)`: the JSON body, or 400 "invalid JSON body" (an empty body too).
fn body(call: &Call) -> Result<Value, Answer> {
    let text = String::from_utf8_lossy(call.body);
    parse_json(&text).ok_or_else(|| err(400, "invalid JSON body"))
}

/// `b?.[k]`.
fn get<'a>(b: &'a Value, k: &str) -> Option<&'a Value> {
    jsv::field(Some(b), k)
}

/// `b?.scope ?? "board"`.
fn scope_of(b: &Value) -> Value {
    jsv::or(get(b, "scope"), None).cloned().unwrap_or_else(|| Value::from("board"))
}

/// `{ ...b, name }`: the body's fields with the name from the path.
fn with_name(b: &Value, name: &str) -> Value {
    let mut m = match b {
        Value::Object(m) => m.clone(),
        _ => Default::default(),
    };
    m.insert("name".into(), Value::from(name));
    Value::Object(m)
}

/// Answers a request `claims` took. Blocking (files): run it off the async runtime.
pub fn answer(team: &Team, call: &Call) -> Answer {
    let p = call.parts;
    let slug = p[1].as_str();
    if !team.has_board(slug) {
        return err(404, &format!("board {slug} not found"));
    }
    let m = call.method;
    match p[2].as_str() {
        "teammates" if m == "POST" && p.get(3).is_some_and(|s| s == "create") => {
            // board_mode verifies either a live chat pass or the existing user gate.
            let b = match body(call) {
                Ok(b) => b,
                Err(a) => return a,
            };
            return match team.create_teammate(slug, &b) {
                Ok((created, row)) => ok(if created { 201 } else { 200 }, json!({"created": created, "teammate": row})),
                Err(f) => fail(f),
            };
        }
        "huddle-roles" if p.len() == 3 && m == "GET" => done(200, team.room_catalogue(slug).map(|c| c.view())),
        "huddle-presets" => {
            // The AIs' own teammates (`aiOf`) are in `GET /teammates`; the screens and tools that read this list show
            // the AIs by themselves already.
            if p.len() == 3 && m == "GET" {
                return ok(200, objs(team.teammates(slug).into_iter().filter(|t| super::presets::ai_of(t).is_none()).collect()));
            }
            if call.from_run {
                return err(
                    403,
                    if m == "DELETE" {
                        "a board or huddle run can't delete or reset teammates; ask the user"
                    } else {
                        "a board or huddle run can't save teammates; propose one with propose_teammate and the user saves it with one click"
                    },
                );
            }
            if p.len() == 3 && m == "POST" {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                return done(201, team.save_new_preset(slug, Some(&b), Some(&scope_of(&b))).map(Value::Object));
            }
            if p.len() == 4 && m == "PUT" {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                return done(200, team.save_preset(slug, Some(&with_name(&b, &p[3])), Some(&scope_of(&b))).map(Value::Object));
            }
            if p.len() == 4 && m == "DELETE" {
                return done(200, team.delete_preset(slug, &p[3], call.scope.as_deref()));
            }
            if p.len() == 5 && p[4] == "rename" && m == "POST" {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                let scope = get(&b, "scope").and_then(Value::as_str);
                return done(200, team.rename_with_target(slug, &p[3], get(&b, "name"), scope, get(&b, "editTarget")));
            }
            err(404, "not found")
        }
        "huddle-templates" => {
            if p.len() == 3 && m == "GET" {
                return ok(200, objs(team.templates_view(slug)));
            }
            if call.from_run {
                return err(403, "only the user changes squads (the Team tab); propose one with propose_squad and the user saves it with one click");
            }
            if p.len() == 3 && m == "POST" {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                return done(201, team.save_template(slug, Some(&b), Some(&scope_of(&b))).map(Value::Object));
            }
            if p.len() == 4 && m == "PUT" {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                return done(200, team.save_template(slug, Some(&with_name(&b, &p[3])), Some(&scope_of(&b))).map(Value::Object));
            }
            if p.len() == 4 && m == "DELETE" {
                return done(200, team.delete_template(slug, &p[3], call.scope.as_deref()));
            }
            err(404, "not found")
        }
        "teammates" => {
            if m == "GET" {
                return done(200, team.people(slug));
            }
            if call.from_run {
                return err(403, "only the user picks the first or the default teammate (the Team tab)");
            }
            let b = match body(call) {
                Ok(b) => b,
                Err(a) => return a,
            };
            if p.get(3).map(String::as_str) == Some("first") {
                return done(201, team.make_first(slug, &b).and_then(|_| team.people(slug)));
            }
            if matches!(b["scope"].as_str(), Some("inherit" | "core")) || b.get("expected").is_some() || b.get("boardOverride").is_some() {
                let name = b["name"].as_str().unwrap_or("").trim().trim_start_matches('@');
                let scope = scope_of(&b);
                return done(200, team.save_defaults(slug, scope.as_str().unwrap_or(""), name, b.get("boardOverride"), b.get("expected")).and_then(|_| team.people(slug)));
            }
            let Some(level) = Level::of(Some(&scope_of(&b))) else { return err(400, "scope must be board or global") };
            let Some(name) = get(&b, "name").and_then(Value::as_str).filter(|n| !n.trim().is_empty()) else {
                return err(400, "name is required: the teammate to make the default");
            };
            done(200, team.set_default(slug, name.trim().trim_start_matches('@'), level).and_then(|_| team.people(slug)))
        }
        "squads" => squads(team, call, slug),
        "teammate-gallery" => {
            if p.len() == 3 && m == "GET" {
                return done(200, team.gallery(slug));
            }
            if call.from_run {
                return err(403, "a board or huddle run can't add teammates; propose one with propose_teammate and the user saves it with one click");
            }
            if p.len() == 4 && m == "POST" {
                // The body is optional: `{ scope? }`, "board" (the default) or "global".
                let b = if call.body.iter().all(u8::is_ascii_whitespace) {
                    json!({})
                } else {
                    match body(call) {
                        Ok(b) => b,
                        Err(a) => return a,
                    }
                };
                let Some(level) = Level::of(Some(&scope_of(&b))) else { return err(400, "scope must be board or global") };
                return done(201, team.add_from_gallery(slug, &p[3], Some(level), None));
            }
            err(404, "not found")
        }
        "huddle-notes" => {
            if p.len() == 3 && m == "GET" {
                return match team.notes(slug) {
                    Ok(n) => ok(200, json!({ "notes": n, "cap": NOTES_CAP })),
                    Err(f) => fail(f),
                };
            }
            if call.from_run {
                return err(403, "only the user changes huddle role notes (the Team tab)");
            }
            if p.len() == 5 && m == "PUT" {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                return done(200, team.set_notes(slug, &p[3], &p[4], get(&b, "notes")).map(|ns| serde_json::to_value(ns).unwrap_or(Value::Null)));
            }
            err(404, "not found")
        }
        "memory" => {
            let dir = team.data_dir();
            match (p.len(), m) {
                (3, "GET") => return ok(200, memory::view(dir, slug)),
                (4, "GET") => return done(200, memory::view_of(dir, slug, &p[3])),
                _ => {}
            }
            if call.from_run {
                return err(403, "only the user changes what the teammates know (the Team tab)");
            }
            if p.len() == 5 && m == "DELETE" {
                return done(200, memory::forget(dir, slug, &p[3], &p[4]));
            }
            if (p.len() == 4 && m == "POST") || (p.len() == 5 && m == "PUT") {
                let b = match body(call) {
                    Ok(b) => b,
                    Err(a) => return a,
                };
                return if m == "POST" { done(201, memory::add(dir, slug, &p[3], &b)) } else { done(200, memory::edit(dir, slug, &p[3], &p[4], &b)) };
            }
            err(404, "not found")
        }
        _ => err(404, "not found"),
    }
}

/// `POST /profiles/:p/squads`: the user saves a squad card. Body `{ squad, scope, replace?, card? }`; `card` is
/// `{ ticketId, uuid }` (a ticket chat's card) or `{ huddleId, learningId }` (a huddle's proposed squad).
fn squads(team: &Team, call: &Call, slug: &str) -> Answer {
    if call.from_run {
        return err(403, "a board or huddle run can't save squads or teammates; propose one with propose_squad and the user saves it with one click");
    }
    let b = match body(call) {
        Ok(b) => b,
        Err(a) => return a,
    };
    let scope = scope_of(&b);
    // `b?.card && typeof b.card === "object"`.
    let card = get(&b, "card").filter(|c| c.is_object() || c.is_array());
    let cf = |k: &str| jsv::str_of(card.and_then(|c| jsv::field(Some(c), k)));
    let ticket_card = match (cf("ticketId"), cf("uuid")) {
        (Some(id), Some(uuid)) if !uuid.is_empty() => Some((id, uuid)),
        _ => None,
    };
    let huddle_card = match (cf("huddleId"), cf("learningId")) {
        (Some(h), Some(l)) => Some((h, l)),
        _ => None,
    };
    if card.is_some() && ticket_card.is_none() && huddle_card.is_none() {
        return err(400, "card must be { ticketId, uuid } or { huddleId, learningId }");
    }
    if let Some((id, _)) = ticket_card
        && !team.ticket_exists(slug, id)
    {
        return err(404, &format!("ticket {id} not found"));
    }
    done(201, team.save_squad(slug, get(&b, "squad"), Some(&scope), huddle_card, jsv::is_true(get(&b, "replace")), ticket_card))
}

fn objs(list: Vec<jsv::Obj>) -> Value {
    Value::Array(list.into_iter().map(Value::Object).collect())
}

fn done(status: u16, r: Result<Value, Fail>) -> Answer {
    match r {
        Ok(v) => ok(status, v),
        Err(f) => fail(f),
    }
}

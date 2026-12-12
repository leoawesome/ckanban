//! The chat extras' ticket routes in board mode (`src/api/ticket-files.ts` commands, rewind, rewind-undo, fork;
//! `ticket-actions.ts` planning-command; `profiles.ts` the board's commands). They run inside
//! `tickets::routes::Writes::answer`, after its gate, on a blocking thread; the ticket exists.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::session_file;
use super::rewind;
use crate::runloop::RunLoop;
use crate::runloop::board::{RunError, ts};
use crate::tickets::routes::{Reply, Req, Writes, body_obj, user_only_refusal};
use crate::tickets::writer::{Refusal, block};

/// The paths after `/api/profiles/:p/tickets/:id/` these routes take.
pub fn wanted(method: &str, rest: &[&str]) -> bool {
    matches!(
        (method, rest),
        ("GET", ["commands"]) | ("GET" | "POST", ["rewind" | "rewind-undo"]) | ("POST", ["fork" | "planning-command"])
    )
}

fn query(req: &Req, key: &str) -> Option<String> {
    url::form_urlencoded::parse(req.query.trim_start_matches('?').as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

fn user_only(req: &Req, what: &str) -> Result<(), Refusal> {
    if req.not_user() || req.huddle || !(req.user)() { Err(user_only_refusal(what)) } else { Ok(()) }
}

fn run_err(e: RunError) -> Refusal {
    (e.status, e.message)
}

/// The rewindable entry `uuid` of the ticket's current session: (session id, entry, all entries).
fn rewind_entry(runs: &RunLoop, slug: &str, id: &str, uuid: &str) -> Option<(String, Value, Vec<Value>)> {
    let t = runs.tickets.get(slug, id)?;
    let sid = ts(&t, "sessionId")?.to_string();
    let entries = runs.sessions.entries(&sid);
    let e = entries.iter().find(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid) && crate::runs::js::truthy(e.get("rewind")))?.clone();
    Some((sid, e, entries))
}

/// The ticket's AI when it can rewind (and fork from a message); else a plain 400.
fn rewind_ai(runs: &RunLoop, slug: &str, id: &str, what: &str) -> Result<Arc<dyn crate::provider::Provider>, Refusal> {
    let ai = runs.run_provider(slug, id).map_err(|e| (400, e))?;
    if !ai.capabilities().rewind {
        return Err((400, format!("{what} isn't available on {} tickets: {} can't go back to an earlier message.", crate::provider::provider_name(ai.id()), crate::provider::provider_name(ai.id()))));
    }
    Ok(ai)
}

/// Nothing of the conversation comes before entry `uuid` (going back to it starts the chat over).
fn first_entry(entries: &[Value], uuid: &str) -> bool {
    entries.first().and_then(|e| e.get("uuid")).and_then(Value::as_str) == Some(uuid)
}

fn text_of(e: &Value, k: &str) -> String {
    e.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

pub fn answer(runs: &Arc<RunLoop>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
    let m = req.method.as_str();
    match rest {
        ["commands"] => Ok(Reply::Json(200, Value::Array(runs.commands(slug, id).iter().map(|c| c.view()).collect()))),
        ["planning-command"] => {
            let c = runs.planning_command(slug, id).map_err(|e| (400, e))?;
            Ok(Reply::Json(200, json!({ "command": c })))
        }
        ["rewind"] => {
            // Rewind: cut the chat before one of the user's messages and put the project files back as they were
            // then. GET ?uuid= says what would change; POST { uuid, files } does it. Only the user's click.
            if req.not_user() {
                return Err((403, "Rewind is the user's click, not a board run's".into()));
            }
            let b = if m == "POST" { body_obj(req)? } else { Map::new() };
            let uuid = if m == "POST" {
                match b.get("uuid") {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => crate::runs::js::to_string(v),
                }
            } else {
                query(req, "uuid").unwrap_or_default()
            };
            let ai = rewind_ai(runs, slug, id, "Rewind")?;
            let Some((sid, entry, entries)) = rewind_entry(runs, slug, id, &uuid) else {
                return Err((404, "This message can't be rewound to.".into()));
            };
            let blocked = runs.rewind_blocked(slug, id, false);
            let dir = runs.rewind_dir(slug, id);
            let (text, at) = (text_of(&entry, "text"), text_of(&entry, "at"));
            if m == "GET" {
                let mut out = Map::new();
                out.insert("blocked".into(), blocked.map(Value::String).unwrap_or(Value::Null));
                out.extend(block(rewind::preview_rewind(dir.as_deref(), id, &text, &at)));
                return Ok(Reply::Json(200, Value::Object(out)));
            }
            if let Some(b) = blocked {
                return Err((409, b));
            }
            if ai.id() != crate::provider::CLAUDE {
                return rewind_by_copy(runs, slug, id, ai.as_ref(), (&sid, &uuid), &entry, &entries, dir, b.get("files") != Some(&Value::Bool(false)));
            }
            // Claude: its session file is cut in place.
            let file: PathBuf = session_file(&sid).ok_or_else(|| (404, "The conversation file is missing.".to_string()))?;
            let messages = rewind::messages_from(&entries, &uuid);
            let files = b.get("files") != Some(&Value::Bool(false));
            let _guard = runs.begin_rewind(slug, id).map_err(run_err)?;
            let me = runs.clone();
            let (s, i) = (slug.to_string(), id.to_string());
            let still = move || me.rewind_blocked(&s, &i, true);
            let r = block(rewind::apply_rewind(dir.as_deref(), id, &uuid, &text, &at, rewind::ChatCut::File(&file), files, &sid, &still)).map_err(rewind_refusal)?;
            let mut undo = r.undo.clone();
            undo.insert("messages".into(), json!(messages));
            runs.log_rewind(slug, id, &crate::sessions::log_chat::rewind_event(&sid, &uuid));
            runs.rewound(slug, id, r.cut.empty, None, Some(undo)).map_err(run_err)?;
            let saved = r.restored == 0 || r.undo.get("before").is_some_and(|v| !v.is_null());
            Ok(Reply::Json(200, json!({ "text": text, "restored": r.restored, "messages": messages, "files": r.restored, "undo": true, "filesSaved": saved })))
        }
        ["rewind-undo"] => {
            // Undo the last rewind: the chat (and the files it changed back) as they were just before it.
            if req.not_user() {
                return Err((403, "Undo rewind is the user's click, not a board run's".into()));
            }
            if m == "POST" {
                user_only(req, "Undo rewind")?;
            }
            let b = if m == "POST" { body_obj(req)? } else { Map::new() };
            let files = if m == "POST" { b.get("files") != Some(&Value::Bool(false)) } else { query(req, "files").as_deref() != Some("0") };
            if m == "GET" {
                let t = runs.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
                let u = t.get("rewindUndo").filter(|v| !v.is_null());
                let blocked = runs.undo_rewind_blocked(slug, id, files, false);
                let num = |k: &str| u.and_then(|u| u.get(k)).cloned().filter(|v| !v.is_null()).unwrap_or(json!(0));
                let saved = u.and_then(|u| u.get("before")).is_some_and(|v| crate::runs::js::truthy(Some(v)));
                return Ok(Reply::Json(200, json!({ "available": u.is_some(), "blocked": blocked, "messages": num("messages"), "files": num("files"), "filesSaved": saved })));
            }
            let r = runs.undo_rewind(slug, id, files).map_err(run_err)?;
            Ok(Reply::Json(200, r))
        }
        ["fork"] => {
            // Fork from here: a new ticket like Branch whose chat ends just before this message of the user's.
            if req.not_user() {
                return Err((403, "Fork is the user's click, not a board run's".into()));
            }
            user_only(req, "Fork from here")?;
            rewind_ai(runs, slug, id, "Fork from here")?;
            let b = body_obj(req).unwrap_or_default();
            let uuid = match b.get("uuid") {
                None | Some(Value::Null) => String::new(),
                Some(v) => crate::runs::js::to_string(v),
            };
            let Some((_, entry, _)) = rewind_entry(runs, slug, id, &uuid) else {
                return Err((404, "The chat can't be forked from this message.".into()));
            };
            let (t, warning) = runs.fork_ticket(slug, id, &uuid).map_err(|e| if e.is_conflict() { (409, e.message) } else { (400, e.message) })?;
            Ok(Reply::Json(201, json!({ "id": t.id, "text": text_of(&entry, "text"), "ticket": w.view_pub(slug, &t), "warning": warning })))
        }
        _ => Err((404, "not found".into())),
    }
}

fn rewind_refusal(e: rewind::RewindError) -> Refusal {
    match e {
        rewind::RewindError::Refused(m) => (409, m),
        rewind::RewindError::Failed(m) => (500, m),
    }
}

/// Rewind on an AI that can't cut its stored chat (Codex): it copies the conversation up to just before the turn the
/// message started (`Provider::copy_conversation`), the files come back as for Claude, and the ticket goes on in the
/// copy; the original stays, so Undo switches back to it. Going back to the first message starts the chat over.
#[allow(clippy::too_many_arguments)]
fn rewind_by_copy(runs: &Arc<RunLoop>, slug: &str, id: &str, ai: &dyn crate::provider::Provider, (sid, uuid): (&str, &str), entry: &Value, entries: &[Value], dir: Option<PathBuf>, files: bool) -> Result<Reply, Refusal> {
    let Some(turn) = entry.get("turnId").and_then(Value::as_str).filter(|t| !t.is_empty()) else {
        return Err((404, "This message can't be rewound to.".into()));
    };
    let (text, at) = (text_of(entry, "text"), text_of(entry, "at"));
    let messages = rewind::messages_from(entries, uuid);
    let empty = first_entry(entries, uuid);
    let _guard = runs.begin_rewind(slug, id).map_err(run_err)?;
    let copy = if empty {
        None
    } else {
        let cwd = dir.clone().or_else(|| runs.profile(slug).and_then(|p| p.get("path").and_then(Value::as_str).map(PathBuf::from))).unwrap_or_default();
        match block(ai.copy_conversation(sid, &cwd, &cwd, Some(turn))) {
            Ok(c) => Some(c),
            // A message from before an earlier copy (a second Rewind further back): when the copy doesn't know that
            // turn, the thread that had it is copied instead.
            Err(e) => match entry.get("turnThread").and_then(Value::as_str).filter(|t| !t.is_empty() && *t != sid) {
                Some(owner) => Some(block(ai.copy_conversation(owner, &cwd, &cwd, Some(turn))).map_err(|_| (500, e))?),
                None => return Err((500, e)),
            },
        }
    };
    let file = copy.as_deref().and_then(|c| super::board::session_file_of(ai.id(), c));
    let me = runs.clone();
    let (s, i) = (slug.to_string(), id.to_string());
    let still = move || me.rewind_blocked(&s, &i, true);
    let r = block(rewind::apply_rewind(dir.as_deref(), id, uuid, &text, &at, rewind::ChatCut::Copied { file, empty }, files, sid, &still)).map_err(rewind_refusal)?;
    let mut undo = r.undo.clone();
    undo.insert("messages".into(), json!(messages));
    undo.insert("switch".into(), json!(ai.id()));
    // The user's messages the copy starts with: one more later means a message was sent in it (Undo would lose it).
    let i = entries.iter().position(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid)).unwrap_or(0);
    undo.insert("copyMessages".into(), json!(rewind::user_messages(&entries[..i])));
    runs.rewound(slug, id, empty, copy, Some(undo)).map_err(run_err)?;
    let saved = r.restored == 0 || r.undo.get("before").is_some_and(|v| !v.is_null());
    Ok(Reply::Json(200, json!({ "text": text, "restored": r.restored, "messages": messages, "files": r.restored, "undo": true, "filesSaved": saved })))
}

/// `GET /api/profiles/:p/commands`: skills and commands in the board's folder (the `/` picker of new ticket and
/// schedule descriptions).
pub fn board_commands(profile: &Map<String, Value>) -> Reply {
    let path = profile.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    let list = super::commands::list_commands(&path, std::slice::from_ref(&path));
    Reply::Json(200, Value::Array(list.iter().map(|c| c.view()).collect()))
}

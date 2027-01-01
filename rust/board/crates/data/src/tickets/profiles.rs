//! The board routes that write (`src/api/profiles.ts`): `POST /api/profiles` (a new board), `PATCH` and `DELETE
//! /api/profiles/:p`, `GET /api/profiles/:p/working` (`detect-setup` is R6's, in `git::routes`). `profile.json` is written pretty with a final newline,
//! keys in Bun's order (a changed key keeps its place, a new one goes last), and `profile.updated` goes out.

use std::path::Path;
use std::time::{Duration, Instant};

use ckanban_core::DataDir;
use ckanban_core::home::Profile;
use ckanban_core::jsnum::{num, truthy};
use ckanban_core::record::JsonRecord;
use serde_json::{Map, Value, json};

use super::files::{drop_snippet_scope, js_string};
use super::hooks::BoardHooks;
use super::norm::{TICKET_KINDS, effort_help, effort_help_for, model_help, model_help_for, slugify, valid_effort, valid_effort_for, valid_model, valid_model_for};
use crate::provider::{CLAUDE, known_provider, provider_help, provider_name};
use crate::tickets::norm::{OTHER_AIS, provider_setting_keys};
use super::routes::{Reply, Req, Writes};
use super::writer::{Refusal, bad, block, now};
use crate::git::{repo, setup};
use crate::index::text::js_trim;
use crate::team::{ai_rows, own_board};
use crate::runs::connectors::{Connectors, parse_connector_setting};

fn body_obj(req: &Req) -> Result<Map<String, Value>, Refusal> {
    match serde_json::from_slice::<Value>(&req.body) {
        Ok(Value::Object(m)) => Ok(ckanban_core::jsnum::normalize_map(m)),
        Ok(_) => Ok(Map::new()),
        Err(_) => Err(bad("invalid JSON body")),
    }
}

/// `realFolder`: the folder as the OS sees it; the path as written when it doesn't exist.
fn real_folder(p: &str) -> String {
    std::fs::canonicalize(p).map(|x| x.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string())
}

/// The folder a person or an AI typed for a board: spaces around it go, "~" is the home folder, and it must be there.
fn board_folder(v: Option<&Value>) -> Result<String, Refusal> {
    let raw = js_trim(&js_string(v, "")).to_string();
    let path = match raw.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", std::env::var("HOME").unwrap_or_else(|_| "~".into())),
        _ => raw,
    };
    if path.is_empty() || !Path::new(&path).is_dir() {
        return Err(bad(format!("path is not a directory: {path}")));
    }
    Ok(path)
}

/// `refuseSharedFolder`: one board per folder.
fn refuse_shared(others: &[Map<String, Value>], path: &str) -> Result<(), Refusal> {
    let want = real_folder(path);
    if let Some(o) = others.iter().find(|p| real_folder(p.get("path").and_then(Value::as_str).unwrap_or("")) == want) {
        let name = o.get("name").filter(|v| truthy(Some(v))).or_else(|| o.get("slug")).map(|v| js_string(Some(v), "")).unwrap_or_default();
        return Err(bad(format!("The board \"{name}\" already uses this folder. Open that board instead.")));
    }
    Ok(())
}

fn workspace_value(v: &Value) -> Result<Value, Refusal> {
    match v.as_str() {
        Some("worktree" | "folder") => Ok(v.clone()),
        _ => Err(bad("workspace must be \"worktree\" or \"folder\"")),
    }
}

fn profiles(root: &Path) -> Vec<Map<String, Value>> {
    DataDir::new(root).list_profiles().unwrap_or_default().into_iter().map(|p| p.record.0).collect()
}

fn save(w: &Writes, slug: &str, p: Map<String, Value>) -> Result<(), Refusal> {
    let data = DataDir::new(w.tickets.root().to_path_buf());
    Profile { record: JsonRecord(p.clone()) }.save(&data).map_err(|e| (500, e.to_string()))?;
    w.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": Value::Object(p) }));
    Ok(())
}

/// `POST /api/profiles`: a new board for a folder.
pub fn create(w: &Writes, req: &Req) -> Result<Reply, Refusal> {
    req.no_strangers("Making a board")?;
    let b = body_obj(req)?;
    let name = js_trim(&js_string(b.get("name"), "")).to_string();
    if name.is_empty() {
        return Err(bad("name is required"));
    }
    let path = board_folder(b.get("path"))?;
    if truthy(b.get("effort")) && !valid_effort(&js_string(b.get("effort"), "")) {
        return Err(bad(format!("\"{}\" is not an effort level. Use {}.", js_string(b.get("effort"), ""), effort_help())));
    }
    let root = w.tickets.root().to_path_buf();
    refuse_shared(&profiles(&root), &path)?;
    let data = DataDir::new(root.clone());
    let base = slugify(&name, 40);
    let mut slug = base.clone();
    let mut i = 2;
    // A folder without a profile.json is a deleted board's, still being emptied or not fully removed.
    while data.profile(&slug).is_some() || data.profile_dir(&slug).exists() {
        slug = format!("{base}-{i}");
        i += 1;
    }
    let base_branch = if truthy(b.get("baseBranch")) {
        b["baseBranch"].clone()
    } else {
        let p = Path::new(&path);
        let found = block(async {
            if !repo::is_git_repo(p).await {
                return String::new();
            }
            let detected = repo::detect_base_branch(p).await;
            repo::resolve_base_branch(p, &detected).await.unwrap_or_default()
        });
        Value::String(found)
    };
    let mut p = Map::new();
    p.insert("name".into(), name.into());
    p.insert("slug".into(), slug.clone().into());
    p.insert("path".into(), path.clone().into());
    p.insert("baseBranch".into(), base_branch);
    p.insert("model".into(), if truthy(b.get("model")) { b["model"].clone() } else { Value::Null });
    if truthy(b.get("effort")) {
        p.insert("effort".into(), js_string(b.get("effort"), "").into());
    }
    if b.get("ultracode") == Some(&Value::Bool(true)) {
        p.insert("ultracode".into(), true.into());
    }
    let ai = ai_settings(&b, None)?;
    p.extend(ai.into_iter().filter(|(_, v)| !v.is_null()));
    if b.get("folderTurns") == Some(&Value::Bool(true)) {
        p.insert("folderTurns".into(), true.into());
    }
    p.insert("createdAt".into(), now().into());
    if let Some(ws) = b.get("workspace") {
        p.insert("workspace".into(), workspace_value(ws)?);
    }
    let detected = block(setup::detect_setup(Path::new(&path)));
    let saved = match setup::apply_detection(&Value::Object(p), &detected, false) {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    std::fs::create_dir_all(data.profile_dir(&slug)).map_err(|e| (500, e.to_string()))?;
    super::board_order::forget_place(&root, &slug);
    save(w, &slug, saved.clone())?;
    w.tickets.log_change(req.live.as_ref(), &format!("Made the board \"{}\"", js_string(saved.get("name"), &slug)));
    Ok(Reply::Json(201, Value::Object(saved)))
}

/// Whether `id` is an AI the user removed that the saved setting `key` still names: sent back as it was, it changes nothing.
/// Err: it is removed and newly picked.
fn stays_removed(saved: Option<&Map<String, Value>>, key: &str, id: &str) -> Result<bool, Refusal> {
    let Some(why) = crate::provider::in_use::refusal(id) else { return Ok(false) };
    if saved.and_then(|p| p.get(key)).and_then(Value::as_str) == Some(id) { Ok(true) } else { Err((409, why)) }
}

/// The board's AI settings in a create or PATCH body, checked: `provider` (the default AI, null or "" for Claude),
/// `codexModel`, `codexEffort`, `geminiModel`, `geminiEffort`, `grokModel`, `grokEffort` (null or "" for that AI's own
/// default). Only the keys the body has. An AI the user removed can't be picked; one a saved setting (`saved`) still names
/// may come back with the form, and stays as it is.
fn ai_settings(b: &Map<String, Value>, saved: Option<&Map<String, Value>>) -> Result<Map<String, Value>, Refusal> {
    let mut out = Map::new();
    if let Some(v) = b.get("provider") {
        let id = v.as_str().unwrap_or("");
        if !(v.is_null() || id.is_empty() || known_provider(id)) {
            return Err(bad(format!("\"{}\" is not an AI. Use {}.", js_string(Some(v), ""), provider_help())));
        }
        if !stays_removed(saved, "provider", id)? {
            out.insert("provider".into(), if id.is_empty() { Value::Null } else { id.into() });
        }
    }
    // Which AI runs the board's huddle helpers and short helper answers (null or "": Claude).
    for k in crate::provider::HELPER_AI_KEYS {
        if let Some(v) = b.get(k) {
            let id = v.as_str().unwrap_or("");
            if !(v.is_null() || id.is_empty() || known_provider(id)) {
                return Err(bad(format!("{k}: \"{}\" is not an AI. Use {}.", js_string(Some(v), ""), provider_help())));
            }
            if stays_removed(saved, k, id)? {
                continue;
            }
            if let Some(why) = crate::provider::pick_refusal(k, id) {
                return Err(bad(why));
            }
            out.insert(k.into(), if id.is_empty() || id == crate::provider::CLAUDE { Value::Null } else { id.into() });
        }
    }
    for ai in OTHER_AIS {
        let (mk, ek) = provider_setting_keys(ai);
        for (k, is_model) in [(mk, true), (ek, false)] {
            if let Some(v) = b.get(k) {
                let text = v.as_str().unwrap_or("");
                let ok = if is_model { valid_model_for(ai, text) } else { valid_effort_for(ai, text) };
                if !(v.is_null() || text.is_empty() || ok) {
                    let help = if is_model { model_help_for(ai) } else { effort_help_for(ai) };
                    return Err(bad(format!("{k}: \"{}\" is not a {} {}. Use {help}.", js_string(Some(v), ""), provider_name(ai), if is_model { "model" } else { "effort level" })));
                }
                out.insert(k.into(), if text.is_empty() { Value::Null } else { text.into() });
            }
        }
    }
    Ok(out)
}

/// "Who does tasks" (`taskModels`): null clears; else kind → {teammate?, effortStep?}, only overrides kept.
/// - `teammate`: one of the board's, or an AI's id; saved with the AI it runs on as `provider`, so an older version
///   reads the row. Missing: whoever is at the ticket's desk ("Follow the ticket").
/// - `provider` alone (older pages): that AI's own teammate.
/// - `effortStep`: -1 (one effort step below the teammate's), 1 (one above) or 0/missing (the teammate's).
/// - `model` and `effort` (older pages and rows): taken and dropped, saved as "" so an older version reads "the usual".
/// - `copy: true` with nothing else: a board row that says "Follow the ticket" while all boards name someone.
///
/// A row the board already had (`saved`) is kept as it is, also when its teammate was deleted since.
fn parse_task_models(v: &Value, saved: Option<&Value>, mate: &dyn Fn(&str) -> Option<(String, &'static str)>) -> Result<Value, String> {
    if v.is_null() {
        return Ok(Value::Null);
    }
    let Value::Object(m) = v else { return Err("taskModels must be an object of task kind → { teammate, effortStep }, or null".into()) };
    let mut out = Map::new();
    for (kind, pick) in m {
        if !TICKET_KINDS.contains(&kind.as_str()) {
            return Err(format!("taskModels: \"{kind}\" is not a task kind. Use {}.", TICKET_KINDS.join(", ")));
        }
        if pick.is_null() {
            continue;
        }
        if saved.and_then(|s| s.get(kind)) == Some(pick) {
            out.insert(kind.clone(), pick.clone());
            continue;
        }
        let some = |k: &str| pick.get(k).and_then(Value::as_str).map(str::trim).filter(|p| !p.is_empty());
        // A teammate deleted since stays when the page sends its row back with only another effort step.
        let was = saved.and_then(|s| s.get(kind));
        let kept = |n: &str| {
            let text = |k: &str| was.and_then(|r| r.get(k)).and_then(Value::as_str);
            (text("teammate") == Some(n)).then(|| (n.to_string(), text("provider").and_then(crate::provider::choice::ai_id).unwrap_or(CLAUDE)))
        };
        let who = match some("teammate") {
            Some(n) => Some(mate(n).or_else(|| kept(n)).ok_or_else(|| format!("taskModels.{kind}: there is no teammate @{} on this board.", n.trim_start_matches('@')))?),
            None => None,
        };
        let provider = who.as_ref().map(|w| w.1).or(some("provider"));
        if let Some(ai) = provider
            && !known_provider(ai)
        {
            return Err(format!("taskModels.{kind}: \"{ai}\" is not an AI. Use {}.", provider_help()));
        }
        if let Some(ai) = provider
            && was.and_then(|r| r.get("provider")).and_then(Value::as_str) != Some(ai)
            && let Some(why) = crate::provider::in_use::refusal(ai)
        {
            return Err(format!("taskModels.{kind}: {why}"));
        }
        let step = match pick.get("effortStep") {
            None | Some(Value::Null) => 0,
            Some(v) => match v.as_i64() {
                Some(s @ -1..=1) => s,
                _ => return Err(format!("taskModels.{kind}: effortStep must be -1 (lower), 0 (the teammate's) or 1 (higher).")),
            },
        };
        let mut row = json!({ "model": "", "effort": "" });
        if let Some(ai) = provider {
            row["provider"] = ai.into();
        }
        if let Some((name, _)) = who {
            row["teammate"] = name.into();
        }
        if step != 0 {
            row["effortStep"] = step.into();
        }
        if provider.is_none() && step == 0 {
            if pick.get("copy") != Some(&Value::Bool(true)) {
                continue;
            }
            row["copy"] = true.into();
        }
        out.insert(kind.clone(), row);
    }
    Ok(if out.is_empty() { Value::Null } else { Value::Object(out) })
}

/// Reapply only edits relative to the rows the editor actually saw. A missing
/// row in the submission resets that kind only if the editor had it before.
fn merge_tasks(expected: &Value, submitted: &Value, current: Option<&Value>) -> Result<Value, Refusal> {
    for rows in [expected, submitted] {
        if !rows.is_null() && !rows.as_object().is_some_and(|m| m.keys().all(|k| TICKET_KINDS.contains(&k.as_str()))) {
            return Err(bad("Expected a map of task kinds or null"));
        }
    }
    let mut result = current.and_then(Value::as_object).cloned().unwrap_or_default();
    for kind in TICKET_KINDS {
        let before = expected.get(kind);
        let desired = submitted.get(kind).filter(|v| !v.is_null());
        if before == desired || result.get(kind) == desired {
            continue;
        }
        if result.get(kind) != before {
            return Err((409, format!("Someone changed {kind}. Reopen settings to see their choice.")));
        }
        if let Some(row) = desired {
            result.insert(kind.into(), row.clone());
        } else {
            result.shift_remove(kind);
        }
    }
    Ok(Value::Object(result))
}

fn connectors_json(c: Connectors) -> Value {
    match c {
        Connectors::All => "all".into(),
        Connectors::None => "none".into(),
        Connectors::Keep(list) => json!(list),
    }
}

/// `v` with the saved keys left out: before `short` cuts it, or half a key could stay.
fn masked(w: &Writes, v: &Value) -> Value {
    match v {
        Value::String(s) => w.tickets.masked(s).into(),
        Value::Object(_) | Value::Array(_) => w.tickets.masked(&v.to_string()).into(),
        _ => v.clone(),
    }
}

/// A setting's new value for the history line, cut when long.
fn short(v: &Value) -> String {
    let text = if v.is_null() { "default".into() } else { js_string(Some(v), "") };
    let text = if text.is_empty() || v.is_object() || v.is_array() { v.to_string() } else { text };
    if text.chars().count() > 80 { text.chars().take(80).collect::<String>() + "…" } else { text }
}

/// The settings `PATCH /api/profiles/:p` takes; it ignores any other name, so `update_board` checks them first.
pub fn setting_names() -> Vec<&'static str> {
    let mut out = vec![
        "name", "path", "baseBranch", "provider", "model", "effort", "ultracode", "mainModel", "taskModels", "expectedTaskModels", "smallJob", "teamDefaults", "freshChatTokens", "chrome", "browsers", "claudeAiConnectors", "workspace",
        "copyFiles", "setupCommand", "cleanupCommand", "setupDetected", "doneCheck", "reviewLimit", "stallMinutes", "keepAwake", "folderTurns", "lessUsed", "artifacts", "checkinOfferDismissed",
    ];
    out.extend(crate::provider::HELPER_AI_KEYS);
    for ai in crate::provider::PROVIDER_IDS {
        let (m, e) = crate::provider::catalog::provider_setting_keys(ai);
        out.extend([m, e]);
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|k| seen.insert(*k));
    out
}

/// What comes before an AI's deletion of board `slug`: without `force` it hears what would go (Err); with it, every
/// title is written down (`stop_everything` then stops the work).
fn delete_by_ai(w: &Writes, req: &Req, live: &crate::runloop::live_pass::Live, slug: &str, name: &str) -> Result<(), Refusal> {
    use super::routes::{ask_force, count, forced, names};
    /// Titles shown in the answer; the record has them all.
    const SHOWN: usize = 20;
    let list = w.tickets.list(slug);
    let hooks = w.tickets.hooks();
    if !forced(req)? {
        let mut lost = Vec::new();
        if !list.tickets.is_empty() {
            let more = if list.tickets.len() > SHOWN { format!(" and {} more", list.tickets.len() - SHOWN) } else { String::new() };
            lost.push(format!("its {}: {}{more}", count(list.tickets.len(), "ticket"), names(list.tickets.iter().take(SHOWN).map(|t| (t.id.as_str(), t.title.as_str())))));
        }
        lost.extend(w.would_lose(slug, &list.tickets));
        lost.extend(hooks.board_work(slug).iter().filter_map(|x| {
            let (id, title) = (x["id"].as_str().unwrap_or(""), x["title"].as_str().unwrap_or(""));
            match x["kind"].as_str() {
                Some("quickChat") => Some(format!("the quick chat {id} (\"{title}\") is replying")),
                Some("job") => Some(format!("the command of job {id} (\"{title}\") is running")),
                _ => None,
            }
        }));
        return if lost.is_empty() { w.tickets.log_deletion(live, slug, true, &format!("Deleted the board \"{name}\""), &[]) } else { Err(ask_force(&format!("the board \"{name}\" ({slug})"), &lost)) };
    }
    let gone: Vec<(String, String)> = list.tickets.iter().map(|t| (t.id.clone(), t.title.clone())).collect();
    w.tickets.log_deletion(live, slug, true, &format!("Deleted the board \"{name}\" with its {}", count(gone.len(), "ticket")), &gone)
}

/// How long a deletion waits for the board's work to end.
const STOP_WAIT: Duration = Duration::from_secs(30);

/// The work by name: "“Oak table”", "the quick chat “…”", "the command “…”". A ticket counts once, also with a visitor
/// or a meeting at work in it.
fn work_names(work: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for x in work {
        let title = x["title"].as_str().filter(|t| !t.is_empty()).map(|t| format!("“{t}”"));
        let name = match x["kind"].as_str() {
            Some("quickChat") => title.map_or("a quick chat".into(), |t| format!("the quick chat {t}")),
            Some("job") => title.map_or("a command".into(), |t| format!("the command {t}")),
            _ => title.unwrap_or("a ticket".into()),
        };
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// "“Oak table”, “Shelf” and 3 more".
fn few(names: &[String]) -> String {
    match names {
        [] => "something".into(),
        [a] => a.clone(),
        [a, b] => format!("{a} and {b}"),
        [a, b, c] => format!("{a}, {b} and {c}"),
        [a, b, rest @ ..] => format!("{a}, {b} and {} more", rest.len()),
    }
}

/// Why a person's deletion without `force` is refused.
fn works_now(work: &[Value]) -> String {
    let names = work_names(work);
    let verb = match (names.len(), work.first().and_then(|x| x["kind"].as_str())) {
        (0 | 1, Some("job")) => "is running",
        (0 | 1, _) => "is working",
        _ => "are working",
    };
    let line = few(&names);
    let mut c = line.chars();
    let line: String = c.next().map(|a| a.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default();
    format!("{line} {verb}. Nothing was deleted.")
}

/// Stops everything that works on the board and waits for its end, at most `wait`; for a person's deletion and an
/// AI's. The board is held (`hold_board`), so nothing new starts, but it looks again after every stop all the same.
/// Err: something didn't end; what was stopped stays stopped, and nothing was deleted. No lock is held here.
fn stop_everything(hooks: &dyn BoardHooks, slug: &str, wait: Duration) -> Result<(), Refusal> {
    let end = Instant::now() + wait;
    let mut asked: Option<(Instant, Vec<Value>)> = None;
    loop {
        let left = hooks.board_left(slug);
        if left.is_empty() {
            return Ok(());
        }
        if Instant::now() >= end {
            let secs = wait.as_secs();
            return Err((409, format!("Couldn't stop {} in {secs} seconds. Nothing was deleted. Try again in a moment.", few(&work_names(&left)))));
        }
        // Asked again for something new, and now and then for what is still there (it may have been starting).
        if asked.as_ref().is_none_or(|(at, was)| at.elapsed() > Duration::from_secs(2) || left.iter().any(|x| !was.contains(x))) {
            hooks.stop_board(slug);
            asked = Some((Instant::now(), left));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Lets work start on the board again, however its deletion ends.
struct Held<'a>(&'a dyn BoardHooks, &'a str);
impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.0.release_board(self.1);
    }
}

/// `DELETE /api/profiles/:p`: what works there ends first, then the board's folder goes.
fn delete(w: &Writes, req: &Req, data: &DataDir, slug: &str, name: &str) -> Result<Reply, Refusal> {
    use super::routes::forced;
    let hooks = w.tickets.hooks();
    if !hooks.hold_board(slug) {
        return Err((409, format!("The board \"{name}\" is being deleted already.")));
    }
    let _held = Held(&*hooks, slug);
    if let Some(live) = &req.live {
        delete_by_ai(w, req, live, slug, name)?;
    } else {
        let work = hooks.board_work(slug);
        if !work.is_empty() {
            if !forced(req)? {
                return Err((409, works_now(&work)));
            }
            // A program a run started that doesn't say so may not stop everybody's work.
            req.live_or("Stopping what works on a board to delete it", &*req.from_user)?;
        }
    }
    if let Err(e) = stop_everything(&*hooks, slug, STOP_WAIT) {
        if let Some(live) = &req.live {
            let _ = w.tickets.log_deletion(live, slug, true, &format!("That deletion of the board \"{name}\" didn't happen: {}", e.1), &[]);
        }
        return Err(e);
    }
    let dir = data.profile_dir(slug);
    // When this fails, the deletion below meets the same file and says why.
    let _ = w.tickets.close_board(slug);
    let mut gone = std::fs::remove_dir_all(&dir);
    // A file written while the folder went (a line of a run just over) makes it fail: once more, a moment later.
    for _ in 0..3 {
        if gone.as_ref().err().is_none_or(|e| e.kind() == std::io::ErrorKind::NotFound) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
        gone = std::fs::remove_dir_all(&dir);
    }
    w.tickets.forget_board(slug);
    drop_snippet_scope(w.tickets.root(), slug, &w.tickets.bus);
    hooks.kill_shells(slug);
    // Something that started between the last look and the deletion.
    if !hooks.board_left(slug).is_empty() {
        hooks.stop_board(slug);
    }
    hooks.board_deleted(slug);
    w.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": null }));
    if let (Some(live), Err(e)) = (&req.live, gone)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        let _ = w.tickets.log_deletion(live, slug, true, &format!("That deletion stopped partway ({e}): some files of the board \"{name}\" are still there"), &[]);
    }
    Ok(Reply::Empty(204))
}

/// `GET /api/profiles/:p/working`: what works on the board now, for the question before it is deleted.
pub fn working(w: &Writes, slug: &str) -> Reply {
    Reply::Json(200, json!({ "working": w.tickets.hooks().board_work(slug) }))
}

/// `PATCH`/`DELETE /api/profiles/:p`.
pub fn routes(w: &Writes, req: &Req, slug: &str) -> Result<Reply, Refusal> {
    let root = w.tickets.root().to_path_buf();
    let data = DataDir::new(root.clone());
    let profile = data.profile(slug).map(|p| p.record.0).ok_or_else(|| (404, format!("board {slug} not found")))?;
    req.no_strangers("Changing a board's settings")?;
    let folder = profile.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    if req.method == "DELETE" {
        if let Some(why) = own_board::refusal(&profile, "deleted") {
            return Err((409, why));
        }
        return delete(w, req, &data, slug, &js_string(profile.get("name"), slug));
    }
    let mut b = body_obj(req)?;
    // What it has already changes nothing and passes (a resent form).
    for (k, what) in [("name", "renamed"), ("path", "moved to another folder"), ("lessUsed", "moved in the list of boards")] {
        let same = |v: &Value| profile.get(k).map_or(!truthy(Some(v)), |was| was == v);
        if b.get(k).is_some_and(|v| !same(v))
            && let Some(why) = own_board::refusal(&profile, what)
        {
            return Err((409, why));
        }
    }
    let shared = b.contains_key("teamDefaults");
    if shared || b.contains_key("smallJob") {
        req.live_or("Changing the Team defaults", &*req.from_user)?;
        if let Some(name) = b.get("smallJob").and_then(Value::as_str) {
            let team = w.tickets.team().ok_or_else(|| bad("Team is unavailable"))?;
            team.small_default(slug, name, shared).map_err(|e| (e.status, e.message))?;
            w.tickets.log_change(req.live.as_ref(), &format!("Changed who does the small jobs to {name}{}", if shared { " on all boards" } else { "" }));
            return Ok(Reply::Json(200, json!({})));
        }
    }
    let mut original = Map::new();
    if shared {
        original = data.team_defaults().0;
        b = b.remove("teamDefaults").and_then(|v| v.as_object().cloned()).ok_or_else(|| bad("Expected Team settings"))?;
        b.retain(|k, _| matches!(k.as_str(), "model" | "effort" | "mainModel" | "taskModels" | "expectedTaskModels")
            || OTHER_AIS.iter().any(|ai| { let (m,e) = provider_setting_keys(ai); k == m || k == e }));
        if let Some(v) = b.get("model").filter(|v| !v.is_null() && !v.as_str().is_some_and(valid_model)) {
            return Err(bad(format!("Unknown model {v}")));
        }
    }
    let profile = if shared { original } else { profile };
    let mut next = profile.clone();
    let set = |next: &mut Map<String, Value>, k: &str, v: Value| {
        next.insert(k.into(), v);
    };
    for k in ["name", "path", "baseBranch"] {
        if let Some(v) = b.get(k) {
            let text = js_string(Some(v), "");
            // Without its folder no ticket on the board starts. The saved folder sent back passes also when it has gone
            // since, so the other settings can still be saved.
            let text = if k == "path" && text != folder { board_folder(Some(v))? } else { text };
            set(&mut next, k, text.into());
        }
    }
    if let Some(v) = b.get("model") {
        set(&mut next, "model", if truthy(Some(v)) { v.clone() } else { Value::Null });
    }
    if let Some(v) = b.get("mainModel") {
        if truthy(Some(v)) && !v.as_str().is_some_and(valid_model) {
            return Err(bad(format!("\"{}\" is not a model name. Use {}.", js_string(Some(v), ""), model_help())));
        }
        set(&mut next, "mainModel", if truthy(Some(v)) { v.clone() } else { Value::Null });
    }
    // The board's AI, "Who does tasks" and the AI of its meetings and small jobs pick which teammate or AI does the
    // work: a program a run started that can't say which run it is may not change them (`from_user`, asked only for a
    // changed value). Sending what the board already has changes nothing and passes (a resent form).
    let may = |what: &str| req.live_or(what, &*req.from_user);
    if let Some(v) = b.get("taskModels") {
        let merged = b.get("expectedTaskModels").map(|base| merge_tasks(base, v, profile.get("taskModels"))).transpose()?;
        let v = merged.as_ref().unwrap_or(v);
        let who = w.tickets.team().map(|t| t.who(slug)).unwrap_or_default();
        let mate = |n: &str| {
            let pick = w.tickets.task_mate(&who, n)?;
            if shared {
                let row = who.choice(&pick.0)?;
                if !["source", "base"].iter().any(|k| row.get(*k).and_then(Value::as_str) == Some("global")) {
                    return None;
                }
            }
            Some(pick)
        };
        if who.personal
            && let Some(rows) = v.as_object()
        {
            for (kind, row) in rows {
                if row.get("teammate").is_none_or(Value::is_null)
                    && row.get("provider").and_then(Value::as_str).is_some_and(|a| !a.is_empty())
                    && profile.get("taskModels").and_then(|r| r.get(kind)) != Some(row)
                {
                    return Err(bad(format!("Choose a saved teammate for {kind}")));
                }
            }
        }
        let picked = parse_task_models(v, profile.get("taskModels"), &mate).map_err(bad)?;
        if &picked != profile.get("taskModels").unwrap_or(&Value::Null) {
            may("Changing who does tasks")?;
        }
        set(&mut next, "taskModels", picked);
    }
    let ai = ai_settings(&b, Some(&profile))?;
    // Unset and "claude" are told apart, so a run can't flip between them either.
    let board_ai = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(v) = ai.get("provider")
        && board_ai(Some(v)) != board_ai(profile.get("provider"))
    {
        may("Changing the board's AI (who works its new tickets)")?;
    }
    // Unset and "claude" mean Claude for these (`ai_settings` saves both as null).
    let helper_ai = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty() && *s != CLAUDE).map(str::to_string);
    for k in crate::provider::HELPER_AI_KEYS {
        if let Some(v) = ai.get(k)
            && helper_ai(Some(v)) != helper_ai(profile.get(k))
        {
            may(&format!("Changing which AI runs the board's {}", if k == crate::provider::HELPER_AI { "small jobs" } else { "meetings" }))?;
        }
    }
    for (k, v) in ai {
        set(&mut next, &k, v);
    }
    // The model and effort of each AI are its teammate's (`board_settings_changed`): the user's, as on the Team screen.
    let same = |k: &str, v: &Value| {
        let of = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        of(Some(v)) == of(profile.get(k))
    };
    for id in crate::provider::PROVIDER_IDS {
        let (m, e) = crate::provider::catalog::provider_setting_keys(id);
        if [m, e].iter().any(|k| b.get(*k).is_some_and(|v| !same(k, v))) {
            may(&format!("Changing the model and effort {} works with", crate::provider::provider_name(id)))?;
        }
    }
    if let Some(v) = b.get("freshChatTokens") {
        let ok = v.is_null() || v.as_f64().is_some_and(|n| n > 0.0 && n <= 10_000_000.0);
        if !ok {
            return Err(bad("freshChatTokens must be a positive number, or null for the default"));
        }
        set(&mut next, "freshChatTokens", v.as_f64().map(|n| num((n + 0.5).floor())).unwrap_or(Value::Null));
    }
    if b.contains_key("chrome") || b.contains_key("browsers") {
        // The old `chrome` field rewrites the board's list too: both need the same check.
        req.live_or("Choosing the board's browsers", &*req.user)?;
        let (chrome, browsers) = w.tickets.hooks().browsers(slug, true, b.get("browsers"), b.get("chrome"))?;
        if b.contains_key("browsers") {
            set(&mut next, "browsers", browsers);
            set(&mut next, "chrome", chrome);
        } else {
            set(&mut next, "chrome", chrome);
            set(&mut next, "browsers", browsers);
        }
    }
    if let Some(v) = b.get("checkinOfferDismissed") {
        set(&mut next, "checkinOfferDismissed", (v == &Value::Bool(true)).into());
    }
    if let Some(v) = b.get("effort") {
        if truthy(Some(v)) && !valid_effort(&js_string(Some(v), "")) {
            return Err(bad(format!("\"{}\" is not an effort level. Use {}.", js_string(Some(v), ""), effort_help())));
        }
        set(&mut next, "effort", if truthy(Some(v)) { v.clone() } else { Value::Null });
    }
    if let Some(v) = b.get("ultracode") {
        if !v.is_boolean() {
            return Err(bad("ultracode must be true or false"));
        }
        set(&mut next, "ultracode", v.clone());
        if next.get("effort").and_then(Value::as_str) == Some("ultracode") {
            set(&mut next, "effort", "xhigh".into());
        }
    }
    if let Some(v) = b.get("copyFiles") {
        let Value::Array(a) = v else { return Err(bad("copyFiles must be a list of paths")) };
        let mut out: Vec<String> = Vec::new();
        for f in a.iter().map(|f| js_trim(&js_string(Some(f), "")).to_string()).filter(|f| !f.is_empty()) {
            if !out.contains(&f) {
                out.push(f);
            }
        }
        set(&mut next, "copyFiles", json!(out));
    }
    for k in ["setupCommand", "cleanupCommand"] {
        if let Some(v) = b.get(k) {
            set(&mut next, k, js_trim(&js_string(Some(v), "")).into());
        }
    }
    if let Some(v) = b.get("doneCheck") {
        if !v.is_string() && !v.is_null() {
            return Err(bad("doneCheck must be a command or empty"));
        }
        set(&mut next, "doneCheck", js_trim(&js_string(Some(v), "")).into());
    }
    for k in ["keepAwake", "folderTurns", "lessUsed"] {
        if let Some(v) = b.get(k) {
            set(&mut next, k, truthy(Some(v)).into());
        }
    }
    if let Some(v) = b.get("artifacts") {
        set(&mut next, "artifacts", truthy(Some(v)).into());
    }
    if let Some(v) = b.get("workspace") {
        set(&mut next, "workspace", workspace_value(v)?);
    }
    if let Some(v) = b.get("claudeAiConnectors") {
        let c = parse_connector_setting(v).ok_or_else(|| bad("claudeAiConnectors must be \"all\", \"none\" or a list of connector names"))?;
        set(&mut next, "claudeAiConnectors", connectors_json(c));
    }
    if let Some(v) = b.get("stallMinutes") {
        let ok = v.as_f64().is_some_and(|n| n.fract() == 0.0 && (0.0..=1440.0).contains(&n));
        if !ok {
            return Err(bad("stallMinutes must be a whole number of minutes from 0 (off) to 1440"));
        }
        set(&mut next, "stallMinutes", v.clone());
    }
    if let Some(v) = b.get("reviewLimit") {
        let max = crate::git::review_size::MAX_LIMIT as f64;
        let ok = v.as_f64().is_some_and(|n| n.fract() == 0.0 && (0.0..=max).contains(&n));
        if !ok {
            return Err(bad("reviewLimit must be a whole number of lines from 0 (off) to 1000000"));
        }
        set(&mut next, "reviewLimit", v.clone());
    }
    if let Some(v) = b.get("setupDetected") {
        set(&mut next, "setupDetected", if truthy(Some(v)) && v.is_object() { v.clone() } else { Value::Null });
    }
    if shared {
        let _lock = ai_rows::PROFILE_WRITES.lock();
        let file = root.join("team-defaults.json");
        let current = JsonRecord::read(&file).map_err(|e| (500, e.to_string()))?;
        if current.is_none() && (file.exists() || !profile.is_empty()) || current.is_some_and(|r| r.0 != profile) {
            return Err((409, "Team defaults changed. Reopen Team.".into()));
        }
        next.retain(|_, v| !v.is_null());
        let value = Value::Object(next);
        use ckanban_core::datafile::{formats, write_json};
        write_json(&file, &value, formats::PROFILE).map_err(|e| (500, e.to_string()))?;
        w.tickets.log_change(req.live.as_ref(), "Changed the Team defaults of all boards");
        return Ok(Reply::Json(200, value));
    }
    let new_path = next.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    if new_path != folder && real_folder(&new_path) != real_folder(&folder) {
        let others: Vec<Map<String, Value>> = profiles(&root).into_iter().filter(|p| p.get("slug").and_then(Value::as_str) != Some(slug)).collect();
        refuse_shared(&others, &new_path)?;
    }
    if new_path != folder {
        w.tickets.hooks().kill_shells(slug);
    }
    // Only what this request changed goes onto the file as it is now: the teammates write their settings there too.
    let mut saved = ai_rows::save_profile_changes(&root, slug, &profile, &next).map_err(|e| (e.status, e.message))?;
    w.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": Value::Object(saved.clone()) }));
    // A changed AI, model or effort is the board's teammates' too.
    if let Some(team) = w.tickets.team() {
        if let Err(e) = team.board_settings_changed(slug, &profile, &next) {
            eprintln!("[team] {slug}: its teammates don't follow the changed AI settings: {}", e.message);
        }
        saved = data.profile(slug).map(|p| p.record.0).unwrap_or(saved);
    }
    // "One ticket at a time in my folder" changed: the running cards' "Shares the folder" pill comes or goes now.
    if profile.get("folderTurns") != next.get("folderTurns") {
        for (s, id) in w.tickets.runs.running_tickets() {
            if s == slug
                && let Some(t) = w.tickets.get(slug, &id)
            {
                w.tickets.emit(slug, &t);
            }
        }
    }
    w.tickets.hooks().board_changed(slug);
    if req.live.is_some() {
        let changed: Vec<String> = next.iter().filter(|(k, v)| profile.get(*k).unwrap_or(&Value::Null) != *v).map(|(k, v)| format!("{k}: {}", short(&masked(w, v)))).collect();
        if !changed.is_empty() {
            w.tickets.log_change(req.live.as_ref(), &format!("Changed the settings of the board \"{}\" ({})", js_string(saved.get("name"), slug), changed.join(", ")));
        }
    }
    Ok(Reply::Json(200, Value::Object(saved)))
}

#[cfg(test)]
mod delete_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Work that ends `after` this many asks to stop, and then lets one more piece start (`next`).
    struct Work {
        asks: AtomicUsize,
        after: usize,
        next: bool,
    }
    impl BoardHooks for Work {
        fn working(&self, _: &str) -> Vec<Value> {
            let n = self.asks.load(Ordering::SeqCst);
            if n < self.after {
                vec![json!({ "kind": "run", "id": "t_1", "title": "Oak table" })]
            } else if self.next && n == self.after {
                vec![json!({ "kind": "run", "id": "t_2", "title": "Shelf" })]
            } else {
                Vec::new()
            }
        }
        fn stop_board(&self, _: &str) {
            self.asks.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn it_looks_again_after_a_stop_and_gives_up_in_plain_words() {
        let work = |after, next| Work { asks: AtomicUsize::new(0), after, next };
        let w = work(1, true);
        assert_eq!(stop_everything(&w, "b", Duration::from_secs(5)), Ok(()));
        assert_eq!(w.asks.load(Ordering::SeqCst), 2, "what started after the first stop is stopped too");
        let quiet = work(0, false);
        assert_eq!(stop_everything(&quiet, "b", Duration::ZERO), Ok(()));
        assert_eq!(quiet.asks.load(Ordering::SeqCst), 0);
        let stuck = stop_everything(&work(99, false), "b", Duration::from_secs(1)).unwrap_err();
        assert_eq!(stuck, (409, "Couldn't stop “Oak table” in 1 seconds. Nothing was deleted. Try again in a moment.".into()));
    }

    #[test]
    fn the_refusal_names_the_work() {
        let x = |kind: &str, title: Value| json!({ "kind": kind, "title": title });
        let says = |w: &[Value]| works_now(w).replace(" Nothing was deleted.", "");
        assert_eq!(says(&[x("run", "Oak table".into()), x("visitor", "Oak table".into())]), "“Oak table” is working.");
        assert_eq!(says(&[x("run", Value::Null)]), "A ticket is working.");
        assert_eq!(says(&[x("job", "Backup".into())]), "The command “Backup” is running.");
        assert_eq!(says(&[x("run", "A".into()), x("quickChat", "Hi".into())]), "“A” and the quick chat “Hi” are working.");
        let many: Vec<Value> = ["A", "B", "C", "D"].map(|t| x("run", t.into())).to_vec();
        assert_eq!(says(&many), "“A”, “B” and 2 more are working.");
    }
}

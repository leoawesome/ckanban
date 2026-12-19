//! The board routes that write (`src/api/profiles.ts`): `POST /api/profiles` (a new board), `PATCH` and `DELETE
//! /api/profiles/:p` (`detect-setup` is R6's, in `git::routes`). `profile.json` is written pretty with a final newline,
//! keys in Bun's order (a changed key keeps its place, a new one goes last), and `profile.updated` goes out.

use std::path::Path;

use ckanban_core::DataDir;
use ckanban_core::home::Profile;
use ckanban_core::jsnum::{num, truthy};
use ckanban_core::record::JsonRecord;
use serde_json::{Map, Value, json};

use super::files::{drop_snippet_scope, js_string};
use super::norm::{EFFORTS, KIND_DEFAULTS, TICKET_KINDS, effort_help, effort_help_for, model_help, model_help_for, slugify, valid_effort, valid_effort_for, valid_model, valid_model_for};
use crate::provider::{CLAUDE, known_provider, provider_help, provider_name};
use crate::tickets::norm::{OTHER_AIS, provider_setting_keys};
use super::routes::{Reply, Req, Writes, cap_value, user_only_refusal};
use super::task_who::OWN_MODEL_KINDS;
use super::writer::{Refusal, bad, block, now};
use crate::git::{repo, setup};
use crate::index::text::js_trim;
use crate::team::ai_rows;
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
    let mut all: Vec<Map<String, Value>> = DataDir::new(root).list_profiles().unwrap_or_default().into_iter().map(|p| p.record.0).collect();
    all.sort_by(|a, b| js_string(a.get("createdAt"), "").cmp(&js_string(b.get("createdAt"), "")));
    all
}

fn save(w: &Writes, slug: &str, p: Map<String, Value>) -> Result<(), Refusal> {
    let data = DataDir::new(w.tickets.root().to_path_buf());
    Profile { record: JsonRecord(p.clone()) }.save(&data).map_err(|e| (500, e.to_string()))?;
    w.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": Value::Object(p) }));
    Ok(())
}

/// `POST /api/profiles`: a new board for a folder.
pub fn create(w: &Writes, req: &Req) -> Result<Reply, Refusal> {
    let b = body_obj(req)?;
    let name = js_trim(&js_string(b.get("name"), "")).to_string();
    let raw = js_trim(&js_string(b.get("path"), "")).to_string();
    let path = match raw.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", std::env::var("HOME").unwrap_or_else(|_| "~".into())),
        _ => raw,
    };
    if name.is_empty() {
        return Err(bad("name is required"));
    }
    if path.is_empty() || !Path::new(&path).is_dir() {
        return Err(bad(format!("path is not a directory: {path}")));
    }
    if truthy(b.get("effort")) && !valid_effort(&js_string(b.get("effort"), "")) {
        return Err(bad(format!("\"{}\" is not an effort level. Use {}.", js_string(b.get("effort"), ""), effort_help())));
    }
    let root = w.tickets.root().to_path_buf();
    refuse_shared(&profiles(&root), &path)?;
    let data = DataDir::new(root.clone());
    let base = slugify(&name, 40);
    let mut slug = base.clone();
    let mut i = 2;
    while data.profile(&slug).is_some() {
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
    let ai = ai_settings(&b)?;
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
    save(w, &slug, saved.clone())?;
    Ok(Reply::Json(201, Value::Object(saved)))
}

/// The board's AI settings in a create or PATCH body, checked: `provider` (the default AI, null or "" for Claude),
/// `codexModel`, `codexEffort`, `geminiModel`, `geminiEffort`, `grokModel`, `grokEffort` (null or "" for that AI's own
/// default). Only the keys the body has.
fn ai_settings(b: &Map<String, Value>) -> Result<Map<String, Value>, Refusal> {
    let mut out = Map::new();
    if let Some(v) = b.get("provider") {
        let id = v.as_str().unwrap_or("");
        if !(v.is_null() || id.is_empty() || known_provider(id)) {
            return Err(bad(format!("\"{}\" is not an AI. Use {}.", js_string(Some(v), ""), provider_help())));
        }
        out.insert("provider".into(), if id.is_empty() { Value::Null } else { id.into() });
    }
    // Which AI runs the board's huddle helpers and short helper answers (null or "": Claude).
    for k in crate::provider::HELPER_AI_KEYS {
        if let Some(v) = b.get(k) {
            let id = v.as_str().unwrap_or("");
            if !(v.is_null() || id.is_empty() || known_provider(id)) {
                return Err(bad(format!("{k}: \"{}\" is not an AI. Use {}.", js_string(Some(v), ""), provider_help())));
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

/// "Who does tasks" (`taskModels`): null clears; else kind → {model, effort, provider?, teammate?}, only overrides kept.
/// - No `teammate` or `provider`: whoever does the task, with model and effort in Claude's names ("" for one of them:
///   the usual one). The kinds that run on the teammate's own model keep a row that says today's default too.
/// - `provider` (older pages): that AI's own teammate. Another AI than Claude holds that AI's names, "" for the board's.
/// - `teammate`: one of the board's, or an AI's id; saved with the AI it runs on, so an older version reads the row.
///
/// A row the board already had (`saved`) is kept as it is, also when its teammate was deleted since.
fn parse_task_models(v: &Value, saved: Option<&Value>, explicit: bool, mate: &dyn Fn(&str) -> Option<(String, &'static str)>) -> Result<Value, String> {
    if v.is_null() {
        return Ok(Value::Null);
    }
    let Value::Object(m) = v else { return Err("taskModels must be an object of task kind → { model, effort }, or null".into()) };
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
        let model = pick.get("model");
        let effort = pick.get("effort");
        let some = |k: &str| pick.get(k).and_then(Value::as_str).map(str::trim).filter(|p| !p.is_empty());
        let who = match some("teammate") {
            Some(n) => Some(mate(n).ok_or_else(|| format!("taskModels.{kind}: there is no teammate @{} on this board.", n.trim_start_matches('@')))?),
            None => None,
        };
        let provider = who.as_ref().map(|w| w.1).or(some("provider"));
        if let Some(ai) = provider {
            if !known_provider(ai) {
                return Err(format!("taskModels.{kind}: \"{ai}\" is not an AI. Use {}.", provider_help()));
            }
            if ai != CLAUDE || who.is_some() {
                let text = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
                let (model, effort) = (text(model), text(effort));
                let name = provider_name(ai);
                if !(model.is_empty() || valid_model_for(ai, &model)) {
                    return Err(format!("taskModels.{kind}: \"{model}\" is not a {name} model. Use {}.", model_help_for(ai)));
                }
                if !(effort.is_empty() || valid_effort_for(ai, &effort)) {
                    return Err(format!("taskModels.{kind}: \"{effort}\" is not a {name} effort level. Use {}.", effort_help_for(ai)));
                }
                let mut row = json!({ "provider": ai, "model": model, "effort": effort });
                if let Some((name, _)) = who {
                    row["teammate"] = name.into();
                }
                out.insert(kind.clone(), row);
                continue;
            }
        }
        let empty = |v: Option<&Value>| v.and_then(Value::as_str) == Some("");
        if empty(model) && empty(effort) && provider.is_none() {
            if pick.get("copy") == Some(&Value::Bool(true)) {
                out.insert(kind.clone(), json!({"model":"","effort":"","copy":true}));
            }
            continue;
        }
        if !empty(model) && !model.and_then(Value::as_str).is_some_and(valid_model) {
            return Err(format!("taskModels.{kind}: \"{}\" is not a model name. Use {}.", js_string(model, "undefined"), model_help()));
        }
        if !empty(effort) && !effort.and_then(Value::as_str).is_some_and(valid_effort) {
            return Err(format!("taskModels.{kind}: \"{}\" is not an effort level. Use {}.", js_string(effort, "undefined"), EFFORTS.join(", ")));
        }
        let (model, effort) = (model.and_then(Value::as_str).unwrap_or(""), effort.and_then(Value::as_str).unwrap_or(""));
        let d = KIND_DEFAULTS.iter().find(|(k, _, _)| k == kind).map(|(_, m, e)| (*m, *e)).unwrap_or(("", ""));
        if let Some(ai) = provider {
            out.insert(kind.clone(), json!({ "provider": ai, "model": model, "effort": effort }));
        } else if explicit || model != d.0 || effort != d.1 || OWN_MODEL_KINDS.contains(&kind.as_str()) {
            out.insert(kind.clone(), json!({ "model": model, "effort": effort }));
        }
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

/// `PATCH`/`DELETE /api/profiles/:p`.
pub fn routes(w: &Writes, req: &Req, slug: &str) -> Result<Reply, Refusal> {
    let root = w.tickets.root().to_path_buf();
    let data = DataDir::new(root.clone());
    let profile = data.profile(slug).map(|p| p.record.0).ok_or_else(|| (404, format!("board {slug} not found")))?;
    let folder = profile.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    if req.method == "DELETE" {
        if w.reads.live.board_running(slug) > 0 {
            return Err((409, "board has running tickets".into()));
        }
        let _ = std::fs::remove_dir_all(data.profile_dir(slug));
        w.tickets.forget_board(slug);
        drop_snippet_scope(&root, slug, &w.tickets.bus);
        w.tickets.hooks().kill_shells(slug);
        w.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": null }));
        return Ok(Reply::Empty(204));
    }
    let mut b = body_obj(req)?;
    let shared = b.contains_key("teamDefaults");
    if shared || b.contains_key("smallJob") {
        if req.not_user() || req.huddle || !(req.from_user)() {
            return Err((403, "Only you can change Team defaults".into()));
        }
        if let Some(name) = b.get("smallJob").and_then(Value::as_str) {
            let team = w.tickets.team().ok_or_else(|| bad("Team is unavailable"))?;
            team.small_default(slug, name, shared).map_err(|e| (e.status, e.message))?;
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
            set(&mut next, k, js_string(Some(v), "").into());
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
    // work: only the user changes them, not a run, a huddle helper or a program one of them started (`from_user`,
    // asked only for a changed value). Sending what the board already has changes nothing and passes (a resent form).
    let not_user = || req.not_user() || req.huddle || !(req.from_user)();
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
                    && row.get("provider").and_then(Value::as_str).is_some_and(|a| !a.is_empty() && who.for_agent(a).is_none())
                    && profile.get("taskModels").and_then(|r| r.get(kind)) != Some(row)
                {
                    return Err(bad(format!("Choose a saved bot for {kind}")));
                }
            }
        }
        // Legacy full replacements historically omitted redundant built-ins.
        // Once Team supplies rows, even those values can be board exceptions.
        let explicit = shared || merged.is_some() || data.team_defaults().0.contains_key("taskModels");
        let picked = parse_task_models(v, profile.get("taskModels"), explicit, &mate).map_err(bad)?;
        if &picked != profile.get("taskModels").unwrap_or(&Value::Null) && not_user() {
            return Err((403, "only the user can change who does tasks".into()));
        }
        set(&mut next, "taskModels", picked);
    }
    let ai = ai_settings(&b)?;
    // Unset and "claude" are told apart, so a run can't flip between them either.
    let board_ai = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(v) = ai.get("provider")
        && board_ai(Some(v)) != board_ai(profile.get("provider"))
        && not_user()
    {
        return Err((403, "only the user can change the board's AI (who works its new tickets)".into()));
    }
    // Unset and "claude" mean Claude for these (`ai_settings` saves both as null).
    let helper_ai = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty() && *s != CLAUDE).map(str::to_string);
    for k in crate::provider::HELPER_AI_KEYS {
        if let Some(v) = ai.get(k)
            && helper_ai(Some(v)) != helper_ai(profile.get(k))
            && not_user()
        {
            return Err((403, format!("only the user can change which AI runs the board's {}", if k == crate::provider::HELPER_AI { "small jobs" } else { "meetings" })));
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
        if [m, e].iter().any(|k| b.get(*k).is_some_and(|v| !same(k, v))) && not_user() {
            return Err((403, format!("only the user can change the model and effort {} works with", crate::provider::provider_name(id))));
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
        if req.not_user() || req.huddle {
            return Err((403, "only the user picks the board's browsers".into()));
        }
        // The old `chrome` field rewrites the board's list too: both need the user's own request.
        if req.not_user() || req.huddle || !(req.user)() {
            return Err(user_only_refusal("Choosing the board's browsers"));
        }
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
        // A run must not switch off or weaken the check it is judged by.
        if req.not_user() {
            return Err((403, "only the user can change the board's done check".into()));
        }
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
    if let Some(v) = b.get("runCapUsd") {
        if req.not_user() {
            return Err((403, "only the user can change the board's spending cap".into()));
        }
        let cap = cap_value(v, true)?;
        // `capValue(...) || null`: 0 (none) is saved as null too.
        set(&mut next, "runCapUsd", if truthy(Some(&cap)) { cap } else { Value::Null });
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
        // A run must not raise or switch off the warning about its own size.
        if req.not_user() {
            return Err((403, "only the user can change the board's review size limit".into()));
        }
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
    Ok(Reply::Json(200, Value::Object(saved)))
}

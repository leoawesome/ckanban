//! Setup: finding `codex`, and asking a short-lived `codex app-server` whether it is signed in (`account/read`), on
//! which plan, and which models it offers (`model/list`). Starts a process: never on a request path (the catalog keeps
//! the answer, `catalog.rs`). Never keeps the account's email.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use super::rpc;
use crate::provider::{ModelChoice, Setup};

/// Folders Codex installs to (Homebrew, npm, the ChatGPT app), after the PATH.
pub const EXTRA_DIRS: [&str; 4] = ["/opt/homebrew/bin", "/usr/local/bin", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin", "/Applications/Codex.app/Contents/Resources/codex-cli/bin"];
/// How long the probe may take in all.
const PROBE_WAIT: Duration = Duration::from_secs(20);
/// Efforts the pickers leave out: `ultra` hands the task to helper agents the board can't follow.
const HIDDEN_EFFORTS: [&str; 1] = ["ultra"];

/// `bin` as a path when it is one, else found on PATH, in `~/.local/bin`, `~/.npm-global/bin`, `~/.bun/bin` or the
/// usual folders.
pub fn find(bin: &str) -> Option<PathBuf> {
    if bin.contains('/') {
        return Path::new(bin).is_file().then(|| PathBuf::from(bin));
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let mut path = std::env::var("PATH").unwrap_or_default();
    for d in EXTRA_DIRS.iter().map(|d| d.to_string()).chain([".local/bin", ".npm-global/bin", ".bun/bin"].iter().map(|d| format!("{home}/{d}"))) {
        path.push(':');
        path.push_str(&d);
    }
    crate::provider::claude::install::which(bin, &path)
}

/// Plain words for a run that failed because Codex is missing or signed out; None for any other failure.
pub fn hint(error: &str) -> Option<&'static str> {
    let e = error.to_lowercase();
    if e.contains("failed to start") && e.contains("codex") {
        return Some("Codex isn't installed, or the board can't find it. Install Codex (the ChatGPT app, or `npm install -g @openai/codex`), run `codex login` in a terminal, then press Check again in Settings.");
    }
    if e.contains(&super::runner::NOT_SIGNED_IN.to_lowercase()) || e.contains("401 unauthorized") || e.contains("authentication required") || e.contains("missing bearer") {
        return Some("Codex isn't signed in. Run `codex login` in a terminal, then press Check again in Settings.");
    }
    None
}

/// `model/list`'s answer as the board's model choices (hidden models left out).
pub fn models_of(list: &Value) -> Vec<ModelChoice> {
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    list.get("data")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|m| m.get("hidden").and_then(Value::as_bool) != Some(true))
                .map(|m| {
                    let id = if s(m, "id").is_empty() { s(m, "model") } else { s(m, "id") };
                    let label = if s(m, "displayName").is_empty() { id.clone() } else { s(m, "displayName") };
                    let efforts = m
                        .get("supportedReasoningEfforts")
                        .and_then(Value::as_array)
                        .map(|e| e.iter().map(|x| s(x, "reasoningEffort")).filter(|x| !x.is_empty() && !HIDDEN_EFFORTS.contains(&x.as_str())).collect())
                        .unwrap_or_default();
                    ModelChoice { id, label, efforts, default: m.get("isDefault").and_then(Value::as_bool) == Some(true), default_effort: Some(s(m, "defaultReasoningEffort")).filter(|e| !e.is_empty()), older: false }
                })
                .filter(|m| !m.id.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// What `account/read` says: (signed in, plan).
pub fn account_of(r: &Value) -> (bool, Option<String>) {
    match r.get("account").filter(|a| a.is_object()) {
        Some(a) => (true, a.get("planType").and_then(Value::as_str).map(str::to_string).or_else(|| a.get("type").and_then(Value::as_str).map(|t| if t == "apiKey" { "API key".to_string() } else { t.to_string() }))),
        None => (r.get("requiresOpenaiAuth").and_then(Value::as_bool) == Some(false), None),
    }
}

/// Finds Codex and asks it about its account and models. Not found: `found: false`. Found but not answering: found,
/// with nothing known.
pub async fn probe(bin: &str) -> Setup {
    let path = super::path_for_runs(&std::env::var("PATH").unwrap_or_default());
    let Some(program) = find(bin) else { return Setup { found: false, path, ..Default::default() } };
    let mut setup = Setup { found: true, path: path.clone(), ..Default::default() };
    if let Ok(Some((account, models, config))) = tokio::time::timeout(PROBE_WAIT, ask(&program, &path)).await {
        let (signed_in, plan) = account_of(&account);
        setup.signed_in = Some(signed_in);
        setup.plan = plan;
        setup.model_choices = with_config_default(models_of(&models), &config);
        setup.models = setup.model_choices.iter().map(|m| m.id.clone()).collect();
        setup.default_model = setup.model_choices.iter().find(|m| m.default).map(|m| m.id.clone());
    }
    setup
}

/// The model choices with the one Codex really runs without a model named (`model` in its own config.toml, as
/// `config/read` answers) as the default: added when `model/list` doesn't offer it (with the listed default's
/// efforts), and its configured effort as the default effort. No configured model: the list as it was.
pub fn with_config_default(mut choices: Vec<ModelChoice>, config: &Value) -> Vec<ModelChoice> {
    let conf = config.get("config").unwrap_or(&Value::Null);
    let text = |k: &str| conf.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    let Some(model) = text("model") else { return choices };
    let effort = text("model_reasoning_effort").filter(|e| !HIDDEN_EFFORTS.contains(&e.as_str()));
    let listed_default = choices.iter().find(|m| m.default).cloned();
    if !choices.iter().any(|m| m.id == model) {
        let base = listed_default.clone();
        choices.insert(0, ModelChoice { id: model.clone(), label: model.clone(), efforts: base.as_ref().map(|b| b.efforts.clone()).unwrap_or_default(), default: false, default_effort: base.and_then(|b| b.default_effort), older: false });
    }
    for m in choices.iter_mut() {
        m.default = m.id == model;
        if m.default && effort.as_ref().is_some_and(|e| m.efforts.is_empty() || m.efforts.contains(e)) {
            m.default_effort = effort.clone();
        }
    }
    choices
}

/// One short app-server: initialize, account/read, model/list, config/read; then input closed (it exits) and the
/// process killed if it hasn't.
async fn ask(program: &Path, path: &str) -> Option<(Value, Value, Value)> {
    let mut a = ask_each(program, path, &["account/read", "model/list", "config/read"]).await?.into_iter();
    Some((a.next().unwrap_or(Value::Null), a.next().unwrap_or(Value::Null), a.next().unwrap_or(Value::Null)))
}

/// One short app-server asked `methods` in turn (no params), after the handshake; then input closed (it exits) and
/// the process killed if it hasn't. None when it doesn't start or the first method gets no answer; a later method
/// that fails or gets an error answers null.
pub async fn ask_each(program: &Path, path: &str, methods: &[&str]) -> Option<Vec<Value>> {
    let calls: Vec<(&str, Value)> = methods.iter().map(|m| (*m, json!({}))).collect();
    let out = ask_calls(program, path, &calls).await?;
    Some(out.into_iter().map(|r| r.unwrap_or(Value::Null)).collect())
}

/// One short app-server asked `calls` (method, params) in turn after the handshake; each answer is its result or its
/// error's words. None when it doesn't start or the first call gets no answer at all.
pub async fn ask_calls(program: &Path, path: &str, calls: &[(&str, Value)]) -> Option<Vec<Result<Value, String>>> {
    let mut child = tokio::process::Command::new(program)
        .arg("app-server")
        .env("PATH", path)
        .env_remove("CKANBAN_TICKET")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let mut lines = BufReader::new(child.stdout.take()?).lines();
    stdin.write_all(rpc::request(1, "initialize", rpc::initialize_params()).as_bytes()).await.ok()?;
    reply(1, &mut lines).await?.ok()?;
    stdin.write_all(rpc::notify("initialized").as_bytes()).await.ok()?;
    let mut out = Vec::new();
    for (i, (m, params)) in calls.iter().enumerate() {
        let id = i as u64 + 2;
        let got = match stdin.write_all(rpc::request(id, m, params.clone()).as_bytes()).await {
            Ok(()) => reply(id, &mut lines).await,
            Err(_) => None,
        };
        if i == 0 && got.is_none() {
            return None;
        }
        out.push(got.unwrap_or_else(|| Err("Codex ended before it answered".into())));
    }
    drop(stdin);
    if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    Some(out)
}

/// The answer to request `id` (notifications and other answers skipped): its result, or its error's words; None when
/// Codex ends first.
async fn reply(id: u64, lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>) -> Option<Result<Value, String>> {
    while let Ok(Some(l)) = lines.next_line().await {
        let Ok(v) = serde_json::from_str::<Value>(&l) else { continue };
        if v.get("id").and_then(Value::as_u64) == Some(id) && v.get("method").is_none() {
            if let Some(e) = v.get("error").filter(|e| !e.is_null()) {
                return Some(Err(e.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| e.to_string())));
            }
            return Some(Ok(v.get("result").cloned().unwrap_or(Value::Null)));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_models_and_account_without_the_email() {
        let list = json!({ "data": [
            { "id": "gpt-6.2-sol", "displayName": "GPT-6.2 Sol", "isDefault": true, "defaultReasoningEffort": "medium", "supportedReasoningEfforts": [{ "reasoningEffort": "low" }, { "reasoningEffort": "max" }, { "reasoningEffort": "ultra" }] },
            { "id": "old", "hidden": true },
        ] });
        let m = models_of(&list);
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].efforts, vec!["low", "max"]);
        assert!(m[0].default);
        assert_eq!(m[0].default_effort.as_deref(), Some("medium"));
        assert_eq!(account_of(&json!({ "account": { "type": "chatgpt", "planType": "team", "email": "x@y" } })), (true, Some("team".into())));
        assert_eq!(account_of(&json!({ "account": null, "requiresOpenaiAuth": true })), (false, None));
    }

    #[test]
    fn the_configured_model_is_the_default() {
        let list = json!({ "data": [
            { "id": "gpt-6.2-sol", "isDefault": true, "defaultReasoningEffort": "medium", "supportedReasoningEfforts": [{ "reasoningEffort": "low" }, { "reasoningEffort": "high" }] },
            { "id": "gpt-6-luna", "defaultReasoningEffort": "low", "supportedReasoningEfforts": [{ "reasoningEffort": "low" }] },
        ] });
        // Not listed: added first, as the default, with the listed default's efforts and the configured effort.
        let m = with_config_default(models_of(&list), &json!({ "config": { "model": "gpt-5.6-sol", "model_reasoning_effort": "high" } }));
        assert_eq!(m.iter().map(|x| (x.id.as_str(), x.default)).collect::<Vec<_>>(), vec![("gpt-5.6-sol", true), ("gpt-6.2-sol", false), ("gpt-6-luna", false)]);
        assert_eq!(m[0].efforts, vec!["low", "high"]);
        assert_eq!(m[0].default_effort.as_deref(), Some("high"));
        // Listed: that one becomes the default.
        let m = with_config_default(models_of(&list), &json!({ "config": { "model": "gpt-6-luna" } }));
        assert_eq!(m.iter().filter(|x| x.default).map(|x| x.id.as_str()).collect::<Vec<_>>(), vec!["gpt-6-luna"]);
        assert_eq!(m.len(), 2);
        // No model configured (or no answer): the list's own default.
        let m = with_config_default(models_of(&list), &json!({ "config": { "model": null } }));
        assert!(m[0].default);
        assert!(with_config_default(models_of(&list), &Value::Null)[0].default);
    }

    #[test]
    fn hints_say_what_to_do() {
        assert!(hint(super::super::runner::NOT_SIGNED_IN).unwrap().contains("codex login"));
        assert!(hint("failed to start codex: No such file").unwrap().contains("isn't installed"));
        assert!(hint("The 'x' model is not supported").is_none());
    }
}

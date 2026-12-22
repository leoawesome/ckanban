//! Claude's models as Claude Code itself lists them: names, order and which are older. Asked without an AI turn (the
//! `initialize` control request in stream-json mode) and without the user's hooks or tool servers. The last good list
//! is kept here and in `<data>/claude-models.json`; the built-in table (`model_versions::KNOWN_VERSIONS`) only fills
//! in while there is none. `provider/tools.rs` decides when to ask again.

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::RwLock;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use super::install;
use crate::provider::run::inherited_env;
use crate::runs::model_versions::family_version;

/// How long Claude Code may take to answer (0.3 s when the Mac is idle).
const WAIT: Duration = Duration::from_secs(30);
/// No hooks of the user's, no tool servers, nothing saved: this only reads the list.
const ARGS: [&str; 10] = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--settings", r#"{"disableAllHooks":true}"#, "--strict-mcp-config", "--no-session-persistence"];

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeModel {
    /// What a run is given: an alias ("opus", always its newest version) or a full id.
    pub id: String,
    /// The full id it means today ("claude-opus-5-6").
    pub resolved: String,
    /// "Opus 5.6".
    pub label: String,
    /// Claude Code lists it under its older models.
    pub older: bool,
    /// The one Claude Code uses when nothing picks a model.
    pub usual: bool,
}

static KEPT: RwLock<Option<Arc<Vec<ClaudeModel>>>> = RwLock::new(None);

/// The last good list, if any.
pub fn kept() -> Option<Arc<Vec<ClaudeModel>>> {
    KEPT.read().clone()
}

/// Whether `name` is a model Claude Code lists (any case; "[1m]" left out).
pub fn listed(name: &str) -> bool {
    let name = name.to_lowercase();
    let base = name.strip_suffix("[1m]").unwrap_or(&name);
    kept().is_some_and(|l| l.iter().any(|m| m.id == name || m.id == base))
}

/// A model name that is safe to pass on a command line and to show.
fn plain_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.starts_with(|c: char| c.is_ascii_alphanumeric()) && s.chars().all(|c| c.is_ascii_alphanumeric() || "-._[]".contains(c))
}

/// The answer's `models`: current ones first, then the older ones, each in Claude Code's order. "default" (whatever
/// Claude Code picks) only marks the model it means (`usual`): the pickers have their own row for it.
pub fn parse(models: &Value) -> Vec<ClaudeModel> {
    let mut out: Vec<ClaudeModel> = Vec::new();
    let mut usual = None;
    for m in models.as_array().into_iter().flatten() {
        let s = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("").trim();
        let id = s("value").to_lowercase();
        if id == "default" {
            usual = Some(s("resolvedModel").to_string());
            continue;
        }
        if !plain_id(&id) || out.iter().any(|x| x.id == id) {
            continue;
        }
        let resolved = Some(s("resolvedModel")).filter(|r| plain_id(r)).unwrap_or(&id).to_string();
        let name: String = s("displayName").chars().filter(|c| !c.is_control()).take(60).collect();
        // Older Claude Code says only "Opus": the version comes from the full id.
        let label = match family_version(&resolved) {
            Some((_, v)) if !name.is_empty() && name.chars().all(char::is_alphabetic) => format!("{name} {v}"),
            _ if name.is_empty() => id.clone(),
            _ => name,
        };
        out.push(ClaudeModel { id, resolved, label, older: m.get("overflow") == Some(&Value::Bool(true)), usual: false });
    }
    if let Some(m) = usual.and_then(|u| out.iter_mut().find(|m| m.resolved == u)) {
        m.usual = true;
    }
    out.sort_by_key(|m| m.older);
    out
}

fn to_json(list: &[ClaudeModel]) -> Value {
    let usual = list.iter().find(|m| m.usual).map(|m| json!({ "value": "default", "resolvedModel": m.resolved }));
    let rows = list.iter().map(|m| json!({ "value": m.id, "resolvedModel": m.resolved, "displayName": m.label, "overflow": m.older }));
    Value::Array(rows.chain(usual).collect())
}

/// Reads the list the last daemon kept (at start, before the first probe). Blocking, one small file.
pub fn load(file: &Path) {
    let saved = std::fs::read_to_string(file).ok().and_then(|t| crate::runs::js::parse(&t));
    let list = saved.as_ref().and_then(|v| v.get("models")).map(parse).unwrap_or_default();
    if !list.is_empty() {
        *KEPT.write() = Some(Arc::new(list));
    }
}

/// Keeps a new list, in memory and in `file`; true when it differs. An empty one (nothing readable) is ignored.
pub fn keep(list: Vec<ClaudeModel>, file: &Path) -> bool {
    if list.is_empty() || kept().is_some_and(|k| *k == list) {
        return false;
    }
    let text = serde_json::to_string_pretty(&json!({ "models": to_json(&list) })).unwrap_or_default();
    *KEPT.write() = Some(Arc::new(list));
    if let Err(e) = ckanban_core::atomic::atomic_write(file, text + "\n") {
        eprintln!("couldn't save Claude's models {e}");
    }
    true
}

/// Asks `program` (Claude Code) for its models; None when it can't tell (too old, signed out, too slow).
pub async fn read(program: &Path) -> Option<Vec<ClaudeModel>> {
    let env = inherited_env(std::env::vars().map(|(k, v)| if k == "PATH" { (k, install::path_for_runs(&v)) } else { (k, v) }));
    let mut child = tokio::process::Command::new(program)
        .args(ARGS)
        .env_clear()
        .envs(env)
        .current_dir(ckanban_core::home::home_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let mut lines = BufReader::new(child.stdout.take()?).lines();
    let ask = async {
        let request = json!({ "type": "control_request", "request_id": "models", "request": { "subtype": "initialize" } });
        stdin.write_all(format!("{request}\n").as_bytes()).await.ok()?;
        stdin.flush().await.ok()?;
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(e) = crate::runs::js::parse(&line) else { continue };
            if e.get("type").and_then(Value::as_str) == Some("control_response") {
                return e.pointer("/response/response/models").map(parse);
            }
        }
        None
    };
    // stdin stays open until the answer: Claude Code ends when it closes.
    let list = tokio::time::timeout(WAIT, ask).await.ok().flatten();
    drop(stdin);
    if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    list.filter(|l| !l.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_claude_codes_list_with_a_brand_new_name() {
        let list = parse(&json!([
            { "value": "default", "resolvedModel": "claude-opus-5-6", "displayName": "Default (recommended)" },
            { "value": "claude-opus-5-5", "resolvedModel": "claude-opus-5-5", "displayName": "Opus 5.5", "overflow": true },
            { "value": "opus", "resolvedModel": "claude-opus-5-6", "displayName": "Opus 5.6" },
            { "value": "saga", "resolvedModel": "claude-saga-6", "displayName": "Saga 6" },
            { "value": "haiku", "resolvedModel": "claude-haiku-5-5", "displayName": "Haiku" },
            { "value": "--bad", "displayName": "x" },
            { "value": "saga", "displayName": "twice" },
        ]));
        let read: Vec<(&str, &str, bool)> = list.iter().map(|m| (m.id.as_str(), m.label.as_str(), m.older)).collect();
        assert_eq!(read, [("opus", "Opus 5.6", false), ("saga", "Saga 6", false), ("haiku", "Haiku 5.5", false), ("claude-opus-5-5", "Opus 5.5", true)]);
        assert_eq!(list.iter().filter(|m| m.usual).map(|m| m.id.as_str()).collect::<Vec<_>>(), ["opus"]);
        // What is saved reads back the same.
        assert_eq!(parse(&to_json(&list)), list);
        assert!(parse(&json!(null)).is_empty());
    }
}

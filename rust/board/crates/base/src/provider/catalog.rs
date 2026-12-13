//! `GET /api/providers`: every AI the board knows, whether it can be used, its models and the board features it has.
//!
//! Finding a tool and asking it about its account (`Provider::setup`) starts processes and reads files, so it never
//! runs on a request: the answer is kept, probed once at start (`warm`) and again in the background when it is older
//! than `FRESH_FOR` (a request then gets the kept one). Only a request before the first probe ends waits for it.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::{CLAUDE, Capabilities, PROVIDER_IDS, Providers, Setup, provider_name};

/// How long a probe is kept before the next request refreshes it in the background.
pub const FRESH_FOR: Duration = Duration::from_secs(5 * 60);

/// Claude's model aliases as the pickers show them (`MODELS` in `web/src/lib/models.ts`).
const CLAUDE_MODELS: [&str; 4] = ["opus", "fable", "sonnet", "haiku"];

/// The kept answer: one entry per AI, without `usage` (added per request from what is already kept elsewhere).
pub struct Catalog {
    providers: Providers,
    kept: Mutex<Option<(Instant, Arc<Vec<Value>>)>>,
    probing: AtomicBool,
}

impl Catalog {
    pub fn new(providers: Providers) -> Arc<Catalog> {
        Arc::new(Catalog { providers, kept: Mutex::new(None), probing: AtomicBool::new(false) })
    }

    /// Starts the first probe in the background (board start).
    pub fn warm(self: &Arc<Self>) {
        self.refresh_soon();
    }

    /// Every AI, in `PROVIDER_IDS` order; `usage(id)` gives each one's usage, else the provider's own kept answer
    /// (`Provider::usage`, Codex's plan windows), else null.
    pub async fn list(self: &Arc<Self>, usage: impl Fn(&str) -> Value) -> Value {
        let kept = self.kept.lock().clone();
        let list = match kept {
            Some((at, list)) => {
                if at.elapsed() > FRESH_FOR {
                    self.refresh_soon();
                }
                list
            }
            None => self.probe().await,
        };
        Value::Array(
            list.iter()
                .map(|e| {
                    let mut e = e.clone();
                    let id = e.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    e["usage"] = match usage(&id) {
                        Value::Null => self.providers.get(&id).map(|p| p.usage()).unwrap_or(Value::Null),
                        v => v,
                    };
                    e
                })
                .collect(),
        )
    }

    /// "Check again": probes every AI now (the user installed or signed in) and answers like `list`. A user's click,
    /// so it waits for the probe (each AI's own timeout bounds it).
    /// Someone looks at the AIs' plan usage (the usage popover, Settings): see `Provider::want_usage`.
    pub fn want_usage(&self) {
        self.providers.want_usage();
    }

    pub async fn refresh(self: &Arc<Self>, usage: impl Fn(&str) -> Value) -> Value {
        self.probe().await;
        self.list(usage).await
    }

    /// The kept answer without usage; None before the first probe ends. A kept one older than `FRESH_FOR` is
    /// refreshed in the background. Never waits (the hand-off asks it on a blocking thread).
    pub fn kept(self: &Arc<Self>) -> Option<Arc<Vec<Value>>> {
        let kept = self.kept.lock().clone();
        let (at, list) = kept?;
        if at.elapsed() > FRESH_FOR {
            self.refresh_soon();
        }
        Some(list)
    }

    /// The first probe's answer, waiting for it (each AI's own timeout bounds it).
    pub async fn probed(&self) -> Option<Arc<Vec<Value>>> {
        Some(self.probe().await)
    }

    fn refresh_soon(self: &Arc<Self>) {
        if self.probing.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            me.probe().await;
            me.probing.store(false, Ordering::SeqCst);
        });
    }

    /// Asks every AI the board has, and keeps the answer.
    async fn probe(&self) -> Arc<Vec<Value>> {
        let mut out = Vec::new();
        for id in PROVIDER_IDS {
            out.push(match self.providers.get(id) {
                Some(p) => entry(id, Some(&p.setup().await), p.capabilities()),
                None => entry(id, None, Capabilities::default()),
            });
        }
        let list = Arc::new(out);
        *self.kept.lock() = Some((Instant::now(), list.clone()));
        list
    }
}

/// One AI's entry. `setup` None: the board has no code for it yet (not installed as far as the board can use it).
pub fn entry(id: &str, setup: Option<&Setup>, caps: Capabilities) -> Value {
    let models: Vec<Value> = match (id, setup) {
        (CLAUDE, Some(s)) => claude_models(s),
        (_, Some(s)) if !s.model_choices.is_empty() => s.model_choices.iter().map(|m| json!({ "id": m.id, "label": m.label, "efforts": m.efforts, "default": m.default, "defaultEffort": m.default_effort })).collect(),
        (_, Some(s)) => s.models.iter().map(|m| json!({ "id": m, "label": m, "efforts": [], "default": s.default_model.as_deref() == Some(m.as_str()) })).collect(),
        _ => Vec::new(),
    };
    json!({
        "id": id,
        "name": provider_name(id),
        "installed": setup.is_some_and(|s| s.found),
        "signedIn": setup.and_then(|s| s.signed_in),
        "account": Value::Null,
        "plan": setup.and_then(|s| s.plan.clone()),
        "models": models,
        "capabilities": capabilities_json(caps),
        "usage": Value::Null,
    })
}

/// Claude's pickers: the aliases with today's version ("Opus 5.5"), every effort, the user's Claude Code default
/// marked (a full id there marks nothing).
fn claude_models(s: &Setup) -> Vec<Value> {
    let efforts = EFFORTS;
    let default = s.default_model.as_deref().map(|m| m.to_lowercase());
    CLAUDE_MODELS
        .iter()
        .map(|m| {
            let version = crate::runs::model_versions::KNOWN_VERSIONS.iter().find(|(k, _)| k == m).map(|(_, v)| *v);
            let name = format!("{}{}", m[..1].to_uppercase(), &m[1..]);
            let label = version.map(|v| format!("{name} {v}")).unwrap_or(name);
            json!({ "id": m, "label": label, "efforts": efforts, "default": default.as_deref() == Some(*m) })
        })
        .collect()
}

/// `Capabilities` as the API gives it (camelCase flags).
pub fn capabilities_json(c: Capabilities) -> Value {
    json!({
        "contextPanel": c.context_panel,
        "rewind": c.rewind,
        "branch": c.branch,
        "terminal": c.terminal,
        "connections": c.connections,
        "usageMeter": c.usage_meter,
        "artifacts": c.artifacts,
        "slashCommands": c.slash_commands,
        "contextTotal": c.context_total,
        "browser": c.browser,
        "steer": c.steer,
    })
}

/// Claude's effort levels (`tickets/norm.rs` re-exports them).
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The thinking levels Gemini's and Grok's model ids can end with (agy's `gemini-4-hydrogen-low`, Grok's
/// `grok-4.7-low`), lowest first (`acp/dialect.rs` in the AI crate uses them; here so `tickets/norm.rs` needs no AI crate).
pub const ID_EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];

/// The board settings that hold an AI's model and effort: Claude's `model`/`effort`, Codex's `codexModel`/`codexEffort`,
/// Gemini's `geminiModel`/`geminiEffort`, Grok's `grokModel`/`grokEffort`.
pub fn provider_setting_keys(provider: &str) -> (&'static str, &'static str) {
    match provider {
        super::CODEX => ("codexModel", "codexEffort"),
        super::GEMINI => ("geminiModel", "geminiEffort"),
        super::GROK => ("grokModel", "grokEffort"),
        _ => ("model", "effort"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ai_without_code_is_listed_as_not_installed() {
        let e = entry("codex", None, Capabilities::default());
        assert_eq!(e["installed"], false);
        assert_eq!(e["signedIn"], Value::Null);
        assert_eq!(e["models"], json!([]));
        assert_eq!(e["capabilities"]["rewind"], false);
        assert_eq!(e["name"], "Codex");
    }

    #[test]
    fn claude_lists_its_aliases_with_efforts_and_its_default() {
        let s = Setup { found: true, default_model: Some("Sonnet".into()), ..Default::default() };
        let caps = Capabilities { rewind: true, ..Default::default() };
        let e = entry("claude", Some(&s), caps);
        assert_eq!(e["installed"], true);
        assert_eq!(e["models"][0]["id"], "opus");
        assert_eq!(e["models"][0]["label"], "Opus 5.5");
        assert_eq!(e["models"][2]["default"], true);
        assert_eq!(e["models"][0]["efforts"], json!(["low", "medium", "high", "xhigh", "max"]));
        assert_eq!(e["capabilities"]["rewind"], true);
    }
}

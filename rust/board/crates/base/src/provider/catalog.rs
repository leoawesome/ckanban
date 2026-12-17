//! `GET /api/providers`: every AI the board knows, whether it can be used, its models and the board features it has.
//!
//! Finding a tool and asking it about its account (`Provider::setup`) starts processes and reads files, so it never
//! runs on a request: the answer is kept, probed once at start (`warm`) and again in the background when it is older
//! than `FRESH_FOR` (a request then gets the kept one). Only a request before the first probe ends waits for it.
//!
//! Claude's `setup` can't tell whether it is signed in. The board's own sign-in check can (`ClaudeLogin`), so every
//! answer gets its state at the moment it is read: `/api/providers`, the hand-off, the gallery and huddle seats agree.

use std::sync::{Arc, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::{CLAUDE, Capabilities, PROVIDER_IDS, Providers, Setup, provider_name};

/// How long a probe is kept before the next request refreshes it in the background.
pub const FRESH_FOR: Duration = Duration::from_secs(5 * 60);

/// Claude's model aliases as the pickers show them (`MODELS` in `web/src/lib/models.ts`).
const CLAUDE_MODELS: [&str; 4] = ["opus", "fable", "sonnet", "haiku"];

/// Claude's sign-in as the board's background check last saw it (`outside/claude_accounts.rs` in the server). Every
/// method answers from memory.
pub trait ClaudeLogin: Send + Sync {
    /// Some(false) only when every account Claude could use said it is signed out at its last check; None while that
    /// isn't known (not checked yet, a check that failed or timed out), which counts as able to run.
    fn signed_in(&self) -> Option<bool>;
    /// The account (its id) a huddle helper runs on when the one new runs use is signed out and another is signed in.
    fn account(&self) -> Option<String>;
    /// Counts up when a check sees something else than the one before, and after each sign-in on the board.
    fn changes(&self) -> u64;
    /// A run ended on a sign-in error: check now, in the background (at most once a minute).
    fn check_soon(&self);
    /// One Claude account's (its id) last clear answer; None while not known.
    fn account_signed_in(&self, _id: &str) -> Option<bool> {
        None
    }
}

/// The kept answer: one entry per AI, without `usage` (added per request from what is already kept elsewhere).
pub struct Catalog {
    providers: Providers,
    kept: Mutex<Option<(Instant, Arc<Vec<Value>>)>>,
    probing: AtomicBool,
    claude: OnceLock<Arc<dyn ClaudeLogin>>,
}

impl Catalog {
    pub fn new(providers: Providers) -> Arc<Catalog> {
        Arc::new(Catalog { providers, kept: Mutex::new(None), probing: AtomicBool::new(false), claude: OnceLock::new() })
    }

    /// Where Claude's sign-in state comes from (set once by board mode; without it Claude's stays unknown).
    pub fn set_claude_login(&self, c: Arc<dyn ClaudeLogin>) {
        let _ = self.claude.set(c);
    }

    pub fn claude_login(&self) -> Option<&Arc<dyn ClaudeLogin>> {
        self.claude.get()
    }

    /// The probe's answer with Claude's sign-in as known now.
    fn with_login(&self, list: Arc<Vec<Value>>) -> Arc<Vec<Value>> {
        let Some(signed_in) = self.claude.get().and_then(|c| c.signed_in()) else { return list };
        let mut list = (*list).clone();
        for e in list.iter_mut().filter(|e| e["id"] == CLAUDE && e["installed"] == true) {
            e["signedIn"] = signed_in.into();
        }
        Arc::new(list)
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
        let list = self.with_login(list);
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
        Some(self.with_login(list))
    }

    /// When the kept answer was probed (None: not yet): what is worked out from it is made again when this changes.
    pub fn probed_at(&self) -> Option<Instant> {
        self.kept.lock().as_ref().map(|(at, _)| *at)
    }

    /// The first probe's answer, waiting for it (each AI's own timeout bounds it).
    pub async fn probed(&self) -> Option<Arc<Vec<Value>>> {
        Some(self.with_login(self.probe().await))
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
        (_, Some(s)) if !s.model_choices.is_empty() => s.model_choices.iter().map(|m| json!({ "id": m.id, "label": plain_model_name(if m.label.is_empty() { &m.id } else { &m.label }), "efforts": m.efforts, "default": m.default, "defaultEffort": m.default_effort })).collect(),
        (_, Some(s)) => s.models.iter().map(|m| json!({ "id": m, "label": plain_model_name(m), "efforts": [], "default": s.default_model.as_deref() == Some(m.as_str()) })).collect(),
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

/// A model's name in one plain form, whatever the AI's own list wrote: words split on dashes, spaces and underscores,
/// "GPT" in capitals joined to its version, other words capitalised, version numbers kept ("gpt-5.6-sol" and
/// "GPT-6.3-Astra" read "GPT-5.6 Sol" and "GPT-6.3 Astra"; "gemini-4-hydrogen" reads "Gemini 4 Hydrogen").
pub fn plain_model_name(name: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for w in name.split(['-', ' ', '_']).filter(|w| !w.is_empty()) {
        let gpt_version = out.last().is_some_and(|l| l == "GPT") && w.starts_with(|c: char| c.is_ascii_digit());
        if gpt_version {
            let last = out.last_mut().expect("checked");
            last.push('-');
            last.push_str(w);
        } else if w.eq_ignore_ascii_case("gpt") {
            out.push("GPT".into());
        } else if w.chars().all(char::is_alphabetic) {
            let mut c = w.chars();
            let first = c.next().map(|f| f.to_uppercase().collect::<String>()).unwrap_or_default();
            out.push(first + c.as_str());
        } else {
            out.push(w.to_string());
        }
    }
    out.join(" ")
}

/// Claude's pickers: the aliases with today's version ("Opus 5.5"), every effort, the user's Claude Code default
/// marked (a full id there marks nothing).
fn claude_models(s: &Setup) -> Vec<Value> {
    claude_model_choices(s.default_model.as_deref())
        .into_iter()
        .map(|m| json!({ "id": m.id, "label": m.label, "efforts": m.efforts, "default": m.default }))
        .collect()
}

/// Claude's models as `claude_models` lists them, `default` the user's Claude Code default model (if an alias).
pub fn claude_model_choices(default: Option<&str>) -> Vec<super::ModelChoice> {
    let default = default.map(|m| m.to_lowercase());
    CLAUDE_MODELS
        .iter()
        .map(|m| {
            let version = crate::runs::model_versions::KNOWN_VERSIONS.iter().find(|(k, _)| k == m).map(|(_, v)| *v);
            let name = format!("{}{}", m[..1].to_uppercase(), &m[1..]);
            let label = version.map(|v| format!("{name} {v}")).unwrap_or(name);
            super::ModelChoice { id: m.to_string(), label, efforts: EFFORTS.iter().map(|e| e.to_string()).collect(), default: default.as_deref() == Some(*m), default_effort: None }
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

/// Codex's reasoning levels (its `model/list` gives each model's own; these are every name it uses).
pub const CODEX_EFFORTS: [&str; 8] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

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
    fn model_names_read_one_plain_way() {
        for (given, want) in [
            ("gpt-5.6-sol", "GPT-5.6 Sol"),
            ("GPT-6.3-Astra", "GPT-6.3 Astra"),
            ("GPT-6.1 Terra", "GPT-6.1 Terra"),
            ("gpt-5-codex", "GPT-5 Codex"),
            ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
            ("grok-4.7", "Grok 4.7"),
            ("Opus 5.5", "Opus 5.5"),
            ("o3-mini", "o3 Mini"),
            ("", ""),
        ] {
            assert_eq!(plain_model_name(given), want, "{given}");
        }
        let s = Setup { found: true, models: vec!["gpt-5.6-sol".into()], ..Default::default() };
        assert_eq!(entry("codex", Some(&s), Capabilities::default())["models"][0]["label"], "GPT-5.6 Sol");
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

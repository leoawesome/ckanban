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

use super::claude::models::ClaudeModel;
use super::new_models::NewModels;
use super::{CLAUDE, Capabilities, PROVIDER_IDS, Providers, Setup, provider_name};

/// How long a probe is kept before the next request refreshes it in the background.
pub const FRESH_FOR: Duration = Duration::from_secs(5 * 60);

/// Claude's model aliases until Claude Code has listed its own (`claude/models.rs`; `MODELS` in `web/src/lib/models.ts`).
const CLAUDE_MODELS: [&str; 4] = ["opus", "fable", "sonnet", "haiku"];

pub trait ClaudeLogin: Send + Sync {
    fn signed_in(&self) -> Option<bool>;
    /// Counts up when a check sees something else than the one before, and after each sign-in on the board.
    fn changes(&self) -> u64;
    /// A run ended on a sign-in error: check now, in the background (at most once a minute).
    fn check_soon(&self);
}

/// The kept answer: one entry per AI, without `usage` (added per request from what is already kept elsewhere).
pub struct Catalog {
    providers: Providers,
    kept: Mutex<Option<(Instant, Arc<Vec<Value>>)>>,
    probing: AtomicBool,
    /// Held while the first probe runs, so those who wait for it don't each start their own.
    first: tokio::sync::Mutex<()>,
    claude: OnceLock<Arc<dyn ClaudeLogin>>,
    /// Which models are new here (`new_models.rs`; set once by board mode, without it nothing is new).
    new_models: OnceLock<Arc<NewModels>>,
}

impl Catalog {
    pub fn new(providers: Providers) -> Arc<Catalog> {
        Arc::new(Catalog { providers, kept: Mutex::new(None), probing: AtomicBool::new(false), first: tokio::sync::Mutex::new(()), claude: OnceLock::new(), new_models: OnceLock::new() })
    }

    /// Where Claude's sign-in state comes from (set once by board mode; without it Claude's stays unknown).
    pub fn set_claude_login(&self, c: Arc<dyn ClaudeLogin>) {
        let _ = self.claude.set(c);
    }

    /// Where the models seen before are kept.
    pub fn set_new_models(&self, n: Arc<NewModels>) {
        let _ = self.new_models.set(n);
    }

    pub fn new_models(&self) -> Option<&Arc<NewModels>> {
        self.new_models.get()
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
        let me = self.clone();
        tokio::spawn(async move { me.first_probe().await });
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
            None => self.first_probe().await,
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
                    e["removed"] = super::in_use::removed(&id).into();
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

    /// The kept answer, or the first probe's, waiting for it (each AI's own timeout bounds it).
    /// Everyone who asks before it ends shares one probe.
    pub async fn first(&self) -> Arc<Vec<Value>> {
        self.with_login(self.first_probe().await)
    }

    async fn first_probe(&self) -> Arc<Vec<Value>> {
        let _one = self.first.lock().await;
        let kept = self.kept.lock().as_ref().map(|(_, list)| list.clone());
        match kept {
            Some(list) => list,
            None => self.probe().await,
        }
    }

    /// Probes every AI now, whatever is kept (an AI's tool or models changed).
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
        if let Some(n) = self.new_models.get().cloned() {
            // Saves a small file when a model is new: not on the runtime's threads.
            out = tokio::task::spawn_blocking(move || {
                for e in out.iter_mut() {
                    e["newModels"] = json!(n.note(e));
                }
                out
            })
            .await
            .unwrap_or_default();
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

/// Claude's pickers: Claude Code's own list (`claude/models.rs`), every effort, the user's Claude Code default marked (a
/// full id there marks nothing). `resolved`: the full id an alias means today; `older`: not one of the current models.
fn claude_models(s: &Setup) -> Vec<Value> {
    claude_models_from(super::claude::models::kept().as_deref().map(Vec::as_slice), s.default_model.as_deref())
}

fn claude_models_from(list: Option<&[ClaudeModel]>, default: Option<&str>) -> Vec<Value> {
    choices_from(list, default)
        .into_iter()
        .map(|m| {
            let mut v = json!({ "id": m.id, "label": m.label, "efforts": m.efforts, "default": m.default });
            if let Some(c) = list.and_then(|l| l.iter().find(|c| c.id == m.id)) {
                v["resolved"] = json!(c.resolved);
            }
            if m.older {
                v["older"] = json!(true);
            }
            v
        })
        .collect()
}

/// Claude's models as `claude_models` lists them, `default` the user's Claude Code default model (if an alias).
pub fn claude_model_choices(default: Option<&str>) -> Vec<super::ModelChoice> {
    choices_from(super::claude::models::kept().as_deref().map(Vec::as_slice), default)
}

/// `list` None: Claude Code hasn't given its list yet, so the built-in aliases and versions stand in.
fn choices_from(list: Option<&[ClaudeModel]>, default: Option<&str>) -> Vec<super::ModelChoice> {
    let default = default.map(|m| m.to_lowercase());
    let named: Vec<(String, String)> = match list {
        Some(l) => l.iter().map(|m| (m.id.clone(), m.label.clone())).collect(),
        None => CLAUDE_MODELS
            .iter()
            .map(|m| {
                let version = crate::runs::model_versions::KNOWN_VERSIONS.iter().find(|(k, _)| k == m).map(|(_, v)| *v);
                let name = format!("{}{}", m[..1].to_uppercase(), &m[1..]);
                (m.to_string(), version.map(|v| format!("{name} {v}")).unwrap_or(name))
            })
            .collect(),
    };
    named
        .into_iter()
        .map(|(id, label)| {
            let default = default.as_deref() == Some(id.as_str()) && !id.starts_with("claude-");
            let older = list.and_then(|l| l.iter().find(|c| c.id == id)).is_some_and(|c| c.older);
            super::ModelChoice { id, label, efforts: EFFORTS.iter().map(|e| e.to_string()).collect(), default, default_effort: None, older }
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
        "aside": c.aside,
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
    use std::path::Path;

    use futures_util::future::BoxFuture;

    use crate::provider::*;

    /// An AI whose setup takes a moment and counts how often it is asked; nothing else of it is used.
    #[derive(Default)]
    struct SlowAi(Arc<std::sync::atomic::AtomicUsize>);

    impl Provider for SlowAi {
        fn id(&self) -> &'static str { CLAUDE }
        fn capabilities(&self) -> Capabilities { Capabilities::default() }
        fn setup(&self) -> BoxFuture<'static, Setup> {
            let asked = self.0.clone();
            Box::pin(async move {
                asked.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(50)).await;
                Setup { found: true, ..Default::default() }
            })
        }
        fn setup_hint(&self, _: &str) -> Option<&'static str> { None }
        fn start(&self, _: RunSetup, _: RunWatch) -> RunHandle { unimplemented!() }
        fn fork(&self, _: &str, _: &Path) -> Result<String, String> { unimplemented!() }
        fn discard(&self, _: &str) {}
        fn open_elsewhere(&self, _: &str, _: Option<&str>) -> BoxFuture<'static, bool> { unimplemented!() }
        fn text_rules(&self) -> &'static clean::TextRules { unimplemented!() }
        fn final_text(&self, _: &[Value]) -> String { unimplemented!() }
        fn turn_texts(&self, _: &[Value]) -> Vec<String> { unimplemented!() }
        fn conversation_started(&self, _: &[Value]) -> bool { unimplemented!() }
        fn conversation_id(&self, _: &[Value]) -> Option<String> { unimplemented!() }
        fn message_spend(&self, _: &Value) -> Option<MessageSpend> { unimplemented!() }
        fn limit(&self, _: &[Value], _: &str) -> Option<LimitHit> { unimplemented!() }
        fn transient_error(&self, _: &[Value], _: &str) -> Option<String> { unimplemented!() }
        fn conversation_missing(&self, _: &str, _: &[Value]) -> bool { unimplemented!() }
        fn exit_words(&self, _: i32) -> String { unimplemented!() }
        fn missing_words(&self, _: &str) -> String { unimplemented!() }
        fn history(&self) -> &dyn ChatHistory { unimplemented!() }
        fn side_call(&self, _: SideCallInput) -> BoxFuture<'static, SideCallResult> { unimplemented!() }
    }

    /// A page that opens right after a start asks for the AIs from several places at once: they share one check.
    #[tokio::test]
    async fn requests_before_the_first_check_ends_share_it() {
        let ai = SlowAi::default();
        let asked = ai.0.clone();
        let c = Catalog::new(Providers::with(vec![Arc::new(ai)]));
        c.warm();
        let (a, b, d) = tokio::join!(c.list(|_| Value::Null), c.first(), c.first());
        assert!(a[0]["installed"] == true && b[0]["installed"] == true && d[0]["installed"] == true);
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        // "Check again" and a changed tool still ask anew.
        c.probed().await;
        c.refresh(|_| Value::Null).await;
        assert_eq!(asked.load(Ordering::SeqCst), 3);
    }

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
    fn claude_codes_own_list_wins_over_the_built_in_names() {
        let m = |id: &str, resolved: &str, label: &str, older| ClaudeModel { id: id.into(), resolved: resolved.into(), label: label.into(), older, usual: false };
        let list = [m("opus", "claude-opus-5-6", "Opus 5.6", false), m("saga", "claude-saga-6", "Saga 6", false), m("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5", true)];
        let v = claude_models_from(Some(&list), Some("Saga"));
        assert_eq!(v[0], json!({ "id": "opus", "label": "Opus 5.6", "efforts": EFFORTS, "default": false, "resolved": "claude-opus-5-6" }));
        assert_eq!((&v[1]["label"], &v[1]["default"]), (&json!("Saga 6"), &json!(true)));
        assert_eq!((&v[2]["id"], &v[2]["older"]), (&json!("claude-opus-5-5"), &json!(true)));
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

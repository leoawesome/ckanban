//! Gemini as a provider: Google's Antigravity agent `agy` spoken to over ACP (`agy acp`), through the shared ACP
//! provider (`provider/acp/`). This file is its `Dialect`: where `agy` is (on PATH, else `~/.gemini/bin/agy`, which
//! launchd's short PATH misses), its command line (`acp`, plus `--dangerously-skip-permissions` for a run that may
//! change anything), setup (`agy models`: signed in and the models), models and efforts (agy's model ids carry the
//! effort: `gemini-4-hydrogen-low`; the board shows `gemini-4-hydrogen` with efforts low to xhigh), its tool names as
//! Claude's, its quota words ("You've reached your quota limit. Resets in 2h30m0s.") and its stored conversations
//! (`history.rs`). Its plan meter is `agy usage --json` (`read_usage`: one weekly bucket per model group, the share
//! REMAINING, turned into the share used).

pub mod history;

use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::acp::dialect::{Dialect, find_program, probe_output};
use super::acp::usage::{self, Poll as UsagePoll};
pub use super::acp::dialect::{reset_in as reset_of, split_effort};
use super::wall::{self, Own};
use super::{ChatHistory, Conversation, LimitHit, ModelChoice, RunSetup, Setup};

/// agy's thinking levels, lowest first (its model ids end with one of them).
pub const EFFORTS: [&str; 4] = super::acp::dialect::ID_EFFORTS;
/// The effort agy picks itself (a new session's model is `<model>-high`).
pub const DEFAULT_EFFORT: &str = "high";
/// How long `agy models` may take.
const PROBE_WAIT: Duration = Duration::from_secs(20);
/// Folders the usual tools live in, after a run's own PATH.
const EXTRA_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

/// Gemini's agent, started as `bin` (`CKANBAN_GEMINI_BIN`, else `agy`).
pub struct GeminiDialect {
    pub bin: String,
}

impl GeminiDialect {
    pub fn new(bin: impl Into<String>) -> Self {
        GeminiDialect { bin: bin.into() }
    }

    /// `CKANBAN_GEMINI_BIN`, else `agy`.
    pub fn from_env() -> Self {
        Self::new(std::env::var("CKANBAN_GEMINI_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "agy".into()))
    }
}

/// `~/.gemini/bin`, where agy's installer puts it.
fn own_dir() -> String {
    ckanban_core::home::home_dir().join(".gemini").join("bin").to_string_lossy().into_owned()
}

/// Where agy keeps conversations, one file or folder each, named by its id.
const CONVERSATIONS: &[&str] = &["annotations", "brain", "conversations", "implicit"];
/// What only agy itself reads of its folder in a guest's run: those, what it keeps about all of them, and its sign-in.
const PRIVATE: &[&str] = &[
    "annotations", "brain", "conversations", "implicit", "log", "cache", "conversation_summaries.db", "conversation_summaries.db-wal", "conversation_summaries.db-shm",
    "jetbox_summaries_proto.pb", "antigravity-oauth-token",
];

/// The conversations there when a guest's run starts, all but the one it resumes, as one regular expression: agy can't
/// keep a guest's elsewhere. By the first 8 characters of their id (one list of names per folder; a folder of 10,000
/// makes a rule of 90 KB, which still fits).
fn other_conversations(cli: &Path, resumed: Option<&str>) -> Option<String> {
    let mut ids = std::collections::BTreeSet::new();
    for d in CONVERSATIONS {
        for e in std::fs::read_dir(cli.join(d)).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let short: String = name.chars().take(8).collect();
            if short.len() == 8 && short.chars().all(|c| c.is_ascii_hexdigit()) && !resumed.is_some_and(|r| r.starts_with(&short)) {
                ids.insert(short);
            }
        }
    }
    (!ids.is_empty()).then(|| format!("^{}/({})/({})", wall::escaped(&wall::real(cli)), CONVERSATIONS.join("|"), ids.into_iter().collect::<Vec<_>>().join("|")))
}

/// `bin` as a path when it is one, else found on PATH, in `~/.gemini/bin`, `~/.local/bin` or the usual folders.
pub fn find(bin: &str) -> Option<PathBuf> {
    let home = ckanban_core::home::home_dir();
    let dirs: Vec<String> = [own_dir(), home.join(".local/bin").to_string_lossy().into_owned()].into_iter().chain(EXTRA_DIRS.iter().map(|d| d.to_string())).collect();
    find_program(bin, &dirs)
}

/// `agy models`' lines (`<id>\t<label>`) as the board's choices: one model per base id with the efforts its ids carry;
/// the default is the one agy picks itself (`-high`).
pub fn models_of(text: &str) -> Vec<ModelChoice> {
    let mut out: Vec<ModelChoice> = Vec::new();
    for line in text.lines() {
        let mut parts = line.splitn(2, '\t');
        let (Some(id), Some(label)) = (parts.next().map(str::trim), parts.next().map(str::trim)) else { continue };
        if id.is_empty() || id.contains(' ') {
            continue;
        }
        let (base, effort) = split_effort(id);
        // "Gemini 4 Hydrogen (High)" → "Gemini 4 Hydrogen".
        let label = match (effort, label.rfind(" (")) {
            (Some(_), Some(i)) if label.ends_with(')') => label[..i].to_string(),
            _ => label.to_string(),
        };
        let pos = match out.iter().position(|m| m.id == base) {
            Some(p) => p,
            None => {
                out.push(ModelChoice { id: base.to_string(), label, efforts: Vec::new(), default: false, default_effort: None });
                out.len() - 1
            }
        };
        if let Some(e) = effort
            && !out[pos].efforts.iter().any(|x| x == e)
        {
            out[pos].efforts.push(e.to_string());
        }
    }
    for m in out.iter_mut() {
        m.efforts.sort_by_key(|e| EFFORTS.iter().position(|x| x == e));
        if m.efforts.iter().any(|e| e == DEFAULT_EFFORT) {
            m.default_effort = Some(DEFAULT_EFFORT.into());
        }
    }
    if let Some(first) = out.first_mut() {
        first.default = true;
    }
    out
}

/// What `agy models` printed: (signed in, models). Signed out: "Please sign in to view available models".
pub fn read_models(text: &str) -> (Option<bool>, Vec<ModelChoice>) {
    let lower = text.to_lowercase();
    if lower.contains("sign in") || lower.contains("not logged in") || lower.contains("authentication required") {
        return (Some(false), Vec::new());
    }
    let models = models_of(text);
    (if models.is_empty() { None } else { Some(true) }, models)
}

/// Finds agy and asks `agy models` whether it is signed in and what it offers.
pub async fn probe(bin: &str) -> Setup {
    let extra = extra_dirs();
    let path = super::acp::runner::path_for_runs(&std::env::var("PATH").unwrap_or_default(), &extra);
    let Some(program) = find(bin) else { return Setup { found: false, path, ..Default::default() } };
    let mut setup = Setup { found: true, path: path.clone(), ..Default::default() };
    if let Some(text) = probe_output(&program, &["models"], &path, PROBE_WAIT).await {
        let (signed_in, models) = read_models(&text);
        setup.signed_in = signed_in;
        setup.models = models.iter().map(|m| m.id.clone()).collect();
        setup.default_model = models.iter().find(|m| m.default).map(|m| m.id.clone());
        setup.model_choices = models;
    }
    setup
}

fn extra_dirs() -> Vec<String> {
    std::iter::once(own_dir()).chain(EXTRA_DIRS.iter().map(|d| d.to_string())).collect()
}

/// `agy usage --json`'s answer as the meter's windows: `command.data.groups[].buckets[] = {id, name, window:"weekly",
/// remaining_fraction (0-1, what is LEFT), reset_time (ISO)}`. With more than one model group, each window's label
/// names its group ("Gemini Models weekly").
pub fn read_usage(text: &str) -> UsagePoll {
    let Some(v) = usage::json_in(text) else {
        return if usage::signed_out_words(text) { UsagePoll::SignedOut } else { UsagePoll::NoAnswer };
    };
    let groups = v.pointer("/command/data/groups").and_then(Value::as_array).cloned().unwrap_or_default();
    let many = groups.len() > 1;
    let mut windows = Vec::new();
    for g in &groups {
        let group = g.get("name").and_then(Value::as_str).unwrap_or("");
        for b in g.get("buckets").and_then(Value::as_array).into_iter().flatten() {
            let Some(left) = b.get("remaining_fraction").and_then(Value::as_f64) else { continue };
            let period = b.get("window").and_then(Value::as_str).unwrap_or("");
            let id = b.get("id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("{group} {period}").trim().to_string());
            let label = if many && !group.is_empty() { format!("{group} {period}").trim().to_string() } else { period.to_string() };
            windows.push(usage::Window {
                id,
                label,
                window_minutes: usage::period_minutes(period),
                used_percent: usage::round2((1.0 - left.clamp(0.0, 1.0)) * 100.0),
                resets_at_ms: b.get("reset_time").and_then(Value::as_str).and_then(ckanban_core::time::parse_date),
            });
        }
    }
    if windows.is_empty() {
        return if usage::signed_out_words(text) { UsagePoll::SignedOut } else { UsagePoll::NoAnswer };
    }
    UsagePoll::Plan { plan: None, windows }
}

/// The words agy uses when the account's quota is used up.
const LIMIT_WORDS: [&str; 5] = ["quota limit", "exhausted your quota", "usage limit reached", "resource_exhausted", "weekly limit"];
/// The words of a passing error.
const TRANSIENT_WORDS: [&str; 4] = ["high traffic", "try again in a minute", "unavailable", "deadline exceeded"];

/// Gemini's own commands (`provider::clean`): none; agy writes no commands of its own into its messages (checked in its transcripts, Dec 2026).
pub static TEXT_RULES: crate::provider::clean::TextRules = crate::provider::clean::TextRules::none(super::GEMINI);

impl Dialect for GeminiDialect {
    fn id(&self) -> &'static str {
        super::GEMINI
    }

    fn name(&self) -> &'static str {
        "Gemini"
    }

    fn text_rules(&self) -> &'static crate::provider::clean::TextRules {
        &TEXT_RULES
    }

    fn program(&self) -> Option<PathBuf> {
        find(&self.bin)
    }

    fn args(&self, full_access: bool) -> Vec<String> {
        let mut a = vec!["acp".to_string()];
        if full_access {
            a.push("--dangerously-skip-permissions".into());
        }
        a
    }

    fn extra_path(&self) -> Vec<String> {
        extra_dirs()
    }

    /// Its conversations and sign-in are in `~/.gemini`; the Antigravity folders are its editor's, which shares them.
    /// `antigravity-cli/mcp` stays writable: agy writes the tool servers' tools there at each start, and without them it
    /// calls a tool in a form the read-only rules refuse.
    fn own(&self, s: &RunSetup, _own: Option<&Path>) -> Own {
        let g = ckanban_core::home::home_dir().join(".gemini");
        let cli = g.join("antigravity-cli");
        let keep = ["bin", "GEMINI.md", "settings.json", "config", "skills", "extensions", "commands", "antigravity-cli/bin", "antigravity-cli/settings.json", "antigravity-cli/builtin", "antigravity/mcp_config.json"];
        let resumed = match &s.conversation {
            Some(Conversation::Resume(id)) => Some(id.as_str()),
            _ => None,
        };
        Own {
            keep: keep.iter().map(|k| g.join(k)).collect(),
            others: other_conversations(&cli, resumed).into_iter().collect(),
            private: PRIVATE.iter().map(|n| cli.join(n)).collect(),
            write: vec![g],
            ..Default::default()
        }
    }

    fn setup(&self) -> BoxFuture<'static, Setup> {
        let bin = self.bin.clone();
        async move { probe(&bin).await }.boxed()
    }

    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        let e = error.to_lowercase();
        if e.contains("failed to start") {
            return Some("Gemini's agent (agy) isn't installed, or the board can't find it. Install Antigravity's command line tool, run `agy` in a terminal to sign in, then press Check again in Settings.");
        }
        if e.contains("authentication required") || e.contains("please sign in") || e.contains("not logged in") {
            return Some("Gemini isn't signed in. Run `agy` in a terminal and sign in with Google, then press Check again in Settings.");
        }
        None
    }

    fn model_id(&self, model: Option<&str>, effort: Option<&str>, available: &[String], current: Option<&str>) -> Option<String> {
        let model = model.map(str::trim).filter(|m| !m.is_empty() && *m != "default");
        let effort = effort.map(str::trim).filter(|e| EFFORTS.contains(e));
        let has = |id: &str| available.is_empty() || available.iter().any(|a| a == id);
        match (model, effort) {
            (None, None) => None,
            (Some(m), e) => {
                let (base, own) = split_effort(m);
                // A full id with its effort ("gemini-4-hydrogen-low") is used as given unless an effort is named too.
                match (e, own) {
                    (Some(e), _) if has(&format!("{base}-{e}")) => Some(format!("{base}-{e}")),
                    (_, Some(_)) => Some(m.to_string()),
                    (None, None) if has(&format!("{base}-{DEFAULT_EFFORT}")) && !available.iter().any(|a| a == m) => Some(format!("{base}-{DEFAULT_EFFORT}")),
                    _ => Some(m.to_string()),
                }
            }
            (None, Some(e)) => {
                let base = current.map(|c| split_effort(c).0.to_string()).or_else(|| available.first().map(|a| split_effort(a).0.to_string()))?;
                Some(format!("{base}-{e}"))
            }
        }
    }

    fn tool(&self, name: &str, args: &Value) -> Option<(String, Value)> {
        let text = |keys: &[&str]| keys.iter().find_map(|k| args.get(*k).and_then(Value::as_str)).unwrap_or("").to_string();
        let path = || text(&["Path", "AbsolutePath", "TargetFile", "File", "path"]);
        Some(match name {
            "run_command" => ("Bash".into(), json!({ "command": text(&["CommandLine", "Command"]) })),
            "read_file" | "view_file" | "view_file_outline" | "view_code_item" => ("Read".into(), json!({ "file_path": path() })),
            "write_file" | "write_to_file" => ("Write".into(), json!({ "file_path": path(), "content": text(&["Content", "CodeContent"]) })),
            "replace_file_content" | "multi_replace_file_content" | "edit_file" => ("Edit".into(), json!({ "file_path": path() })),
            "list_dir" => ("LS".into(), json!({ "path": text(&["DirectoryPath", "Path"]) })),
            "grep_search" | "find_by_name" => ("Grep".into(), json!({ "pattern": text(&["Query", "Pattern"]), "path": text(&["SearchPath", "SearchDirectory"]) })),
            "search_web" => ("WebSearch".into(), json!({ "query": text(&["query", "Query"]) })),
            "read_url_content" => ("WebFetch".into(), json!({ "url": text(&["Url", "url"]) })),
            "call_mcp_tool" => {
                let server = text(&["ServerName"]);
                let tool = text(&["ToolName"]);
                let input = match args.get("Arguments") {
                    Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_else(|_| json!({})),
                    Some(v @ Value::Object(_)) => v.clone(),
                    _ => json!({}),
                };
                (format!("mcp__{server}__{tool}"), input)
            }
            _ => return None,
        })
    }

    fn limit(&self, text: &str, now_ms: f64) -> Option<LimitHit> {
        let lower = text.to_lowercase();
        if !LIMIT_WORDS.iter().any(|w| lower.contains(w)) {
            return None;
        }
        Some(LimitHit { message: text.trim().to_string(), resets_at_ms: reset_of(text, now_ms) })
    }

    fn transient(&self, text: &str) -> bool {
        let lower = text.to_lowercase();
        TRANSIENT_WORDS.iter().any(|w| lower.contains(w))
    }

    fn conversation_missing(&self, error: &str) -> bool {
        error.contains("Session not found") || error.contains("Failed to read session")
    }

    fn history(&self) -> &'static dyn ChatHistory {
        &history::GeminiHistory
    }

    fn usage_args(&self) -> Option<Vec<&'static str>> {
        Some(vec!["usage", "--json"])
    }

    fn read_usage(&self, text: &str) -> UsagePoll {
        read_usage(text)
    }
}

#[cfg(test)]
mod tests;

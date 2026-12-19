//! Codex as a provider: one `codex app-server` per run, spoken to in JSON-RPC over stdio; conversations are Codex
//! threads (the thread id is the board's conversation id: Codex picks it, the run reports it in its `init` event and
//! the board saves it as the ticket's `sessionId`); spend is a share of the plan's usage window, never dollars.
//!
//! | File | What |
//! | --- | --- |
//! | `rpc.rs` | the thread's settings (rights, tool servers and the run's identity) and the answer to every ask |
//! | `translate.rs` | Codex's notifications as the board's run events (the mapping table is at its top) |
//! | `runner.rs` | one run: the child, the handshake, turns, steering, stop and the sweep of leftover processes |
//! | `setup.rs` | finding `codex`, whether it is signed in, its plan and models |
//! | `history/` | its rollout files as the board's chat |
//! | `usage.rs` | the plan usage meter (kept from runs and a background poll) and a limit's reset time |
//! | this file | `CodexProvider`: the `Provider` methods that read run events |

pub mod history;
pub mod rpc;
pub mod runner;
pub mod setup;
pub mod translate;
pub mod usage;

#[cfg(test)]
mod clean_tests;

use std::path::Path;
use std::sync::Arc;

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::Value;

use super::{Capabilities, ChatHistory, LimitHit, MessageSpend, Provider, RunHandle, RunSetup, RunWatch, Setup, Spend};
use crate::runs::side_call::{SideCallInput, SideCallResult};
use super::clean::{Rule, TextRules};

/// Codex's own commands (`clean.rs`): its browser plugin (`cua`) tells the model to end browser work with a message
/// holding only `::browser-complete{title="..."}`, a command for the Codex desktop app; any other `::name{...}` line is
/// one of the app's too and is hidden.
pub static TEXT_RULES: TextRules = TextRules { ai: super::CODEX, rules: &[Rule { name: "browser-complete", note: Some(browser_note) }, Rule { name: "*", note: None }] };

/// `::browser-complete{title="X"}` in plain words.
fn browser_note(title: &str) -> String {
    let t = title.trim();
    if t.is_empty() { "Browser step ended".into() } else { format!("Browser step ended: {t}") }
}

/// Codex, started as `bin` (`CKANBAN_CODEX_BIN`, else `codex` found on PATH or where it installs).
pub struct CodexProvider {
    pub bin: String,
    /// The plan usage, kept from runs and the background poll.
    pub meter: Arc<usage::Meter>,
}

impl CodexProvider {
    pub fn new(bin: impl Into<String>) -> Self {
        CodexProvider { bin: bin.into(), meter: usage::Meter::new() }
    }

    /// `CKANBAN_CODEX_BIN`, else `codex`.
    pub fn from_env() -> Self {
        Self::new(std::env::var("CKANBAN_CODEX_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "codex".into()))
    }

    /// The program to start: `bin` as given when it is a path, else found on PATH or in the folders Codex installs to.
    pub fn program(&self) -> Option<String> {
        setup::find(&self.bin).map(|p| p.to_string_lossy().into_owned())
    }
}

/// The PATH a Codex run gets: `base` with the usual tool folders after it, so a launchd daemon's short PATH still finds
/// `git`, `node` and the like.
pub fn path_for_runs(base: &str) -> String {
    let mut dirs: Vec<String> = base.split(':').filter(|d| !d.is_empty()).map(str::to_string).collect();
    for d in setup::EXTRA_DIRS {
        if !dirs.iter().any(|x| x == d) {
            dirs.push(d.to_string());
        }
    }
    dirs.join(":")
}

fn ty(e: &Value) -> Option<&str> {
    e.get("type").and_then(Value::as_str)
}

fn results(events: &[Value]) -> impl DoubleEndedIterator<Item = &Value> {
    events.iter().filter(|e| ty(e) == Some("result"))
}

/// The error kinds that mean the account's plan or credits ran out.
const LIMIT_KINDS: [&str; 4] = ["usageLimitExceeded", "rateLimitExceeded", "apiKeySpendLimitExceeded", "organizationSpendLimitExceeded"];
/// The error kinds worth one more try.
const TRANSIENT_KINDS: [&str; 5] = ["serverOverloaded", "internalServerError", "responseStreamDisconnected", "responseStreamConnectionFailed", "httpConnectionFailed"];

/// How long one copy of a thread may take (a short app-server: start, handshake, `thread/fork`).
const COPY_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

/// `thread/fork`'s params: the thread, the folder the copy works in, and the turn it stops before (that turn and every
/// later one left out).
pub fn fork_params(from: &str, cwd: &Path, before: Option<&str>) -> Value {
    let mut p = serde_json::json!({ "threadId": from, "cwd": cwd.to_string_lossy() });
    if let Some(t) = before {
        p["beforeTurnId"] = Value::String(t.to_string());
    }
    p
}

/// When the limit resets (ms), from the run's last `rate_limits` event (`usage::limit_reset`).
fn reset_of(events: &[Value]) -> Option<f64> {
    let rl = events.iter().rev().find(|e| ty(e) == Some("system") && e.get("subtype").and_then(Value::as_str) == Some("rate_limits"))?.get("rate_limits")?;
    usage::limit_reset(rl)
}

impl Provider for CodexProvider {
    fn routine_program(&self) -> Option<String> { self.program() }

    fn id(&self) -> &'static str {
        super::CODEX
    }

    fn capabilities(&self) -> Capabilities {
        // A message sent mid-turn steers it (`turn/steer`).
        // `browser` stays off: no own browser worked in a board run on this Mac (provider README, "browser").
        // Rewind and Fork from here copy the thread before a turn (`thread/fork` with `beforeTurnId`); Branch copies
        // all of it. Its plan windows (`usage.rs`) show in the header and its runs' plan share in the ticket's Usage tab;
        // it reports the tokens a conversation uses and its window (`system`/`context_usage` events, `translate.rs`).
        Capabilities { rewind: true, branch: true, terminal: true, usage_meter: true, context_total: true, steer: true, ..Capabilities::default() }
    }

    fn setup(&self) -> BoxFuture<'static, Setup> {
        let bin = self.bin.clone();
        async move { setup::probe(&bin).await }.boxed()
    }

    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        setup::hint(error)
    }

    fn start(&self, setup: RunSetup, mut watch: RunWatch) -> RunHandle {
        let bin = self.program().unwrap_or_else(|| self.bin.clone());
        // The run's plan reports keep the meter fresh for free.
        let meter = self.meter.clone();
        let mut on_event = watch.on_event;
        watch.on_event = Box::new(move |ev: &Value| {
            meter.note_event(ev);
            on_event(ev);
        });
        runner::start(bin, setup, watch)
    }

    fn fork(&self, _from: &str, _cwd: &Path) -> Result<String, String> {
        Err("Codex conversations can't be copied yet".into())
    }

    fn discard(&self, _id: &str) {}

    fn copy_conversation(&self, from: &str, _from_cwd: &Path, to_cwd: &Path, before: Option<&str>) -> BoxFuture<'static, Result<String, String>> {
        let program = self.program();
        let params = fork_params(from, to_cwd, before);
        async move {
            let program = program.ok_or_else(|| "Codex isn't installed on this Mac".to_string())?;
            let path = path_for_runs(&std::env::var("PATH").unwrap_or_default());
            let asked = tokio::time::timeout(COPY_WAIT, setup::ask_calls(Path::new(&program), &path, &[("thread/fork", params)])).await;
            let answer = match asked {
                Ok(Some(mut a)) if !a.is_empty() => a.remove(0),
                _ => return Err("Codex didn't answer, so the conversation wasn't copied".into()),
            };
            let r = answer.map_err(|e| format!("Codex couldn't copy the conversation: {e}"))?;
            r.pointer("/thread/id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).ok_or_else(|| "Codex copied the conversation but gave no id".to_string())
        }
        .boxed()
    }

    fn open_elsewhere(&self, id: &str, _workdir: Option<&str>) -> BoxFuture<'static, bool> {
        // `codex resume <thread id>` in a terminal (`provider::terminal`).
        let id = id.to_string();
        async move { crate::provider::terminal::is_open(super::CODEX, &id).await }.boxed()
    }

    fn text_rules(&self) -> &'static TextRules {
        &TEXT_RULES
    }

    fn final_text(&self, events: &[Value]) -> String {
        super::clean::final_text(&TEXT_RULES, events)
    }

    fn turn_texts(&self, events: &[Value]) -> Vec<String> {
        results(events).filter_map(|e| e.get("result").and_then(Value::as_str)).map(|t| super::clean::clean_answer(&TEXT_RULES, t)).collect()
    }

    fn conversation_started(&self, events: &[Value]) -> bool {
        events.iter().any(|e| (ty(e) == Some("system") && e.get("subtype").and_then(Value::as_str) == Some("init")) || ty(e) == Some("assistant"))
    }

    fn conversation_id(&self, events: &[Value]) -> Option<String> {
        events
            .iter()
            .find(|e| ty(e) == Some("system") && e.get("subtype").and_then(Value::as_str) == Some("init"))
            .and_then(|e| e.get("session_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    fn message_spend(&self, ev: &Value) -> Option<MessageSpend> {
        if ty(ev) != Some("system") || ev.get("subtype").and_then(Value::as_str) != Some("rate_limits") {
            return None;
        }
        let w = ev.get("rate_limits")?.get("primary")?;
        Some(MessageSpend {
            id: None,
            spend: Spend::Plan {
                used_percent: w.get("usedPercent").and_then(Value::as_f64).unwrap_or(0.0),
                window_minutes: w.get("windowDurationMins").and_then(Value::as_u64),
                resets_at_ms: w.get("resetsAt").and_then(Value::as_f64).map(|s| s * 1000.0),
            },
        })
    }

    fn cap_reached(&self, _events: &[Value]) -> bool {
        // No dollars, so the board's dollar cap can't stop a Codex run.
        false
    }

    fn limit(&self, events: &[Value], _stderr: &str) -> Option<LimitHit> {
        let last = results(events).next_back()?;
        let kind = last.get("error_kind").and_then(Value::as_str)?;
        if !LIMIT_KINDS.contains(&kind) {
            return None;
        }
        let message = last.get("result").and_then(Value::as_str).unwrap_or("Codex usage limit reached").to_string();
        // The run's last plan report, else the kept one (a limit can come before any report in this run).
        Some(LimitHit { message, resets_at_ms: reset_of(events).or_else(|| self.meter.limit_reset()) })
    }

    fn transient_error(&self, events: &[Value], _stderr: &str) -> Option<String> {
        let last = results(events).next_back()?;
        let kind = last.get("error_kind").and_then(Value::as_str)?;
        let status = last.pointer(&format!("/codex_error/codexErrorInfo/{kind}/httpStatusCode")).and_then(Value::as_f64);
        // A 4xx behind a connection error (401: signed out) is not passing.
        if !TRANSIENT_KINDS.contains(&kind) || status.is_some_and(|s| (400.0..500.0).contains(&s)) {
            return None;
        }
        Some(last.get("result").and_then(Value::as_str).unwrap_or(kind).to_string())
    }

    fn conversation_missing(&self, error: &str, _events: &[Value]) -> bool {
        error.contains("no rollout found for thread id") || error.contains("invalid session id")
    }

    fn exit_words(&self, code: i32) -> String {
        format!("codex exited with code {code}")
    }

    fn held_elsewhere(&self, error: &str) -> bool {
        error.contains(runner::HELD_ELSEWHERE)
    }

    fn missing_words(&self, id: &str) -> String {
        // The words Claude's runs give, so the card offers the same "Start fresh session" fix.
        format!("No conversation found with session ID: {id}")
    }

    fn history(&self) -> &dyn ChatHistory {
        &history::CodexHistory
    }

    fn side_call(&self, input: SideCallInput) -> BoxFuture<'static, SideCallResult> {
        // A short read-only run (`side_run`): used when a board picks this AI for short helper answers.
        super::side_run::side_run(self, input)
    }

    fn usage(&self) -> Value {
        self.meter.usage()
    }

    fn watch_usage(&self) {
        usage::watch(self.meter.clone(), self.bin.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn limits_and_passing_errors_read_from_the_result() {
        let p = CodexProvider::new("codex");
        let rl = json!({ "type": "system", "subtype": "rate_limits", "rate_limits": { "primary": { "usedPercent": 100, "windowDurationMins": 300, "resetsAt": 1796933701 }, "secondary": { "usedPercent": 40, "resetsAt": 1797265992 } } });
        let lim = json!({ "type": "result", "is_error": true, "result": "You've hit your usage limit", "error_kind": "usageLimitExceeded" });
        let hit = p.limit(&[rl.clone(), lim], "").unwrap();
        assert_eq!(hit.resets_at_ms, Some(1796933701000.0));
        assert!(matches!(p.message_spend(&rl), Some(MessageSpend { spend: Spend::Plan { used_percent, .. }, .. }) if used_percent == 100.0));
        let busy = json!({ "type": "result", "is_error": true, "result": "overloaded", "error_kind": "serverOverloaded" });
        assert_eq!(p.transient_error(std::slice::from_ref(&busy), "").as_deref(), Some("overloaded"));
        assert!(p.limit(&[busy], "").is_none());
        let auth = json!({ "type": "result", "is_error": true, "result": "401", "error_kind": "httpConnectionFailed", "codex_error": { "codexErrorInfo": { "httpConnectionFailed": { "httpStatusCode": 401 } } } });
        assert!(p.transient_error(&[auth], "").is_none());
        assert!(p.conversation_missing("no rollout found for thread id 01a2", &[]));
        assert_eq!(p.conversation_id(&[json!({ "type": "system", "subtype": "init", "session_id": "th" })]).as_deref(), Some("th"));
        assert_eq!(p.capabilities(), Capabilities { rewind: true, branch: true, terminal: true, usage_meter: true, context_total: true, steer: true, ..Capabilities::default() });
    }

    #[test]
    fn a_copy_names_the_turn_it_stops_before() {
        let p = fork_params("th", Path::new("/w"), Some("turn2"));
        assert_eq!(p, json!({ "threadId": "th", "cwd": "/w", "beforeTurnId": "turn2" }));
        assert!(fork_params("th", Path::new("/w"), None).get("beforeTurnId").is_none());
    }

    #[test]
    fn runs_find_the_usual_tool_folders() {
        let p = path_for_runs("/usr/bin:/bin");
        assert!(p.starts_with("/usr/bin:/bin:"));
        assert!(p.contains("/opt/homebrew/bin"));
    }
}

#[cfg(test)]
mod routines;

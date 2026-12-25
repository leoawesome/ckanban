//! The shared ACP (Agent Client Protocol) provider: any agent that speaks ACP over stdio, with what it does its own
//! way in a `Dialect` (`dialect.rs`). Gemini's agent (`agy acp`, `provider/gemini/`) and Grok's
//! (`grok agent stdio`, `provider/grok/`) are its dialects. Conversations are ACP sessions (the session id is the board's conversation id:
//! the agent picks it, the run reports it in its `init` event and the board saves it as the ticket's `sessionId`).
//! Spend is not reported in dollars or plan shares.
//!
//! | File | What |
//! | --- | --- |
//! | `dialect.rs` | the `Dialect` trait (program, command line, setup, model ids, tool names, limits, history) |
//! | `rpc.rs` | the messages: handshake, session params (tool servers with the run's identity), prompts, permission answers |
//! | `translate.rs` | `session/update` as the board's run events (the mapping table is at its top) |
//! | `last_write.rs` | the time of a conversation's last answer, from its transcript's last change (Gemini and Grok) |
//! | `runner.rs` | one run: the child, the handshake, prompts, queued messages, stop and the sweep of leftover processes |
//! | `usage.rs` | the plan usage meter (a background poll of the dialect's usage command), refreshed when a run hits a limit |
//! | this file | `AcpProvider`: the `Provider` methods that read run events |

pub mod copy;
pub mod dialect;
pub mod last_write;
pub mod rpc;
pub mod runner;
pub mod translate;
pub mod usage;

use std::path::Path;
use std::sync::Arc;

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::Value;

pub use dialect::Dialect;

use super::{Capabilities, ChatHistory, CopyChat, LimitHit, MessageSpend, Provider, RunHandle, RunSetup, RunWatch, Setup};
use crate::runs::side_call::{SideCallInput, SideCallResult};

/// An ACP agent as a provider.
pub struct AcpProvider {
    pub dialect: Arc<dyn Dialect>,
    pub meter: Arc<usage::Meter>,
}

impl AcpProvider {
    pub fn new(dialect: impl Dialect) -> Self {
        AcpProvider { dialect: Arc::new(dialect), meter: usage::Meter::new() }
    }
}

fn ty(e: &Value) -> Option<&str> {
    e.get("type").and_then(Value::as_str)
}

fn results(events: &[Value]) -> impl DoubleEndedIterator<Item = &Value> {
    events.iter().filter(|e| ty(e) == Some("result"))
}

/// The last prompt's error words, when it failed.
fn last_error(events: &[Value]) -> Option<&str> {
    let last = results(events).next_back()?;
    (last.get("is_error") == Some(&Value::Bool(true))).then(|| last.get("result").and_then(Value::as_str)).flatten()
}

impl Provider for AcpProvider {
    /// Only `routines::grok_job` starts it; the teammate-notes calls refuse Gemini and Grok before they ask.
    fn routine_program(&self) -> Option<String> {
        self.dialect.program().map(|p| p.to_string_lossy().into_owned())
    }

    fn id(&self) -> &'static str {
        self.dialect.id()
    }

    fn capabilities(&self) -> Capabilities {
        // `browser` stays off: no own browser worked in a board run on this Mac (provider README, "browser").
        // Branch copies the whole conversation; neither agent can cut one, so no Rewind. Its plan meter (`usage_args`)
        // and the tokens a conversation uses with its window (`system`/`context_usage`).
        Capabilities { branch: true, aside: true, terminal: true, usage_meter: self.dialect.usage_args().is_some(), context_total: true, ..Capabilities::default() }
    }

    fn setup(&self) -> BoxFuture<'static, Setup> {
        self.dialect.setup()
    }

    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        self.dialect.setup_hint(error)
    }

    fn start(&self, setup: RunSetup, mut watch: RunWatch) -> RunHandle {
        let program = self.dialect.program().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| self.dialect.id().to_string());
        // A run on this AI keeps its plan meter polling while it goes (and a while after).
        self.meter.want();
        let meter = self.meter.clone();
        let mut on_event = watch.on_event;
        watch.on_event = Box::new(move |ev: &Value| {
            meter.touch();
            on_event(ev);
        });
        runner::start(self.dialect.clone(), program, setup, watch)
    }

    fn fork(&self, _from: &str, _cwd: &Path) -> Result<String, String> {
        Err(format!("{} conversations can't be copied yet", self.dialect.name()))
    }

    fn discard(&self, _id: &str) {}

    fn copy_conversation(&self, from: &str, from_cwd: &Path, to_cwd: &Path, before: Option<&str>) -> BoxFuture<'static, Result<String, String>> {
        let d = self.dialect.clone();
        let (from, from_cwd, to_cwd) = (from.to_string(), from_cwd.to_path_buf(), to_cwd.to_path_buf());
        let whole = before.is_none();
        async move {
            if !whole {
                return Err(format!("{} can only copy a whole conversation", d.name()));
            }
            copy::copy(d.as_ref(), &from, &from_cwd, &to_cwd).await
        }
        .boxed()
    }

    fn copy_chat(&self) -> CopyChat {
        self.dialect.copy_chat()
    }

    fn open_elsewhere(&self, id: &str, _workdir: Option<&str>) -> BoxFuture<'static, bool> {
        // `agy --conversation <id>` or `grok --resume <id>` in a terminal (`provider::terminal`).
        let (ai, id) = (self.dialect.id(), id.to_string());
        async move { crate::provider::terminal::is_open(ai, &id).await }.boxed()
    }

    fn text_rules(&self) -> &'static super::clean::TextRules {
        self.dialect.text_rules()
    }

    fn final_text(&self, events: &[Value]) -> String {
        super::clean::final_text(self.dialect.text_rules(), events)
    }

    fn turn_texts(&self, events: &[Value]) -> Vec<String> {
        let rules = self.dialect.text_rules();
        results(events).filter_map(|e| e.get("result").and_then(Value::as_str)).map(|t| super::clean::clean_answer(rules, t)).collect()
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

    fn message_spend(&self, _event: &Value) -> Option<MessageSpend> {
        None
    }

    fn limit(&self, events: &[Value], stderr: &str) -> Option<LimitHit> {
        let now = ckanban_core::time::now_ms();
        let hit = if let Some(e) = last_error(events) {
            self.dialect.limit(e, now)
        } else if results(events).next().is_none() && !stderr.trim().is_empty() {
            // The agent ended before a prompt could answer: its last words.
            self.dialect.limit(stderr, now)
        } else {
            None
        };
        let mut hit = hit?;
        // The meter shows the reached limit soon; its full window's reset when the words name none.
        self.meter.refresh();
        hit.resets_at_ms = hit.resets_at_ms.or_else(|| self.meter.limit_reset());
        Some(hit)
    }

    fn transient_error(&self, events: &[Value], _stderr: &str) -> Option<String> {
        let e = last_error(events)?;
        (self.dialect.transient(e) && self.dialect.limit(e, ckanban_core::time::now_ms()).is_none()).then(|| e.to_string())
    }

    fn conversation_missing(&self, error: &str, _events: &[Value]) -> bool {
        self.dialect.conversation_missing(error)
    }

    fn exit_words(&self, code: i32) -> String {
        format!("{} exited with code {code}", self.dialect.name())
    }

    fn missing_words(&self, id: &str) -> String {
        // The words Claude's runs give, so the card offers the same "Start fresh session" fix.
        format!("No conversation found with session ID: {id}")
    }

    fn history(&self) -> &dyn ChatHistory {
        self.dialect.history()
    }

    fn usage(&self) -> Value {
        self.meter.usage()
    }

    fn watch_usage(&self) {
        usage::watch(self.meter.clone(), self.dialect.clone());
    }

    fn want_usage(&self) {
        self.meter.want();
    }

    fn side_call(&self, input: SideCallInput) -> BoxFuture<'static, SideCallResult> {
        // A short read-only run (`side_run`): used when a board picks this AI for short helper answers.
        super::side_run::side_run(self, input)
    }
}

//! Claude Code as a provider: one `claude -p` process per message (stream-json in and out), conversations as Claude
//! session ids (`--session-id` new, `--resume` to continue), permission asks answered as control requests on stdin,
//! dollars in each message's usage and the result.
//!
//! | File | What |
//! | --- | --- |
//! | `runner.rs` | `build_args`, `control_response`, `start_run` (the process, its stdin queue and timers) |
//! | `install.rs` | finding `claude`, its projects and sessions, its defaults, sessions open in a terminal |
//! | `side_call.rs` | a side call: one `claude -p --output-format json` answer |
//! | this file | `ClaudeProvider`, and a ticket run's command line and environment (`run_args`, `run_env`) |

pub mod hints;
pub mod history;
pub mod install;
pub mod prices;
pub mod runner;
pub mod side_call;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

/// Claude Code's own commands (`provider::clean`): none; its messages are its words.
pub static TEXT_RULES: super::clean::TextRules = super::clean::TextRules::none(super::CLAUDE);

use history::ClaudeHistory;
use super::{BoardTools, Capabilities, ChatHistory, Conversation, LimitHit, MessageSpend, Provider, RunHandle, RunSetup, RunWatch, Setup, Spend};
use crate::runs::side_call::{SideCallInput, SideCallResult};
use side_call::SideCaller;
use crate::runs::{connectors, js};
use runner::{BuildArgs, NO_EDIT_TOOLS, RunOptions};

/// Claude Code, started as `bin` (`CKANBAN_CLAUDE_BIN`, else `claude`).
pub struct ClaudeProvider {
    pub bin: String,
    history: ClaudeHistory,
}

impl ClaudeProvider {
    pub fn new(bin: impl Into<String>) -> Self {
        ClaudeProvider { bin: bin.into(), history: ClaudeHistory }
    }
}

/// `mcpConfig`: the board's other servers, then its own as `ckanban`, as `--mcp-config` JSON.
pub fn mcp_config(tools: &BoardTools) -> String {
    let mut m = serde_json::Map::new();
    for (k, v) in &tools.servers {
        if k != "ckanban" {
            m.insert(k.clone(), v.clone());
        }
    }
    let (command, args) = tools.ckanban.split_first().map(|(c, a)| (c.clone(), a.to_vec())).unwrap_or_else(|| ("ckanban".into(), vec!["mcp".into()]));
    m.insert("ckanban".into(), json!({ "command": command, "args": args }));
    js::stringify(&json!({ "mcpServers": m }))
}

/// `chatArgs`: a run's flags. Its own limits first (Planning, no edits, no commands), then the claude.ai connectors
/// the board turned off, then a narrowed run's (the front desk).
pub fn run_args(s: &RunSetup) -> Vec<String> {
    let connectors = connectors::board_connector_options(s.board.get("claudeAiConnectors"));
    let mut disallowed = Vec::new();
    if s.planning {
        disallowed.extend(runner::planning_disallowed_tools());
    }
    if s.no_edit {
        disallowed.extend(NO_EDIT_TOOLS.split(',').map(str::to_string));
    }
    if s.no_commands {
        disallowed.push("Bash".into());
    }
    // A chat guest keeps its edits but never saves to version history, pushes or uses `gh`. Prefix rules are one
    // layer, not a wall (`sh -c`, a script file): its sandbox (`guest::claude_settings`), the git hook of
    // `guest::run_env` and the guest run's own check after its turn are the others.
    if s.guest {
        disallowed.extend(super::guest::claude_denied());
    }
    disallowed.extend(connectors.disallowed);
    for t in &s.hide_tools {
        if !disallowed.contains(t) {
            disallowed.push(t.clone());
        }
    }
    let narrow = s.narrow.clone().unwrap_or_default();
    disallowed.extend(narrow.denied);
    let (session_id, resume) = match &s.conversation {
        Some(Conversation::Resume(id)) => (id.clone(), true),
        Some(Conversation::New(id)) => (id.clone(), false),
        None => (String::new(), false),
    };
    let root = ckanban_core::DataDir::from_env().root;
    let own = if s.guest { super::guest::own_ticket(s, &root) } else { None };
    runner::build_args(&BuildArgs {
        session_id,
        resume,
        model: s.model.clone(),
        disallowed,
        mcp: s.tools.as_ref().map(mcp_config),
        system_prompt: s.instructions.clone(),
        max_budget_usd: s.cap_usd,
        effort: s.effort.clone(),
        ultracode: s.features.ultracode,
        no_chrome: !s.features.chrome,
        settings: if s.guest { Some(super::guest::claude_settings(narrow.settings, &s.cwd, &super::guest::hidden(s), &super::guest::fence(s), own.as_deref())) } else { narrow.settings },
        tools: narrow.tools,
        // A guest gets only the board's tool servers, none of the user's own.
        strict_mcp: narrow.only_board_tools || s.guest,
        folder_only: s.guest.then(|| super::guest::claude_allowed(own.as_deref())),
    })
}

/// `chatEnv`: a run's environment added to the daemon's: the saved keys, the connectors switch, then its
/// identity (the board's variables win). The artifacts switch is added by `start` only (the context check has none).
/// A chat guest gets no saved keys and the git guard instead (`guest::run_env`).
pub fn run_env(s: &RunSetup) -> BTreeMap<String, String> {
    let connectors = connectors::board_connector_options(s.board.get("claudeAiConnectors"));
    let mut env = super::guest::run_env(s);
    env.extend(connectors.env);
    for (k, v) in s.identity.vars() {
        env.insert(k.into(), v);
    }
    env
}

/// With several Claude accounts (`ckanban_core::claude_accounts`): the config folder of the account this run uses
/// (None for A, or when the run's environment already names one), and no Chrome on an account Chrome isn't paired
/// with. Reads the small accounts file once.
pub fn run_account(s: &mut RunSetup) -> Option<PathBuf> {
    if s.env.contains_key("CLAUDE_CONFIG_DIR") {
        return None;
    }
    let root = ckanban_core::DataDir::from_env().root;
    let pick = match &s.account {
        Some(id) => ckanban_core::claude_accounts::Accounts::load(&root).run_on(&root, id)?,
        None => ckanban_core::claude_accounts::for_run(&root, s.needs_chrome)?,
    };
    if !pick.chrome {
        s.features.chrome = false;
    }
    pick.dir
}

/// `forkSessionFile` with the same folder: the transcript copied under a new session id. Blocking.
pub fn fork_session_file(src: &Path, from: &str, to: &str, cwd: &str) -> Result<PathBuf, String> {
    let real = std::fs::canonicalize(cwd).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| cwd.to_string());
    let dest = history::files::projects_dir(None).join(install::encode_project_dir(&real)).join(format!("{to}.jsonl"));
    if dest.exists() {
        return Err(format!("a Claude session {to} already exists"));
    }
    let raw = std::fs::read_to_string(src).map_err(|e| e.to_string())?;
    let out: Vec<String> = raw
        .split('\n')
        .map(|line| {
            if js::trim(line).is_empty() {
                return line.to_string();
            }
            let Some(mut ev) = js::parse(line) else { return line.to_string() };
            if !ev.is_object() {
                return line.to_string();
            }
            if ev.get("sessionId").and_then(Value::as_str) == Some(from) {
                ev["sessionId"] = Value::String(to.into());
            }
            js::stringify(&ev)
        })
        .collect();
    if let Some(d) = dest.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    ckanban_core::atomic::atomic_write(&dest, out.join("\n")).map_err(|e| e.to_string())?;
    Ok(dest)
}

fn ty(e: &Value) -> Option<&str> {
    e.get("type").and_then(Value::as_str)
}

impl Provider for ClaudeProvider {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            context_panel: true,
            rewind: true,
            branch: true,
            terminal: true,
            connections: true,
            usage_meter: true,
            artifacts: true,
            slash_commands: true,
            context_total: true,
            browser: true,
            steer: true,
        }
    }

    fn setup(&self) -> BoxFuture<'static, Setup> {
        let bin = self.bin.clone();
        async move {
            // A binary the user set is looked up as given (Bun.which); `claude` also in the folders it installs to.
            let (found, path) = if bin == "claude" {
                install::find_claude(install::FindClaude::default()).await
            } else {
                let path = std::env::var("PATH").unwrap_or_default();
                (install::which(&bin, &path).is_some(), install::path_for_runs(&path))
            };
            let (default_model, _) = tokio::task::spawn_blocking(|| install::claude_defaults(&install::Dirs::default())).await.unwrap_or_default();
            // Whether it is signed in comes from the board's own check (`catalog::ClaudeLogin`); its plan isn't readable.
            let models = crate::runs::model_versions::KNOWN_VERSIONS.iter().map(|(m, _)| m.to_string()).collect();
            Setup { found, path, signed_in: None, plan: None, default_model, models, ..Default::default() }
        }
        .boxed()
    }

    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        hints::claude_setup_hint(error)
    }

    fn start(&self, mut setup: RunSetup, watch: RunWatch) -> RunHandle {
        let account = run_account(&mut setup);
        let args = run_args(&setup);
        let mut o = RunOptions::new(self.bin.clone(), setup.cwd.clone(), args, watch.on_event);
        o.input = setup.prompt.clone();
        o.input_local = setup.prompt_is_command;
        o.planning = setup.planning;
        o.env = run_env(&setup);
        if let Some(dir) = account {
            o.env.insert("CLAUDE_CONFIG_DIR".into(), dir.to_string_lossy().into_owned());
        }
        runner::artifact_env(&mut o.env, setup.features.artifacts);
        o.idle_ms = setup.keep_open_ms;
        o.stall_ms = watch.stall_ms;
        o.on_stall = watch.on_stall;
        o.on_waiting = watch.on_waiting;
        runner::start_run(o)
    }

    fn fork(&self, from: &str, cwd: &Path) -> Result<String, String> {
        let src = self.history.transcript(from).ok_or_else(|| format!("no Claude session {from}"))?;
        let to = crate::runs::js::random_uuid();
        fork_session_file(&src, from, &to, &cwd.to_string_lossy())?;
        Ok(to)
    }

    fn discard(&self, id: &str) {
        if let Some(f) = self.history.transcript(id) {
            let _ = std::fs::remove_file(f);
        }
    }

    fn open_elsewhere(&self, id: &str, workdir: Option<&str>) -> BoxFuture<'static, bool> {
        let (id, workdir) = (id.to_string(), workdir.map(str::to_string));
        async move {
            let sid = id.clone();
            // Reading the title opens the transcript: not on the runtime's threads.
            let title = match workdir {
                Some(w) => tokio::task::spawn_blocking(move || install::session_title(&w, &sid, &Default::default())).await.ok().flatten(),
                None => None,
            };
            install::is_session_live(&id, title.as_deref()).await
        }
        .boxed()
    }

    fn text_rules(&self) -> &'static super::clean::TextRules {
        &TEXT_RULES
    }

    fn final_text(&self, events: &[Value]) -> String {
        crate::runs::activity::extract_final_text(events)
    }

    fn turn_texts(&self, events: &[Value]) -> Vec<String> {
        events.iter().filter(|e| ty(e) == Some("result")).filter_map(|e| e.get("result").and_then(Value::as_str)).map(str::to_string).collect()
    }

    fn conversation_started(&self, events: &[Value]) -> bool {
        events.iter().any(|e| (ty(e) == Some("system") && e.get("subtype").and_then(Value::as_str) == Some("init")) || ty(e) == Some("assistant"))
    }

    fn conversation_id(&self, events: &[Value]) -> Option<String> {
        events.iter().find(|e| ty(e) == Some("system") && e.get("subtype").and_then(Value::as_str) == Some("init")).and_then(|e| e.get("session_id")).and_then(Value::as_str).map(str::to_string)
    }

    fn message_spend(&self, ev: &Value) -> Option<MessageSpend> {
        if ty(ev) != Some("assistant") {
            return None;
        }
        let usage = ev.get("message").and_then(|m| m.get("usage")).filter(|u| js::truthy(Some(u)))?;
        let id = ev.get("message").and_then(|m| m.get("id")).and_then(Value::as_str).map(str::to_string);
        let model = ev.get("message").and_then(|m| m.get("model")).map(js::to_string).unwrap_or_default();
        Some(MessageSpend { id, spend: Spend::Usd(prices::message_cost(&model, usage)) })
    }

    fn cap_reached(&self, events: &[Value]) -> bool {
        events.iter().any(|e| ty(e) == Some("result") && e.get("subtype").and_then(Value::as_str) == Some("error_max_budget_usd"))
    }

    fn limit(&self, events: &[Value], stderr: &str) -> Option<LimitHit> {
        crate::runs::retry::limit_message(events, stderr).map(|message| LimitHit { message, resets_at_ms: None })
    }

    fn transient_error(&self, events: &[Value], stderr: &str) -> Option<String> {
        crate::runs::retry::transient_error(events, stderr)
    }

    fn conversation_missing(&self, error: &str, events: &[Value]) -> bool {
        hints::session_missing(error, events)
    }

    fn exit_words(&self, code: i32) -> String {
        format!("claude exited with code {code}")
    }

    fn missing_words(&self, id: &str) -> String {
        format!("No conversation found with session ID: {id}")
    }

    fn history(&self) -> &dyn ChatHistory {
        &self.history
    }

    fn side_call(&self, input: SideCallInput) -> BoxFuture<'static, SideCallResult> {
        let caller = SideCaller { bin: Some(self.bin.clone()), cwd: None, env: None };
        async move { caller.call(input).await }.boxed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> RunSetup {
        RunSetup {
            conversation: Some(Conversation::Resume("s1".into())),
            no_edit: true,
            tools: Some(BoardTools { servers: serde_json::Map::from_iter([("ckanban".to_string(), json!({ "command": "x" })), ("b".to_string(), json!({ "command": "b" }))]), ckanban: vec!["/bin/ck".into(), "mcp".into()] }),
            identity: crate::provider::Identity { ticket: Some("b/t_1".into()), output_dir: Some("/o".into()), ..Default::default() },
            env: BTreeMap::from([("CKANBAN_TICKET".to_string(), "old".to_string()), ("KEY".to_string(), "v".to_string())]),
            features: crate::provider::Features { chrome: true, ..Default::default() },
            ..Default::default()
        }
    }

    #[test]
    fn a_ticket_runs_flags_and_environment() {
        let a = run_args(&setup());
        assert_eq!(&a[12..14], ["--resume", "s1"]);
        assert!(a[11].starts_with("Edit,Write,NotebookEdit,Workflow"));
        let i = a.iter().position(|x| x == "--mcp-config").unwrap();
        assert_eq!(a[i + 1], r#"{"mcpServers":{"b":{"command":"b"},"ckanban":{"command":"/bin/ck","args":["mcp"]}}}"#);
        assert!(a.contains(&"--chrome".to_string()));
        let env = run_env(&setup());
        assert_eq!(env.get("CKANBAN_TICKET").map(String::as_str), Some("b/t_1"));
        assert_eq!(env.get("CKANBAN_OUTPUT_DIR").map(String::as_str), Some("/o"));
        assert_eq!(env.get("KEY").map(String::as_str), Some("v"));
        assert!(!env.contains_key(runner::ARTIFACT_ENV));
    }

    #[test]
    fn a_guest_keeps_edits_but_never_saves_or_pushes() {
        let s = RunSetup { no_edit: false, guest: true, ..setup() };
        let a = run_args(&s);
        let i = a.iter().position(|x| x == "--disallowedTools").unwrap();
        let denied: Vec<&str> = a[i + 1].split(',').collect();
        for r in ["Bash(git commit:*)", "Bash(git push:*)", "Bash(git -c:*)", "Bash(gh:*)", "Bash(git branch:*)", "Bash(git stash:*)"] {
            assert!(denied.contains(&r), "{r} in {denied:?}");
        }
        assert!(!denied.contains(&"Edit") && !denied.contains(&"Write") && !denied.contains(&"Bash"), "{denied:?}");
        assert!(a.contains(&"--strict-mcp-config".to_string()));
        // Its file tools change only the folder by themselves, its commands run in Claude Code's sandbox, off the network.
        let after = |f: &str| a[a.iter().position(|x| x == f).unwrap() + 1].clone();
        assert_eq!(after("--permission-mode"), "acceptEdits");
        assert!(after("--allowedTools").split(',').any(|t| t == "Bash") && !after("--allowedTools").contains("Write"));
        let set: Value = serde_json::from_str(&after("--settings")).unwrap();
        for (k, v) in [("enabled", true), ("autoAllowBashIfSandboxed", true), ("allowUnsandboxedCommands", false)] {
            assert_eq!(set["sandbox"][k], v, "{k}");
        }
        // Nothing in version history is written, and neither the board's data nor other chats are read.
        assert!(!set["sandbox"]["filesystem"]["denyWrite"].as_array().unwrap().is_empty());
        assert!(!set["sandbox"]["filesystem"]["denyRead"].as_array().unwrap().is_empty());
        assert_eq!(set["permissions"]["blockFileToolReadsOutsideWorkingDirectories"], true);
        assert!(!after("--allowedTools").split(',').any(|t| t == "Read"));
        // Not a guest: none of it.
        let a = run_args(&RunSetup { no_edit: false, ..setup() });
        assert!(!a.iter().any(|x| x.contains("git commit") || x.contains("sandbox") || x == "acceptEdits") && !a.contains(&"--strict-mcp-config".to_string()));
    }

    #[test]
    fn events_read_as_the_board_needs_them() {
        let p = ClaudeProvider::new("claude");
        let init = json!({ "type": "system", "subtype": "init", "session_id": "s9" });
        let msg = json!({ "type": "assistant", "message": { "id": "m1", "model": "claude-opus-5-5", "usage": { "input_tokens": 1 }, "content": [{ "type": "text", "text": "hi" }] } });
        let cap = json!({ "type": "result", "subtype": "error_max_budget_usd", "result": "done" });
        assert_eq!(p.conversation_id(std::slice::from_ref(&init)).as_deref(), Some("s9"));
        assert!(p.conversation_started(&[init]) && !p.conversation_started(std::slice::from_ref(&cap)));
        assert!(matches!(p.message_spend(&msg), Some(MessageSpend { id: Some(ref m), spend: Spend::Usd(_) }) if m == "m1"));
        assert!(p.cap_reached(std::slice::from_ref(&cap)));
        assert_eq!(p.turn_texts(&[msg.clone(), cap.clone()]), vec!["done".to_string()]);
        assert_eq!(p.final_text(&[msg]), "hi");
    }
}

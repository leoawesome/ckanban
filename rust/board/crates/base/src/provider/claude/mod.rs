//! Claude Code as a provider: one `claude -p` process per message (stream-json in and out), conversations as Claude
//! session ids (`--session-id` new, `--resume` to continue), permission asks answered as control requests on stdin,
//! dollars in each message's usage and the result.
//!
//! | File | What |
//! | --- | --- |
//! | `runner.rs` | `build_args`, `control_response`, `start_run` (the process, its stdin queue and timers) |
//! | `install.rs` | finding `claude`, its projects and sessions, its defaults, sessions open in a terminal |
//! | `default_model.rs` | the model a new chat gets when nothing picks one, named when a chat is resumed |
//! | `effort.rs` | the effort Claude Code uses for a model when nothing picks one |
//! | `models.rs` | the models Claude Code lists, asked without an AI turn, and the last good list |
//! | `side_call.rs` | a side call: one `claude -p --output-format json` answer |
//! | this file | `ClaudeProvider`, and a ticket run's command line and environment (`run_args`, `run_env`) |

pub mod default_model;
pub mod effort;
pub mod hints;
pub mod history;
pub mod install;
pub mod models;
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
/// the board turned off, then a narrowed run's (ask_ticket's chat reader).
pub fn launch_options(s: &RunSetup) -> (Vec<String>, BTreeMap<String, String>) {
    let connectors = connectors::board_connector_options(s.board.get("claudeAiConnectors"));
    // A refresh between the two reads could otherwise enable everything with an empty deny list.
    (run_args(s, connectors.disallowed, connectors.selected), run_env(s, connectors.env))
}

fn run_args(s: &RunSetup, denied: Vec<String>, selected: Option<Vec<String>>) -> Vec<String> {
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
    // A chat guest runs as the ticket's own Claude would, but never saves to version history, pushes or publishes
    // with `gh`. Prefix rules are one layer, not a wall (`sh -c`, a script file): the git hooks of `guest::run_env`
    // and the guest run's own check after its turn are the others.
    if s.guest {
        disallowed.extend(super::guest::claude_denied());
    }
    disallowed.extend(denied);
    for t in &s.hide_tools {
        if !disallowed.contains(t) {
            disallowed.push(t.clone());
        }
    }
    let mut narrow = s.narrow.clone().unwrap_or_default();
    if let Some(names) = selected {
        disallowed.extend(connectors::deny_unselected(&names));
        let settings = narrow.settings.get_or_insert_default();
        let hooks = settings.entry("hooks").or_insert_with(|| json!({}));
        if hooks["PreToolUse"].is_null() {
            hooks["PreToolUse"] = json!([]);
        }
        let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
        let command = std::env::current_exe().ok().and_then(|p| p.to_str().map(quote))
            .map(|exe| format!("{exe} --check-connector {} || exit 2", quote(&json!(names).to_string())))
            .unwrap_or_else(|| "exit 2".into());
        hooks["PreToolUse"].as_array_mut().expect("board PreToolUse hooks").push(json!({
            "matcher": "^mcp__claude_ai_", "hooks": [{"type":"command", "command":command}]
        }));
    }
    disallowed.extend(narrow.denied);
    let (session_id, resume) = match &s.conversation {
        Some(Conversation::Resume(id)) => (id.clone(), true),
        Some(Conversation::New(id)) => (id.clone(), false),
        None => (String::new(), false),
    };
    // Resumed without `--model`, Claude keeps the model the chat started on, however old (a new chat needs none).
    let model = s.model.clone().filter(|m| !m.is_empty()).or_else(|| resume.then(|| default_model::for_resume(&s.cwd, &s.env)));
    runner::build_args(&BuildArgs {
        session_id,
        resume,
        model,
        disallowed,
        mcp: s.tools.as_ref().map(mcp_config),
        system_prompt: s.instructions.clone(),
        effort: s.effort.clone(),
        ultracode: s.features.ultracode,
        no_chrome: !s.features.chrome,
        settings: narrow.settings,
        tools: narrow.tools,
        strict_mcp: narrow.only_board_tools,
    })
}

/// `chatEnv`: a run's environment added to the daemon's: the saved keys, the connectors switch, then its
/// identity (the board's variables win). The artifacts switch is added by `start` only (the context check has none).
/// A chat guest gets git's guest hooks on top (`guest::run_env`).
fn run_env(s: &RunSetup, switches: BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = super::guest::run_env(s);
    env.extend(switches);
    for (k, v) in s.identity.vars() {
        env.insert(k.into(), v);
    }
    env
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
    fn routine_program(&self) -> Option<String> { Some(self.bin.clone()) }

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
            let default_model = tokio::task::spawn_blocking(|| install::claude_default_model(&install::Dirs::default())).await.unwrap_or_default();
            // Whether it is signed in comes from the board's own check (`catalog::ClaudeLogin`); its plan isn't readable.
            let models = super::catalog::claude_model_choices(None).into_iter().map(|m| m.id).collect();
            Setup { found, path, signed_in: None, plan: None, default_model, models, ..Default::default() }
        }
        .boxed()
    }

    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        hints::claude_setup_hint(error)
    }

    fn start(&self, setup: RunSetup, watch: RunWatch) -> RunHandle {
        let (args, env) = launch_options(&setup);
        let mut o = RunOptions::new(self.bin.clone(), setup.cwd.clone(), args, watch.on_event);
        o.input = setup.prompt.clone();
        o.input_local = setup.prompt_is_command;
        o.planning = setup.planning;
        o.env = env;
        runner::artifact_env(&mut o.env, setup.features.artifacts);
        o.idle_ms = setup.keep_open_ms;
        o.stall_ms = watch.stall_ms;
        o.on_stall = watch.on_stall;
        o.on_waiting = watch.on_waiting;
        o.on_tasks = watch.on_tasks;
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
    fn refresh_between_flags_and_env_cannot_open_all_connectors() {
        let mut s = setup();
        s.board.insert("claudeAiConnectors".into(), json!(["Slack"]));
        connectors::set_known_connectors(None);
        let (args, env) = launch_options(&s);
        connectors::set_known_connectors(Some(&["Slack".into(), "Gmail".into()]));
        let mut peer = setup();
        peer.board = s.board.clone();
        peer.identity.ticket = Some("b/t_2".into());
        for teammate in [&s, &peer] {
            let (a, e) = launch_options(teammate);
            assert!(!e.contains_key("ENABLE_CLAUDEAI_MCP_SERVERS"));
            assert!(a.join(" ").contains("mcp__claude_ai_Gmail"));
            let settings: Value = serde_json::from_str(&a[a.iter().position(|x| x == "--settings").unwrap() + 1]).unwrap();
            let guard = &settings["hooks"]["PreToolUse"][0];
            assert_eq!(guard["matcher"], "^mcp__claude_ai_");
            assert!(guard["hooks"][0]["command"].as_str().unwrap().ends_with(r#"--check-connector '["Slack"]' || exit 2"#));
            let denied = &a[a.iter().position(|x| x == "--disallowedTools").unwrap() + 1];
            let blocked = |tool: &str| denied.split(',').any(|rule| match rule.strip_suffix('*') {
                Some(prefix) => tool.starts_with(prefix),
                None => tool.starts_with(&format!("{rule}__")),
            });
            assert!(blocked("mcp__claude_ai_Sheets__read"));
            assert!(blocked("mcp__claude_ai_SlackPro__read"));
            assert!(!blocked("mcp__claude_ai_Slack__read"));
            assert!(!blocked("mcp__board__read"));
            assert!(!blocked("mcp__plugin_other__read"));
        }
        assert!(!launch_options(&setup()).0.join(" ").contains("mcp__claude_ai_"));
        peer.board.insert("claudeAiConnectors".into(), json!("none"));
        assert!(launch_options(&peer).1.contains_key("ENABLE_CLAUDEAI_MCP_SERVERS"));
        connectors::set_known_connectors(None);
        assert!(args.join(" ").contains("mcp__claude_ai_Gmail") || env.contains_key("ENABLE_CLAUDEAI_MCP_SERVERS"));
    }

    #[test]
    fn a_ticket_runs_flags_and_environment() {
        let a = launch_options(&setup()).0;
        assert_eq!(&a[12..14], ["--resume", "s1"]);
        assert!(a[11].starts_with("Edit,Write,NotebookEdit,Workflow"));
        let i = a.iter().position(|x| x == "--mcp-config").unwrap();
        assert_eq!(a[i + 1], r#"{"mcpServers":{"b":{"command":"b"},"ckanban":{"command":"/bin/ck","args":["mcp"]}}}"#);
        assert!(a.contains(&"--chrome".to_string()));
        let env = launch_options(&setup()).1;
        assert_eq!(env.get("CKANBAN_TICKET").map(String::as_str), Some("b/t_1"));
        assert_eq!(env.get("CKANBAN_OUTPUT_DIR").map(String::as_str), Some("/o"));
        assert_eq!(env.get("KEY").map(String::as_str), Some("v"));
        assert!(!env.contains_key(runner::ARTIFACT_ENV));
    }

    /// A resumed chat keeps the model it started on unless one is named, also after a new Claude came out.
    #[test]
    fn a_resumed_chat_names_the_model_a_new_one_would_get() {
        let dir = tempfile::tempdir().unwrap();
        let (config, folder) = (dir.path().join("config"), dir.path().join("board"));
        std::fs::create_dir_all(folder.join(".claude")).unwrap();
        std::fs::create_dir_all(&config).unwrap();
        let model = |conversation: Conversation, picked: Option<&str>| {
            let mut s = RunSetup { conversation: Some(conversation), cwd: folder.clone(), model: picked.map(str::to_string), ..setup() };
            s.env.insert("CLAUDE_CONFIG_DIR".into(), config.to_string_lossy().into_owned());
            let a = launch_options(&s).0;
            a.iter().position(|x| x == "--model").map(|i| a[i + 1].clone())
        };
        let resumed = |picked| model(Conversation::Resume("s1".into()), picked);
        // Nothing picked anywhere: Claude Code's default today.
        assert_eq!(resumed(None).as_deref(), Some("default"));
        assert_eq!(resumed(Some("")).as_deref(), Some("default"));
        // The user's own model, which `default` would pass over.
        std::fs::write(config.join("settings.json"), r#"{"model":"claude-sonnet-5-6"}"#).unwrap();
        assert_eq!(resumed(None).as_deref(), Some("claude-sonnet-5-6"));
        // The project's files count first.
        std::fs::write(folder.join(".claude/settings.json"), r#"{"model":"haiku"}"#).unwrap();
        assert_eq!(resumed(None).as_deref(), Some("haiku"));
        // Picked on the ticket, teammate or board: that one. A new chat names none.
        assert_eq!(resumed(Some("opus")).as_deref(), Some("opus"));
        assert_eq!(model(Conversation::New("s1".into()), None), None);
    }

    #[test]
    fn a_guest_never_saves_pushes_or_publishes() {
        let s = RunSetup { no_edit: false, guest: true, ..setup() };
        let a = launch_options(&s).0;
        let i = a.iter().position(|x| x == "--disallowedTools").unwrap();
        let denied: Vec<&str> = a[i + 1].split(',').collect();
        for r in ["Bash(git commit:*)", "Bash(git push:*)", "Bash(git -c:*)", "Bash(gh pr create:*)", "Bash(git branch:*)", "Bash(git stash:*)"] {
            assert!(denied.contains(&r), "{r} in {denied:?}");
        }
        assert!(!denied.contains(&"Edit") && !denied.contains(&"Write") && !denied.contains(&"Bash"), "{denied:?}");
        // Not a guest: none of it.
        let a = launch_options(&RunSetup { no_edit: false, ..setup() }).0;
        assert!(!a.iter().any(|x| x.contains("git commit")));
    }

    /// Leo, 2026-12-16: a chat guest runs as the ticket's own AI would on Claude: no sandbox, the same permission mode,
    /// tool servers (the user's own too) and settings; only the commands that save, push or publish are refused.
    #[test]
    fn a_guest_runs_like_a_normal_run_of_its_ticket() {
        for normal in [RunSetup { no_edit: false, ..setup() }, RunSetup { no_edit: false, planning: true, ..setup() }, setup()] {
            let n = launch_options(&normal).0;
            let g = launch_options(&RunSetup { guest: true, ..normal.clone() }).0;
            let after = |a: &[String], f: &str| a.iter().position(|x| x == f).map(|i| a[i + 1].clone());
            for f in ["--permission-mode", "--settings", "--allowedTools", "--mcp-config", "--model"] {
                assert_eq!(after(&g, f), after(&n, f), "{f}");
            }
            assert_eq!(g.contains(&"--strict-mcp-config".to_string()), n.contains(&"--strict-mcp-config".to_string()));
            let denied = after(&g, "--disallowedTools").unwrap();
            for r in after(&n, "--disallowedTools").unwrap().split(',') {
                assert!(denied.split(',').any(|d| d == r), "{r}");
            }
        }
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
        assert_eq!(p.turn_texts(&[msg.clone(), cap.clone()]), vec!["done".to_string()]);
        assert_eq!(p.final_text(&[msg]), "hi");
    }
}

//! The shared ACP provider with Gemini's dialect against the fake `agy acp` (`test/fixtures/fake-agy.ts`, run by Bun):
//! a whole run with the board's tools and the model picked, a message sent mid-run (the next prompt), Stop during a
//! long command, a main ticket's asks answered by its rights, signed out, a lost session and setup. Never the real agy.
//! The same fake speaks Grok's dialect when started as `grok` (`GrokDialect`): sign-in, Grok's tool shapes and the
//! same run, Stop, rights and setup checks. Never the real grok.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ckanban_board_ais::provider::acp::AcpProvider;
use ckanban_board_ais::provider::gemini::GeminiDialect;
use ckanban_board_ais::provider::grok::GrokDialect;
use ckanban_board_ais::provider::{BoardTools, Conversation, Identity, Provider, RunSetup, RunWatch};
use parking_lot::Mutex;
use serde_json::Value;

fn bun() -> Option<PathBuf> {
    let path = std::env::var("PATH").unwrap_or_default();
    let home_bun = std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".bun/bin"));
    path.split(':').map(PathBuf::from).chain([PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]).chain(home_bun).map(|d| d.join("bun")).find(|b| b.is_file())
}

struct Fake {
    dir: tempfile::TempDir,
    provider: AcpProvider,
}

impl Fake {
    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("log.jsonl")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }
    fn sent(&self, method: &str) -> Vec<Value> {
        self.log().into_iter().filter(|l| l["method"] == method).collect()
    }
    fn setup(&self, prompt: &str) -> RunSetup {
        let mut env = std::collections::BTreeMap::new();
        env.insert("FAKE_AGY_LOG".to_string(), self.dir.path().join("log.jsonl").to_string_lossy().into_owned());
        env.insert("FAKE_AGY_STATE".to_string(), self.dir.path().join("state.json").to_string_lossy().into_owned());
        RunSetup {
            cwd: self.dir.path().to_path_buf(),
            conversation: Some(Conversation::New("board-id".into())),
            prompt: Some(prompt.into()),
            instructions: Some("Board rules".into()),
            model: Some("gemini-fake".into()),
            effort: Some("low".into()),
            tools: Some(BoardTools { servers: Default::default(), ckanban: vec!["/bin/ck".into(), "mcp".into()] }),
            identity: Identity { ticket: Some("b/t_1".into()), output_dir: Some("/o".into()), ..Default::default() },
            env,
            ..Default::default()
        }
    }
}

fn fake() -> Option<Fake> {
    fake_as("agy")
}

/// The fake started as Grok: the same script, Grok's dialect.
fn fake_grok() -> Option<Fake> {
    fake_as("grok")
}

fn fake_as(name: &str) -> Option<Fake> {
    let Some(bun) = bun() else {
        eprintln!("skipped: bun not found");
        return None;
    };
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test/fixtures/fake-agy.ts").canonicalize().expect("fake agy");
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join(name);
    let state = dir.path().join("state.json");
    std::fs::write(&bin, format!("#!/bin/sh\nexport FAKE_AGY_STATE=\"${{FAKE_AGY_STATE:-{}}}\"\nexec \"{}\" \"{}\" \"$@\"\n", state.display(), bun.display(), script.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let bin = bin.to_string_lossy().into_owned();
    let provider = if name == "grok" { AcpProvider::new(GrokDialect::new(bin)) } else { AcpProvider::new(GeminiDialect::new(bin)) };
    Some(Fake { dir, provider })
}

type Seen = Arc<Mutex<Vec<Value>>>;

fn watch() -> (RunWatch, Seen) {
    let seen: Seen = Default::default();
    let s = seen.clone();
    (RunWatch { on_event: Box::new(move |e: &Value| s.lock().push(e.clone())), on_waiting: None, on_tasks: None, stall_ms: 0, on_stall: None }, seen)
}

async fn until(what: &str, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn tool_names(events: &[Value]) -> Vec<String> {
    events.iter().flat_map(|e| if e["type"] == "assistant" { e["message"]["content"].as_array().cloned().unwrap_or_default() } else { Vec::new() }).filter(|b| b["type"] == "tool_use").map(|b| b["name"].as_str().unwrap_or("").to_string()).collect()
}

#[tokio::test]
async fn a_whole_run_with_tools_model_and_a_message_mid_run() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let h = f.provider.start(f.setup("Start CALL-TOOL SHELL SLEEP RESULT-DONE"), w);
    until("the first prompt", || !f.sent("session/prompt").is_empty()).await;
    // Sent while the prompt runs: the next prompt once this one ends.
    assert!(h.send("And then RESULT-DONE", false));
    // The prompt sleeps until cancelled, so the message keeps waiting; Stop cancels the prompt and drops it.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(f.sent("session/prompt").len(), 1, "the message waits for the prompt to end");
    h.stop();
    let out = tokio::time::timeout(Duration::from_secs(20), h.wait()).await.expect("stopped in time");
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(f.sent("session/cancel").len(), 1);
    assert_eq!(f.sent("session/prompt").len(), 1, "a stop drops the waiting message");

    // The new session: the board's tools with the run's identity, the model with its effort, full access.
    let new = &f.sent("session/new")[0];
    assert!(new["argv"].as_array().unwrap().iter().any(|a| a == "--dangerously-skip-permissions"));
    let own = new["params"]["mcpServers"].as_array().unwrap().iter().find(|s| s["name"] == "ckanban").unwrap().clone();
    assert_eq!(own["command"], "/bin/ck");
    assert!(own["env"].as_array().unwrap().iter().any(|e| e["name"] == "CKANBAN_TICKET" && e["value"] == "b/t_1"));
    assert_eq!(f.sent("session/set_model")[0]["params"]["modelId"], "gemini-fake-low");
    let prompt = f.sent("session/prompt")[0]["params"]["prompt"][0]["text"].as_str().unwrap().to_string();
    assert!(prompt.starts_with("Start CALL-TOOL") && prompt.contains("Board rules"));
    let events = &out.events;
    let init = events.iter().find(|e| e["subtype"] == "init").unwrap();
    assert_eq!(init["provider"], "gemini");
    assert_eq!(init["model"], "gemini-fake-low");
    assert_eq!(tool_names(events), vec!["mcp__ckanban__update_status", "Bash", "Bash"]);
    assert_eq!(f.provider.conversation_id(events), init["session_id"].as_str().map(str::to_string));
    assert!(f.provider.conversation_started(events));
}

#[tokio::test]
async fn messages_wait_for_the_prompt_then_run_and_the_session_resumes() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let mut s = f.setup("First");
    s.keep_open_ms = 1500;
    let h = f.provider.start(s, w);
    until("the first prompt", || !f.sent("session/prompt").is_empty()).await;
    assert!(h.send("Second RESULT-DONE", false));
    let out = tokio::time::timeout(Duration::from_secs(20), h.wait()).await.expect("ended");
    assert_eq!(out.code, 0, "{}", out.stderr);
    let prompts = f.sent("session/prompt");
    assert_eq!(prompts.len(), 2);
    // Instructions only with the run's first message.
    assert!(!prompts[1]["params"]["prompt"][0]["text"].as_str().unwrap().contains("Board rules"));
    let texts = f.provider.turn_texts(&out.events);
    assert_eq!(texts.len(), 2);
    assert!(f.provider.final_text(&out.events).contains("CKANBAN_RESULT"));
    // Messages read: the board's echo of each.
    assert_eq!(out.events.iter().filter(|e| e["isReplay"] == true).count(), 2);

    // The next run resumes the session and sets the model again.
    let id = f.provider.conversation_id(&out.events).unwrap();
    let (w, _) = watch();
    let mut s = f.setup("Again");
    s.conversation = Some(Conversation::Resume(id.clone()));
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(f.sent("session/resume")[0]["params"]["sessionId"], id.as_str());
    assert_eq!(f.sent("session/set_model").len(), 2);
}

#[tokio::test]
async fn a_main_ticket_runs_without_skipping_asks_and_answers_them_by_its_rights() {
    let Some(f) = fake() else { return };
    let (w, _) = watch();
    let mut s = f.setup("Plan SHELL EDIT");
    s.no_edit = true;
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(!f.sent("session/new")[0]["argv"].as_array().unwrap().iter().any(|a| a == "--dangerously-skip-permissions"));
    let answers: Vec<(String, String)> = f.log().into_iter().filter(|l| l["answer"] == "session/request_permission").map(|l| (l["tool"].as_str().unwrap().to_string(), l["result"]["outcome"]["optionId"].as_str().unwrap_or("").to_string())).collect();
    assert_eq!(answers, vec![("run_command".to_string(), "allow".to_string()), ("write_file".to_string(), "deny".to_string())]);
}

#[tokio::test]
async fn signed_out_a_lost_session_a_limit_and_setup() {
    let Some(f) = fake() else { return };
    std::fs::write(f.dir.path().join("state.json"), r#"{"signedOut":true}"#).unwrap();
    let (w, _) = watch();
    let out = f.provider.start(f.setup("Hi"), w).wait().await;
    assert_eq!(out.code, 1);
    assert!(f.provider.setup_hint(&out.stderr).unwrap().contains("isn't signed in"), "{}", out.stderr);
    let setup = f.provider.setup().await;
    assert!(setup.found);
    assert_eq!(setup.signed_in, Some(false));
    std::fs::remove_file(f.dir.path().join("state.json")).unwrap();
    let setup = f.provider.setup().await;
    assert_eq!(setup.signed_in, Some(true));
    assert_eq!(setup.model_choices.iter().map(|m| (m.id.as_str(), m.efforts.len())).collect::<Vec<_>>(), vec![("gemini-fake", 4), ("gemini-mini", 1)]);

    let (w, _) = watch();
    let mut s = f.setup("Hi");
    s.conversation = Some(Conversation::Resume("00000000-0000-4000-8000-000000000000".into()));
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 1);
    assert!(f.provider.conversation_missing(&out.stderr, &out.events), "{}", out.stderr);
    assert_eq!(f.sent("session/load").len(), 1);

    let (w, _) = watch();
    let out = f.provider.start(f.setup("LIMIT"), w).wait().await;
    let hit = f.provider.limit(&out.events, &out.stderr).expect("a limit");
    assert!(hit.message.contains("quota limit"));
    let wait = hit.resets_at_ms.unwrap() - ckanban_core::time::now_ms();
    assert!((wait - 7_200_000.0).abs() < 60_000.0);
}

fn grok_setup(f: &Fake, prompt: &str) -> RunSetup {
    RunSetup { model: Some("grok-fake".into()), effort: Some("low".into()), ..f.setup(prompt) }
}

#[tokio::test]
async fn grok_signs_in_runs_tools_takes_a_message_and_stops() {
    let Some(f) = fake_grok() else { return };
    let (w, _seen) = watch();
    let mut s = grok_setup(&f, "Start CALL-TOOL SHELL");
    s.keep_open_ms = 1500;
    let h = f.provider.start(s, w);
    until("the first prompt", || !f.sent("session/prompt").is_empty()).await;
    assert!(h.send("Then SLEEP", false));
    until("the message's prompt", || f.sent("session/prompt").len() == 2).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    h.stop();
    let out = tokio::time::timeout(Duration::from_secs(20), h.wait()).await.expect("stopped in time");
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(f.sent("session/cancel").len(), 1);
    // initialize, then the cached sign-in, then the session.
    let order: Vec<String> = f.log().iter().filter_map(|l| l["method"].as_str().map(str::to_string)).take(3).collect();
    assert_eq!(order, vec!["initialize", "authenticate", "session/new"]);
    assert_eq!(f.sent("authenticate")[0]["params"]["methodId"], "cached_token");
    let new = &f.sent("session/new")[0];
    assert_eq!(new["argv"], serde_json::json!(["--no-auto-update", "agent", "--always-approve", "stdio"]));
    assert!(new["params"]["mcpServers"].as_array().unwrap().iter().any(|s| s["name"] == "board-ckanban"));
    let prompt = f.sent("session/prompt")[0]["params"]["prompt"][0]["text"].as_str().unwrap().to_string();
    assert!(prompt.contains("`board-ckanban__set_note`"), "{prompt}");
    assert_eq!(f.sent("session/set_model")[0]["params"]["modelId"], "grok-fake-low");
    let events = &out.events;
    let init = events.iter().find(|e| e["subtype"] == "init").unwrap();
    assert_eq!(init["provider"], "grok");
    assert_eq!(init["model"], "grok-fake-low");
    assert_eq!(tool_names(events), vec!["mcp__ckanban__update_status", "Bash", "Bash"]);
    let results: Vec<&Value> = events.iter().filter(|e| e["type"] == "result").collect();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0]["usage"]["input_tokens"], 100);
    assert_eq!(results[1]["stop_reason"], "cancelled");
    assert_eq!(results[1]["is_error"], false);
    assert_eq!(f.provider.conversation_id(events), init["session_id"].as_str().map(str::to_string));

    // The next run resumes the session.
    let id = f.provider.conversation_id(events).unwrap();
    let (w, _) = watch();
    let mut s = grok_setup(&f, "Again");
    s.conversation = Some(Conversation::Resume(id.clone()));
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(f.sent("session/resume")[0]["params"]["sessionId"], id.as_str());
}

#[tokio::test]
async fn a_grok_main_ticket_answers_edit_asks_by_its_rights() {
    let Some(f) = fake_grok() else { return };
    let (w, _) = watch();
    let mut s = grok_setup(&f, "Plan SHELL EDIT");
    s.no_edit = true;
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(f.sent("session/new")[0]["argv"], serde_json::json!(["--no-auto-update", "agent", "stdio"]));
    let answers: Vec<(String, String)> = f.log().into_iter().filter(|l| l["answer"] == "session/request_permission").map(|l| (l["tool"].as_str().unwrap().to_string(), l["result"]["outcome"]["optionId"].as_str().unwrap_or("").to_string())).collect();
    // Grok asks only before the edit: outside the outputs folder, refused (never "allow edits for this session").
    assert_eq!(answers, vec![("write".to_string(), "deny".to_string())]);
}

#[tokio::test]
async fn grok_signed_out_a_lost_session_a_limit_and_setup() {
    let Some(f) = fake_grok() else { return };
    std::fs::write(f.dir.path().join("state.json"), r#"{"signedOut":true}"#).unwrap();
    let (w, _) = watch();
    let out = f.provider.start(grok_setup(&f, "Hi"), w).wait().await;
    assert_eq!(out.code, 1);
    assert!(f.provider.setup_hint(&out.stderr).unwrap().contains("grok login"), "{}", out.stderr);
    assert!(f.sent("session/new").is_empty());
    let setup = f.provider.setup().await;
    assert!(setup.found);
    assert_eq!(setup.signed_in, Some(false));
    std::fs::remove_file(f.dir.path().join("state.json")).unwrap();
    let setup = f.provider.setup().await;
    assert_eq!(setup.signed_in, Some(true));
    // Grok's own models only, each with Grok's four efforts.
    assert_eq!(setup.model_choices.iter().map(|m| (m.id.as_str(), m.efforts.len(), m.default)).collect::<Vec<_>>(), vec![("grok-fake", 4, true), ("grok-mini", 4, false)]);

    let (w, _) = watch();
    let mut s = grok_setup(&f, "Hi");
    s.conversation = Some(Conversation::Resume("00000000-0000-4000-8000-000000000000".into()));
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 1);
    assert!(f.provider.conversation_missing(&out.stderr, &out.events), "{}", out.stderr);

    let (w, _) = watch();
    let out = f.provider.start(grok_setup(&f, "LIMIT"), w).wait().await;
    let hit = f.provider.limit(&out.events, &out.stderr).expect("a limit");
    assert!(hit.message.contains("monthly limit"));
    let wait = hit.resets_at_ms.unwrap() - ckanban_core::time::now_ms();
    assert!((wait - 7_200_000.0).abs() < 60_000.0);
}

/// Branch: Gemini copies a whole conversation with `session/fork`, Grok with its own `_x.ai/session/fork` (after its
/// sign-in); neither can stop before a turn.
#[tokio::test]
async fn gemini_and_grok_copy_whole_conversations() {
    use ckanban_board_ais::provider::CopyChat;
    for (f, shows) in [(fake(), CopyChat::Never), (fake_grok(), CopyChat::AfterUse)] {
        let Some(f) = f else { return };
        let from = "11111111-2222-4333-8444-555555555555";
        let copy = f.provider.copy_conversation(from, f.dir.path(), Path::new("/dest"), None).await.unwrap();
        assert!(copy.len() == 36 && copy != from, "{copy}");
        assert_eq!(f.provider.copy_chat(), shows);
        let caps = f.provider.capabilities();
        assert!(caps.branch && !caps.rewind);
        let e = f.provider.copy_conversation(from, f.dir.path(), Path::new("/dest"), Some("t1")).await.unwrap_err();
        assert!(e.contains("whole conversation"), "{e}");
    }
    // Grok signed out: its words, no copy.
    let Some(f) = fake_grok() else { return };
    std::fs::write(f.dir.path().join("state.json"), r#"{"signedOut":true}"#).unwrap();
    let e = f.provider.copy_conversation("11111111-2222-4333-8444-555555555555", f.dir.path(), Path::new("/d"), None).await.unwrap_err();
    assert!(e.contains("isn't signed in"), "{e}");
}

/// The live lines a run wrote (`system` `live_line`), in order.
fn live_lines(events: &[Value]) -> Vec<String> {
    events.iter().filter(|e| e["type"] == "system" && e["subtype"] == "live_line").map(|e| e["text"].as_str().unwrap_or("").to_string()).collect()
}

#[tokio::test]
async fn grok_says_its_tools_are_starting_then_thinking_and_caps_the_wait() {
    let Some(f) = fake_grok() else { return };
    let (w, _) = watch();
    let out = f.provider.start(grok_setup(&f, "Hi TOOLS-WAIT THINK"), w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    // Each progress once (the repeat is left out), then thinking once the tools are up, and again at the thought.
    assert_eq!(
        live_lines(&out.events),
        vec!["Waiting for Grok's tools to start (0 of 2 ready)", "Waiting for Grok's tools to start (1 of 2 ready)", "Grok is thinking…", "Grok is thinking…"]
    );
    // The lines come after the prompt went out and before the thought itself.
    let at = |pred: &dyn Fn(&Value) -> bool| out.events.iter().position(|e| pred(e)).unwrap();
    assert!(at(&|e| e["isReplay"] == true) < at(&|e| e["subtype"] == "live_line"));
    assert!(at(&|e| e["subtype"] == "live_line") < at(&|e| e["message"]["content"][0]["type"] == "thinking"));
    assert_eq!(ckanban_board_ais::runs::activity::summarize_event(&out.events[at(&|e| e["subtype"] == "live_line")], false).as_deref(), Some("Waiting for Grok's tools to start (0 of 2 ready)"));
    // Grok waits at most 20 s for its tool servers.
    assert_eq!(f.sent("session/new")[0]["mcpWait"], "20");
}

#[tokio::test]
async fn a_thought_says_thinking_at_its_first_chunk_and_gemini_has_no_tools_line() {
    let Some(f) = fake() else { return };
    let (w, _) = watch();
    let out = f.provider.start(f.setup("Hi TOOLS-WAIT THINK"), w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(live_lines(&out.events), vec!["Gemini is thinking…"]);
    assert!(f.sent("session/new")[0]["mcpWait"].is_null());
}

#[tokio::test]
async fn a_side_call_is_one_short_read_only_run() {
    use ckanban_board_ais::runs::side_call::{SideCallInput, SideCallResult};
    for f in [fake(), fake_grok()].into_iter().flatten() {
        let input = SideCallInput { prompt: "Name this ticket".into(), system: "Answer with a short name".into(), cwd: Some(f.dir.path().to_path_buf()), ..Default::default() };
        let r = tokio::time::timeout(Duration::from_secs(20), f.provider.side_call(input)).await.expect("answered in time");
        let SideCallResult::Ok { text, cost_usd, .. } = r else { panic!("{r:?}") };
        assert!(text.starts_with("Done: Name this ticket"), "{text}");
        assert_eq!(cost_usd, 0.0);
    }
}

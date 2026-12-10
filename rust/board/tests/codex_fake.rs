//! The Codex provider against the fake `codex app-server` (`test/fixtures/fake-codex.ts`, run by Bun): a whole run,
//! steering, a second turn, Stop with a leftover shell command, a read-only run's answers, signed out, a missing
//! thread, a failed turn and setup. Never the real `codex`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ckanban_board::provider::codex::{CodexProvider, runner::NOT_SIGNED_IN};
use ckanban_board::provider::{BoardTools, Conversation, Identity, Provider, RunSetup, RunWatch};
use parking_lot::Mutex;
use serde_json::{Value, json};

fn bun() -> Option<PathBuf> {
    let path = std::env::var("PATH").unwrap_or_default();
    let home_bun = std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".bun/bin"));
    path.split(':').map(PathBuf::from).chain([PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]).chain(home_bun).map(|d| d.join("bun")).find(|b| b.is_file())
}

struct Fake {
    dir: tempfile::TempDir,
    provider: CodexProvider,
}

impl Fake {
    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("log.jsonl")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }
    fn sent(&self, method: &str) -> Vec<Value> {
        self.log().into_iter().filter(|l| l["method"] == method).map(|l| l["params"].clone()).collect()
    }
    fn setup(&self, prompt: &str) -> RunSetup {
        let mut env = std::collections::BTreeMap::new();
        env.insert("FAKE_CODEX_LOG".to_string(), self.dir.path().join("log.jsonl").to_string_lossy().into_owned());
        env.insert("FAKE_CODEX_STATE".to_string(), self.dir.path().join("state.json").to_string_lossy().into_owned());
        RunSetup {
            cwd: self.dir.path().to_path_buf(),
            conversation: Some(Conversation::New("board-id".into())),
            prompt: Some(prompt.into()),
            model: Some("gpt-fake-1".into()),
            effort: Some("low".into()),
            tools: Some(BoardTools { servers: Default::default(), ckanban: vec!["/bin/ck".into(), "mcp".into()] }),
            identity: Identity { ticket: Some("b/t_1".into()), output_dir: Some("/o".into()), ..Default::default() },
            env,
            ..Default::default()
        }
    }
}

/// A fake Codex in a temp folder; None (skip) without Bun.
fn fake() -> Option<Fake> {
    let Some(bun) = bun() else {
        eprintln!("skipped: bun not found");
        return None;
    };
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/fixtures/fake-codex.ts").canonicalize().expect("fake codex");
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("codex");
    // Its state file is the folder's own unless the run names one (a poll names none).
    let state = dir.path().join("state.json");
    std::fs::write(&bin, format!("#!/bin/sh\nexport FAKE_CODEX_STATE=\"${{FAKE_CODEX_STATE:-{}}}\"\nexec \"{}\" \"{}\" \"$@\"\n", state.display(), bun.display(), script.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let provider = CodexProvider::new(bin.to_string_lossy().into_owned());
    Some(Fake { dir, provider })
}

type Seen = Arc<Mutex<Vec<Value>>>;

fn watch() -> (RunWatch, Seen) {
    let seen: Seen = Default::default();
    let s = seen.clone();
    (RunWatch { on_event: Box::new(move |e: &Value| s.lock().push(e.clone())), on_waiting: None, stall_ms: 0, on_stall: None }, seen)
}

async fn until(what: &str, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

fn ty(e: &Value) -> &str {
    e["type"].as_str().unwrap_or("")
}

#[tokio::test]
async fn a_run_shows_steps_calls_board_tools_and_ends() {
    let Some(f) = fake() else { return };
    let (w, seen) = watch();
    let h = f.provider.start(f.setup("Do it CALL-TOOL SHELL RESULT-DONE"), w);
    let out = h.wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    let thread = f.provider.conversation_id(&out.events).expect("thread id");
    assert_ne!(thread, "board-id");
    let tools: Vec<&str> = out.events.iter().filter(|e| ty(e) == "assistant").flat_map(|e| e["message"]["content"].as_array().unwrap()).filter(|b| b["type"] == "tool_use").map(|b| b["name"].as_str().unwrap()).collect();
    assert_eq!(tools, ["mcp__ckanban__update_status", "Bash"]);
    assert!(f.provider.final_text(&out.events).ends_with(r#"CKANBAN_RESULT: {"status":"done","prUrl":null,"summary":"fake codex done"}"#));
    // The draft streamed (stream events reach the callback, not the kept events).
    assert!(seen.lock().iter().any(|e| ty(e) == "stream_event" && e["event"]["delta"]["text"] == "Working "));
    assert!(!out.events.iter().any(|e| ty(e) == "stream_event"));
    // The prompt was read (echoed back as a replay the board marks as delivered).
    assert!(out.events.iter().any(|e| ty(e) == "user" && e["isReplay"] == true));
    let start = &f.sent("thread/start")[0];
    assert_eq!(start["sandbox"], "danger-full-access");
    assert_eq!(start["approvalPolicy"], "never");
    assert_eq!(start["config"]["mcp_servers"]["ckanban"]["env"]["CKANBAN_TICKET"], "b/t_1");
    assert_eq!(f.sent("turn/start")[0]["effort"], "low");
    assert_eq!(f.sent("turn/start")[0]["sandboxPolicy"], json!({ "type": "dangerFullAccess" }));
    assert_eq!(start["config"]["mcp_servers"]["ckanban"]["default_tools_approval_mode"], "approve");
    assert!(f.provider.message_spend(out.events.iter().find(|e| e["subtype"] == "rate_limits").unwrap()).is_some());
}

#[tokio::test]
async fn a_message_mid_turn_steers_it_and_one_after_starts_another() {
    let Some(f) = fake() else { return };
    let (w, seen) = watch();
    let mut s = f.setup("Slowly SLOW");
    s.keep_open_ms = 10_000;
    let h = f.provider.start(s, w);
    until("the turn to start", || seen.lock().iter().any(|e| ty(e) == "assistant")).await;
    assert!(h.send("also this", false));
    until("the first turn to end", || seen.lock().iter().any(|e| ty(e) == "result")).await;
    let first = seen.lock().iter().find(|e| ty(e) == "result").cloned().unwrap();
    assert_eq!(first["result"], "Done: Slowly SLOW + also this");
    // Input stays open (keep_open_ms): another message is a new turn.
    assert!(h.send("second", false));
    until("the second turn to end", || seen.lock().iter().filter(|e| ty(e) == "result").count() == 2).await;
    h.end_when_idle();
    let out = h.wait().await;
    assert_eq!(out.code, 0);
    assert_eq!(f.provider.turn_texts(&out.events), ["Done: Slowly SLOW + also this", "Done: second"]);
    assert_eq!(f.sent("turn/steer").len(), 1);
    assert_eq!(f.sent("turn/start").len(), 2);
    assert!(!h.send("late", false));
}

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

#[tokio::test]
async fn stop_interrupts_and_leaves_no_process_behind() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let h = f.provider.start(f.setup("Wait SLEEP"), w);
    let mut sleeper = 0;
    until("the shell command to start", || {
        sleeper = f.log().iter().find_map(|l| l["sleepPid"].as_i64()).unwrap_or(0) as i32;
        sleeper != 0
    })
    .await;
    let codex = h.pid().unwrap() as i32;
    assert!(alive(sleeper));
    let t = Instant::now();
    h.stop();
    let out = h.wait().await;
    assert!(t.elapsed() < Duration::from_secs(8), "stop took {:?}", t.elapsed());
    assert_eq!(f.sent("turn/interrupt").len(), 1);
    assert!(out.events.iter().any(|e| ty(e) == "result" && e["codex_status"] == "interrupted"));
    until("the leftover command to be gone", || !alive(sleeper)).await;
    assert!(!alive(codex));
}

#[tokio::test]
async fn a_read_only_run_declines_writes_and_answers_every_ask() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let mut s = f.setup("Look ASK");
    s.planning = true;
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    let start = &f.sent("thread/start")[0];
    assert_eq!(start["sandbox"], "read-only");
    assert_eq!(start["config"]["mcp_servers"]["ckanban"]["disabled_tools"], json!(["start_huddle"]));
    assert_eq!(f.sent("turn/start")[0]["sandboxPolicy"], json!({ "type": "readOnly", "networkAccess": true }));
    let answers: Vec<Value> = f.log().into_iter().filter(|l| l.get("answer").is_some()).collect();
    assert_eq!(answers[0]["result"], json!({ "decision": "decline" }));
    assert_eq!(answers[1]["result"], json!({ "action": "accept" }));
    assert!(answers[2]["result"]["error"]["message"].as_str().unwrap().contains("can't answer"));
}

#[tokio::test]
async fn signed_out_missing_thread_and_failed_turns_say_why() {
    let Some(f) = fake() else { return };
    std::fs::write(f.dir.path().join("state.json"), r#"{"signedOut":true}"#).unwrap();
    let out = f.provider.start(f.setup("hi"), watch().0).wait().await;
    assert_eq!(out.code, 1);
    assert!(out.stderr.contains(NOT_SIGNED_IN));
    assert!(f.provider.setup_hint(&out.stderr).unwrap().contains("codex login"));
    assert!(f.sent("thread/start").is_empty());
    std::fs::remove_file(f.dir.path().join("state.json")).unwrap();

    let mut s = f.setup("hi");
    s.conversation = Some(Conversation::Resume("00000000-0000-7000-8000-000000000000".into()));
    let out = f.provider.start(s, watch().0).wait().await;
    assert_eq!(out.code, 1);
    assert!(f.provider.conversation_missing(&out.stderr, &out.events), "{}", out.stderr);

    let out = f.provider.start(f.setup("LIMIT"), watch().0).wait().await;
    assert_eq!(out.code, 1);
    let hit = f.provider.limit(&out.events, &out.stderr).expect("a limit");
    assert_eq!(hit.message, "You've hit your usage limit.");
    // The reset is the full window's, as the run's last plan report gave it (2 hours from now in the fake).
    let in_two_hours = ckanban_core::time::now_ms() + 7_200_000.0;
    assert!(hit.resets_at_ms.is_some_and(|r| (r - in_two_hours).abs() < 60_000.0), "{:?}", hit.resets_at_ms);

    let out = f.provider.start(f.setup("FAIL-MODEL"), watch().0).wait().await;
    assert_eq!(out.code, 1);
    assert!(out.stderr.contains("model is not supported"));
    assert!(f.provider.limit(&out.events, &out.stderr).is_none() && f.provider.transient_error(&out.events, &out.stderr).is_none());
}

#[tokio::test]
async fn setup_finds_codex_its_plan_and_models() {
    let Some(f) = fake() else { return };
    let s = f.provider.setup().await;
    assert!(s.found);
    assert_eq!(s.signed_in, Some(true));
    assert_eq!(s.plan.as_deref(), Some("plus"));
    assert_eq!(s.default_model.as_deref(), Some("gpt-fake-1"));
    assert_eq!(s.models, ["gpt-fake-1", "gpt-fake-mini"]);
    assert_eq!(s.model_choices[0].efforts, ["low", "medium", "high"]);
    let missing = CodexProvider::new(f.dir.path().join("nope").to_string_lossy().into_owned()).setup().await;
    assert!(!missing.found);
}

#[tokio::test]
async fn a_message_sent_as_the_turn_ends_starts_another_turn() {
    let Some(f) = fake() else { return };
    let handle: Arc<std::sync::OnceLock<ckanban_board::provider::RunHandle>> = Default::default();
    let (h2, sent) = (handle.clone(), Arc::new(Mutex::new(false)));
    let s2 = sent.clone();
    let w = RunWatch {
        on_event: Box::new(move |e: &Value| {
            // Sent from the result's own callback: the run is about to end its input.
            if ty(e) == "result" && !*s2.lock() && let Some(h) = h2.get() {
                *s2.lock() = h.send("one more", false);
            }
        }),
        on_waiting: None,
        stall_ms: 0,
        on_stall: None,
    };
    let h = f.provider.start(f.setup("first"), w);
    let _ = handle.set(h.clone());
    let out = h.wait().await;
    assert!(*sent.lock());
    assert_eq!(f.provider.turn_texts(&out.events), ["Done: first", "Done: one more"]);
}

#[tokio::test]
async fn stop_before_the_turn_has_its_id_ends_quickly() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let h = f.provider.start(f.setup("SLOW-START"), w);
    until("the turn to be asked for", || !f.sent("turn/start").is_empty()).await;
    let t = Instant::now();
    h.stop();
    let out = h.wait().await;
    assert!(t.elapsed() < Duration::from_secs(12), "stop took {:?}", t.elapsed());
    assert_eq!(out.code, 0, "{}", out.stderr);
}

#[tokio::test]
async fn the_usage_meter_keeps_what_runs_and_polls_report_and_a_limit_resets_with_it() {
    use ckanban_board::provider::codex::usage::{Poll, poll};
    let Some(f) = fake() else { return };
    assert_eq!(f.provider.usage(), Value::Null);
    // A run's plan report fills the meter, with no poll.
    let out = f.provider.start(f.setup("hi"), watch().0).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    let u = f.provider.usage();
    assert_eq!(u["from"], "run");
    assert_eq!(u["windows"][0]["usedPercent"], 3.0);
    assert_eq!(u["windows"][0]["label"], "5 hour");

    // A poll: account/read, then account/rateLimits/read.
    let state = f.dir.path().join("state.json");
    let polled = |p: Poll| f.provider.meter.polled(p);
    std::fs::write(&state, r#"{"usedPercent":85}"#).unwrap();
    let p = poll(&f.provider.bin).await;
    assert!(matches!(&p, Poll::Plan { plan: Some(plan), .. } if plan == "plus"), "{p:?}");
    polled(p);
    let u = f.provider.usage();
    assert_eq!((u["from"].clone(), u["windows"][0]["usedPercent"].clone(), u["warn"].clone(), u["limitReached"].clone()), (json!("poll"), json!(85.0), json!(true), json!(false)));

    // A limit with no plan report in its run resets when the kept answer says.
    std::fs::write(&state, r#"{"usedPercent":100}"#).unwrap();
    polled(poll(&f.provider.bin).await);
    std::fs::remove_file(&state).unwrap();
    let out = f.provider.start(f.setup("LIMIT-QUIET"), watch().0).wait().await;
    let hit = f.provider.limit(&out.events, &out.stderr).expect("a limit");
    let in_two_hours = ckanban_core::time::now_ms() + 7_200_000.0;
    assert!(hit.resets_at_ms.is_some_and(|r| (r - in_two_hours).abs() < 60_000.0), "{:?}", hit.resets_at_ms);

    std::fs::write(&state, r#"{"apiKey":true}"#).unwrap();
    assert_eq!(poll(&f.provider.bin).await, Poll::ApiKey);
    std::fs::write(&state, r#"{"signedOut":true}"#).unwrap();
    assert_eq!(poll(&f.provider.bin).await, Poll::SignedOut);
    assert_eq!(poll("/nowhere/codex").await, Poll::NotFound);
}

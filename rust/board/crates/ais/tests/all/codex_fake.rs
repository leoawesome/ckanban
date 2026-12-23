//! The Codex provider against the fake `codex app-server` (`test/fixtures/fake-codex.ts`, run by Bun): a whole run,
//! steering, a second turn, Stop with a leftover shell command (and a background job whose shell is gone, next to
//! processes of other runs that must live), a Planning run's outputs-only rights and answers, signed out, a missing
//! thread, a failed turn and setup. Never the real `codex`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ckanban_board_ais::provider::codex::{CodexProvider, runner::{HELD_ELSEWHERE, HELD_LINE, NOT_SIGNED_IN, RUN_TAG_ENV}};
use ckanban_board_ais::provider::{BoardTools, Conversation, Identity, Provider, RunSetup, RunWatch};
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
        env.insert("FAKE_CODEX_ARGV".to_string(), self.dir.path().join("argv.jsonl").to_string_lossy().into_owned());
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
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test/fixtures/fake-codex.ts").canonicalize().expect("fake codex");
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("codex");
    // Its state file is the folder's own unless the run names one (a poll names none).
    let state = dir.path().join("state.json");
    // Its chat files go to the temp folder, never the Mac's real ~/.codex.
    let home = dir.path().join("codex-home");
    std::fs::write(&bin, format!("#!/bin/sh\nexport FAKE_CODEX_STATE=\"${{FAKE_CODEX_STATE:-{}}}\"\nexport CODEX_HOME=\"{}\"\nexec \"{}\" \"{}\" \"$@\"\n", state.display(), home.display(), bun.display(), script.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let provider = CodexProvider::new(bin.to_string_lossy().into_owned());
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
    // Codex's own browser and computer-use add-ons are switched off for the run, by the run's own config.
    let argv: Value = serde_json::from_str(std::fs::read_to_string(f.dir.path().join("argv.jsonl")).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!(
        argv["argv"],
        json!([
            "app-server",
            "-c",
            "plugins.browser@openai-bundled.enabled=false",
            "-c",
            "plugins.computer-use@openai-bundled.enabled=false",
            "-c",
            "plugins.unified-computer-use@openai-bundled.enabled=false"
        ])
    );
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
async fn a_run_has_every_right_and_every_ask_is_answered() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let mut s = f.setup("Look ASK");
    s.identity.output_dir = Some(f.dir.path().join("outputs/new").to_string_lossy().into_owned());
    s.guest = true;
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    let start = &f.sent("thread/start")[0];
    assert_eq!((&start["sandbox"], start["cwd"].as_str()), (&json!("danger-full-access"), f.dir.path().to_str()));
    assert!(start["config"]["mcp_servers"]["ckanban"].get("disabled_tools").is_none());
    assert_eq!(f.sent("turn/start")[0]["sandboxPolicy"]["type"], "dangerFullAccess");
    let answers: Vec<Value> = f.log().into_iter().filter(|l| l.get("answer").is_some()).collect();
    assert_eq!(answers[0]["result"], json!({ "decision": "accept" }));
    assert_eq!(answers[1]["result"], json!({ "action": "accept" }));
    assert!(answers[2]["result"]["error"]["message"].as_str().unwrap().contains("can't answer"));
}

#[tokio::test]
async fn a_read_only_answer_stays_read_only() {
    let Some(f) = fake() else { return };
    let (w, _seen) = watch();
    let mut s = f.setup("Look");
    s.no_commands = true;
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(f.sent("thread/start")[0]["sandbox"], "read-only");
    assert_eq!(f.sent("thread/start")[0]["cwd"], f.dir.path().to_string_lossy().as_ref());
    assert_eq!(f.sent("turn/start")[0]["sandboxPolicy"], json!({ "type": "readOnly", "networkAccess": true }));
}

/// A `bun` sleeping 300 s with `env` added to this test's environment (a process of another run, or of the user).
fn bystander(env: Option<(&str, &str)>) -> std::process::Child {
    let mut c = std::process::Command::new(bun().unwrap());
    c.args(["-e", "setTimeout(() => {}, 300000)"]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).env_remove(RUN_TAG_ENV);
    if let Some((k, v)) = env {
        c.env(k, v);
    }
    c.spawn().unwrap()
}

#[tokio::test]
async fn stop_kills_a_background_job_whose_shell_is_gone_and_nothing_else() {
    let Some(f) = fake() else { return };
    let mut other_run = bystander(Some((RUN_TAG_ENV, "1-0-other")));
    let mut users = bystander(None);
    let (w, _seen) = watch();
    let h = f.provider.start(f.setup("Serve JOB"), w);
    let mut job = 0;
    until("the background job to start", || {
        job = f.log().iter().find_map(|l| l["jobPid"].as_i64()).unwrap_or(0) as i32;
        job != 0
    })
    .await;
    assert!(alive(job));
    // Its shell is gone: launchd is its parent, so Codex's tree doesn't hold it.
    until("the job's shell to exit", || parent_of(job) == 1).await;
    let mut shared = 0;
    until("the shared program to start", || {
        shared = f.log().iter().find_map(|l| l["sharedPid"].as_i64()).unwrap_or(0) as i32;
        shared > 0 && alive(shared)
    })
    .await;
    h.stop();
    h.wait().await;
    until("the background job to be gone", || !alive(job)).await;
    assert!(alive(other_run.id() as i32) && alive(users.id() as i32), "a process of another run or of the user was killed");
    assert!(alive(shared), "a shared program (sccache) was killed");
    unsafe { libc::kill(shared, libc::SIGKILL) };
    let _ = other_run.kill();
    let _ = users.kill();
    let _ = (other_run.wait(), users.wait());
}

fn parent_of(pid: i32) -> i32 {
    let out = std::process::Command::new("ps").args(["-o", "ppid=", "-p", &pid.to_string()]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0)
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
async fn a_chat_a_terminal_still_holds_is_waited_for_then_given_up_in_plain_words() {
    let Some(f) = fake() else { return };
    // A thread of the fake's own, then held for 4 s more (as Codex's shared server does after `codex resume` quits).
    let out = f.provider.start(f.setup("hi"), watch().0).wait().await;
    let thread = f.provider.conversation_id(&out.events).expect("thread id");
    let state = f.dir.path().join("state.json");
    let held_for = |ms: u64| std::fs::write(&state, json!({ "heldUntil": ckanban_core::time::now_ms() + ms as f64 }).to_string()).unwrap();
    held_for(4000);
    let mut s = f.setup("after the terminal");
    s.conversation = Some(Conversation::Resume(thread.clone()));
    let (w, seen) = watch();
    let t0 = Instant::now();
    let out = f.provider.start(s, w).wait().await;
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(t0.elapsed() >= Duration::from_secs(3), "{:?}", t0.elapsed());
    assert!(f.provider.final_text(&out.events).contains("after the terminal"));
    assert!(seen.lock().iter().any(|e| e["subtype"] == "live_line" && e["text"] == HELD_LINE));
    assert!(f.sent("thread/resume").len() >= 2);

    // Still held when the wait is over: plain words, no Codex log or colour codes, and the board keeps the messages.
    held_for(60_000);
    let mut s = f.setup("again");
    s.conversation = Some(Conversation::Resume(thread));
    s.env.insert("CKANBAN_CODEX_HELD_WAIT_MS".into(), "1500".into());
    let out = f.provider.start(s, watch().0).wait().await;
    assert_eq!(out.code, 1);
    assert_eq!(out.stderr, HELD_ELSEWHERE);
    assert!(f.provider.held_elsewhere(&out.stderr));
    assert!(!f.provider.held_elsewhere("thread x already has an active writer"));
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
    let handle: Arc<std::sync::OnceLock<ckanban_board_ais::provider::RunHandle>> = Default::default();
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
        on_tasks: None,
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

/// Real Codex (on demand: `CKANBAN_REAL_CODEX=1 cargo test -p ckanban-board-ais --test all codex_fake::real_ -- --ignored
/// --nocapture`; on the signed-in account): a work run's `nohup bun ... &` job is gone after Stop. Codex 0.174 kills a
/// command's process group when the command ends, so when the AI runs the job as a command of its own the job ends
/// there and then (nothing for Stop to do); when it shares a shell with `sleep 120`, Stop's sweep ends it.
#[tokio::test]
#[ignore]
async fn real_stop_kills_a_nohup_job() {
    if std::env::var("CKANBAN_REAL_CODEX").is_err() {
        return;
    }
    let Some(bun) = bun() else { return };
    let dir = tempfile::tempdir().unwrap();
    let marker = format!("{}", 300_000 + std::process::id() % 1000);
    let job = format!("nohup {} -e 'setTimeout(() => {{}}, {marker})' >/dev/null 2>&1 &", bun.display());
    let s = RunSetup {
        cwd: dir.path().to_path_buf(),
        conversation: Some(Conversation::New("board-id".into())),
        prompt: Some(format!("Run these two shell commands one after the other, exactly as written: first `{job}`, then `sleep 120`. Then reply ok.")),
        model: std::env::var("CKANBAN_REAL_CODEX_MODEL").ok(),
        effort: Some("low".into()),
        ..Default::default()
    };
    let (w, _seen) = watch();
    let h = CodexProvider::new("codex").start(s, w);
    let find = || -> Vec<i32> {
        let out = std::process::Command::new("ps").args(["-axo", "pid=,command="]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).lines().filter(|l| l.contains(&format!("{{}}, {marker})")) && !l.contains("nohup")).filter_map(|l| l.split_whitespace().next()?.parse().ok()).collect()
    };
    let end = Instant::now() + Duration::from_secs(60);
    let mut jobs = Vec::new();
    while jobs.is_empty() && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(300)).await;
        jobs = find();
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    jobs.retain(|j| alive(*j));
    eprintln!("jobs alive before Stop: {jobs:?}");
    let t = Instant::now();
    h.stop();
    h.wait().await;
    until("the nohup job to be gone", || jobs.iter().all(|j| !alive(*j)) && find().is_empty()).await;
    eprintln!("stopped and swept in {:?}", t.elapsed());
}

#[tokio::test]
async fn the_usage_meter_keeps_what_runs_and_polls_report_and_a_limit_resets_with_it() {
    use ckanban_board_ais::provider::codex::usage::{Poll, poll};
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

/// Branch, Fork from here and Rewind: `thread/fork` names the thread, the copy's folder and the turn it stops before.
#[tokio::test]
async fn a_thread_is_copied_whole_or_up_to_a_turn() {
    let Some(f) = fake() else { return };
    // A wrapper that logs what the copy's short app-server is asked (a copy names no run's environment).
    let log = f.dir.path().join("copy.jsonl");
    let bin = f.dir.path().join("codex-copy");
    std::fs::write(&bin, format!("#!/bin/sh\nexport FAKE_CODEX_LOG=\"{}\"\nexec \"{}\" \"$@\"\n", log.display(), f.provider.bin)).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let p = CodexProvider::new(bin.to_string_lossy().into_owned());
    let from = "01a26336-3b40-7ca3-ac3e-85715100d388";
    let whole = p.copy_conversation(from, Path::new("/src"), Path::new("/dest"), None).await.unwrap();
    let cut = p.copy_conversation(from, Path::new("/src"), Path::new("/dest"), Some("turn-2")).await.unwrap();
    assert!(whole.len() == 36 && cut.len() == 36 && whole != cut && whole != from);
    let asked: Vec<Value> = std::fs::read_to_string(&log).unwrap().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|l| l["method"] == "thread/fork").map(|l| l["params"].clone()).collect();
    assert_eq!(asked, vec![json!({ "threadId": from, "cwd": "/dest" }), json!({ "threadId": from, "cwd": "/dest", "beforeTurnId": "turn-2" })]);
    // A turn Codex doesn't know: its words, no copy.
    let e = p.copy_conversation(from, Path::new("/src"), Path::new("/dest"), Some("missing-turn")).await.unwrap_err();
    assert!(e.contains("couldn't copy") && e.contains("missing-turn"), "{e}");
    assert!(CodexProvider::new("/nowhere/codex").copy_conversation(from, Path::new("/s"), Path::new("/d"), None).await.unwrap_err().contains("isn't installed"));
}

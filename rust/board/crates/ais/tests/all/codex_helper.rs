//! A Codex run in which Codex starts a helper of its own: a second conversation whose notices arrive on the same
//! connection. The helper's words and its end are not the run's. Played by a small stand-in `codex app-server` (a
//! shell script written by the test). Never the real `codex`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use ckanban_board_ais::provider::codex::CodexProvider;
use ckanban_board_ais::provider::{Conversation, Provider, RunSetup, RunWatch};
use serde_json::Value;

/// The main conversation is `main` in a new chat, the asked id in a resumed one; the helper's is `kid`. `$HELPER` says
/// what the helper does during the main turn:
/// - `ends`: it reports and ends; the main answer comes a second later, unless input was closed meanwhile (the real
///   Codex cuts its turn off then).
/// - `works`: it starts, speaks and is still working when the main answer comes.
/// - `asks`: it works alone for a while, a plan limit notice comes, then it asks for permission; the main answer
///   comes only once that is answered, and says how.
const STAND_IN: &str = r#"#!/bin/bash
say() { printf '%s\n' "$1"; }
rid() { sed -E 's/.*"id":([0-9]+).*/\1/' <<<"$1"; }
item() { say "{\"method\":\"item/completed\",\"params\":{\"threadId\":\"$1\",\"turnId\":\"t-$1\",\"item\":{\"id\":\"m-$1\",\"type\":\"agentMessage\",\"text\":\"$2\"}}}"; }
turn() { say "{\"method\":\"turn/$2\",\"params\":{\"threadId\":\"$1\",\"turn\":{\"id\":\"t-$1\",\"status\":\"$3\"}}}"; }
thread() { main=$2; say "{\"id\":$1,\"result\":{\"thread\":{\"id\":\"$2\"},\"model\":\"m\"}}"; }
pid=
while IFS= read -r l; do
  case "$l" in
    *'"method":"initialize"'*) say "{\"id\":$(rid "$l"),\"result\":{}}" ;;
    *'"method":"account/read"'*) say "{\"id\":$(rid "$l"),\"result\":{\"account\":{\"type\":\"chatgpt\"},\"requiresOpenaiAuth\":true}}" ;;
    *'"method":"thread/start"'*) thread "$(rid "$l")" main ;;
    *'"method":"thread/resume"'*) thread "$(rid "$l")" "$(sed -E 's/.*"threadId":"([^"]+)".*/\1/' <<<"$l")" ;;
    *'"method":"turn/start"'*)
      say "{\"id\":$(rid "$l"),\"result\":{\"turn\":{\"id\":\"t-$main\"}}}"
      turn "$main" started inProgress
      turn kid started inProgress
      case "$HELPER" in
        ends)
          item kid "HELPER REPORT"
          turn kid completed completed
          ( sleep 1; item "$main" "MAIN ANSWER"; turn "$main" completed completed ) & pid=$! ;;
        works)
          item kid "HELPER REPORT"
          item "$main" "MAIN ANSWER"
          turn "$main" completed completed ;;
        asks)
          for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.3; item kid "HELPER REPORT"; done
          say '{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":42,"windowDurationMins":300,"resetsAt":1796933701}}}}'
          say '{"id":900,"method":"item/commandExecution/requestApproval","params":{"threadId":"kid","turnId":"t-kid","itemId":"c"}}' ;;
      esac ;;
    *'"id":900'*)
      item "$main" "MAIN ANSWER $(sed -E 's/.*"decision":"([a-z]+)".*/\1/' <<<"$l")"
      turn "$main" completed completed ;;
  esac
done
[ -n "$pid" ] && kill $pid 2>/dev/null
exit 0
"#;

struct Ran {
    events: Vec<Value>,
    code: i32,
    /// How often the run was said to give no sign of life, from its first event on: on a busy Mac the stand-in's own
    /// start can take longer than `stall_ms`.
    stalls: usize,
}

async fn ran(helper: &str, conversation: Conversation, stall_ms: u64) -> Ran {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("codex");
    std::fs::write(&bin, STAND_IN).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let setup = RunSetup {
        cwd: dir.path().to_path_buf(),
        conversation: Some(conversation),
        prompt: Some("go".into()),
        env: [("HELPER".to_string(), helper.to_string())].into(),
        ..Default::default()
    };
    let stalls = Arc::new(AtomicUsize::new(0));
    let started = Arc::new(AtomicBool::new(false));
    let (n, s) = (stalls.clone(), started.clone());
    let on_stall = Box::new(move |on: bool| {
        if on && s.load(Ordering::SeqCst) {
            n.fetch_add(1, Ordering::SeqCst);
        }
    });
    let watch = RunWatch { on_event: Box::new(move |_| started.store(true, Ordering::SeqCst)), on_waiting: None, on_tasks: None, stall_ms, on_stall: Some(on_stall) };
    let out = CodexProvider::new(bin.to_string_lossy().into_owned()).start(setup, watch).wait().await;
    Ran { events: out.events.clone(), code: out.code, stalls: stalls.load(Ordering::SeqCst) }
}

impl Ran {
    /// The run gave `answer` as its one result and shows nothing of the helper's.
    fn answered(&self, answer: &str) {
        let results: Vec<&str> = self.events.iter().filter(|e| e["type"] == "result").map(|e| e["result"].as_str().unwrap_or("")).collect();
        assert_eq!(results, [answer]);
        assert!(!self.events.iter().any(|e| e.to_string().contains("HELPER REPORT")), "{:?}", self.events);
        assert_eq!(self.code, 0);
    }
}

#[tokio::test]
async fn a_helpers_end_does_not_end_the_run() {
    ran("ends", Conversation::New("board-id".into()), 0).await.answered("MAIN ANSWER");
}

#[tokio::test]
async fn a_helpers_end_does_not_end_a_resumed_chat() {
    let r = ran("ends", Conversation::Resume("older-chat".into()), 0).await;
    r.answered("MAIN ANSWER");
    assert_eq!(r.events.iter().find(|e| e["subtype"] == "init").unwrap()["session_id"], "older-chat");
}

#[tokio::test]
async fn a_helpers_words_before_the_answer_are_not_the_runs() {
    ran("works", Conversation::New("board-id".into()), 0).await.answered("MAIN ANSWER");
}

#[tokio::test]
async fn a_working_helper_is_a_sign_of_life_and_gets_its_permission_and_plan_limits_still_show() {
    // The helper alone speaks for 3 seconds: twice the time after which a silent run counts as stalled.
    let r = ran("asks", Conversation::New("board-id".into()), 1500).await;
    r.answered("MAIN ANSWER accept");
    assert_eq!(r.stalls, 0);
    let limits = r.events.iter().find(|e| e["subtype"] == "rate_limits").expect("the plan limit notice");
    assert_eq!(limits["rate_limits"]["primary"]["usedPercent"], 42);
}

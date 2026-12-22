use super::CodexProvider;
use crate::provider::{CODEX, Providers, routines::*};
use std::{os::unix::fs::PermissionsExt, sync::Arc};

#[tokio::test]
async fn isolated_thread_before_any_source() {
    let d = tempfile::tempdir().unwrap();
    let bin = d.path().join("codex");
    for isolated in [false, true] {
        let program = r#"#!/bin/sh
set -eu
dir=$(dirname "$0")
test "$1" = app-server
read -r init
echo '{"id":1,"result":{}}'
read -r ready
read -r start
echo "$start" >"$dir/start"
echo '{"id":2,"result":{"isolatedDynamicTools":ISOLATED,"thread":{"id":"abc","ephemeral":true,"model":"test","environments":[]}}}'
read -r turn
echo "$turn" >"$dir/turn"
echo '{"id":3,"result":{}}'
echo '{"method":"thread/tokenUsage/updated","params":{"threadId":"abc","tokenUsage":{"total":{"totalTokens":15}}}}'
echo '{"method":"item/completed","params":{"threadId":"abc","item":{"type":"agentMessage","text":"[{\"source\":\"a\",\"fact\":\"Private fact\"}]"}}}'
echo '{"method":"turn/completed","params":{"threadId":"abc","turn":{"status":"completed"}}}'
"#.replace("ISOLATED", if isolated {"true"}else{"false"});
        std::fs::write(&bin, program).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        let p = Providers::with(vec![Arc::new(CodexProvider::new(bin.to_str().unwrap()))]);
        let w = Worker {
            providers: &p,
            agent: Agent {
                provider: CODEX,
                model: "test",
                effort: Some("low"),
            },
        };
        assert!(matches!(w.available(Kind::Outside, false).await, Err(Failure::Unavailable(_))));
        assert_eq!(d.path().join("start").exists(), isolated);
        let alert = codex_job(&p, crate::runs::side_call::SideCallInput {
            model: Some("test".into()), system: "Decide alerts".into(),
            prompt: r#"{"question":"Private question"}"#.into(),
            json_schema: Some(serde_json::json!({"type":"object"})),
            ..Default::default()
        }).await;
        let start = std::fs::read_to_string(d.path().join("start")).unwrap();
        assert!(start.contains("Decide alerts") && !start.contains("Private question"));
        if isolated {
            assert!(matches!(alert, crate::runs::side_call::SideCallResult::Ok { .. }));
            assert!(std::fs::read_to_string(d.path().join("turn")).unwrap().contains("Private question"));
        } else {
            assert!(matches!(alert, crate::runs::side_call::SideCallResult::Err { .. }));
            assert!(!d.path().join("turn").exists());
        }
        let source = Source {
            board: "b".into(),
            kind: Kind::OwnerChat,
            id: "a".into(),
            revision: "2".into(),
            text: "Private fact".into(),
        };
        let r = w
            .memory(
                Notes {
                    outside: false,
                    board: "b",
                    revision: "3",
                    text: "",
                    protected: &[],
                },
                &[source],
            )
            .await;
        let start = std::fs::read_to_string(d.path().join("start")).unwrap();
        assert!(start.contains("\"isolatedDynamicTools\":true") && start.contains("\"dynamicTools\":[]") && !start.contains("Private"));
        if isolated {
            assert_eq!(r.result.unwrap().additions[0].fact, "Private fact");
            assert_eq!(r.usage.tokens, Some(15));
            let turn = std::fs::read_to_string(d.path().join("turn")).unwrap();
            assert!(turn.contains("Private fact") && turn.contains("\"effort\":\"low\""));
        } else {
            assert!(matches!(r.result, Err(Failure::Unavailable(_))));
            assert!(!d.path().join("turn").exists());
        }
    }
}

#[tokio::test]
async fn small_explanation_can_read_one_file_but_other_jobs_cannot() {
    use crate::runs::side_call::{SideCallInput, SideCallResult};
    let d = tempfile::tempdir().unwrap();
    let bin = d.path().join("codex");
    std::fs::write(d.path().join("note.txt"), "seven retries").unwrap();
    std::fs::write(&bin, r#"#!/bin/sh
set -eu
read -r init
echo '{"id":1,"result":{}}'
read -r ready
read -r start
echo '{"id":2,"result":{"isolatedDynamicTools":true,"thread":{"id":"abc","ephemeral":true,"model":"test","environments":[]}}}'
read -r turn
echo '{"id":3,"result":{}}'
echo '{"id":11,"method":"item/tool/call","params":{"threadId":"abc","tool":"read_project_file","arguments":{"path":"note.txt"}}}'
read -r answer
case "$start" in *read_project_file*) ;; *) exit 1;; esac
case "$answer" in *"seven retries"*) ;; *) exit 1;; esac
echo '{"method":"item/completed","params":{"threadId":"abc","item":{"type":"agentMessage","text":"Seven."}}}'
echo '{"method":"turn/completed","params":{"threadId":"abc","turn":{"status":"completed"}}}'
"#).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    let p = Providers::with(vec![Arc::new(CodexProvider::new(bin.to_str().unwrap()))]);
    for (job, read, allowed) in [(None, true, true), (None, false, false), (Some("alerts"), true, false)] {
        let result = codex_job(&p, SideCallInput {
            model: Some("test".into()), system: "Explain".into(), prompt: "How many?".into(),
            cwd: Some(d.path().to_owned()), job, tools: if read { vec!["Read".into()] } else { vec![] },
            ..Default::default()
        }).await;
        assert_eq!(matches!(result, SideCallResult::Ok { ref text, .. } if text == "Seven."), allowed, "{result:?}");
    }
}

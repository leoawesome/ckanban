use std::path::Path;
use super::*;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;

fn source() -> Source {
    Source {
        board: "one".into(),
        id: "a".into(),
        kind: Kind::OwnerChat,
        revision: "7".into(),
        text: "Blue walls. Red doors. Tall trees.".into(),
    }
}
fn notes() -> Notes<'static> {
    Notes {
        outside: false,
        board: "one",
        revision: "4",
        text: "Blue walls.",
        protected: &["red doors"],
    }
}
#[test]
fn bounded_and_grounded() {
    let mut x = source();
    assert!(!batch("two", &[x.clone()], true));
    assert!(!batch("one", &[x.clone(), x.clone()], false));
    x.text = "a".repeat(40001);
    assert!(!batch("one", &[x], true));
    let s = [source()];
    let a = json!({"source":"a","action":"Paint walls","reason":"Blue"});
    let b = json!({"source":"a","action":"paint walls.","reason":"Blue"});
    let key = |v: Value| ideas(&json!([v]).to_string(), &s).unwrap().remove(0).key;
    assert_eq!(key(a.clone()), key(b.clone()));
    for bad in [
        json!([a, b]),
        json!(vec![a.clone(); 6]),
        json!([{"source":"missing","action":"test","reason":"test"}]),
        json!([{"source":"a","action":"test","reason":"test","command":"ls"}]),
    ] {
        assert!(ideas(&bad.to_string(), &s).is_err());
    }
    assert!(ideas("[]", &s).unwrap().is_empty());
    let d = draft(
        r#"[{"source":"a","fact":"Blue walls"},{"source":"a","fact":"Red doors."},{"source":"a","fact":"Tall trees."}]"#,
        &s,
        &notes(),
    )
    .unwrap();
    assert_eq!(d.additions.len(), 1);
    assert_eq!(
        (&d.notes_revision[..], &d.additions[0].revision[..], &d.additions[0].fact[..]),
        ("4", "7", "Tall trees.")
    );
    for bad in [
        r#"[{"source":"a","fact":"Tall trees.","board":"other"}]"#,
        r#"[{"source":"a","fact":"Invented"}]"#,
        "null",
        "[] extra",
    ] {
        assert!(draft(bad, &s, &notes()).is_err());
    }
}
fn fake(root: &Path, script: &str) -> Providers {
    let file = root.join("fake");
    std::fs::write(&file, format!("#!/bin/sh\nif [ \"$1\" = --help ]; then echo '--tools --strict-mcp-config --disable-slash-commands --no-session-persistence --setting-sources --settings --effort level'; exit; fi\n{script}")).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
    Providers::with(vec![super::super::for_bin(file.to_str().unwrap())])
}
fn worker<'a>(p: &'a Providers) -> Worker<'a> {
    Worker {
        providers: p,
        agent: Agent {
            provider: CLAUDE,
            model: "sonnet",
            effort: Some("high"),
        },
        // One call starts the fake program twice (its options, then the answer), which takes seconds on a busy Mac:
        // the real limit, so only a call that hangs reaches it.
        limit: LIMIT,
    }
}
#[tokio::test]
async fn claude_login_tools_and_usage() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    std::fs::write(root.join("claude-accounts.json"), r#"{"accounts":[{"id":"second"}]}"#).unwrap();
    std::fs::create_dir_all(root.join("claude-accounts/second")).unwrap();
    let p = fake(
        root,
        r#"set -eu
printf %s "${CLAUDE_CONFIG_DIR:-}" >"$(dirname "$0")/dir"
printf '%s\n' "$@" >"$(dirname "$0")/args"
cat >"$(dirname "$0")/data"
echo '{"result":"[{\"source\":\"a\",\"action\":\"Paint\",\"reason\":\"Blue\"}]","total_cost_usd":0.25}'"#,
    );
    let w = worker(&p);
    let marker = root.join("marker");
    let x = Source {
        kind: Kind::Outside,
        text: format!("$(touch {})", marker.display()),
        ..source()
    };
    let r = w.look_around("one", &[x]).await;
    assert_eq!(r.result.unwrap()[0].revision, "7");
    assert_eq!(r.usage.cost_usd, Some(0.25));
    assert_eq!(std::fs::read_to_string(root.join("dir")).unwrap(), std::env::var("CLAUDE_CONFIG_DIR").unwrap_or_default());
    let args = std::fs::read_to_string(root.join("args")).unwrap();
    for arg in [
        "--tools\n\n",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "disableAllHooks",
        "--effort\nhigh",
        "--model\nsonnet",
        "--no-session-persistence",
    ] {
        assert!(args.contains(arg))
    }
    assert!(!marker.exists() && !args.contains("touch"));
    assert!(std::fs::read_to_string(root.join("data")).unwrap().contains("touch"));
}
#[tokio::test]
async fn errors_keep_cost_and_refusals_never_spawn() {
    let d = tempfile::tempdir().unwrap();
    let p = fake(
        d.path(),
        r#"cat >/dev/null
echo '{"result":"bad","total_cost_usd":0.1}'"#,
    );
    let mut w = worker(&p);
    let r = w.memory(notes(), &[source()]).await;
    assert_eq!(r.result.unwrap_err(), Failure::InvalidAnswer);
    assert_eq!(r.usage.cost_usd, Some(0.1));
    for k in [Kind::Role, Kind::Board, Kind::Outside] {
        assert_eq!(
            w.memory(notes(), &[Source { kind: k, ..source() }]).await.result.unwrap_err(),
            Failure::InvalidInput
        )
    }
    for id in [CODEX, GROK, GEMINI, "missing"] {
        w.agent.provider = id;
        assert!(matches!(w.available(Kind::Outside, false).await, Err(Failure::Unavailable(_))));
        assert!(matches!(w.available(Kind::OwnerChat, true).await, Err(Failure::Unavailable(_))));
    }
    let p = fake(
        d.path(),
        r#"cat >/dev/null
echo '{"result":"[]","total_cost_usd":0.2}'
exit 1"#,
    );
    let r = worker(&p).memory(notes(), &[source()]).await;
    assert_eq!(r.result.unwrap_err(), Failure::Provider);
    assert_eq!(r.usage.cost_usd, Some(0.2));
}

#[tokio::test]
async fn deadline_stops_a_stuck_call() {
    let d = tempfile::tempdir().unwrap();
    let p = fake(d.path(), "exec /bin/sleep 100");
    let mut w = worker(&p);
    w.limit = std::time::Duration::from_secs(3);
    let started = std::time::Instant::now();
    let r = w.memory(notes(), &[source()]).await;
    assert_eq!(r.result.unwrap_err(), Failure::Timeout);
    assert!(started.elapsed() < std::time::Duration::from_secs(60), "{:?}", started.elapsed());
}

//! Golden of the `claude` command lines the board builds from pure functions, for the launches the daemon-level
//! golden (`test/contract/launch-golden.test.ts`) can't start on demand: the side call's variants (plain, a model with
//! a JSON schema, a reading call in a folder), the Telegram front desk's narrowed quick chat, a run without Claude in
//! Chrome, ultracode with a cap, the context check's arguments, and the environment filters for runs and side calls.
//! Compared with `tests/fixtures/launch_args.json`; to record again after a change that is meant to change a command
//! line: `CKANBAN_GOLDEN_UPDATE=1 cargo test -p ckanban-board-helper --test all launch_args::`.

use std::path::Path;

use ckanban_board_helper::chat::context::context_args;
use ckanban_board_helper::chat::explain::HELP_MODEL;
use ckanban_board_helper::runs::runner::{self, BuildArgs, NO_EDIT_TOOLS};
use ckanban_board_helper::runs::side_call::{READ_TOOLS, SideCallInput, helper_env, side_call_args};
use ckanban_board_helper::telegram::desk::{DESK_DISALLOWED, DESK_TOOLS};
use ckanban_board_helper::telegram::text::desk_deny_rules;
use serde_json::{Map, Value, json};

const GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/launch_args.json");

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

fn env_list(v: Vec<(String, String)>) -> Value {
    Value::Array(v.into_iter().map(|(k, x)| json!([k, x])).collect())
}

fn cases() -> Vec<(&'static str, Value)> {
    let side = |i: SideCallInput| json!(side_call_args(&i));
    // A run's chat flags as `chat_args` gives them, for the context check to narrow.
    let chat = runner::build_args(&BuildArgs {
        session_id: "s-chat".into(),
        resume: true,
        model: Some("opus".into()),
        disallowed: runner::planning_disallowed_tools(),
        mcp: Some(r#"{"mcpServers":{"ckanban":{"command":"ckanban","args":["mcp"]}}}"#.into()),
        system_prompt: Some("board context".into()),
        max_budget_usd: Some(5.0),
        effort: Some("high".into()),
        ..Default::default()
    });
    let desk_settings: Map<String, Value> = json!({ "permissions": { "deny": desk_deny_rules(Path::new("/data/root")) } }).as_object().cloned().unwrap();
    let parent_env = vec![
        ("PATH".to_string(), "/usr/bin".to_string()),
        ("CLAUDECODE".into(), "1".into()),
        ("CLAUDE_CODE_ENTRYPOINT".into(), "cli".into()),
        ("CLAUDE_CODE_SESSION_ID".into(), "parent".into()),
        ("CLAUDE_CODE_ARTIFACT_AUTO_OPEN".into(), "1".into()),
        ("CKANBAN_TICKET".into(), "kb/t_1".into()),
        ("CKANBAN_HUDDLE_AGENT".into(), "h/x/y".into()),
        ("CKANBAN_OUTPUT_DIR".into(), "/out".into()),
        ("CKANBAN_FRONTDESK".into(), "1".into()),
        ("CKANBAN_PORT".into(), "4000".into()),
    ];
    vec![
        ("side call, plain (simplify, schedule decisions)", side(SideCallInput { system: "<system>".into(), prompt: "p".into(), timeout_ms: Some(120_000), ..Default::default() })),
        (
            "side call, model and JSON schema (the helper's decisions)",
            side(SideCallInput { system: "<system>".into(), prompt: "p".into(), model: Some("sonnet".into()), json_schema: Some(json!({ "type": "object", "properties": { "a": { "type": "string" } } })), ..Default::default() }),
        ),
        (
            "side call, reading a folder (help me understand); tools other than the read-only ones are dropped",
            side(SideCallInput {
                system: "<system>".into(),
                prompt: "p".into(),
                model: Some(HELP_MODEL.into()),
                tools: READ_TOOLS.iter().map(|s| s.to_string()).chain(["Bash".to_string()]).collect(),
                cwd: Some("/work".into()),
                ..Default::default()
            }),
        ),
        (
            "front desk quick chat (Telegram): narrowed tools, strict MCP, deny rules, its cap",
            json!(runner::build_args(&BuildArgs {
                session_id: "s-desk".into(),
                resume: false,
                disallowed: strings(&DESK_DISALLOWED),
                mcp: Some("{}".into()),
                system_prompt: Some("note".into()),
                max_budget_usd: Some(4.37),
                settings: Some(desk_settings),
                tools: Some(strings(&DESK_TOOLS)),
                strict_mcp: true,
                ..Default::default()
            })),
        ),
        (
            "huddle helper that can't edit, its board browser in place of Claude in Chrome",
            json!(runner::build_args(&BuildArgs {
                session_id: "s-helper".into(),
                model: Some("sonnet".into()),
                disallowed: NO_EDIT_TOOLS.split(',').map(str::to_string).collect(),
                mcp: Some("{}".into()),
                system_prompt: Some("helper".into()),
                no_chrome: true,
                ..Default::default()
            })),
        ),
        (
            "work run with ultracode, effort and a cap, resumed",
            json!(runner::build_args(&BuildArgs { session_id: "s-work".into(), resume: true, effort: Some("xhigh".into()), ultracode: true, max_budget_usd: Some(2.5), mcp: Some("{}".into()), ..Default::default() })),
        ),
        ("planning chat flags", json!(chat)),
        ("context check from those flags", json!(context_args(&chat, "fork-1"))),
        ("environment of a run (identity variables of the board's own process left out)", env_list(runner::inherited_env(parent_env.clone()))),
        ("environment of a side call (parent session markers left out, artifacts never opened)", env_list(helper_env(parent_env))),
    ]
}

#[test]
fn launch_command_lines_are_as_recorded() {
    let got: Vec<Value> = cases().into_iter().map(|(label, value)| json!({ "label": label, "value": value })).collect();
    if std::env::var_os("CKANBAN_GOLDEN_UPDATE").is_some() {
        std::fs::write(GOLDEN, serde_json::to_string_pretty(&got).unwrap() + "\n").unwrap();
        return;
    }
    let want: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(GOLDEN).expect("golden file")).expect("golden JSON");
    assert_eq!(got.len(), want.len(), "number of cases");
    for (g, w) in got.iter().zip(&want) {
        assert_eq!(g, w, "{}", g["label"]);
    }
}

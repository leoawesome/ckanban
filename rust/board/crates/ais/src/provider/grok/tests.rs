//! Grok's dialect, the shared ACP translator with it and the history reader against what grok 2.0.15 really sent and
//! stored (`fixtures/`: the probe's capture, paths shortened to /w, no tokens, emails or the user's skill list).

use serde_json::{Value, json};

use super::history::{GrokFiles, find_transcript, parse_transcript, slug, timestamp, user_query};
use super::*;
use crate::provider::Provider;
use crate::provider::acp::translate::Translator;
use crate::provider::history::HistoryFiles;

const UPDATES: &str = include_str!("fixtures/acp-updates.jsonl");
const TRANSCRIPT: &str = include_str!("fixtures/transcript.jsonl");

fn d() -> GrokDialect {
    GrokDialect::new("grok")
}

#[test]
fn a_real_prompt_reads_like_a_claude_run() {
    let d = d();
    let mut t = Translator::new("grok");
    let models = json!({ "currentModelId": "grok-4.7", "availableModels": [{ "modelId": "grok-4.7", "_meta": { "totalContextTokens": 256000 } }, { "modelId": "grok-mini", "_meta": { "totalContextTokens": 128000 } }] });
    let init = t.init("ed8f58a1", &json!({ "models": models }), "/w");
    assert_eq!(init["provider"], "grok");
    let mut events = Vec::new();
    for l in UPDATES.lines() {
        let m: Value = serde_json::from_str(l).unwrap();
        // The runner reads only `session/update`: Grok's own `_x.ai/*` notifications are left out.
        if m["method"] == "session/update" {
            events.extend(t.update(&d, &m["params"]["update"]));
        } else if let Some(r) = m.get("result") {
            events.extend(t.result(r));
        }
    }
    let tools: Vec<(String, Value)> = events.iter().flat_map(|e| e.pointer("/message/content").and_then(Value::as_array).cloned().unwrap_or_default()).filter(|b| b["type"] == "tool_use").map(|b| (b["name"].as_str().unwrap().to_string(), b["input"].clone())).collect();
    let names: Vec<&str> = tools.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, vec!["Read", "Bash", "Write", "ToolSearch", "mcp__ckanban__set_note"]);
    assert_eq!(tools[0].1, json!({ "file_path": "/w/note.txt" }));
    assert_eq!(tools[1].1, json!({ "command": "echo probe-ok" }));
    assert_eq!(tools[2].1, json!({ "file_path": "/w/out.txt", "content": "done\n" }));
    assert_eq!(tools[4].1, json!({ "text": "probe" }));
    let results: Vec<&Value> = events.iter().filter(|e| e.pointer("/message/content/0/type") == Some(&json!("tool_result"))).collect();
    assert_eq!(results.len(), 5);
    let out = |i: usize| results[i]["message"]["content"][0].clone();
    assert!(out(0)["content"].as_str().unwrap().contains("hello from the probe file"));
    assert_eq!(out(1)["content"], "probe-ok\n");
    // The board tool answered with an error outside a board run: a failed call, its words read out of Grok's answer.
    assert_eq!(out(4)["is_error"], true);
    assert_eq!(out(4)["content"], "set_note works inside a board run or ticket chat, on its own ticket");
    assert!(out(3)["content"].as_str().unwrap().starts_with('{') && out(3)["content"].as_str().unwrap().contains("\"server\": \"ckanban\""));
    assert!(events.iter().any(|e| e["type"] == "assistant" && e["message"]["content"][0]["type"] == "thinking"));
    let last = events.iter().rfind(|e| e["type"] == "result").unwrap();
    assert_eq!(last["subtype"], "success");
    assert_eq!(last["is_error"], false);
    assert!(last["result"].as_str().unwrap().contains("set_note"), "{}", last["result"]);
    // Usage comes from the answer's `_meta.usage`.
    assert_eq!(last["usage"]["input_tokens"], 65888);
    assert_eq!(last["usage"]["output_tokens"], 581);
    assert_eq!(last["usage"]["cache_read_input_tokens"], 44928);
    // No `usage_update`: the answer's `_meta.totalTokens` against the model's window, just before the result.
    let ctx: Vec<&Value> = events.iter().filter(|e| e["subtype"] == "context_usage").collect();
    assert_eq!(ctx.len(), 1);
    assert_eq!(ctx[0]["used"], 22363, "the conversation's size after the call, not the usage sum");
    assert_eq!(ctx[0]["window"], 256000);
    assert_eq!(ctx[0]["session_id"], "ed8f58a1");
    let at = events.iter().position(|e| e["subtype"] == "context_usage").unwrap();
    assert_eq!(events[at + 1]["type"], "result");
    // The effort in the run's model id ("grok-4.7-low") still finds the listed model's window.
    let mut t3 = Translator::new("grok");
    t3.init("s3", &json!({ "models": models }), "/w");
    t3.model = "grok-mini-low".into();
    let ev = t3.result(&json!({ "stopReason": "end_turn", "_meta": { "totalTokens": 7 } }));
    assert_eq!(ev[0]["window"], 128000);
    // A model the list didn't give a window for: nothing (no share to show).
    let mut t2 = Translator::new("grok");
    t2.init("s2", &json!({ "models": { "currentModelId": "grok-x" } }), "/w");
    assert!(t2.result(&json!({ "stopReason": "end_turn", "_meta": { "totalTokens": 5 } })).iter().all(|e| e["subtype"] != "context_usage"));
    let p = crate::provider::acp::AcpProvider::new(d);
    assert_eq!(p.conversation_id(std::slice::from_ref(&init)).as_deref(), Some("ed8f58a1"));
}

#[test]
fn command_line_sign_in_and_models() {
    let d = d();
    assert_eq!(d.args(true), vec!["--no-auto-update", "agent", "--always-approve", "stdio"]);
    assert_eq!(d.args(false), vec!["--no-auto-update", "agent", "stdio"]);
    // Only the board's tool servers: none of the user's Cursor or Claude ones (each would start its own sign-in).
    assert_eq!(d.run_env(), vec![("GROK_CURSOR_MCPS_ENABLED", "false"), ("GROK_CLAUDE_MCPS_ENABLED", "false")]);
    let init = json!({ "authMethods": [{ "id": "cached_token" }, { "id": "grok.com" }], "_meta": { "defaultAuthMethodId": "cached_token" } });
    assert_eq!(d.auth_method(&init).as_deref(), Some("cached_token"));
    assert_eq!(d.auth_method(&json!({ "authMethods": [{ "id": "grok.com" }], "_meta": { "defaultAuthMethodId": "grok.com" } })), None);
    assert_eq!(d.auth_method(&json!({ "authMethods": [] })), None);
    let avail = vec!["auto-smart".to_string(), "grok-4.7".to_string(), "grok-4.6".to_string(), "claude-opus-5-5".to_string()];
    assert_eq!(d.model_id(None, None, &avail, Some("grok-4.7")), None);
    assert_eq!(d.model_id(Some("default"), None, &avail, Some("grok-4.7")), None);
    assert_eq!(d.model_id(Some("grok-4.6"), None, &avail, Some("grok-4.7")).as_deref(), Some("grok-4.6"));
    assert_eq!(d.model_id(Some("grok-4.6"), Some("low"), &avail, Some("grok-4.7")).as_deref(), Some("grok-4.6-low"));
    assert_eq!(d.model_id(Some("grok-4.6-low"), Some("xhigh"), &avail, None).as_deref(), Some("grok-4.6-xhigh"));
    assert_eq!(d.model_id(None, Some("medium"), &avail, Some("grok-4.6")).as_deref(), Some("grok-4.6-medium"));
    assert_eq!(d.model_id(None, Some("max"), &avail, Some("grok-4.6")), None, "no max on Grok");
    // Another company's model through Grok takes no effort in its id.
    assert_eq!(d.model_id(Some("claude-opus-5-5"), Some("low"), &avail, None).as_deref(), Some("claude-opus-5-5"));
    let models = read_models("You are logged in with cursor.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  - auto-smart\n  * grok-4.7 (default)\n  - grok-4.6\n  - claude-opus-5-5\n  - gemini-4-neon\n  - grok-4.5\n");
    assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["grok-4.7", "grok-4.6", "grok-4.5"]);
    assert!(models[0].default && !models[1].default);
    assert_eq!(models[0].label, "Grok 4.7");
    assert_eq!(models[0].efforts, vec!["low", "medium", "high", "xhigh"]);
    assert_eq!(models[0].default_effort.as_deref(), Some("high"));
    assert!(read_models("Available models:\n  * default\n").is_empty());
    assert_eq!(read_whoami("✓ Logged in as someone\nTeam: X"), Some(true));
    assert_eq!(read_whoami("Not logged in. Run `grok login`."), Some(false));
    assert_eq!(read_whoami(""), None);
}

#[test]
fn permission_asks_read_as_the_board_rules_read_them() {
    use crate::provider::acp::rpc::{Rights, answer};
    let d = d();
    // As grok 2.0.15 asked for a write without --always-approve (path shortened).
    let ask = |path: &str| json!({ "toolCall": { "toolCallId": "call-1\nfc_1", "kind": "edit", "title": "Write", "rawInput": { "variant": "Write", "file_path": path, "content": "done\n" }, "_meta": { "x.ai/tool": { "name": "write", "kind": "write" } } }, "options": [{ "optionId": "allow-edits-session", "kind": "allow_always" }, { "optionId": "allow-once", "kind": "allow_once" }, { "optionId": "reject-once", "kind": "reject_once" }] });
    let main = Rights::Outputs { dir: Some("/o".into()), planning: false };
    let pick = |mut a: Value, r: &Rights| {
        a["toolCall"] = d.permission_call(&a["toolCall"]);
        answer("session/request_permission", &a, r).unwrap()["outcome"]["optionId"].clone()
    };
    assert_eq!(pick(ask("/w/out.txt"), &main), "reject-once");
    assert_eq!(pick(ask("/o/notes.md"), &main), "allow-once");
    // No kind of its own: Grok's "write" is an edit.
    let mut bare = ask("/w/x");
    bare["toolCall"].as_object_mut().unwrap().remove("kind");
    assert_eq!(pick(bare, &main), "reject-once");
    // A huddle from a Planning chat through use_tool is refused.
    let huddle = json!({ "toolCall": { "rawInput": { "tool_name": "ckanban__start_huddle", "tool_input": {} }, "_meta": { "x.ai/tool": { "name": "use_tool", "kind": "use_tool" } } }, "options": [{ "optionId": "allow-once", "kind": "allow_once" }, { "optionId": "reject-once", "kind": "reject_once" }] });
    assert_eq!(pick(huddle.clone(), &Rights::Outputs { dir: Some("/o".into()), planning: true }), "reject-once");
    assert_eq!(pick(huddle, &main), "allow-once");
}

/// Grok skips a tool server the board passes when the user's `~/.claude.json` has one of the same name (found with grok
/// 2.0.25): every server goes out as `board-<name>`, and everything that reads a call sees the board's own name.
#[test]
fn the_boards_tool_servers_never_share_a_name_with_the_users() {
    use crate::provider::acp::rpc::{Rights, answer, name_servers};
    let d = d();
    let mut p = json!({ "mcpServers": [{ "name": "browser-work" }, { "name": "google-sheets" }, { "name": "ckanban" }] });
    name_servers(&d, &mut p);
    assert_eq!(p["mcpServers"], json!([{ "name": "board-browser-work" }, { "name": "board-google-sheets" }, { "name": "board-ckanban" }]));
    let tool = |name: &str| d.tool("use_tool", &json!({ "tool_name": name, "tool_input": {} })).unwrap().0;
    assert_eq!(tool("board-ckanban__set_note"), "mcp__ckanban__set_note");
    assert_eq!(tool("board-browser-work__browser_click"), "mcp__browser-work__browser_click");
    // A chat from before the new names, and a server Grok found itself.
    assert_eq!(tool("ckanban__set_note"), "mcp__ckanban__set_note");
    assert_eq!(tool("user-figma__get"), "mcp__user-figma__get");
    // The stored transcript, both of its shapes.
    assert_eq!(super::history::named("CallDynamicTool", &json!({ "namespace": "board-ckanban", "toolName": "ask_questions", "arguments": {} })).0, "mcp__ckanban__ask_questions");
    assert_eq!(super::history::named("GetDynamicTools", &json!({ "namespace": "board-ckanban", "toolName": "set_note" })).1, json!({ "query": "ckanban__set_note" }));
    // The board's rules: no huddle from a Planning chat, board tools but not the script runner when read-only.
    let pick = |name: &str, r: &Rights| {
        let call = d.permission_call(&json!({ "rawInput": { "tool_name": name, "tool_input": {} }, "_meta": { "x.ai/tool": { "name": "use_tool", "kind": "use_tool" } } }));
        let ask = json!({ "toolCall": call, "options": [{ "optionId": "yes", "kind": "allow_once" }, { "optionId": "no", "kind": "reject_once" }] });
        answer("session/request_permission", &ask, r).unwrap()["outcome"]["optionId"].clone()
    };
    let planning = Rights::Outputs { dir: Some("/o".into()), planning: true };
    assert_eq!(pick("board-ckanban__start_huddle", &planning), "no");
    assert_eq!(pick("board-ckanban__set_note", &planning), "yes");
    assert_eq!(pick("board-ckanban__create_ticket", &Rights::ReadOnly), "yes");
    assert_eq!(pick("board-ckanban__test_automation_script", &Rights::ReadOnly), "no");
    assert_eq!(pick("board-browser-work__browser_click", &Rights::ReadOnly), "no");
    // The board's words name the servers as every AI's do: the run is told how they read here.
    assert!(d.tools_note().unwrap().contains("`board-ckanban__set_note`"));
}

#[test]
fn limits_passing_errors_and_a_lost_conversation() {
    let d = d();
    let hit = d.limit("You've hit your monthly limit. Resets in 2h0m0s.", 1000.0).unwrap();
    assert_eq!(hit.resets_at_ms, Some(1000.0 + 7_200_000.0));
    assert!(d.limit("Rate limit exceeded, try again", 0.0).is_none());
    assert!(d.transient("Rate limit exceeded, try again"));
    assert!(!d.transient("Invalid params"));
    assert!(d.conversation_missing("Path not found."));
    assert!(!d.conversation_missing("Invalid params"));
    assert!(d.setup_hint("Grok isn't signed in: Authentication required").is_some());
    assert!(d.setup_hint("failed to start grok: No such file").unwrap().contains("Install"));
    assert!(d.setup_hint("something else").is_none());
}

#[test]
fn the_stored_transcript_reads_as_a_chat() {
    let p = parse_transcript(TRANSCRIPT);
    let e = &*p.entries;
    let kinds: Vec<(String, String)> = e.iter().map(|x| (x["role"].as_str().unwrap().to_string(), x["kind"].as_str().unwrap().to_string())).collect();
    assert_eq!(kinds[0], ("user".into(), "text".into()));
    assert!(e[0]["text"].as_str().unwrap().starts_with("Read note.txt"), "{}", e[0]["text"]);
    assert_eq!(e[0]["at"], "2026-12-11T01:30:00.000Z");
    let tools: Vec<&str> = e.iter().filter(|x| x["kind"] == "tool").map(|x| x["text"].as_str().unwrap()).collect();
    assert_eq!(tools, vec!["Read: /w/note.txt", "Bash: echo probe-ok", "Write: /w/out.txt", "ToolSearch: ckanban__set_note", "mcp__ckanban__set_note", "Bash: sleep 60"]);
    let users: Vec<&str> = e.iter().filter(|x| x["role"] == "user").map(|x| x["text"].as_str().unwrap()).collect();
    assert_eq!(users.len(), 4);
    assert_eq!(users[1], "What did note.txt say? One short line.");
    assert_eq!(p.last_message["text"], "done");
    // Fed in pieces, cut mid-line, it reads the same.
    let mut r = super::history::TranscriptParser::new();
    for c in TRANSCRIPT.as_bytes().chunks(37) {
        r.feed(c);
    }
    assert_eq!(r.result().entries.len(), e.len());
}

#[test]
fn transcripts_are_found_by_id_without_a_walk() {
    assert_eq!(slug("/private/var/folders/fc/_2hf/T/kanban-t_2026_x/grokperm/x.dot_dir y"), "private-var-folders-fc-2hf-T-kanban-t-2026-x-grokperm-x-dot-dir-y");
    let tmp = tempfile::tempdir().unwrap();
    let projects = tmp.path().join("projects");
    let id = "ed8f58a1-76c1-420b-9254-7b42877beb12";
    let folder = "/Users/a/.ckanban-worktrees/kanban/t_1";
    let file = projects.join(slug(folder)).join("agent-transcripts").join(id).join(format!("{id}.jsonl"));
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, TRANSCRIPT).unwrap();
    assert_eq!(find_transcript(&projects, id), None, "no meta.json yet");
    let sessions = tmp.path().join("sessions").join(id);
    std::fs::create_dir_all(&sessions).unwrap();
    std::fs::write(sessions.join("meta.json"), json!({ "sessionId": id, "workspacePaths": [folder] }).to_string()).unwrap();
    assert_eq!(find_transcript(&projects, id), Some(file.clone()));
    assert_eq!(find_transcript(&projects, "../etc"), None);
    let f = GrokFiles::new_for_tests(projects.clone());
    assert_eq!(f.find(id), Some(file));
    assert!(f.scan().is_empty());
    let parts = |p: &[&str]| p.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(f.changed(&parts(&["x", "agent-transcripts", id, &format!("{id}.jsonl")])), Some((id.to_string(), true)));
    assert_eq!(f.changed(&parts(&["x", "agent-transcripts", id, "other.jsonl"])), None);
    let calls = super::history::calls(TRANSCRIPT);
    let d = f.tool_detail(&f.find(id).unwrap(), &calls[1].id).unwrap();
    assert_eq!(d["name"], "Bash");
    assert_eq!(d["input"]["command"], "echo probe-ok");
}

#[test]
fn user_words_and_times() {
    assert_eq!(user_query("<timestamp>x</timestamp>\n<user_query>\nHi\n</user_query>"), "Hi");
    assert_eq!(user_query("<timestamp>x</timestamp>\nHi"), "Hi");
    assert_eq!(timestamp("<timestamp>Friday, Dec 11, 2026, 9:30 AM (UTC+8)</timestamp>").as_deref(), Some("2026-12-11T01:30:00.000Z"));
    assert_eq!(timestamp("<timestamp>Monday, Jan 5, 2026, 11:05 PM (UTC-5:30)</timestamp>").as_deref(), Some("2026-01-06T04:35:00.000Z"));
    assert_eq!(timestamp("<timestamp>Monday, Jan 5, 2026, 11:05 PM (UTC)</timestamp>").as_deref(), Some("2026-01-05T23:05:00.000Z"));
    assert_eq!(timestamp("no time"), None);
}

#[test]
fn grok_usage_is_one_monthly_window_already_in_percent() {
    use crate::provider::acp::usage::Poll;
    // What grok 2.0.15 printed on this Mac.
    let real = r#"{
  "status": "ok",
  "plan": "Team",
  "period": "monthly",
  "usedPercent": 0.8200000000000001,
  "resetsAt": "2027-01-08T03:17:51Z",
  "payAsYouGo": { "mode": "noPersonalLimit", "usedCents": 0 },
  "partialFailure": null
}"#;
    let Poll::Plan { plan, windows } = read_usage(real) else { panic!("no plan") };
    assert_eq!(plan.as_deref(), Some("Team"));
    assert_eq!(windows.len(), 1);
    assert_eq!((windows[0].id.as_str(), windows[0].label.as_str()), ("monthly", "monthly"));
    assert_eq!(windows[0].window_minutes, None);
    assert_eq!(windows[0].used_percent, 0.82);
    assert_eq!(windows[0].resets_at_ms.map(ckanban_core::time::iso).as_deref(), Some("2027-01-08T03:17:51.000Z"));
    assert_eq!(read_usage("Not logged in. Run `grok login` to sign in."), Poll::SignedOut);
    assert_eq!(read_usage(r#"{"status":"error","message":"service down"}"#), Poll::NoAnswer);
    assert_eq!(d().usage_args(), Some(vec!["--no-auto-update", "usage", "--json"]));
    assert!(crate::provider::acp::AcpProvider::new(d()).capabilities().usage_meter);
}

/// The card's last message: Grok stamps only the user's message, to the minute, so the answer that ends the transcript
/// takes the file's last change (a card showed 02:59:00 for an answer written at 03:00:10).
#[test]
fn the_last_answer_is_timed_by_the_transcripts_last_change() {
    use crate::sessions::cache::SessionCache;
    use std::sync::Arc;
    let tmp = tempfile::tempdir().unwrap();
    let projects = tmp.path().join("projects");
    let id = "ed8f58a1-76c1-420b-9254-7b42877beb12";
    let folder = "/Users/a/.ckanban-worktrees/kanban/t_1";
    let file = projects.join(slug(folder)).join("agent-transcripts").join(id).join(format!("{id}.jsonl"));
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, TRANSCRIPT).unwrap();
    let sessions = tmp.path().join("sessions").join(id);
    std::fs::create_dir_all(&sessions).unwrap();
    std::fs::write(sessions.join("meta.json"), json!({ "sessionId": id, "workspacePaths": [folder] }).to_string()).unwrap();
    // The last user message says 9:31 AM (UTC+8); the answer after it was written at 01:32:10 UTC.
    let written = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ckanban_core::time::parse_date("2026-12-11T01:32:10.400Z").unwrap() as u64);
    std::fs::File::options().write(true).open(&file).unwrap().set_modified(written).unwrap();
    let cache = SessionCache::with_files(Arc::new(GrokFiles::new_for_tests(projects)), None, Arc::new(ckanban_core::time::now_ms), Arc::new(|s: &str| s.to_string()));
    let last = &cache.summary(id).unwrap()["lastMessage"];
    assert_eq!((last["text"].as_str(), last["at"].as_str()), (Some("done"), Some("2026-12-11T01:32:10.000Z")));
    // The user's own message keeps Grok's time.
    let p = cache.get(id).unwrap();
    let user = p.entries.iter().rev().find(|e| e["role"] == "user").unwrap();
    assert_eq!(user["at"], "2026-12-11T01:31:00.000Z");
}

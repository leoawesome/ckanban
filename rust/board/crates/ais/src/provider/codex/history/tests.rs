//! Codex chat history on trimmed real rollout files (`fixtures/`: personal paths and ids replaced, long text cut).

use super::parser::{RolloutParser, parse_rollout};
use super::*;
use crate::provider::history::Combined;
use crate::sessions::cache::SessionCache;
use serde_json::json;

/// Three turns of the probe: a command, a new file, three tool server calls, a steer, an interrupted `sleep`.
const PROBE: &str = include_str!("fixtures/probe-turns.jsonl");
/// Reasoning items, a steer mid-turn, a tool server call that failed.
const FAILED: &str = include_str!("fixtures/mcp-failed.jsonl");
const PROBE_ID: &str = "01a26085-cb85-7263-ae22-69527f51f913";

fn line(item: Value) -> String {
    format!("{}\n", json!({ "timestamp": "2026-12-10T15:15:20.000Z", "type": "event_msg", "payload": { "type": "item_completed", "item": item } }))
}

fn rows(p: &Parsed) -> Vec<(String, String, String)> {
    p.entries.iter().map(|e| (js::string_or_empty(e.get("role")), js::string_or_empty(e.get("kind")), js::string_or_empty(e.get("text")))).collect()
}

#[test]
fn maps_each_item_type() {
    let p = parse_rollout(PROBE);
    let r = rows(&p);
    let tools: Vec<&str> = r.iter().filter(|(_, k, _)| k == "tool").map(|(_, _, t)| t.as_str()).collect();
    assert_eq!(tools[0], "Bash: echo hi");
    assert!(tools[1].starts_with("Write: /tmp/") && tools[1].ends_with("/a.txt"), "{tools:?}");
    assert_eq!(&tools[2..5], ["mcp__envonly__whoami", "mcp__envvars__whoami", "mcp__noenv__whoami"]);
    // User words and replies, in order; the developer and context messages of `response_item` lines are not shown.
    let user: Vec<&str> = r.iter().filter(|(role, _, _)| role == "user").map(|(_, _, t)| t.as_str()).collect();
    assert_eq!(user.len(), 4, "{user:?}");
    assert!(user[0].starts_with("Do exactly this and nothing else"));
    assert_eq!(user[2], "Also append the word STEERED to your final one-line reply.");
    assert!(r.iter().any(|(role, k, t)| role == "assistant" && k == "text" && t == "ok2 STEERED"));
    assert!(!r.iter().any(|(_, _, t)| t.contains("You are Codex")));
    // Every tool row points at its item for the full call.
    let bash = p.entries.iter().find(|e| e["text"] == json!("Bash: echo hi")).unwrap();
    assert_eq!(bash["toolUseId"], bash["uuid"]);
    assert!(bash["toolUseId"].as_str().unwrap().starts_with("exec-"));
    assert!(bash["at"].as_str().unwrap().starts_with("2026-12-10T15:15:20"));
    // The interrupted `sleep 120` ended without output: a failed row.
    let sleep = p.entries.iter().find(|e| e["text"] == json!("Bash: sleep 120")).unwrap();
    assert_eq!(sleep.get("error"), Some(&json!(true)));
    assert_eq!(p.last_message["role"], json!("assistant"));
    assert_eq!(p.cache, Value::Null);
    assert_eq!(p.title, Value::Null);
}

#[test]
fn reasoning_shows_nothing_and_a_failed_tool_is_marked() {
    let p = parse_rollout(FAILED);
    let r = rows(&p);
    assert!(r.iter().all(|(_, k, _)| k == "text" || k == "tool"), "{r:?}");
    assert!(r.iter().any(|(role, _, t)| role == "user" && t == "The secret word is pineapple."));
    let failed: Vec<&Value> = p.entries.iter().filter(|e| e.get("error") == Some(&json!(true))).collect();
    assert_eq!(failed.len(), 1);
    assert!(failed[0]["text"].as_str().unwrap().starts_with("mcp__cua_repl__js"));
    let ok = p.entries.iter().find(|e| e["text"].as_str().is_some_and(|t| t.starts_with("mcp__kb__get_ticket"))).unwrap();
    assert_eq!(ok.get("error"), None);
}

#[test]
fn reading_in_pieces_gives_the_same_chat() {
    for raw in [PROBE, FAILED] {
        let whole = parse_rollout(raw).to_json();
        for size in [1, 7, 4096] {
            let mut p = RolloutParser::new();
            for chunk in raw.as_bytes().chunks(size) {
                p.feed(chunk);
            }
            assert_eq!(p.result().to_json(), whole, "chunks of {size}");
        }
        // Nothing new: the same parse comes back.
        let mut p = RolloutParser::new();
        p.feed(raw.as_bytes());
        let a = p.result();
        p.feed(b"");
        assert!(Arc::ptr_eq(&a, &p.result()));
    }
}

#[test]
fn board_prompts_and_cards_read_as_for_claude() {
    let prompt = "Fix the header\n\n<ckanban-context note=\"Board rules\">\n# Rules\n</ckanban-context>";
    let raw = [
        line(json!({ "type": "UserMessage", "id": "u1", "content": [{ "type": "text", "text": prompt }] })),
        line(json!({ "type": "UserMessage", "id": "u2", "content": [{ "type": "text", "text": "<ckanban-context note=\"Board started work\">\nrules\n</ckanban-context>" }] })),
        line(json!({ "type": "McpToolCall", "id": "c1", "server": "ckanban", "tool": "ask_questions", "arguments": { "questions": [{ "question": "Which colour?", "options": ["Red", "Blue"] }] }, "status": "completed", "result": { "content": [] } })),
        line(json!({ "type": "McpToolCall", "id": "c2", "server": "ckanban", "tool": "propose_branch", "arguments": { "reason": "x" }, "status": "failed", "error": { "message": "refused" } })),
        line(json!({ "type": "AgentMessage", "id": "a1", "content": [{ "type": "Text", "text": "Done.\n<ckanban-ticket>{\"title\":\"T\",\"description\":\"D\"}</ckanban-ticket>" }], "phase": "final_answer" })),
    ]
    .concat();
    let p = parse_rollout(&raw);
    let e = &p.entries;
    assert_eq!((e[0]["kind"].clone(), e[0]["text"].clone()), (json!("text"), json!("Fix the header")));
    assert_eq!(e[0].get("rewind"), None);
    assert_eq!(e[1]["kind"], json!("board"));
    assert_eq!(e[2]["questions"][0]["question"], json!("Which colour?"));
    assert_eq!(p.pending["openQuestions"], json!(1));
    // The refused card is not shown; the reply's ticket block becomes its card.
    assert_eq!(e.len(), 4);
    assert_eq!(e[3]["text"], json!("Done."));
    assert_eq!(e[3]["proposal"]["title"], json!("T"));
}

#[test]
fn file_changes_show_as_edits_one_row_per_file() {
    let diff = "--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,3 @@\n fn a() {\n-    old();\n+    new();\n }\n";
    let raw = line(json!({ "type": "FileChange", "id": "exec-f", "status": "completed", "stdout": "Success.", "changes": {
        "/w/src/a.rs": { "type": "update", "unified_diff": diff, "move_path": null },
        "/w/gone.txt": { "type": "delete", "content": "bye" },
    } }));
    let p = parse_rollout(&raw);
    let labels: Vec<Value> = p.entries.iter().map(|e| e["text"].clone()).collect();
    assert_eq!(labels, vec![json!("MultiEdit: /w/src/a.rs"), json!("Delete: /w/gone.txt")]);
    assert_eq!(p.entries[1]["toolUseId"], json!("exec-f:1"));
    let t = tempfile::tempdir().unwrap();
    let f = t.path().join("r.jsonl");
    std::fs::write(&f, &raw).unwrap();
    let files = CodexFiles::new(t.path().to_path_buf());
    let d = files.tool_detail(&f, "exec-f").unwrap();
    assert_eq!(d["name"], json!("MultiEdit"));
    assert_eq!(d["input"]["edits"], json!([{ "old_string": "fn a() {\n    old();\n}", "new_string": "fn a() {\n    new();\n}" }]));
    assert_eq!(d["output"], json!("Success."));
    assert_eq!(files.tool_detail(&f, "exec-f:1").unwrap()["name"], json!("Delete"));
    assert!(files.tool_detail(&f, "exec-nope").is_none());
}

#[test]
fn tool_detail_and_search_outputs() {
    let t = tempfile::tempdir().unwrap();
    let f = t.path().join("r.jsonl");
    std::fs::write(&f, PROBE).unwrap();
    let files = CodexFiles::new(t.path().to_path_buf());
    let p = parse_rollout(PROBE);
    let id = p.entries.iter().find(|e| e["text"] == json!("Bash: echo hi")).unwrap()["toolUseId"].as_str().unwrap().to_string();
    let d = files.tool_detail(&f, &id).unwrap();
    assert_eq!((d["name"].clone(), d["input"]["command"].clone(), d["output"].clone(), d["isError"].clone()), (json!("Bash"), json!("echo hi"), json!("hi\n"), json!(false)));
    let outs = files.tool_outputs(&f).unwrap();
    assert_eq!(outs.get(&id).map(String::as_str), Some("hi\n"));
    let tool_rows = p.entries.iter().filter(|e| e["kind"] == json!("tool")).count();
    assert_eq!(outs.len(), tool_rows);
}

#[test]
fn published_pages_are_kept() {
    let raw = line(json!({ "type": "CommandExecution", "id": "exec-p", "command": ["/bin/zsh", "-lc", "ckanban artifact publish out/page.html"], "status": "completed", "exit_code": 0,
        "aggregated_output": "Published out/page.html at https://claude.ai/artifact/abc-123\n" }));
    let p = parse_rollout(&raw);
    assert_eq!(p.artifacts, vec![json!({ "url": "https://claude.ai/artifact/abc-123", "label": "page", "at": "2026-12-10T15:15:20.000Z" })]);
}

#[test]
fn the_board_cache_reads_both_folders() {
    let t = tempfile::tempdir().unwrap();
    let projects = t.path().join("claude/projects");
    std::fs::create_dir_all(projects.join("-p")).unwrap();
    std::fs::write(projects.join("-p/s1.jsonl"), format!("{}\n", json!({"type": "user", "uuid": "u1", "timestamp": "2026-01-01T00:00:00.000Z", "message": {"role": "user", "content": "hello"}}))).unwrap();
    let sessions = t.path().join("codex/sessions");
    let day = sessions.join("2026/12/10");
    std::fs::create_dir_all(&day).unwrap();
    let rollout = day.join(format!("rollout-2026-12-10T23-15-10-{PROBE_ID}.jsonl"));
    std::fs::write(&rollout, PROBE).unwrap();
    let both: Arc<dyn HistoryFiles> = Arc::new(Combined::new(vec![crate::provider::claude_files(Some(&projects)), Arc::new(CodexFiles::new(sessions.clone()))]));
    let cache = SessionCache::with_files(both.clone(), None, Arc::new(ckanban_core::time::now_ms), Arc::new(|s: &str| s.to_string()));
    // The Claude session from the scan, the Codex thread from its id's day folder.
    assert_eq!(cache.get("s1").unwrap().entries[0]["text"], json!("hello"));
    assert_eq!(cache.file(PROBE_ID), Some(rollout.clone()));
    let p = cache.get(PROBE_ID).unwrap();
    assert_eq!(p.entries.len(), parse_rollout(PROBE).entries.len());
    assert_eq!(cache.summary(PROBE_ID).unwrap()["lastMessage"]["role"], json!("assistant"));
    let bash = p.entries.iter().find(|e| e["text"] == json!("Bash: echo hi")).unwrap()["toolUseId"].as_str().unwrap().to_string();
    assert_eq!(cache.tool_detail(PROBE_ID, &bash).unwrap()["output"], json!("hi\n"));
    // The change feed names a Codex thread by its file, under Codex's folder.
    assert_eq!(both.roots(), vec![projects.clone(), sessions.clone()]);
    let parts: Vec<String> = ["2026", "12", "10", rollout.file_name().unwrap().to_str().unwrap()].iter().map(|s| s.to_string()).collect();
    assert_eq!(both.changed_under(&sessions, &parts), Some((PROBE_ID.to_string(), true)));
    assert_eq!(both.changed_under(&sessions, &parts[..3]), None);
    assert_eq!(both.changed_under(&projects, &["-p".into(), "s1.jsonl".into()]), Some(("s1".into(), true)));
    // A thread that grows is read from where it stopped.
    let more = line(json!({ "type": "AgentMessage", "id": "a-late", "content": [{ "type": "Text", "text": "later" }] }));
    let mut h = std::fs::OpenOptions::new().append(true).open(&rollout).unwrap();
    std::io::Write::write_all(&mut h, more.as_bytes()).unwrap();
    assert_eq!(cache.get(PROBE_ID).unwrap().last_message["text"], json!("later"));
}

#[test]
fn recent_threads_of_a_folder() {
    let t = tempfile::tempdir().unwrap();
    let day = t.path().join("2026/12/10");
    std::fs::create_dir_all(&day).unwrap();
    std::fs::write(day.join(format!("rollout-2026-12-10T23-15-10-{PROBE_ID}.jsonl")), PROBE).unwrap();
    let files = CodexFiles::new(t.path().to_path_buf());
    let list = files.recent("/Users/me/project", 10);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], json!(PROBE_ID));
    assert!(list[0]["firstPrompt"].as_str().unwrap().starts_with("Do exactly this"));
    assert!(files.recent("/elsewhere", 10).is_empty());
    assert_eq!(files.find(PROBE_ID), Some(day.join(format!("rollout-2026-12-10T23-15-10-{PROBE_ID}.jsonl"))));
}

fn turn_line(turn: &str, item: Value) -> String {
    format!("{}\n", json!({ "timestamp": "2026-12-10T15:15:20.000Z", "type": "event_msg", "payload": { "type": "item_completed", "turn_id": turn, "item": item } }))
}

fn said(id: &str, text: &str) -> Value {
    json!({ "type": "UserMessage", "id": id, "content": [{ "type": "text", "text": text }] })
}

fn answered(id: &str, text: &str) -> Value {
    json!({ "type": "AgentMessage", "id": id, "content": [{ "type": "Text", "text": text }] })
}

#[test]
fn the_message_that_starts_a_turn_can_be_rewound_to() {
    let raw = [
        turn_line("t1", said("u1", "first")),
        turn_line("t1", answered("a1", "one")),
        // Sent while turn t1 ran: part of it, so no rewind of its own.
        turn_line("t1", said("u2", "steer")),
        turn_line("t2", said("u3", "second")),
        turn_line("t3", said("u4", "<ckanban-context note=\"Board started work\">\nrules\n</ckanban-context>")),
    ]
    .concat();
    let p = parse_rollout(&raw);
    let e = &p.entries;
    assert_eq!((e[0]["rewind"].clone(), e[0]["turnId"].clone()), (json!(true), json!("t1")));
    assert_eq!(e[2].get("rewind"), None);
    // ...and it doesn't close a questions form the turn asked (bug t_20261215_xdgw); the turn's first message isn't one.
    assert_eq!((e[2]["steer"].clone(), e[0].get("steer"), e[3].get("steer")), (json!(true), None, None));
    assert_eq!((e[3]["rewind"].clone(), e[3]["turnId"].clone()), (json!(true), json!("t2")));
    // The board's own prompt is never a rewind point.
    assert_eq!(e[4].get("rewind"), None);
}

#[test]
fn a_copy_shows_the_original_up_to_where_it_was_made() {
    let t = tempfile::tempdir().unwrap();
    let sessions = t.path().join("sessions");
    let day = sessions.join("2026/12/10");
    std::fs::create_dir_all(&day).unwrap();
    let head = turn_line("t1", said("u1", "first")) + &turn_line("t1", answered("a1", "one"));
    let original = head.clone() + &turn_line("t2", said("u2", "second")) + &turn_line("t2", answered("a2", "two"));
    std::fs::write(day.join(format!("rollout-2026-12-10T23-15-10-{PROBE_ID}.jsonl")), &original).unwrap();
    let meta = json!({ "timestamp": "2026-12-11T03:46:41.755Z", "type": "session_meta", "payload": {
        "id": "01a26335-d3d5-7df1-9e01-3f5ed112b2b9", "forked_from_id": PROBE_ID,
        "history_base": { "thread_id": PROBE_ID, "end_ordinal_exclusive": 2, "end_byte_offset": head.len() } } });
    let copy = format!("{meta}\n") + &turn_line("t9", said("u9", "after the copy"));
    let files = CodexFiles::new(sessions.clone());
    let mut r = files.reader();
    r.feed(copy.as_bytes());
    let p = r.result();
    let texts: Vec<&str> = p.entries.iter().map(|e| e["text"].as_str().unwrap_or("")).collect();
    assert_eq!(texts, vec!["first", "one", "after the copy"]);
    // The original's turns stay rewind points in the copy (the copy has them too).
    assert_eq!(p.entries[0]["turnId"], json!("t1"));
    assert_eq!(p.entries[2]["turnId"], json!("t9"));
    // Each names the thread whose turn it is when that isn't the copy's own.
    assert_eq!(p.entries[0]["turnThread"], json!(PROBE_ID));
    assert!(p.entries[2].get("turnThread").is_none());
    // An original that can't be found: the copy shows from its own start.
    let gone = CodexFiles::new(t.path().join("elsewhere"));
    let mut r = gone.reader();
    r.feed(copy.as_bytes());
    assert_eq!(r.result().entries.len(), 1);
}

#[test]
fn a_forms_local_photo_shows_as_the_copy_the_tool_saved() {
    let saved = format!("{}.png", "c".repeat(32));
    let board = format!("/api/attachments/{}.jpg", "d".repeat(32));
    let answer = format!("Shown to the user as a form. End your turn and wait for their reply.\n{}", crate::tickets::photos::photo_saved_line("/Users/me/shot one.png", &saved));
    let ask = |id: &str, result: Value| {
        line(json!({ "type": "McpToolCall", "id": id, "server": "ckanban", "tool": "ask_questions", "arguments": { "questions": [
            { "question": "This one?", "options": ["Yes", "No"], "images": ["/Users/me/shot one.png", board, "/Users/me/never-saved.png"] },
            { "question": "No photo?", "options": ["Yes", "No"] },
        ] }, "status": "completed", "result": result }))
    };
    let raw = [ask("c1", json!({ "content": [{ "type": "text", "text": answer }] })), ask("c2", json!({ "content": [] }))].concat();
    let p = parse_rollout(&raw);
    // The path becomes the copy; a path with no copy is left out, so no path on this Mac reaches the page.
    assert_eq!(p.entries[0]["questions"][0]["images"], json!([format!("/api/attachments/{saved}"), board]));
    assert_eq!(p.entries[0]["questions"][1].get("images"), None);
    assert!(!p.entries[0].to_string().contains("/Users/me"));
    // Without the tool's answer only the board link shows.
    assert_eq!(p.entries[1]["questions"][0]["images"], json!([board]));
}

#[test]
fn paired_compaction_survives_metadata_and_incremental_reads() {
    let marker = r#"{"timestamp":"2026-12-18T16:01:27.829Z","type":"compacted","payload":{}}
"#;
    let metadata = r#"{"type":"world_state","payload":{}}
{"type":"turn_context","payload":{"turn_id":"turn"}}
{"type":"event_msg","payload":{"type":"thread_settings_applied"}}
{"type":"event_msg","payload":{"type":"token_count"}}
"#;
    let completion = r#"{"timestamp":"2026-12-18T16:01:27.833Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"turn","item":{"type":"ContextCompaction","id":"first"}}}
"#;
    let mut reader = RolloutParser::new();
    reader.feed(marker.as_bytes());
    let first = reader.result();
    assert_eq!(first.entries.len(), 1);
    assert_eq!(first.entries[0]["text"], "Conversation compacted");
    reader.feed(metadata.as_bytes());
    reader.feed(completion.as_bytes());
    assert_eq!(reader.result().entries, first.entries);
    let pair = format!("{marker}{metadata}{completion}");
    assert_eq!(parse_rollout(&pair).entries, first.entries);
    assert_eq!(parse_rollout(completion).entries[0]["uuid"], "first");

    let next = line(json!({"type":"ContextCompaction","id":"next"}));
    assert_eq!(parse_rollout(&format!("{pair}{next}")).entries.len(), 2);
    assert_eq!(parse_rollout(&format!("{pair}{marker}{next}")).entries.len(), 2);
    for boundary in [line(json!({"type":"Reasoning"})), "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n".into()] {
        assert_eq!(parse_rollout(&format!("{marker}{boundary}{next}")).entries.len(), 2);
    }
}

#[test]
fn subagent_activity_tracks_each_thread_across_refreshes() {
    let activity = |id: &str, thread: &str, kind: &str| line(json!({
        "type":"SubAgentActivity", "id":id, "agent_thread_id":thread,
        "agent_path":format!("/root/{thread}"), "kind":kind
    }));
    let mut parser = RolloutParser::new();
    parser.lines(&activity("a", "review", "started"));
    let live = parser.result();
    assert_eq!(live.entries[0]["kind"], "agent");
    parser.lines(&activity("b", "test", "started"));
    parser.lines(&activity("c", "review", "completed"));
    let saved = parser.result();
    assert_eq!(saved.entries.len(), 2);
    assert_eq!(live.entries[0]["agent"]["status"], "running");
    assert_eq!(saved.entries[0]["agent"]["description"], "review");
    assert_eq!(saved.entries[0]["agent"]["status"], "done");
    assert_eq!(saved.entries[1]["agent"]["status"], "running");
}

#[test]
fn another_tickets_message_leaves_a_codex_form_open() {
    let ask = line(json!({ "type": "McpToolCall", "id": "c1", "server": "ckanban", "tool": "ask_questions", "arguments": { "questions": [{ "question": "Which colour?", "options": ["Red", "Blue"] }] }, "status": "completed", "result": { "content": [] } }));
    let msg = |text: &str| line(json!({ "type": "UserMessage", "id": "m1", "content": [{ "type": "text", "text": text }] }));
    let open = |text: &str| parse_rollout(&format!("{ask}{}", msg(text))).pending["openQuestions"].clone();
    let from = "Message from ticket t_20261224_abcd (\"Other\"): News.";
    assert_eq!(open(&format!("{from}\n\n<ckanban-context note=\"Questions form still open\">\nIt is open.\n</ckanban-context>")), json!(1));
    assert_eq!(open(from), json!(0), "written before the rule");
    let passed = "Message from @pip on the Chat page: News.";
    assert_eq!(open(&format!("{passed}\n\n<ckanban-context note=\"Questions form still open\">\nIt is open.\n</ckanban-context>")), json!(1));
    assert_eq!(open(passed), json!(0));
    assert_eq!(open("Take red"), json!(0));
}

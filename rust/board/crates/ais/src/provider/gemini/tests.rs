//! Gemini's dialect, the shared ACP translator and the history reader against what agy 1.5.28 really sent and stored
//! (`fixtures/`: the probe's capture, paths shortened, no tokens).

use serde_json::{Value, json};

use super::history::{GeminiFiles, TranscriptParser, calls, parse_transcript, step_output, user_request};
use super::*;
use crate::provider::acp::translate::Translator;
use crate::provider::history::HistoryFiles;
use crate::runs::activity::summarize_event;

const UPDATES: &str = include_str!("fixtures/acp-updates.jsonl");
const TRANSCRIPT: &str = include_str!("fixtures/transcript_full.jsonl");

fn d() -> GeminiDialect {
    GeminiDialect::new("agy")
}

#[test]
fn a_real_prompt_reads_like_a_claude_run() {
    let d = d();
    let mut t = Translator::new("gemini");
    let init = t.init("e1fac750", &json!({ "models": { "currentModelId": "gemini-4-hydrogen-high" } }), "/w");
    assert_eq!(init["subtype"], "init");
    assert_eq!(init["provider"], "gemini");
    assert_eq!(init["session_id"], "e1fac750");
    let mut events = Vec::new();
    for l in UPDATES.lines() {
        let m: Value = serde_json::from_str(l).unwrap();
        if let Some(u) = m.pointer("/params/update") {
            events.extend(t.update(&d, u));
        } else if let Some(r) = m.get("result") {
            events.extend(t.result(r));
        }
    }
    // The capture's second prompt ("4242") ends here.
    events.extend(t.result(&json!({ "stopReason": "end_turn" })));
    let tools: Vec<(String, Value)> = events.iter().flat_map(|e| e.pointer("/message/content").and_then(Value::as_array).cloned().unwrap_or_default()).filter(|b| b["type"] == "tool_use").map(|b| (b["name"].as_str().unwrap().to_string(), b["input"].clone())).collect();
    let names: Vec<&str> = tools.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, vec!["Read", "Bash", "Write", "mcp__tiny__ping"]);
    assert_eq!(tools[1].1, json!({ "command": "echo hi-from-shell" }));
    assert_eq!(tools[2].1["content"], "4242");
    let results: Vec<&Value> = events.iter().filter(|e| e.pointer("/message/content/0/type") == Some(&json!("tool_result"))).collect();
    assert_eq!(results.len(), 4);
    assert_eq!(results[3]["message"]["content"][0]["content"], "PONG-abc");
    assert!(results[1]["message"]["content"][0]["content"].as_str().unwrap().contains("hi-from-shell"));
    assert_eq!(summarize_event(events.iter().find(|e| e.pointer("/message/content/0/name") == Some(&json!("Bash"))).unwrap(), false).as_deref(), Some("Running echo"));
    // The draft streams; the answer is one assistant text, and the prompt's end is a result with usage.
    assert!(events.iter().any(|e| e["type"] == "stream_event" && e["event"]["type"] == "message_start"));
    let last = events.iter().find(|e| e["type"] == "result").unwrap();
    assert_eq!(last["subtype"], "success");
    assert!(last["result"].as_str().unwrap().contains("PONG-abc"));
    assert_eq!(last["usage"]["input_tokens"], 20195);
    assert_eq!(last["usage"]["output_tokens"], 709 + 185);
    let texts: Vec<&Value> = events.iter().filter(|e| e["type"] == "assistant" && e["message"]["content"][0]["type"] == "text").collect();
    assert_eq!(texts.len(), 2, "the answer, then the second prompt's");
    assert_eq!(events.last().unwrap()["result"], "4242");
    // agy's `usage_update`s are the context use (the opening `used: 0` left out), quiet on the card.
    let ctx: Vec<&Value> = events.iter().filter(|e| e["subtype"] == "context_usage").collect();
    assert!(!ctx.is_empty());
    assert!(ctx.iter().all(|e| e["used"].as_u64().unwrap() > 0 && e["window"] == 1048576 && e["provider"] == "gemini" && e["session_id"] == "e1fac750"));
    assert_eq!(ctx[0]["used"], 11621);
    assert_eq!(summarize_event(ctx[0], false), None);
    // The run's final text is the last message.
    let p = crate::provider::acp::AcpProvider::new(GeminiDialect::new("agy"));
    use crate::provider::Provider;
    assert_eq!(p.conversation_id(std::slice::from_ref(&init)).as_deref(), Some("e1fac750"));
    assert!(p.conversation_started(&[init]));
}

#[test]
fn a_cancelled_prompt_and_a_failed_one() {
    let d = d();
    let mut t = Translator::new("gemini");
    t.init("s", &Value::Null, "/w");
    let call = json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "name": "run_command", "args": { "CommandLine": "sleep 60" }, "status": "in_progress", "kind": "execute", "title": "sleep 60" });
    assert_eq!(t.update(&d, &call).len(), 1);
    let failed = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "failed", "kind": "execute", "name": "run_command", "args": { "CommandLine": "sleep 60" } });
    let ev = t.update(&d, &failed);
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0]["message"]["content"][0]["is_error"], true);
    // A late update of a finished call is left out.
    assert!(t.update(&d, &failed).is_empty());
    let r = t.result(&json!({ "stopReason": "cancelled" }));
    assert_eq!(r.last().unwrap()["is_error"], false);
    assert_eq!(r.last().unwrap()["subtype"], "error_during_execution");
    let r = t.result(&json!({ "stopReason": "refusal" }));
    assert_eq!(r.last().unwrap()["is_error"], true);
    let quota = "You've reached your quota limit. Resets in 2h30m0s.";
    let r = t.failed(quota, Some("limit"));
    assert_eq!(r[0]["error_kind"], "limit");
    let p = crate::provider::acp::AcpProvider::new(GeminiDialect::new("agy"));
    use crate::provider::Provider;
    let hit = p.limit(&r, "").unwrap();
    assert_eq!(hit.message, quota);
    let wait = hit.resets_at_ms.unwrap() - ckanban_core::time::now_ms();
    assert!((wait - 9_000_000.0).abs() < 60_000.0);
    let busy = t.failed("Our servers are experiencing high traffic right now, please try again in a minute.", Some("transient"));
    assert!(p.transient_error(&busy, "").is_some());
    assert!(p.limit(&busy, "").is_none());
    assert!(p.conversation_missing("Session not found: 5f0c", &[]));
    assert!(p.conversation_missing("Failed to read session 5f0c; retry, or load it with session/load", &[]));
}

#[test]
fn models_and_efforts() {
    let out = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n";
    let (signed, models) = read_models(out);
    assert_eq!(signed, Some(true));
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "gemini-4-hydrogen");
    assert_eq!(models[0].label, "Gemini 4 Hydrogen");
    assert_eq!(models[0].efforts, vec!["low", "medium", "high", "xhigh"]);
    assert_eq!(models[0].default_effort.as_deref(), Some("high"));
    assert!(models[0].default);
    let (signed, models) = read_models("Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.");
    assert_eq!(signed, Some(false));
    assert!(models.is_empty());

    let d = d();
    let avail: Vec<String> = ["gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"].iter().map(|s| s.to_string()).collect();
    let cur = Some("gemini-4-hydrogen-high");
    assert_eq!(d.model_id(Some("gemini-4-hydrogen"), Some("low"), &avail, cur).as_deref(), Some("gemini-4-hydrogen-low"));
    assert_eq!(d.model_id(Some("gemini-4-hydrogen"), None, &avail, cur).as_deref(), Some("gemini-4-hydrogen-high"));
    assert_eq!(d.model_id(Some("gemini-4-hydrogen-medium"), None, &avail, cur).as_deref(), Some("gemini-4-hydrogen-medium"));
    assert_eq!(d.model_id(None, Some("xhigh"), &avail, cur).as_deref(), Some("gemini-4-hydrogen-xhigh"));
    assert_eq!(d.model_id(None, None, &avail, cur), None);
    assert_eq!(d.model_id(Some("default"), Some("max"), &avail, cur), None);
    assert_eq!(d.args(true), vec!["acp", "--dangerously-skip-permissions"]);
    assert_eq!(d.args(false), vec!["acp"]);
    assert!(d.setup_hint("Authentication required").unwrap().contains("agy"));
    assert!(d.setup_hint("failed to start agy: No such file").unwrap().contains("isn't installed"));
    assert!(d.setup_hint("Unknown model ID: x").is_none());
    assert_eq!(reset_of("Resets in 45m.", 1000.0), Some(1000.0 + 2_700_000.0));
    assert!(d.limit("You have exhausted your quota on this model.", 0.0).is_some_and(|h| h.resets_at_ms.is_none()));
}

#[test]
fn the_stored_transcript_reads_as_a_chat() {
    let p = parse_transcript(TRANSCRIPT);
    let e = &p.entries;
    let kinds: Vec<String> = e.iter().map(|x| format!("{}:{}", x["role"].as_str().unwrap(), x["kind"].as_str().unwrap())).collect();
    assert_eq!(kinds[0], "user:text");
    assert!(e[0]["text"].as_str().unwrap().starts_with("Do these in order"));
    assert!(!e[0]["text"].as_str().unwrap().contains("ADDITIONAL_METADATA"));
    let tools: Vec<&str> = e.iter().filter(|x| x["kind"] == "tool").map(|x| x["text"].as_str().unwrap()).collect();
    assert_eq!(tools.len(), 5, "{tools:?}");
    assert!(tools[1].contains("echo hi-from-shell"), "{tools:?}");
    // The cancelled `sleep 60` is a failed step.
    let sleep = e.iter().find(|x| x["kind"] == "tool" && x["text"].as_str().unwrap().contains("sleep")).unwrap();
    assert_eq!(sleep["error"], true);
    let answers: Vec<&str> = e.iter().filter(|x| x["role"] == "assistant" && x["kind"] == "text").filter_map(|x| x["text"].as_str()).collect();
    assert!(answers.contains(&"4242") && answers.contains(&"yes"), "{answers:?}");
    // Fed in pieces, the same chat.
    let mut parser = TranscriptParser::new();
    for chunk in TRANSCRIPT.as_bytes().chunks(97) {
        parser.feed(chunk);
    }
    assert_eq!(parser.result().entries.len(), p.entries.len());
    // One call in full, and every output for search.
    let all = calls(TRANSCRIPT);
    assert_eq!(all[3].name, "mcp__tiny__ping");
    assert_eq!(all[3].output, "PONG-abc");
    assert_eq!(all[1].id, "step-3:0");
    assert_eq!(step_output("Created At: x\nCompleted At: y\nok\nmore"), "ok\nmore");
    assert_eq!(user_request("<USER_REQUEST>\nhi\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>"), "hi");
}

#[test]
fn transcripts_are_found_by_id_and_changes_mapped_back() {
    let t = tempfile::tempdir().unwrap();
    let id = "e1fac750-a12e-437d-a8cd-5be62c45a6f4";
    let logs = t.path().join(id).join(".system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(logs.join("transcript.jsonl"), TRANSCRIPT).unwrap();
    let files = GeminiFiles::new_for_tests(t.path().to_path_buf());
    assert_eq!(files.find(id), Some(logs.join("transcript.jsonl")));
    std::fs::write(logs.join("transcript_full.jsonl"), TRANSCRIPT).unwrap();
    assert_eq!(files.find(id), Some(logs.join("transcript_full.jsonl")));
    assert_eq!(files.find("../etc"), None);
    assert!(files.scan().is_empty());
    let parts = |p: &[&str]| p.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(files.changed(&parts(&[id, ".system_generated", "logs", "transcript_full.jsonl"])), Some((id.to_string(), true)));
    assert_eq!(files.changed(&parts(&[id, ".system_generated", "steps", "4"])), None);
    let detail = files.tool_detail(&logs.join("transcript_full.jsonl"), "step-7:0").unwrap();
    assert_eq!(detail["name"], "mcp__tiny__ping");
    assert_eq!(detail["output"], "PONG-abc");
    // 5 calls; the fixture joins two sessions, whose first steps share their ids.
    assert_eq!(files.tool_outputs(&logs.join("transcript_full.jsonl")).unwrap().len(), 4);
}

#[test]
fn agy_usage_becomes_the_share_used_of_each_weekly_bucket() {
    use crate::provider::acp::usage::Poll;
    // What agy 1.5.28 printed on this Mac (descriptions shortened).
    let real = r#"{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-17T20:03:27Z\n","command":{"name":"usage","data":{"description":"d","groups":[{"name":"Gemini Models","description":"d","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"d","window":"weekly","remaining_fraction":0.7892760038375854,"reset_time":"2026-12-17T20:03:27Z"}]}]}}}"#;
    let Poll::Plan { plan, windows } = read_usage(real) else { panic!("no plan") };
    assert_eq!(plan, None);
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0].id, "gemini-weekly");
    assert_eq!(windows[0].label, "weekly");
    assert_eq!(windows[0].window_minutes, Some(10080));
    assert_eq!(windows[0].used_percent, 21.07);
    assert_eq!(windows[0].resets_at_ms.map(ckanban_core::time::iso).as_deref(), Some("2026-12-17T20:03:27.000Z"));
    // Two model groups: each label names its group.
    let two = r#"{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"a","window":"weekly","remaining_fraction":0}]},{"name":"Other","buckets":[{"id":"b","window":"weekly","remaining_fraction":1}]}]}}}"#;
    let Poll::Plan { windows, .. } = read_usage(two) else { panic!("no plan") };
    assert_eq!((windows[0].label.as_str(), windows[0].used_percent), ("Gemini Models weekly", 100.0));
    assert_eq!((windows[1].label.as_str(), windows[1].used_percent), ("Other weekly", 0.0));
    assert_eq!(read_usage("Error: Please sign in to view your usage."), Poll::SignedOut);
    assert_eq!(read_usage("connection refused"), Poll::NoAnswer);
    let d = GeminiDialect::new("agy");
    assert_eq!(d.usage_args(), Some(vec!["usage", "--json"]));
    assert!(crate::provider::Provider::capabilities(&crate::provider::acp::AcpProvider::new(d)).usage_meter);
}

/// The card's last message: agy stamps a step when it starts, so the answer that ends the transcript takes the file's
/// last change (a card showed 03:38:46 for an answer written at 03:39:01).
#[test]
fn the_last_answer_is_timed_by_the_transcripts_last_change() {
    use crate::sessions::cache::SessionCache;
    use std::sync::Arc;
    let t = tempfile::tempdir().unwrap();
    let id = "e1fac750-a12e-437d-a8cd-5be62c45a6f4";
    let logs = t.path().join(id).join(".system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let file = logs.join("transcript_full.jsonl");
    std::fs::write(&file, TRANSCRIPT).unwrap();
    let written = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ckanban_core::time::parse_date("2026-12-10T20:04:28.900Z").unwrap() as u64);
    std::fs::File::options().write(true).open(&file).unwrap().set_modified(written).unwrap();
    let cache = SessionCache::with_files(Arc::new(GeminiFiles::new_for_tests(t.path().to_path_buf())), None, Arc::new(ckanban_core::time::now_ms), Arc::new(|s: &str| s.to_string()));
    let last = &cache.summary(id).unwrap()["lastMessage"];
    assert_eq!((last["text"].as_str(), last["at"].as_str()), (Some("yes"), Some("2026-12-10T20:04:28Z")));
    // Read whole, as the chat search reads it, nothing changes.
    assert_eq!(parse_transcript(TRANSCRIPT).last_message["at"], "2026-12-10T20:04:13Z");
}

/// A chat guest's Gemini writes only its own folder: the shared cache folders hold programs the user runs later. The
/// conversations already there are closed to it, but for the one it resumes.
#[test]
fn a_guest_writes_only_geminis_own_folder_and_reads_no_other_conversation() {
    let own = GeminiDialect::new("agy").own(&RunSetup::default(), None);
    assert_eq!(own.write, vec![ckanban_core::home::home_dir().join(".gemini")]);
    let t = tempfile::tempdir().unwrap();
    for f in ["brain/0c3831d0-16b7-41bd-ba06-529df33a0624", "brain/e1fac750-a12e-437d-a8cd-5be62c45a6f4", "conversations/10643b32-6fa5-4d67-811f-445ac7f4b244.db"] {
        std::fs::create_dir_all(t.path().join(f)).unwrap();
    }
    let dir = wall::escaped(&wall::real(t.path()));
    assert_eq!(other_conversations(t.path(), Some("e1fac750-a12e-437d-a8cd-5be62c45a6f4")), Some(format!("^{dir}/(annotations|brain|conversations|implicit)/(0c3831d0|10643b32)")));
    assert_eq!(other_conversations(&t.path().join("none"), None), None);
}

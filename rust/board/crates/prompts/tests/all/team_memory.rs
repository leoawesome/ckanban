//! The shared memory (`team::memory`): the one-time moves into it, what a run gets, the routes of the Memory page, the
//! log of changes, and a teammate's own lines when it is renamed, deleted and put back.

use std::fs;
use std::path::Path;

use ckanban_board_prompts::team::layers::Level;
use ckanban_board_prompts::team::notes::{Scope, parse_notes};
use ckanban_board_prompts::team::{Team, facts, memory, routes};
use ckanban_core::DataDir;
use serde_json::{Value, json};

struct World {
    _tmp: tempfile::TempDir,
    team: Team,
    dir: DataDir,
}

fn world(boards: &[&str]) -> World {
    let tmp = tempfile::tempdir().unwrap();
    for b in boards {
        fs::create_dir_all(tmp.path().join(format!("profiles/{b}/huddle-notes"))).unwrap();
        fs::write(tmp.path().join(format!("profiles/{b}/profile.json")), json!({ "name": b, "slug": b, "path": "/tmp/x", "createdAt": "2026-11-01T00:00:00.000Z" }).to_string()).unwrap();
    }
    fs::create_dir_all(tmp.path().join("huddle-notes")).unwrap();
    World { team: Team::new(tmp.path()), dir: DataDir::new(tmp.path().to_path_buf()), _tmp: tmp }
}

impl World {
    fn put(&self, f: &str, text: &str) {
        fs::write(self.dir.root.join(f), text).unwrap();
    }
    fn get(&self, f: &str) -> String {
        fs::read_to_string(self.dir.root.join(f)).unwrap_or_default()
    }
    fn has(&self, f: &str) -> bool {
        self.dir.root.join(f).exists()
    }
    fn texts(&self, f: &str) -> Vec<String> {
        parse_notes(&self.get(f)).into_iter().map(|n| n.text).collect()
    }
    fn facts(&self, scope: Scope) -> Vec<facts::Fact> {
        facts::read(&facts::file(&self.dir, "b", scope)).unwrap()
    }
    /// `chat`: None is the page, Some(None) a quick chat, Some(Some(ticket)) a ticket's run or chat.
    fn call_as(&self, method: &str, path: &str, body: Value, chat: Option<Option<&str>>) -> (u16, Value) {
        let parts: Vec<String> = format!("profiles/b/memory{path}").split('/').map(String::from).collect();
        assert!(routes::claims(method, &parts));
        let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
        let a = routes::answer(&self.team, &routes::Call { method, parts: &parts, scope: None, by_ai: chat.is_some(), ticket: chat.flatten().map(String::from), by: None, body: &body });
        (a.status, a.value)
    }
    fn call(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        self.call_as(method, path, body, None)
    }
}

const RULES: &str = "profiles/b/learned-rules.md";
const ALL: &str = "profiles/b/huddle-notes/_all.md";

fn backups(w: &World) -> Vec<std::path::PathBuf> {
    fs::read_dir(w.dir.root.join("profiles/b/memory-backup")).map(|r| r.flatten().map(|e| e.path()).collect()).unwrap_or_default()
}

#[test]
fn the_boards_notes_for_all_move_into_its_file_once_by_date_without_repeats() {
    let w = world(&["b"]);
    let rules = "# Lessons learned on this board\n<!-- x -->\n\n- Newest <!-- from @board, 2026-12-10, for runs with you -->\n- Run the tests <!-- from @board, 2026-12-01, for all runs -->\n- Oldest <!-- from @board, 2026-11-01 -->\n";
    let all = "# Huddle notes: all roles, this repo\n<!-- Newest first. -->\n\n- Middle <!-- from @qa, 2026-12-05, huddle h_a -->\n- run the  TESTS <!-- by you, 2026-12-09 -->\n- No date <!-- by you -->\n* A star line Leo typed\nFree text.\n";
    w.put(RULES, rules);
    w.put(ALL, all);
    assert_eq!(memory::move_shared(&w.dir, "b").unwrap(), 4);
    assert!(!w.has(ALL));
    assert_eq!(w.texts(RULES), ["Newest", "Middle", "Run the tests", "Oldest", "No date", "A star line Leo typed", "Free text."]);
    let md = w.get(RULES);
    assert!(md.contains("- Middle <!-- from @qa, 2026-12-05, huddle h_a, for all runs -->") && md.contains("- Free text. <!-- older line, for all runs -->"), "{md}");
    assert!(md.contains("- Newest <!-- from @board, 2026-12-10, for runs with you -->"), "the board's own lines are as they were: {md}");
    let b = backups(&w);
    assert_eq!(b.len(), 1);
    assert_eq!((fs::read_to_string(b[0].join("_all.md")).unwrap(), fs::read_to_string(b[0].join("learned-rules.md")).unwrap()), (all.to_string(), rules.to_string()));
    // Again: nothing to do.
    assert_eq!(memory::move_shared(&w.dir, "b").unwrap(), 0);
    assert_eq!((w.get(RULES), backups(&w).len()), (md, 1));
}

#[test]
fn a_move_stopped_anywhere_is_finished_by_the_next_one() {
    let rules = "- A <!-- from @board, 2026-12-02, for all runs -->\n";
    let all = "- B <!-- by you, 2026-12-01 -->\n";
    let done = {
        let w = world(&["b"]);
        w.put(RULES, rules);
        w.put(ALL, all);
        memory::move_shared(&w.dir, "b").unwrap();
        w.get(RULES)
    };
    // Stopped after the backup, and after the merged file was written but before the old one went.
    for merged in [false, true] {
        let w = world(&["b"]);
        fs::create_dir_all(w.dir.root.join("profiles/b/memory-backup/one")).unwrap();
        w.put("profiles/b/memory-backup/one/learned-rules.md", rules);
        w.put("profiles/b/memory-backup/one/_all.md", all);
        w.put(RULES, if merged { &done } else { rules });
        w.put(ALL, all);
        memory::move_shared(&w.dir, "b").unwrap();
        assert_eq!(w.get(RULES), done);
        assert!(!w.has(ALL));
        assert_eq!(backups(&w).len(), 1, "the first backup, with the board's file from before, is kept");
        assert_eq!(w.get("profiles/b/memory-backup/one/learned-rules.md"), rules);
    }
    // Stopped in the middle of the backup: that folder isn't whole, so a new one is made.
    let w = world(&["b"]);
    fs::create_dir_all(w.dir.root.join("profiles/b/memory-backup/half")).unwrap();
    w.put("profiles/b/memory-backup/half/learned-rules.md", rules);
    w.put(RULES, rules);
    w.put(ALL, all);
    memory::move_shared(&w.dir, "b").unwrap();
    assert_eq!((w.get(RULES), backups(&w).len()), (done, 2));
}

#[test]
fn a_board_file_that_cant_be_read_is_never_written_over() {
    let w = world(&["b"]);
    fs::write(w.dir.root.join(RULES), [0xff, 0xfe, b'x']).unwrap();
    w.put(ALL, "- B <!-- by you -->\n");
    assert!(memory::move_shared(&w.dir, "b").is_err());
    assert_eq!(fs::read(w.dir.root.join(RULES)).unwrap(), [0xff, 0xfe, b'x']);
    assert!(w.has(ALL));
    assert!(memory::for_run(&w.dir, "b", "claude", None, false).contains("- B"), "runs still get the lines of a board that couldn't move");
    assert_eq!(w.call("POST", "", json!({ "text": "New" })).0, 500);
}

fn fact(id: &str, topic: &str, title: &str, text: &str) -> Value {
    json!({ "id": id, "topic": topic, "title": title, "text": text, "by": "you", "date": "2026-12-01" })
}

#[test]
fn a_run_gets_the_rules_in_full_and_only_the_titles_of_the_facts() {
    let w = world(&["b", "c"]);
    w.put(RULES, "- Board line <!-- from @board, 2026-12-01, for all runs -->\n- Say it plainly <!-- from @board, 2026-12-01, for runs with you -->\n");
    w.put("profiles/c/learned-rules.md", "- Other board <!-- from @board, 2026-12-01 -->\n");
    w.put("huddle-notes/_all.md", "- Everywhere <!-- by you -->\n- board LINE <!-- by you -->\n");
    w.put("profiles/b/memory-facts.json", &json!({ "version": 1, "facts": [fact("f_1", "Prices", "Stone tops", "Two kinds only."), fact("f_2", "Shop", "Opening hours", "Nine to six."), fact("f_3", "prices", "Delivery", "Free.")] }).to_string());
    w.put("memory-facts.json", &json!({ "version": 1, "facts": [fact("f_9", "Mac", "Which shell", "zsh.")] }).to_string());
    let got = memory::for_run(&w.dir, "b", "codex", None, true);
    let lines: Vec<&str> = got.lines().filter(|l| l.starts_with("- ")).collect();
    assert_eq!(lines, ["- Board line", "- Say it plainly", "- Everywhere", "- [f_1] Stone tops", "- [f_3] Delivery", "- [f_2] Opening hours", "- [f_9] Which shell"]);
    assert!(got.contains("# Lessons learned on this board\n") && got.contains("# Facts the board knows\n") && got.contains("open_memory") && got.contains("\n\nPrices\n- [f_1]"), "{got}");
    assert!(!got.contains("Two kinds only") && !got.contains("Other board"), "{got}");
    assert_eq!(memory::for_run(&w.dir, "b", "claude", None, true), got, "this project has no memory of Claude's own");
    let alone = memory::for_run(&w.dir, "b", "codex", None, false);
    assert!(!alone.contains("Say it plainly") && alone.contains("- Board line") && alone.contains("[f_1]"), "{alone}");
    assert_eq!(memory::for_run(&world(&["b"]).dir, "b", "codex", None, true), "");
    // The cap counts the lines this run may get.
    let many: String = (0..40).map(|i| format!("- Line {i} <!-- from @board, 2026-12-01, {} -->\n", if i < 5 { "for runs with you" } else { "for all runs" })).collect();
    w.put(RULES, &many);
    let got = memory::for_run(&w.dir, "b", "codex", None, false);
    assert!(got.contains("- Line 5\n") && got.contains("- Line 34\n") && !got.contains("- Line 35") && !got.contains("- Line 4\n"), "{got}");
}

/// The time zone counts for the whole process, so the line is saved in a process of its own. Its zone is 23:59 ahead of
/// UTC: there the local day differs from the UTC one at any hour this runs (but for one minute).
#[test]
fn a_saved_line_gets_the_day_where_the_board_runs() {
    if std::env::var_os("CKANBAN_TEST_LOCAL_DAY").is_none() {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "team_memory::a_saved_line_gets_the_day_where_the_board_runs", "--nocapture"])
            .env("CKANBAN_TEST_LOCAL_DAY", "1")
            .env("TZ", "<+2359>-23:59")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success() && said.contains("1 passed"), "{said}{}", String::from_utf8_lossy(&out.stderr));
        return;
    }
    let ahead = || ckanban_core::time::iso(ckanban_core::time::now_ms() + ((23 * 60 + 59) * 60_000) as f64)[..10].to_string();
    let w = world(&["b"]);
    let before = ahead();
    let rule = w.call("POST", "", json!({ "kind": "rule", "text": "Say the price first.", "scope": "board" }));
    let fact = w.call("POST", "", fact("", "Shop", "Opening hours", "Nine to five."));
    let days = [before, ahead()];
    for (status, v) in [rule, fact] {
        assert_eq!(status, 201, "{v}");
        let day = v["date"].as_str().unwrap_or_default();
        assert!(days.iter().any(|d| d == day), "saved as {day}, the local day is {}", days[0]);
    }
}

#[test]
fn a_run_s_memory_is_the_one_of_who_sits_there_else_of_its_ai() {
    assert_eq!(memory::whose(Some("designer"), "codex"), "designer");
    assert_eq!(memory::whose(None, "codex"), "codex");
    assert_eq!(memory::whose(Some("../x"), "claude"), "claude");
}

#[test]
fn the_memory_routes_list_add_edit_and_forget_rules() {
    let w = world(&["b"]);
    w.put(RULES, "- From a ticket <!-- from @board, 2026-12-10, ticket t_20261210_ab, for runs with you -->\n- From before <!-- from @board, 2026-11-01, for all runs -->\n- By hand\n");
    w.put("huddle-notes/_all.md", "- From a meeting <!-- from @qa, 2026-11-10, huddle h_a -->\n");
    let (s, v) = w.call("GET", "", Value::Null);
    assert_eq!(s, 200);
    assert_eq!((&v["cap"], &v["ruleMax"], &v["facts"], &v["claude"]), (&json!(30), &json!(200), &json!([]), &json!([])));
    let l = v["rules"].as_array().unwrap();
    assert_eq!(l.iter().map(|x| (x["text"].as_str().unwrap(), x["scope"].as_str().unwrap(), x["source"]["kind"].as_str().unwrap(), x["withUser"].as_bool().unwrap())).collect::<Vec<_>>(), [
        ("From a ticket", "board", "ticket", true),
        ("From before", "board", "older", false),
        ("By hand", "board", "older", false),
        ("From a meeting", "all", "meeting", false),
    ]);
    assert_eq!(l[0]["source"], json!({ "kind": "ticket", "by": "board", "ticket": "t_20261210_ab", "huddle": null }));
    assert_eq!(l[3]["source"], json!({ "kind": "meeting", "by": "qa", "ticket": null, "huddle": "h_a" }));

    // Add: at the top, by the user, for every run.
    let (s, a) = w.call("POST", "", json!({ "text": " New \n line ", "scope": "all" }));
    assert_eq!((s, a["text"].as_str(), a["source"]["kind"].as_str(), a["kind"].as_str(), a["moved"].clone()), (201, Some("New line"), Some("user"), Some("rule"), json!([])));
    assert_eq!(w.texts("huddle-notes/_all.md"), ["New line", "From a meeting"]);
    assert_eq!(w.call("POST", "", json!({ "text": "new LINE" })).0, 409);

    // Edit: place, date and source stay; the old id is gone.
    let id = l[0]["id"].as_str().unwrap();
    let (s, e) = w.call("PUT", &format!("/{id}"), json!({ "text": "Better words" }));
    assert_eq!(s, 200, "{e}");
    assert!(w.get(RULES).contains("- Better words <!-- from @board, 2026-12-10, ticket t_20261210_ab, for runs with you -->\n- From before"));
    assert_eq!(w.call("PUT", &format!("/{id}"), json!({ "text": "Again" })).0, 404);
    let id = e["id"].as_str().unwrap();
    assert_eq!(w.call("PUT", &format!("/{id}"), json!({ "withUser": false })).1["withUser"], false);
    assert_eq!(w.call("PUT", &format!("/{id}"), json!({ "text": "From before" })).0, 409);

    // Forget. Everything so far is in the log, each with the file as it was.
    let before = w.get(RULES);
    let (s, gone) = w.call("DELETE", &format!("/{id}"), Value::Null);
    assert_eq!((s, w.texts(RULES)), (200, vec!["From before".to_string(), "By hand".into()]));
    assert_eq!(w.call("DELETE", &format!("/{id}"), Value::Null).0, 404);
    let log = memory::changes(&w.dir);
    assert_eq!(log.iter().map(|c| c["kind"].as_str().unwrap()).collect::<Vec<_>>(), ["added", "edited", "edited", "forgot"]);
    let last = log.last().unwrap();
    assert_eq!((&last["id"], &last["old"], &last["by"], &last["slug"]), (&gone["changeId"], &json!(["Better words"]), &json!("you"), &json!("b")));
    assert_eq!(last["edits"][0]["before"], json!(before));

    // Refusals: bad input, a name that walks out.
    let id = w.call("GET", "", Value::Null).1["rules"][0]["id"].as_str().unwrap().to_string();
    let as_is = w.get(RULES);
    assert_eq!(w.call_as("GET", "", Value::Null, Some(None)).0, 200);
    for b in [json!({}), json!({ "text": " " }), json!({ "text": 3 }), json!({ "text": "a".repeat(201) }), json!({ "text": "x", "scope": "everywhere" }), json!({ "text": "x", "scope": 3 }), json!({ "text": "x", "kind": "note" }), json!({ "text": "a".repeat(4001), "kind": "fact" })] {
        assert_eq!(w.call("POST", "", b.clone()).0, 400, "{b}");
    }
    assert!(w.call("POST", "", json!({ "text": "a".repeat(201) })).1["error"].as_str().unwrap().contains("201 characters"), "it says how long it is");
    assert_eq!(w.call("PUT", &format!("/{id}"), json!({})).0, 400);
    for p in ["..", "../../learned-rules.md", "Bad Name", ""] {
        let parts: Vec<String> = ["profiles", "b", "memory", p].map(String::from).to_vec();
        let a = routes::answer(&w.team, &routes::Call { method: "GET", parts: &parts, scope: None, by_ai: false, ticket: None, by: None, body: b"" });
        assert_eq!(a.status, 404, "{p}");
    }
    assert_eq!(w.call("PATCH", "", json!({})).0, 404);
    assert_eq!(w.get(RULES), as_is);
}

#[test]
fn facts_are_added_edited_moved_and_opened() {
    let w = world(&["b"]);
    w.put(RULES, "- The long way to do it <!-- from @board, 2026-12-10, ticket t_20261210_ab, for all runs -->\n");
    let (s, a) = w.call("POST", "", json!({ "kind": "fact", "text": "Two kinds only. No third one.", "topic": "Prices" }));
    assert_eq!((s, a["title"].as_str(), a["text"].as_str(), a["topic"].as_str(), a["opened"].as_u64()), (201, Some("Two kinds only"), Some("Two kinds only. No third one."), Some("Prices"), Some(0)));
    let id = a["id"].as_str().unwrap().to_string();
    assert_eq!(w.call("POST", "", json!({ "kind": "fact", "text": "two kinds only. no THIRD one." })).0, 409);

    // Only an AI's opening counts, and it changes nothing in the facts' own file.
    let file = w.get("profiles/b/memory-facts.json");
    assert_eq!(w.call("GET", &format!("/{id}"), Value::Null).1["opened"], 0);
    for n in 1..=2 {
        let (s, v) = w.call_as("GET", &format!("/{id}"), Value::Null, Some(None));
        assert_eq!((s, v["opened"].as_u64(), v["text"].as_str()), (200, Some(n), Some("Two kinds only. No third one.")));
    }
    assert_eq!(w.get("profiles/b/memory-facts.json"), file);
    assert_eq!(w.call_as("GET", "/f_none", Value::Null, Some(None)).0, 404);

    // Edited: the same id and count. To all boards and back.
    let (s, e) = w.call("PUT", &format!("/{id}"), json!({ "title": "Kinds of tops", "scope": "all" }));
    assert_eq!((s, e["id"].as_str(), e["title"].as_str(), e["scope"].as_str(), e["opened"].as_u64()), (200, Some(id.as_str()), Some("Kinds of tops"), Some("all"), Some(2)));
    assert!(w.facts(Scope::Repo).is_empty() && w.facts(Scope::General)[0].text.starts_with("Two kinds"));

    // A rule becomes a fact and keeps where it came from; a fact too long for a rule stays one.
    let rule = w.call("GET", "", Value::Null).1["rules"][0]["id"].as_str().unwrap().to_string();
    let (s, f) = w.call("PUT", &format!("/{rule}"), json!({ "kind": "fact", "topic": "How it was" }));
    assert_eq!((s, f["kind"].as_str(), f["source"]["ticket"].as_str(), f["date"].as_str()), (200, Some("fact"), Some("t_20261210_ab"), Some("2026-12-10")));
    assert!(w.texts(RULES).is_empty());
    let long = w.call("POST", "", json!({ "kind": "fact", "text": "a ".repeat(150) })).1["id"].as_str().unwrap().to_string();
    assert_eq!(w.call("PUT", &format!("/{long}"), json!({ "kind": "rule" })).0, 400);
    assert_eq!(w.facts(Scope::Repo).len(), 2);

    // A chat's change says so.
    let (s, c) = w.call_as("POST", "", json!({ "text": "Said in a chat" }), Some(Some("t_20261220_cd")));
    assert_eq!((s, c["source"].clone()), (201, json!({ "kind": "chat", "by": "chat", "ticket": "t_20261220_cd", "huddle": null })));
    assert_eq!(memory::changes(&w.dir).last().unwrap()["by"], "chat");
}

#[test]
fn a_rule_over_the_most_a_board_may_have_makes_the_oldest_one_a_fact() {
    let w = world(&["b"]);
    let rules: String = (0..30).map(|i| format!("- Rule {i} <!-- {}, 2026-11-{:02}, for all runs -->\n", if i == 29 { "by you" } else { "from @board" }, 30 - i)).collect();
    w.put(RULES, &rules);
    let (s, a) = w.call("POST", "", json!({ "text": "One more" }));
    assert_eq!((s, a["moved"].clone()), (201, json!(["Rule 28"])), "the user's own words stay longest");
    let now = w.texts(RULES);
    assert_eq!((now.len(), now[0].as_str(), now[29].as_str()), (30, "One more", "Rule 29"));
    assert_eq!(w.facts(Scope::Repo).iter().map(|f| (f.text.as_str(), f.by.as_str())).collect::<Vec<_>>(), [("Rule 28", "board")]);
    let c = memory::changes(&w.dir).pop().unwrap();
    assert_eq!((c["moved"].clone(), c["edits"].as_array().unwrap().len()), (json!(["Rule 28"]), 2), "one change, so one Undo");
}

#[test]
fn a_change_that_cant_be_saved_leaves_everything_as_it_was() {
    let w = world(&["b"]);
    w.put(RULES, "- A <!-- by you, 2026-12-01 -->\n");
    w.put("profiles/b/memory-facts.json", "{ broken");
    assert_eq!(w.call("POST", "", json!({ "text": "New" })).0, 500);
    assert_eq!((w.get("profiles/b/memory-facts.json").as_str(), w.texts(RULES)), ("{ broken", vec!["A".to_string()]));
    assert!(memory::changes(&w.dir).is_empty());
    // A run still starts, with what can be read.
    assert!(memory::for_run(&w.dir, "b", "codex", None, true).contains("- A"));
}

/// The rule a clean-up would refuse to make a fact isn't one to make room either.
#[test]
fn a_rule_about_asking_first_stays_a_rule_when_there_are_too_many() {
    let w = world(&["b"]);
    let text = |i: i32| if i == 29 { "Never post before the user says yes".to_string() } else { format!("Rule {i}") };
    w.put(RULES, &(0..30).map(|i| format!("- {} <!-- from @board, 2026-11-{:02}, for all runs -->\n", text(i), 30 - i)).collect::<String>());
    assert_eq!(w.call("POST", "", json!({ "text": "One more" })).1["moved"], json!(["Rule 28"]));
    assert!(w.texts(RULES).contains(&text(29)));
}

/// The log has the only copy of what was removed, so it is never written over unread.
#[test]
fn a_damaged_log_is_put_aside_and_an_unreadable_one_stops_the_change() {
    let w = world(&["b"]);
    w.put(RULES, "- A <!-- by you, 2026-12-01 -->\n");
    fs::create_dir_all(w.dir.root.join("learned")).unwrap();
    w.put("learned/changes.json", "[{ \"id\": \"old\", bro");
    assert_eq!(w.call("POST", "", json!({ "text": "New" })).0, 201);
    let kept: Vec<String> = fs::read_dir(w.dir.root.join("learned")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n.starts_with("changes.unreadable-")).collect();
    assert_eq!((kept.len(), w.get(&format!("learned/{}", kept[0])).as_str(), memory::changes(&w.dir).len()), (1, "[{ \"id\": \"old\", bro", 1));
    let was = w.get(RULES);
    fs::remove_file(w.dir.root.join("learned/changes.json")).unwrap();
    fs::create_dir(w.dir.root.join("learned/changes.json")).unwrap();
    assert_eq!((w.call("POST", "", json!({ "text": "Newer" })).0, w.get(RULES)), (500, was));
}

/// A line that goes from one board to all boards is saved there before it leaves its own file.
#[cfg(unix)]
#[test]
fn a_move_to_all_boards_that_cant_be_saved_loses_nothing() {
    use std::os::unix::fs::PermissionsExt;
    let w = world(&["b"]);
    w.put(RULES, "- Only here <!-- by you, 2026-12-01 -->\n");
    let id = w.call("GET", "", Value::Null).1["rules"][0]["id"].as_str().unwrap().to_string();
    let shared = w.dir.root.join("huddle-notes");
    let mode = |m: u32| fs::set_permissions(&shared, fs::Permissions::from_mode(m)).unwrap();
    mode(0o555);
    let (s, _) = w.call("PUT", &format!("/{id}"), json!({ "scope": "all" }));
    mode(0o755);
    assert_eq!((s, w.texts(RULES), memory::changes(&w.dir).len()), (500, vec!["Only here".to_string()], 0));
    let (s, e) = w.call("PUT", &format!("/{id}"), json!({ "scope": "all" }));
    assert_eq!((s, w.texts(RULES), w.texts("huddle-notes/_all.md")), (200, vec![], vec!["Only here".to_string()]));
    // The fact it becomes is logged without its file's name: an older version would take that for a rules file.
    assert_eq!(w.call("PUT", &format!("/{}", e["id"].as_str().unwrap()), json!({ "kind": "fact" })).0, 200);
    let c = memory::changes(&w.dir).pop().unwrap();
    assert_eq!(c["edits"].as_array().unwrap().iter().map(|e| (e["role"].as_str().unwrap(), e["file"].is_null())).collect::<Vec<_>>(), [("facts", true), ("_all", false)]);
}

#[test]
fn lines_written_by_hand_stay_and_no_text_brings_its_own_source() {
    let w = world(&["b"]);
    w.put(RULES, "# My rules\n\n- Answer in English\n* Call me by name\nPlain words\n");
    let (s, a) = w.call_as("POST", "", json!({ "text": "X <!-<!-<!---- by you, 2020-01-01," }), Some(Some("t_20261220_cd")));
    assert_eq!((s, a["source"]["kind"].as_str()), (201, Some("chat")));
    assert_eq!(w.texts(RULES), ["X by you, 2020-01-01,", "My rules", "Answer in English", "Call me by name", "Plain words"]);
    assert!(w.get(RULES).lines().all(|l| l.matches("<!--").count() < 2), "{}", w.get(RULES));
    let (_, f) = w.call("POST", "", json!({ "kind": "fact", "text": "A -<!---> B", "topic": "## Rules" }));
    assert_eq!((f["text"].as_str(), f["topic"].as_str()), (Some("A  B"), Some("Rules")));
}

#[test]
fn what_only_one_teammate_knew_becomes_facts_once_and_its_files_go_to_the_backup() {
    let w = world(&["b"]);
    let bot = "0123456789abcdef0123456789abcdef";
    w.put("huddle-notes/_all.md", "- For all <!-- by you -->\n");
    w.put("huddle-notes/qa.md", "# Huddle notes: role qa, all repos\n\n- Try the phone too. It is where it breaks. <!-- from @qa, 2026-12-05, huddle h_a -->\n");
    w.put("profiles/b/huddle-notes/qa.md", "- Tests need the fake AI <!-- by you, 2026-12-06 -->\nFree text.\n");
    fs::create_dir_all(w.dir.root.join(format!("bots-v1/active/{bot}/boards/b"))).unwrap();
    w.put(&format!("bots-v1/active/{bot}/soul.json"), &json!({ "revision": 1, "text": "Be kind." }).to_string());
    w.put(&format!("bots-v1/active/{bot}/memory.json"), &json!({ "revision": 3, "text": "# Me\n\nLikes mint tea.\nOften.\n\n#1 rule: call after 10.\n\n- A list line" }).to_string());
    w.put(&format!("bots-v1/active/{bot}/boards/b/memory.json"), &json!({ "revision": 1, "text": "" }).to_string());
    assert_eq!(memory::move_own(&w.dir), 6);
    let texts = |s| w.facts(s).into_iter().map(|f| f.text).collect::<Vec<_>>();
    let mut all = texts(Scope::General);
    all.sort();
    assert_eq!(all, ["#1 rule: call after 10.", "A list line", "Me\nLikes mint tea.\nOften.", "Try the phone too. It is where it breaks."]);
    assert_eq!(texts(Scope::Repo), ["Tests need the fake AI", "Free text."]);
    let f = w.facts(Scope::General).into_iter().find(|f| f.text.starts_with("Try")).unwrap();
    assert_eq!((f.title.as_str(), f.huddle.as_deref(), f.date.as_deref()), ("Try the phone too", Some("h_a"), Some("2026-12-05")));
    for gone in ["huddle-notes/qa.md".to_string(), "profiles/b/huddle-notes/qa.md".into(), format!("bots-v1/active/{bot}/memory.json"), format!("bots-v1/active/{bot}/boards/b/memory.json")] {
        assert!(!w.has(&gone), "{gone}");
    }
    assert!(w.has("huddle-notes/_all.md") && w.get(&format!("bots-v1/active/{bot}/soul.json")).contains("Be kind."));
    let b: Vec<_> = fs::read_dir(w.dir.root.join("memory-backup")).unwrap().flatten().map(|e| e.path()).collect();
    assert_eq!(b.len(), 1);
    assert!(b[0].join("huddle-notes/qa.md").exists() && b[0].join("profiles/b/huddle-notes/qa.md").exists() && b[0].join(format!("bots-v1/{bot}/memory.json")).exists());

    // Stopped after the facts were saved, before the file went: nothing twice. Then nothing left to do.
    fs::copy(b[0].join("huddle-notes/qa.md"), w.dir.root.join("huddle-notes/qa.md")).unwrap();
    assert_eq!((memory::move_own(&w.dir), w.facts(Scope::General).len(), w.has("huddle-notes/qa.md")), (0, 4, false));
    let n = fs::read_dir(w.dir.root.join("memory-backup")).unwrap().count();
    assert_eq!((memory::move_own(&w.dir), fs::read_dir(w.dir.root.join("memory-backup")).unwrap().count()), (0, n));
}


fn teammates(w: &World, file: &str, names: &[&str]) {
    let list: Vec<Value> = names.iter().map(|n| json!({ "name": n, "prompt": "Help." })).collect();
    w.put(file, &json!(list).to_string());
}

#[test]
fn a_deleted_teammates_lines_are_set_aside_put_back_and_removed_after_30_days() {
    let w = world(&["b", "c", "d"]);
    teammates(&w, "huddle-presets.json", &["pixel"]);
    teammates(&w, "profiles/d/huddle-presets.json", &["lone"]);
    w.put("huddle-notes/pixel.md", "# Huddle notes: role pixel, all repos\n\n- G <!-- by you -->\nRaw line.\n");
    for b in ["b", "c"] {
        w.put(&format!("profiles/{b}/huddle-notes/pixel.md"), &format!("- On {b} <!-- by you -->\n"));
    }
    let id = w.team.set_aside_memory("b", Level::Global, "pixel").unwrap().unwrap();
    assert!(!w.has("huddle-notes/pixel.md") && !w.has("profiles/b/huddle-notes/pixel.md") && !w.has("profiles/c/huddle-notes/pixel.md"));
    let list = w.team.memory_aside();
    assert_eq!((list.len(), list[0].id.as_str(), list[0].name.as_str(), list[0].level, list[0].board.clone()), (1, id.as_str(), "pixel", Level::Global, None));
    // Put back: every teammate can open them now, a line that isn't a note included.
    assert_eq!(w.team.put_back_memory(&id).unwrap(), 3);
    assert!(!w.has("huddle-notes/pixel.md") && !w.has("profiles/c/huddle-notes/pixel.md"));
    assert_eq!(w.facts(Scope::General).into_iter().map(|f| f.text).collect::<std::collections::BTreeSet<_>>(), ["G".to_string(), "Raw line.".into()].into());
    assert_eq!(w.facts(Scope::Repo).into_iter().map(|f| f.text).collect::<Vec<_>>(), ["On b"]);
    assert!(w.team.memory_aside().is_empty());
    assert_eq!(w.team.put_back_memory(&id).unwrap_err().status, 404);
    for bad in ["", "..", "../../profiles", "a/b"] {
        assert_eq!(w.team.put_back_memory(bad).unwrap_err().status, 404, "{bad}");
    }

    // Nothing learned: nothing to keep. A name that is none is refused.
    assert_eq!(w.team.set_aside_memory("d", Level::Board, "lone").unwrap(), None);
    assert_eq!(w.team.set_aside_memory("b", Level::Global, "_all").unwrap_err().status, 400);

    // The clean-up: only what is older than 30 days.
    w.put("huddle-notes/pixel.md", "- G <!-- by you -->\n");
    let id = w.team.set_aside_memory("b", Level::Global, "pixel").unwrap().unwrap();
    let day = 86_400_000.0;
    let now = ckanban_core::time::now_ms();
    assert_eq!(memory::drop_old_asides(&w.dir, now + 29.5 * day, true), 0);
    assert_eq!(memory::drop_old_asides(&w.dir, now + 30.5 * day, false), 1);
    assert!(w.has(&format!("huddle-notes/set-aside/{id}")), "only said what it would remove");
    assert_eq!(memory::drop_old_asides(&w.dir, now + 30.5 * day, true), 1);
    assert!(!w.has(&format!("huddle-notes/set-aside/{id}")));
}

#[test]
fn another_teammate_of_the_same_name_keeps_its_lines() {
    let w = world(&["b", "c"]);
    teammates(&w, "huddle-presets.json", &["pixel"]);
    teammates(&w, "profiles/c/huddle-presets.json", &["pixel"]);
    w.put("huddle-notes/pixel.md", "- G <!-- by you -->\n");
    w.put("profiles/b/huddle-notes/pixel.md", "- On b <!-- by you -->\n");
    w.put("profiles/c/huddle-notes/pixel.md", "- On c <!-- by you -->\n");
    // The all-boards one goes: board c's own keeps its lines and still reads the all-boards ones.
    w.team.set_aside_memory("b", Level::Global, "pixel").unwrap().unwrap();
    assert!(w.has("huddle-notes/pixel.md") && w.has("profiles/c/huddle-notes/pixel.md") && !w.has("profiles/b/huddle-notes/pixel.md"));
    // Board c's own goes: the all-boards one keeps the all-boards lines.
    w.team.set_aside_memory("c", Level::Board, "pixel").unwrap().unwrap();
    assert!(w.has("huddle-notes/pixel.md") && !w.has("profiles/c/huddle-notes/pixel.md"));
}

/// By hand, on a copy of a data folder (never the live one): every board keeps its order and loses no line in the move.
/// Prints counts only. `CKANBAN_LIVE_ROOT=<copy> cargo test -p ckanban-board-prompts move_on_a_copy -- --ignored --nocapture`.
#[test]
#[ignore]
fn move_on_a_copy_of_real_files() {
    let root = std::env::var("CKANBAN_LIVE_ROOT").expect("CKANBAN_LIVE_ROOT: a copy of the data folder");
    assert!(!Path::new(&root).starts_with(ckanban_core::home::home_dir().join(".claude-kanban")), "use a copy, not the live data folder");
    let dir = DataDir::new(root);
    let dates = |ns: &[ckanban_board_prompts::team::notes::Note]| ns.iter().map(|n| n.date.clone().unwrap_or_default()).collect::<Vec<_>>();
    for p in dir.list_profiles().unwrap() {
        let slug = p.slug().unwrap();
        let before = memory::lines(&dir, slug, memory::RULES, Scope::Repo);
        let all = fs::read_to_string(dir.profile_dir(slug).join("huddle-notes/_all.md")).map(|t| parse_notes(&t)).unwrap_or_default();
        let sorted = dates(&before).windows(2).all(|w| w[0] >= w[1]);
        let n = memory::move_shared(&dir, slug).unwrap();
        let after = memory::lines(&dir, slug, memory::RULES, Scope::Repo);
        let key = |n: &ckanban_board_prompts::team::notes::Note| ckanban_board_prompts::team::notes::note_key(&n.text);
        for x in before.iter().chain(&all) {
            assert!(after.iter().any(|a| key(a) == key(x)), "{slug}: a line was lost");
        }
        let kept: Vec<_> = after.iter().filter(|a| before.iter().any(|b| key(b) == key(a))).cloned().collect();
        assert_eq!(kept, before, "{slug}: the board's own lines changed or moved");
        let now_sorted = dates(&after).windows(2).all(|w| w[0] >= w[1]);
        assert!(!sorted || now_sorted, "{slug}: out of order");
        let mem = |u: bool| memory::for_run(&dir, slug, "claude", None, u).len();
        println!("{slug}: {} lines + {} for all -> {} ({n} added), newest first {sorted} -> {now_sorted}; a run gets {} characters with the user, {} without", before.len(), all.len(), after.len(), mem(true), mem(false));
    }
}

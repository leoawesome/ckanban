//! The teammates' memory (`team::memory`): the one-time move of a board's Notes for all, what a run gets, the routes of
//! the Memory screens, and a teammate's own lines when it is renamed, deleted and put back.

use std::fs;
use std::path::Path;

use ckanban_board_prompts::team::layers::Level;
use ckanban_board_prompts::team::notes::{Scope, parse_notes};
use ckanban_board_prompts::team::{Team, memory, routes};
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
    fn call_as(&self, method: &str, path: &str, body: Value, from_run: bool) -> (u16, Value) {
        let parts: Vec<String> = format!("profiles/b/memory{path}").split('/').map(String::from).collect();
        assert!(routes::claims(method, &parts));
        let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
        let a = routes::answer(&self.team, &routes::Call { method, parts: &parts, scope: None, from_run, body: &body });
        (a.status, a.value)
    }
    fn call(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        self.call_as(method, path, body, false)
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
    assert!(memory::for_run(&w.dir, "b", None, false).contains("- B"), "runs still get the lines of a board that couldn't move");
    assert_eq!(w.call("POST", "/_all", json!({ "text": "New" })).0, 500);
}

#[test]
fn a_run_gets_what_everyone_knows_and_only_its_own_teammates_lines() {
    let w = world(&["b", "c"]);
    w.put(RULES, "- Board line <!-- from @board, 2026-12-01, for all runs -->\n- Say it plainly <!-- from @board, 2026-12-01, for runs with you -->\n");
    w.put("profiles/c/learned-rules.md", "- Other board <!-- from @board, 2026-12-01 -->\n");
    w.put("huddle-notes/_all.md", "- Everywhere <!-- by you -->\n- board LINE <!-- by you -->\n");
    w.put("huddle-notes/reviewer.md", "- Reviewer everywhere <!-- by you -->\n- Ask the user first <!-- by you, for runs with you -->\n");
    w.put("profiles/b/huddle-notes/reviewer.md", "- Reviewer here <!-- by you -->\n");
    w.put("huddle-notes/qa.md", "- Only qa <!-- by you -->\n");
    let got = memory::for_run(&w.dir, "b", Some("reviewer"), true);
    let lines: Vec<&str> = got.lines().filter(|l| l.starts_with("- ")).collect();
    assert_eq!(lines, ["- Board line", "- Say it plainly", "- Everywhere", "- Reviewer here", "- Reviewer everywhere", "- Ask the user first"]);
    assert!(got.contains("# Lessons learned on this board\n") && got.contains("# What only @reviewer learned\n"));
    let alone = memory::for_run(&w.dir, "b", Some("reviewer"), false);
    assert!(!alone.contains("Say it plainly") && !alone.contains("Ask the user first") && alone.contains("- Reviewer here"), "{alone}");
    // A one-off seat, a teammate with nothing of its own, a name that is none.
    for who in [None, Some("engineer"), Some("_all"), Some("../x")] {
        let got = memory::for_run(&w.dir, "b", who, true);
        assert!(got.contains("- Everywhere") && !got.contains("What only"), "{who:?}: {got}");
    }
    assert_eq!(memory::for_run(&world(&["b"]).dir, "b", Some("reviewer"), true), "");
    // The cap counts the lines this run may get.
    let many: String = (0..40).map(|i| format!("- Line {i} <!-- from @board, 2026-12-01, {} -->\n", if i < 5 { "for runs with you" } else { "for all runs" })).collect();
    w.put(RULES, &many);
    let got = memory::for_run(&w.dir, "b", None, false);
    assert!(got.contains("- Line 5\n") && got.contains("- Line 34\n") && !got.contains("- Line 35") && !got.contains("- Line 4\n"), "{got}");
}

#[test]
fn a_run_s_memory_is_the_one_of_who_sits_there_else_of_its_ai() {
    assert_eq!(memory::whose(Some("designer"), "codex"), "designer");
    assert_eq!(memory::whose(None, "codex"), "codex");
    assert_eq!(memory::whose(Some("../x"), "claude"), "claude");
}

#[test]
fn the_memory_routes_list_add_edit_and_forget_lines() {
    let w = world(&["b"]);
    w.put(RULES, "- From a ticket <!-- from @board, 2026-12-10, ticket t_20261210_ab, for runs with you -->\n- From before <!-- from @board, 2026-11-01, for all runs -->\n- By hand\n");
    w.put("huddle-notes/_all.md", "- From a meeting <!-- from @qa, 2026-11-10, huddle h_a -->\n");
    w.put("huddle-notes/qa.md", "- One <!-- by you -->\n");
    w.put("profiles/b/huddle-notes/qa.md", "- Two <!-- by you -->\n");
    w.put("profiles/b/huddle-notes/empty.md", "# Huddle notes: role empty, this repo\n");
    let (s, v) = w.call("GET", "", Value::Null);
    assert_eq!(s, 200);
    assert_eq!((&v["cap"], &v["maxLength"], &v["teammates"]), (&json!(30), &json!(600), &json!([{ "name": "qa", "learned": 2 }])));
    let l = v["lines"].as_array().unwrap();
    assert_eq!(l.iter().map(|x| (x["text"].as_str().unwrap(), x["scope"].as_str().unwrap(), x["source"]["kind"].as_str().unwrap(), x["withUser"].as_bool().unwrap())).collect::<Vec<_>>(), [
        ("From a ticket", "board", "ticket", true),
        ("From before", "board", "older", false),
        ("By hand", "board", "older", false),
        ("From a meeting", "all", "meeting", false),
    ]);
    assert_eq!(l[0]["source"], json!({ "kind": "ticket", "by": "board", "ticket": "t_20261210_ab", "huddle": null }));
    assert_eq!(l[3]["source"], json!({ "kind": "meeting", "by": "qa", "ticket": null, "huddle": "h_a" }));

    // Add: at the top, by the user, for every run unless marked.
    let (s, a) = w.call("POST", "/_all", json!({ "text": " New \n line ", "scope": "all", "withUser": true }));
    assert_eq!((s, a["text"].as_str(), a["source"]["kind"].as_str(), a["withUser"].as_bool()), (201, Some("New line"), Some("user"), Some(true)));
    assert_eq!(w.texts("huddle-notes/_all.md"), ["New line", "From a meeting"]);
    assert_eq!(w.call("POST", "/_all", json!({ "text": "new LINE" })).0, 409);
    let (s, own) = w.call("POST", "/qa", json!({ "text": "Three" }));
    assert_eq!(s, 201);
    assert_eq!(w.texts("profiles/b/huddle-notes/qa.md"), ["Three", "Two"]);
    assert!(w.get("profiles/b/huddle-notes/qa.md").starts_with("# Huddle notes: role qa, this repo\n"));

    // Edit: place, date and source stay; the old id is gone.
    let id = l[0]["id"].as_str().unwrap();
    let (s, e) = w.call("PUT", &format!("/_all/{id}"), json!({ "text": "Better words" }));
    assert_eq!(s, 200, "{e}");
    assert!(w.get(RULES).contains("- Better words <!-- from @board, 2026-12-10, ticket t_20261210_ab, for runs with you -->\n- From before"));
    assert_eq!(w.call("PUT", &format!("/_all/{id}"), json!({ "text": "Again" })).0, 404);
    let id = e["id"].as_str().unwrap();
    assert_eq!(w.call("PUT", &format!("/_all/{id}"), json!({ "withUser": false })).1["withUser"], false);
    assert_eq!(w.call("PUT", &format!("/_all/{id}"), json!({ "text": "From before" })).0, 409);

    // Forget, and put back as it was.
    let before = w.get(RULES);
    let (s, gone) = w.call("DELETE", &format!("/_all/{id}"), Value::Null);
    assert_eq!((s, w.texts(RULES)), (200, vec!["From before".to_string(), "By hand".into()]));
    assert_eq!(w.call("DELETE", &format!("/_all/{id}"), Value::Null).0, 404);
    assert_eq!(w.call("POST", "/_all", gone).0, 201);
    assert_eq!(w.get(RULES), before);

    let (s, v) = w.call("GET", "/qa", Value::Null);
    assert_eq!((s, v["name"].as_str(), v["lines"].as_array().unwrap().len()), (200, Some("qa"), 3));
    assert_eq!(v["lines"][0], own);

    // Refusals: a run or a meeting seat, bad input, a name that walks out.
    for (m, p, b) in [("POST", "/_all".to_string(), json!({ "text": "x" })), ("PUT", format!("/_all/{id}"), json!({ "text": "x" })), ("DELETE", format!("/_all/{id}"), Value::Null), ("POST", "/qa".into(), json!({ "text": "x" }))] {
        assert_eq!(w.call_as(m, &p, b, true).0, 403, "{m} {p}");
    }
    assert_eq!(w.call_as("GET", "", Value::Null, true).0, 200);
    for b in [json!({}), json!({ "text": " " }), json!({ "text": 3 }), json!({ "text": "a".repeat(601) }), json!({ "text": "x", "scope": "everywhere" }), json!({ "text": "x", "scope": 3 }), json!({ "text": "x", "withUser": "yes" })] {
        assert_eq!(w.call("POST", "/_all", b.clone()).0, 400, "{b}");
    }
    assert_eq!(w.call("PUT", &format!("/_all/{id}"), json!({})).0, 400);
    for (m, p) in [("GET", "/.."), ("GET", "/Bad Name"), ("DELETE", "/../abc")] {
        // The path's parts come decoded: a name is checked, never joined into a path as it is.
        let parts: Vec<String> = ["profiles", "b", "memory"].iter().map(|s| s.to_string()).chain(p[1..].splitn(2, '/').map(String::from)).collect();
        let a = routes::answer(&w.team, &routes::Call { method: m, parts: &parts, scope: None, from_run: false, body: b"" });
        assert_eq!(a.status, 400, "{m} {p}");
    }
    assert_eq!(w.call("PATCH", "/_all", json!({})).0, 404);
}

#[test]
fn the_old_list_of_the_boards_notes_for_all_is_the_boards_file_and_loses_nothing() {
    let w = world(&["b"]);
    w.put(RULES, "- A <!-- from @board, 2026-12-10, ticket t_1a, for runs with you -->\n- B\n- C <!-- from @board, 2026-11-01 -->\n");
    let v = w.team.notes("b").unwrap();
    assert_eq!(v["_all"]["repo"].as_array().unwrap().len(), 3);
    // The old screen sends the whole list back with a new line, without the fields it doesn't know.
    let list: Vec<Value> = std::iter::once(json!({ "text": "New", "by": "you", "date": "2026-12-11", "huddle": null }))
        .chain(v["_all"]["repo"].as_array().unwrap().iter().map(|n| json!({ "text": n["text"], "by": n["by"], "date": n["date"], "huddle": n["huddle"] })))
        .collect();
    w.team.set_notes("b", "_all", "repo", Some(&json!(list))).unwrap();
    let md = w.get(RULES);
    assert!(md.starts_with("# Lessons learned on this board\n"));
    assert_eq!(md.lines().filter(|l| l.starts_with("- ")).collect::<Vec<_>>(), [
        "- New <!-- by you, 2026-12-11, for all runs -->",
        "- A <!-- from @board, 2026-12-10, ticket t_1a, for runs with you -->",
        "- B <!-- older line -->",
        "- C <!-- from @board, 2026-11-01 -->",
    ]);
    assert!(!w.has(ALL));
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
    let general = w.get("huddle-notes/pixel.md");
    let id = w.team.set_aside_memory("b", Level::Global, "pixel").unwrap().unwrap();
    assert!(!w.has("huddle-notes/pixel.md") && !w.has("profiles/b/huddle-notes/pixel.md") && !w.has("profiles/c/huddle-notes/pixel.md"));
    assert_eq!(memory::for_run(&w.dir, "b", Some("pixel"), true), "");
    assert_eq!(memory::view(&w.dir, "b")["teammates"], json!([]));
    let list = w.team.memory_aside();
    assert_eq!((list.len(), list[0].id.as_str(), list[0].name.as_str(), list[0].level, list[0].board.clone()), (1, id.as_str(), "pixel", Level::Global, None));
    // A new teammate of the name learned something meanwhile: both stay.
    w.put("profiles/c/huddle-notes/pixel.md", "- Newer <!-- by you -->\n- on c, not the same <!-- by you -->\n");
    assert_eq!(w.team.put_back_memory(&id).unwrap(), 3);
    assert_eq!(w.get("huddle-notes/pixel.md"), general);
    assert_eq!(w.texts("profiles/c/huddle-notes/pixel.md"), ["Newer", "on c, not the same", "On c"]);
    assert!(w.team.memory_aside().is_empty());
    assert_eq!(w.team.put_back_memory(&id).unwrap_err().status, 404);
    for bad in ["", "..", "../../profiles", "a/b"] {
        assert_eq!(w.team.put_back_memory(bad).unwrap_err().status, 404, "{bad}");
    }

    // Nothing learned: nothing to keep. A name that is none is refused.
    assert_eq!(w.team.set_aside_memory("d", Level::Board, "lone").unwrap(), None);
    assert_eq!(w.team.set_aside_memory("b", Level::Global, "_all").unwrap_err().status, 400);

    // The clean-up: only what is older than 30 days.
    let id = w.team.set_aside_memory("b", Level::Global, "pixel").unwrap().unwrap();
    let day = 86_400_000.0;
    let now = ckanban_core::time::now_ms();
    assert_eq!(memory::drop_old_asides(&w.dir, now + 29.5 * day, true), 0);
    assert_eq!(memory::drop_old_asides(&w.dir, now + 30.5 * day, false), 1);
    assert!(w.has(&format!("huddle-notes/set-aside/{id}")), "only said what it would remove");
    assert_eq!(memory::drop_old_asides(&w.dir, now + 30.5 * day, true), 1);
    assert!(!w.has(&format!("huddle-notes/set-aside/{id}")));
}

/// "rules" is a name like any other: its lines are its own, not the board's file.
#[test]
fn a_teammate_called_rules_has_its_own_lines() {
    let w = world(&["b"]);
    let board = "- Board line <!-- by you, for all runs -->\n";
    w.put(RULES, board);
    w.put("huddle-notes/rules.md", "- Old own line <!-- by you -->\n");
    teammates(&w, "profiles/b/huddle-presets.json", &["rules"]);
    let (s, _) = w.call("POST", "/rules", json!({ "text": "Own board line" }));
    assert_eq!(s, 201);
    assert_eq!(w.call("POST", "/rules", json!({ "text": "Own line", "scope": "all" })).0, 201);
    assert_eq!(w.get(RULES), board);
    assert_eq!(w.texts("huddle-notes/rules.md"), ["Own line", "Old own line"]);
    assert_eq!(w.texts("profiles/b/huddle-notes/rules.md"), ["Own board line"]);
    w.team.set_aside_memory("b", Level::Board, "rules").unwrap().expect("set aside");
    assert_eq!(w.get(RULES), board);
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
        let mem = |u: bool| memory::for_run(&dir, slug, Some("claude"), u).len();
        println!("{slug}: {} lines + {} for all -> {} ({n} added), newest first {sorted} -> {now_sorted}; a run gets {} characters with the user, {} without", before.len(), all.len(), after.len(), mem(true), mem(false));
    }
}

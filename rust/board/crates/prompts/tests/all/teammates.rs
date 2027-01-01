//! The AIs' own teammates: the one-time move of older boards (stopped after each step, run twice, a damaged file, one
//! board with its own model, only Codex in use), and the older board settings that follow the teammates and back.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

use ckanban_board_prompts::team::moving::{InUse, MOVED_FILE, Moved, Step, move_boards};
use ckanban_board_prompts::team::routes::{self, Call};
use ckanban_board_prompts::team::Team;
use serde_json::{Map, Value, json};

fn write(p: &Path, v: Value) {
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, serde_json::to_string_pretty(&v).unwrap() + "\n").unwrap();
}

fn read(p: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(p).unwrap()).unwrap()
}

fn board(root: &Path, slug: &str, more: Value) {
    let mut p = json!({ "name": slug, "slug": slug, "path": "/tmp/x", "createdAt": "2026-11-01T00:00:00.000Z" });
    p.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    write(&root.join(format!("profiles/{slug}/profile.json")), p);
}

/// A data folder as an older version left it: `a` on Codex with its own models and a twin, `b` and `c` plain, `d` with
/// another Claude model.
fn old_folder(root: &Path) {
    board(root, "a", json!({ "provider": "codex", "codexModel": "gpt-x", "codexEffort": "high", "helperProvider": "gemini" }));
    board(root, "b", json!({ "model": null }));
    board(root, "c", json!({}));
    board(root, "d", json!({ "model": "opus", "effort": "ultracode" }));
    write(&root.join("huddle-presets.json"), json!([
        { "name": "reviewer", "prompt": "Review.", "provider": "claude", "extra": 1 },
        { "name": "reviewer-codex", "prompt": "Review.", "provider": "codex", "providerPicked": true, "twinOf": "reviewer", "updatedAt": "2026-12-01T00:00:00.000Z" },
        { "odd": "kept" },
    ]));
    write(&root.join("profiles/a/huddle-presets.json"), json!([{ "name": "qa", "prompt": "Test." }]));
    write(&root.join("avatars.json"), json!({ "claude": { "animal": "cat", "name": "Momo" } }));
}

fn run(team: &Team, ready: &[&'static str], after: &mut dyn FnMut(&Step) -> bool) -> Result<Moved, String> {
    let tickets = |slug: &str| if slug == "c" { HashSet::from(["claude".to_string()]) } else { HashSet::new() };
    move_boards(team, &InUse { ready: ready.to_vec(), tickets: &tickets }, after)
}

/// Every file of the folder by path, the marker's and the backups' own times left out.
fn files(root: &Path) -> BTreeMap<String, String> {
    fn walk(d: &Path, root: &Path, out: &mut BTreeMap<String, String>) {
        for e in fs::read_dir(d).unwrap().flatten() {
            if e.path().is_dir() {
                walk(&e.path(), root, out);
            } else {
                let name = e.path().strip_prefix(root).unwrap().to_string_lossy().into_owned();
                let text = fs::read_to_string(e.path()).unwrap();
                out.insert(name.clone(), if name == MOVED_FILE { String::new() } else { text });
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

fn names(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().filter_map(|r| r["name"].as_str()).map(str::to_string).collect()
}

fn row(v: &Value, name: &str) -> Value {
    v.as_array().unwrap().iter().find(|r| r["name"] == name).cloned().unwrap_or(Value::Null)
}

#[test]
fn the_move_gives_every_ai_in_use_a_teammate_and_keeps_each_board_s_model() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    let before = files(root);
    let team = Team::new(root);
    let m = run(&team, &["claude"], &mut |_| true).unwrap();
    assert_eq!((m.twins, m.left.len(), m.stopped), (1, 0, false));

    let all = read(&root.join("huddle-presets.json"));
    assert_eq!(names(&all), ["reviewer", "reviewer-codex", "claude", "codex", "gemini"], "Grok isn't in use");
    // What was there stays as it was, also what this version doesn't read; a twin is an ordinary teammate.
    assert_eq!(all[0], json!({ "name": "reviewer", "prompt": "Review.", "provider": "claude", "extra": 1 }));
    assert_eq!(all[2], json!({ "odd": "kept" }));
    assert_eq!(row(&all, "reviewer-codex"), json!({ "name": "reviewer-codex", "prompt": "Review.", "provider": "codex", "providerPicked": true, "updatedAt": "2026-12-01T00:00:00.000Z" }));
    // The saved name; the face stays in avatars.json. The most common settings are the ones for all boards.
    let claude = row(&all, "claude");
    assert_eq!((&claude["label"], &claude["aiOf"], &claude["model"], &claude["effort"]), (&json!("Momo"), &json!("claude"), &Value::Null, &Value::Null));
    assert_eq!(read(&root.join("avatars.json"))["claude"]["animal"], "cat");
    // Boards with other settings have their own version.
    let a = read(&root.join("profiles/a/huddle-presets.json"));
    assert_eq!(names(&a), ["qa", "codex"]);
    assert_eq!((&row(&a, "codex")["model"], &row(&a, "codex")["effort"]), (&json!("gpt-x"), &json!("high")));
    let d = read(&root.join("profiles/d/huddle-presets.json"));
    assert_eq!((&row(&d, "claude")["model"], &row(&d, "claude")["effort"]), (&json!("opus"), &json!("xhigh")));
    assert!(!root.join("profiles/b/huddle-presets.json").exists());

    // The default and the jobs: Claude's, and on board a what it had.
    assert_eq!(read(&root.join("teammates.json")), json!({ "default": "claude", "jobs": { "alerts": "claude", "small": "claude" } }));
    let pa = read(&root.join("profiles/a/profile.json"));
    assert_eq!((&pa["defaultTeammate"], &pa["teammateJobs"], &pa["provider"]), (&json!("codex"), &json!({ "small": "gemini" }), &json!("codex")));
    for b in ["b", "c", "d"] {
        let f = format!("profiles/{b}/profile.json");
        assert_eq!(files(root)[&f], before[&f], "{b}'s settings file isn't touched");
    }
    assert_eq!(team.who("a").default().unwrap()["name"], "codex");
    assert_eq!(team.who("b").default().unwrap()["name"], "claude");
    assert_eq!(team.who("a").job("small").unwrap()["name"], "gemini");

    // Every changed file was kept as it was first; nothing was removed.
    let now = files(root);
    for (f, text) in &before {
        assert!(now.contains_key(f), "{f} is still there");
        if now[f] != *text {
            let bak: Vec<&String> = now.keys().filter(|k| k.starts_with(&format!("{f}.bak-"))).collect();
            assert_eq!(bak.len(), 1, "{f}");
            assert_eq!(now[bak[0]], *text);
        }
    }
}

#[test]
fn the_move_can_stop_after_any_step_and_run_again() {
    let whole = tempfile::tempdir().unwrap();
    old_folder(whole.path());
    let mut steps: Vec<Step> = Vec::new();
    run(&Team::new(whole.path()), &["claude"], &mut |s| {
        steps.push(s.clone());
        true
    })
    .unwrap();
    let want = files(whole.path());
    assert_eq!(steps.len(), 1 + 4 + 4 + 1 + 1, "{steps:?}");
    for (i, at) in steps.iter().enumerate() {
        let tmp = tempfile::tempdir().unwrap();
        old_folder(tmp.path());
        let mut n = 0;
        let m = run(&Team::new(tmp.path()), &["claude"], &mut |_| {
            n += 1;
            n <= i
        })
        .unwrap();
        assert!(m.stopped, "stopped after {at:?}");
        assert_eq!(tmp.path().join(MOVED_FILE).exists(), *at == Step::Marker, "{at:?}");
        // While half done every board works on the settings it had, as before the move.
        let who = Team::new(tmp.path()).who("a");
        assert_eq!(who.at_desk(&Map::new(), Some("codex")).map(|s| s.name), (*at == Step::Marker).then(|| "codex".to_string()), "{at:?}");
        // The next start finishes it, and one more changes nothing.
        for _ in 0..2 {
            run(&Team::new(tmp.path()), &["claude"], &mut |_| true).unwrap();
            assert_eq!(files(tmp.path()), want, "after {at:?}");
        }
    }
}

#[test]
fn the_move_never_changes_a_teammate_the_user_edited() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    let team = Team::new(root);
    run(&team, &["claude"], &mut |_| true).unwrap();
    team.save_preset("d", Some(&json!({ "name": "claude", "model": "sonnet", "label": "Mine" })), Some(&json!("board"))).unwrap();
    let edited = row(&read(&root.join("profiles/d/huddle-presets.json")), "claude");
    fs::remove_file(root.join(MOVED_FILE)).unwrap();
    let m = run(&team, &["claude"], &mut |_| true).unwrap();
    assert_eq!(m.added, Vec::<String>::new());
    assert_eq!(row(&read(&root.join("profiles/d/huddle-presets.json")), "claude"), edited);
}

#[test]
fn a_damaged_board_is_left_and_tried_again() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    fs::write(root.join("profiles/a/huddle-presets.json"), "[{ not json").unwrap();
    let before = files(root);
    let team = Team::new(root);
    let m = run(&team, &["claude"], &mut |_| true).unwrap();
    assert_eq!(m.left.iter().map(|(s, _)| s.as_str()).collect::<Vec<_>>(), ["a"]);
    assert!(m.left[0].1.contains("can't be read"), "{:?}", m.left);
    let now = files(root);
    for f in ["profiles/a/huddle-presets.json", "profiles/a/profile.json"] {
        assert_eq!(now[f], before[f], "{f}");
    }
    assert_eq!(read(&root.join(MOVED_FILE))["left"], json!(["a"]));
    assert_eq!(team.who("b").default().unwrap()["name"], "claude", "the others are done");
    // Still damaged: nothing changes. Put right: only that board is moved.
    run(&team, &["claude"], &mut |_| true).unwrap();
    assert_eq!(files(root), now);
    write(&root.join("profiles/a/huddle-presets.json"), json!([{ "name": "qa", "prompt": "Test." }]));
    let m = run(&team, &["claude"], &mut |_| true).unwrap();
    // The other boards never had a Codex model: the teammate for all boards has none, this board its own version.
    assert_eq!(m.added, ["a:codex", "all:codex", "all:gemini"]);
    assert_eq!(read(&root.join(MOVED_FILE))["left"], json!([]));
    assert_eq!(team.who("a").default().unwrap()["name"], "codex");
    assert_eq!(team.who("a").of_ai("codex").unwrap()["model"], "gpt-x");
    assert_eq!(team.who("b").of_ai("codex").unwrap()["model"], Value::Null);

    // The file for all boards damaged: nothing at all, no marker.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    fs::write(root.join("huddle-presets.json"), "oops").unwrap();
    let before = files(root);
    assert!(run(&Team::new(root), &["claude"], &mut |_| true).is_err());
    assert_eq!(files(root), before);
}

#[test]
fn only_codex_in_use_makes_codex_the_default() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({}));
    let team = Team::new(root);
    move_boards(&team, &InUse { ready: vec!["codex"], tickets: &|_| HashSet::new() }, &mut |_| true).unwrap();
    assert_eq!(names(&read(&root.join("huddle-presets.json"))), ["codex"]);
    assert_eq!(read(&root.join("teammates.json")), json!({ "default": "codex", "jobs": { "alerts": "codex", "small": "codex" } }));
    assert_eq!(read(&root.join("profiles/a/profile.json"))["provider"], "codex");
    // A name of the board's own that is an AI's: the AI's teammate gets another one there.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({}));
    write(&root.join("profiles/a/huddle-presets.json"), json!([{ "name": "codex", "prompt": "Mine.", "provider": "claude" }]));
    let team = Team::new(root);
    move_boards(&team, &InUse { ready: vec!["codex"], tickets: &|_| HashSet::new() }, &mut |_| true).unwrap();
    assert_eq!(team.who("a").of_ai("codex").unwrap()["name"], "codex-2");
    assert_eq!(team.who("a").get("codex").unwrap()["prompt"], "Mine.");
}

#[test]
fn a_new_data_folder_gets_no_teammates_and_its_marker() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = Team::new(root);
    let m = run(&team, &["claude", "codex"], &mut |_| true).unwrap();
    assert_eq!(m, Moved::default());
    assert_eq!(files(root).keys().collect::<Vec<_>>(), [MOVED_FILE]);
    // A board made later works on its settings until it has a first teammate.
    board(root, "a", json!({ "provider": "codex" }));
    run(&team, &["claude"], &mut |_| true).unwrap();
    assert!(team.who("a").default().is_none());
    assert_eq!(team.people("a").unwrap(), json!({ "default": null, "needsFirst": true, "teammates": [] }));
    let p = read(&root.join("profiles/a/profile.json")).as_object().cloned().unwrap();
    let mut q = p.clone();
    q.insert("codexModel".into(), json!("gpt-y"));
    team.board_settings_changed("a", &p, &q).unwrap();
    assert!(!root.join("huddle-presets.json").exists());
    // A mention of Codex makes its teammate, with the board's settings.
    write(&root.join("profiles/a/profile.json"), Value::Object(q));
    assert_eq!(team.ensure_ai("a", "codex").unwrap()["model"], "gpt-y");
    assert_eq!(team.ensure_ai("a", "codex").unwrap()["name"], "codex");
    assert_eq!(names(&read(&root.join("huddle-presets.json"))), ["codex"]);
}

fn call(team: &Team, method: &str, path: &str, body: Value) -> (u16, Value) {
    let parts: Vec<String> = path.split('/').map(String::from).collect();
    assert!(routes::claims(method, &parts), "{method} {path}");
    let a = routes::answer(team, &Call { method, parts: &parts, scope: None, by_ai: false, ticket: None, by: None, body: body.to_string().as_bytes() });
    (a.status, a.value)
}

#[test]
fn settings_and_teammates_follow_each_other() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    let team = Team::new(root);
    run(&team, &["claude"], &mut |_| true).unwrap();
    let profile = |b: &str| read(&root.join(format!("profiles/{b}/profile.json")));

    // Another model in Settings: that board's own version, and only there.
    let before = profile("b").as_object().cloned().unwrap();
    let mut after = before.clone();
    after.insert("model".into(), json!("sonnet"));
    write(&root.join("profiles/b/profile.json"), Value::Object(after.clone()));
    team.board_settings_changed("b", &before, &after).unwrap();
    assert_eq!(team.who("b").of_ai("claude").unwrap()["model"], "sonnet");
    assert_eq!(team.who("c").of_ai("claude").unwrap()["model"], Value::Null);
    // Another default AI in Settings: that AI's teammate.
    let mut next = after.clone();
    next.insert("provider".into(), json!("grok"));
    write(&root.join("profiles/b/profile.json"), Value::Object(next.clone()));
    team.board_settings_changed("b", &after, &next).unwrap();
    assert_eq!(team.who("b").default().unwrap()["name"], "grok");
    assert_eq!(profile("b")["defaultTeammate"], "grok");

    // The teammate for all boards saved: the settings of every board that sees it, not of one with its own version.
    team.save_preset("c", Some(&json!({ "name": "claude", "effort": "low" })), Some(&json!("global"))).unwrap();
    assert_eq!(profile("c")["effort"], "low");
    assert_eq!((&profile("d")["model"], &profile("d")["effort"]), (&json!("opus"), &json!("ultracode")));
    assert_eq!(profile("b")["model"], "sonnet");

    // An ordinary teammate as the default: new tickets start on its AI.
    let (s, v) = call(&team, "POST", "profiles/c/teammates/default", json!({ "name": "@reviewer-codex" }));
    assert_eq!((s, &v["default"]), (200, &json!("reviewer-codex")));
    assert_eq!((&v["teammates"][0]["name"], &v["teammates"][0]["isDefault"], &v["teammates"][0]["runsOn"]["ai"]), (&json!("reviewer-codex"), &json!(true), &json!("codex")));
    assert_eq!(profile("c")["provider"], "codex");
    // For all boards: the ones without their own pick follow.
    let (s, _) = call(&team, "POST", "profiles/c/teammates/default", json!({ "name": "codex", "scope": "global" }));
    assert_eq!(s, 200);
    assert_eq!((team.who("d").default().unwrap()["name"].clone(), profile("d")["provider"].clone()), (json!("codex"), json!("codex")));
    assert!(profile("c").get("defaultTeammate").is_none());
    assert_eq!(team.who("b").default().unwrap()["name"], "grok");

    // Renamed: it stays the default, keeps its jobs, and is still that AI's own.
    team.rename_preset("a", "codex", Some(&json!("hoot")), Some("board")).unwrap();
    assert_eq!(profile("a")["defaultTeammate"], "hoot");
    team.rename_preset("d", "codex", Some(&json!("cody")), Some("global")).unwrap();
    assert_eq!(read(&root.join("teammates.json"))["default"], "cody");
    assert_eq!(team.who("d").of_ai("codex").unwrap()["name"], "cody");
    assert_eq!(team.who("a").of_ai("codex").unwrap()["name"], "hoot");

    let (s, v) = call(&team, "POST", "profiles/c/teammates/default", json!({ "name": "nobody" }));
    assert_eq!((s, v["error"].as_str().unwrap()), (404, "no teammate \"nobody\" on this board"));
    let (s, v) = call(&team, "POST", "profiles/a/teammates/default", json!({ "name": "qa", "scope": "global" }));
    assert_eq!((s, v["error"].as_str().unwrap()), (400, "@qa is only on this board, so it can't be the default for all boards"));
}

#[test]
fn the_list_has_each_teammate_with_what_it_runs_on() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    let team = Team::new(root);
    run(&team, &["claude"], &mut |_| true).unwrap();
    let (s, v) = call(&team, "GET", "profiles/a/teammates", Value::Null);
    assert_eq!(s, 200);
    assert_eq!(v["default"], "codex");
    let list = v["teammates"].as_array().unwrap();
    assert_eq!(list.iter().map(|t| t["name"].as_str().unwrap()).collect::<Vec<_>>(), ["codex", "claude", "gemini", "qa", "reviewer", "reviewer-codex"]);
    let claude = &list[1];
    assert_eq!((&claude["label"], &claude["face"]["animal"], &claude["does"], &claude["canWork"], &claude["isDefault"]), (&json!("Momo"), &json!("cat"), &json!("Works your tickets and chats"), &json!(true), &json!(false)));
    assert_eq!((&claude["jobs"], &claude["counts"]["desks"], &claude["account"]), (&json!([]), &json!(0), &Value::Null));
    // No run loop here: only Claude counts as set up.
    assert_eq!((&list[0]["canWork"], &list[0]["why"]), (&json!(false), &json!("Codex isn't installed on this Mac.")));
    // The older list leaves the AIs' own out: the screens that read it show the AIs by themselves.
    let (_, v) = call(&team, "GET", "profiles/a/huddle-presets", Value::Null);
    let old: Vec<String> = names(&v);
    assert_eq!(old, ["main", "reviewer", "qa", "reviewer-codex"]);
}

fn go(team: &Team, ready: &[&'static str]) -> Result<Moved, String> {
    move_boards(team, &InUse { ready: ready.to_vec(), tickets: &|_| HashSet::new() }, &mut |_| true)
}

#[test]
fn a_board_that_is_not_moved_works_on_its_own_settings_only() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "ok", json!({ "provider": "claude" }));
    board(root, "damaged", json!({ "provider": "codex", "codexModel": "special-model", "model": "opus" }));
    let list = root.join("profiles/damaged/huddle-presets.json");
    let settings = root.join("profiles/damaged/profile.json");
    fs::write(&list, "bad json").unwrap();
    let team = Team::new(root);
    // Before the move nothing follows the teammates either.
    write(&root.join("huddle-presets.json"), json!([{ "name": "claude", "prompt": "x", "provider": "claude", "model": "haiku", "aiOf": "claude" }]));
    assert!(team.who("ok").of_ai("claude").is_none() && team.who("ok").default().is_none());
    fs::remove_file(root.join("huddle-presets.json")).unwrap();

    go(&team, &["claude", "codex"]).unwrap();
    let before = fs::read_to_string(&settings).unwrap();
    // A teammate for all boards saved, changed, renamed, made the default: the board left behind keeps its settings.
    call(&team, "POST", "profiles/ok/huddle-presets", json!({ "name": "helper", "prompt": "Help.", "provider": "claude", "scope": "global" }));
    call(&team, "PUT", "profiles/ok/huddle-presets/codex", json!({ "model": null, "effort": "low", "scope": "global" }));
    assert_eq!(call(&team, "POST", "profiles/ok/teammates/default", json!({ "name": "helper", "scope": "global" })).0, 200);
    call(&team, "POST", "profiles/ok/huddle-presets/helper/rename", json!({ "name": "aide" }));
    assert_eq!(fs::read_to_string(&settings).unwrap(), before);
    let who = team.who("damaged");
    assert!(who.default().is_none() && who.of_ai("codex").is_none() && who.get("aide").is_some());
    assert_eq!(call(&team, "POST", "profiles/damaged/teammates/default", json!({ "name": "aide" })).0, 409);
    assert_eq!(team.ensure_ai("damaged", "codex").unwrap_err().status, 409);
    // A setting changed there meanwhile is what the move then takes, and the damaged file isn't written over.
    let p = read(&settings).as_object().cloned().unwrap();
    let mut q = p.clone();
    q.insert("codexModel".into(), json!("newer-model"));
    write(&settings, Value::Object(q.clone()));
    team.board_settings_changed("damaged", &p, &q).unwrap();
    assert_eq!(fs::read_to_string(&list).unwrap(), "bad json");
    write(&list, json!([]));
    go(&team, &["claude", "codex"]).unwrap();
    assert_eq!(team.who("damaged").of_ai("codex").unwrap()["model"], "newer-model");
    assert_eq!(team.who("damaged").default().unwrap()["name"], "codex");
    assert_eq!((&read(&settings)["provider"], &read(&settings)["codexModel"]), (&json!("codex"), &json!("newer-model")));

    // The same for a file damaged long after the move.
    let before = fs::read_to_string(&settings).unwrap();
    fs::write(&list, "bad again").unwrap();
    call(&team, "PUT", "profiles/ok/huddle-presets/codex", json!({ "effort": "high", "scope": "global" }));
    assert_eq!(fs::read_to_string(&settings).unwrap(), before);
}

#[test]
fn a_board_put_right_later_changes_no_other_board() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "healthy", json!({ "provider": "claude" }));
    board(root, "mine", json!({ "provider": "claude", "codexModel": "mine" }));
    board(root, "other", json!({ "provider": "codex", "codexModel": "special-model" }));
    board(root, "damaged", json!({ "provider": "codex", "codexModel": "special-model" }));
    let list = root.join("profiles/damaged/huddle-presets.json");
    for s in ["damaged", "other", "mine"] {
        fs::write(root.join(format!("profiles/{s}/huddle-presets.json")), "bad json").unwrap();
    }
    let team = Team::new(root);
    go(&team, &["claude"]).unwrap();
    for s in ["other", "mine"] {
        write(&root.join(format!("profiles/{s}/huddle-presets.json")), json!([]));
    }
    write(&list, json!([]));
    // Grok was signed in since and has no teammate: a board put right makes only what it needs itself.
    let m = go(&team, &["claude", "grok"]).unwrap();
    assert!(!m.added.iter().any(|a| a.contains("grok")), "{:?}", m.added);
    let model = |b: &str| team.who(b).of_ai("codex").unwrap()["model"].clone();
    assert_eq!((model("healthy"), model("mine"), model("other"), model("damaged")), (Value::Null, json!("mine"), json!("special-model"), json!("special-model")));
    assert_eq!(team.who("healthy").default().unwrap()["name"], "claude");
    assert!(read(&root.join("profiles/healthy/profile.json")).get("codexModel").is_none());
}

#[test]
fn a_damaged_schedule_or_names_file_is_tried_again() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({ "provider": "claude" }));
    let s = root.join("profiles/a/schedules/s1.json");
    fs::create_dir_all(s.parent().unwrap()).unwrap();
    fs::write(&s, "bad").unwrap();
    let team = Team::new(root);
    let m = go(&team, &["claude"]).unwrap();
    assert_eq!(m.left.len(), 1);
    assert!(m.left[0].1.contains("s1.json"), "{:?}", m.left);
    assert_eq!(read(&root.join(MOVED_FILE))["left"], json!(["a"]));
    write(&s, json!({ "id": "s1", "provider": "codex" }));
    go(&team, &["claude"]).unwrap();
    assert_eq!(read(&root.join(MOVED_FILE))["left"], json!([]));
    assert!(team.who("a").of_ai("codex").is_some());

    // The names file is for all boards: nothing is done until it reads again.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({ "provider": "claude" }));
    fs::write(root.join("avatars.json"), "bad").unwrap();
    let before = files(root);
    assert!(go(&Team::new(root), &["claude"]).unwrap_err().contains("avatars.json"));
    assert_eq!(files(root), before);
}

#[test]
fn a_new_teammate_never_takes_the_place_of_an_ai_s_own() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({ "model": "opus" }));
    board(root, "b", json!({ "model": "opus" }));
    let team = Team::new(root);
    go(&team, &["claude", "codex"]).unwrap();
    let before = files(root);
    for name in ["claude", "@Codex"] {
        for scope in ["board", "global"] {
            let (s, v) = call(&team, "POST", "profiles/a/huddle-presets", json!({ "name": name, "prompt": "Pirate.", "provider": "claude", "model": "haiku", "scope": scope }));
            assert_eq!(s, 409, "{name} {scope}");
            assert!(v["error"].as_str().unwrap().contains("own teammate"), "{v}");
        }
    }
    assert_eq!(files(root), before);
    // Editing it names it in the address. An AI without one leaves its name free, and other teammates save as before.
    assert_eq!(call(&team, "PUT", "profiles/a/huddle-presets/claude", json!({ "model": "sonnet", "scope": "board" })).0, 200);
    assert_eq!(call(&team, "POST", "profiles/a/huddle-presets", json!({ "name": "grok", "prompt": "x", "provider": "claude" })).0, 201);
    assert_eq!(call(&team, "POST", "profiles/a/huddle-presets", json!({ "name": "grok", "prompt": "y", "provider": "claude" })).0, 201);
    // Nor does one become an AI's own by its name: the older lists would lose it, and the next save with it.
    let become_own = |r: (u16, Value)| assert_eq!((r.0, r.1["error"].as_str().unwrap().contains("own teammate")), (409, true));
    become_own(call(&team, "POST", "profiles/a/huddle-presets", json!({ "name": "gemini", "prompt": "x", "provider": "gemini" })));
    become_own(call(&team, "POST", "profiles/a/huddle-presets", json!({ "name": "grok", "prompt": "y", "provider": "grok" })));
    call(&team, "POST", "profiles/a/huddle-presets", json!({ "name": "helper", "prompt": "x", "provider": "gemini" }));
    become_own(call(&team, "POST", "profiles/a/huddle-presets/helper/rename", json!({ "name": "gemini" })));
    assert!(team.who("a").get("helper").is_some() && team.who("a").of_ai("gemini").is_none());
    // An AI's own may go back to its name.
    assert_eq!(call(&team, "POST", "profiles/a/huddle-presets/codex/rename", json!({ "name": "hoot" })).0, 200);
    assert_eq!(call(&team, "POST", "profiles/a/huddle-presets/hoot/rename", json!({ "name": "codex" })).0, 200);
    assert_eq!(team.who("a").of_ai("codex").unwrap()["name"], "codex");
}

#[test]
fn a_renamed_teammate_still_sits_at_its_tickets_desks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({}));
    board(root, "own", json!({}));
    let team = Team::new(root);
    go(&team, &["claude"]).unwrap();
    let save = |b: &str, name: &str, scope: &str, prompt: &str| assert_eq!(call(&team, "POST", &format!("profiles/{b}/huddle-presets"), json!({ "name": name, "prompt": prompt, "provider": "claude", "scope": scope })).0, 201);
    let rename = |b: &str, from: &str, to: &str| assert_eq!(call(&team, "POST", &format!("profiles/{b}/huddle-presets/{from}/rename"), json!({ "name": to })).0, 200);
    let desk = |b: &str, t: Value| team.who(b).at_desk(t.as_object().unwrap(), None).map(|s| (s.name, s.row.map(|r| r["prompt"].as_str().unwrap().to_string()))).unwrap();
    let old = json!({ "teammate": "critic", "createdAt": "2026-11-01T00:00:00.000Z" });
    let later = json!({ "teammate": "critic", "createdAt": "2099-01-01T00:00:00.000Z" });
    save("a", "critic", "global", "First.");
    save("own", "critic", "board", "Own.");
    rename("a", "critic", "judge");
    rename("a", "judge", "arbiter");
    let first = |n: &str| (n.to_string(), Some("First.".to_string()));
    assert_eq!(desk("a", old.clone()), first("arbiter"));
    assert_eq!(desk("a", json!({ "teammate": "judge", "createdAt": "2026-11-01T00:00:00.000Z" })), first("arbiter"));
    // A board with its own teammate of the old name means that one.
    assert_eq!(desk("own", old.clone()).1.as_deref(), Some("Own."));
    // Edited, and put in a board's own version: still found.
    assert_eq!(call(&team, "PUT", "profiles/a/huddle-presets/arbiter", json!({ "does": "Judges" })).0, 200);
    assert_eq!(desk("a", old.clone()), first("arbiter"));
    // Somebody new under the old name gets the tickets from now on, not the old ones.
    save("a", "critic", "global", "New.");
    assert_eq!(desk("a", old.clone()), first("arbiter"));
    assert_eq!(desk("a", later.clone()), ("critic".into(), Some("New.".into())));
    // What counts is when a ticket got its teammate, which may be long after it was made.
    let mut got = old.as_object().unwrap().clone();
    got.insert("teammateAt".into(), json!("2099-01-01T00:00:00.000Z"));
    assert_eq!(desk("a", Value::Object(got)), ("critic".into(), Some("New.".into())));
    // Back to the first name.
    rename("a", "critic", "critic-2");
    rename("a", "arbiter", "critic");
    assert_eq!(desk("a", old), first("critic"));
    // Deleted: the ticket keeps the name, with nobody there.
    assert_eq!(desk("a", json!({ "teammate": "gone" })), ("gone".into(), None));
}

#[test]
fn clearing_an_ai_s_plain_name_clears_the_older_screens_one() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({}));
    write(&root.join("avatars.json"), json!({ "claude": { "name": "Momo" } }));
    let team = Team::new(root);
    let got = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let g = got.clone();
    team.set_label_saved(std::sync::Arc::new(move |a: &str, n: &str| g.lock().unwrap().push(format!("{a}={n}"))));
    go(&team, &["claude"]).unwrap();
    for label in [json!("Nova"), json!("Nova"), Value::Null, json!("Nova"), json!("claude")] {
        team.save_preset("a", Some(&json!({ "name": "claude", "label": label })), Some(&json!("global"))).unwrap();
    }
    team.save_preset("a", Some(&json!({ "name": "claude", "effort": "low" })), Some(&json!("global"))).unwrap();
    assert_eq!(*got.lock().unwrap(), ["claude=Nova", "claude=", "claude=Nova", "claude="]);
}

#[test]
fn a_default_without_an_ai_of_its_own_starts_tickets_on_the_ai_the_list_shows() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "a", json!({ "provider": "codex" }));
    write(&root.join("huddle-presets.json"), json!([{ "name": "oldie", "prompt": "Old.", "model": "sonnet", "effort": "low" }]));
    let team = Team::new(root);
    go(&team, &["claude", "codex"]).unwrap();
    for scope in ["board", "global"] {
        let (s, v) = call(&team, "POST", "profiles/a/teammates/default", json!({ "name": "oldie", "scope": scope }));
        assert_eq!((s, &v["teammates"][0]["runsOn"]["ai"]), (200, &json!("claude")));
        assert_eq!(read(&root.join("profiles/a/profile.json"))["provider"], "claude");
        board(root, "a", json!({ "provider": "codex" }));
    }
}

#[test]
fn settings_changed_between_a_cut_off_move_and_the_next_start_count() {
    for i in 0..10 {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        old_folder(root);
        let team = Team::new(root);
        let mut n = 0;
        assert!(run(&team, &["claude"], &mut |_| { n += 1; n <= i }).unwrap().stopped);
        let file = root.join("profiles/a/profile.json");
        let before = read(&file).as_object().cloned().unwrap();
        let mut after = before.clone();
        after.extend(json!({ "provider": "claude", "codexModel": "gpt-new", "model": "sonnet", "helperProvider": null }).as_object().unwrap().clone());
        write(&file, Value::Object(after.clone()));
        team.board_settings_changed("a", &before, &after).unwrap();
        run(&team, &["claude"], &mut |_| true).unwrap();
        let who = team.who("a");
        assert_eq!((&who.of_ai("codex").unwrap()["model"], &who.of_ai("claude").unwrap()["model"]), (&json!("gpt-new"), &json!("sonnet")), "step {i}");
        assert_eq!((&who.default().unwrap()["name"], &who.job("small").unwrap()["name"]), (&json!("claude"), &json!("claude")), "step {i}");
        team.mirror("a").unwrap();
        let p = read(&file);
        assert_eq!((&p["provider"], &p["codexModel"], &p["model"]), (&json!("claude"), &json!("gpt-new"), &json!("sonnet")), "step {i}");
    }
}

#[test]
fn a_board_made_while_every_other_one_waits_keeps_its_own_default() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "first", json!({ "provider": "codex" }));
    let list = root.join("profiles/first/huddle-presets.json");
    fs::write(&list, "bad").unwrap();
    let team = Team::new(root);
    // Claude isn't signed in at first, so it has no teammate yet.
    go(&team, &["codex"]).unwrap();
    assert!(!root.join("teammates.json").exists());
    board(root, "fresh", json!({ "provider": "claude" }));
    write(&list, json!([]));
    go(&team, &["claude", "codex"]).unwrap();
    team.save_preset("first", Some(&json!({ "name": "helper", "prompt": "Help.", "provider": "claude" })), Some(&json!("global"))).unwrap();
    for (b, ai) in [("fresh", "claude"), ("first", "codex")] {
        assert_eq!(team.who(b).default().unwrap()["name"], ai, "{b}");
        assert_eq!(read(&root.join(format!("profiles/{b}/profile.json")))["provider"], ai, "{b}");
    }
}

/// A new data folder with two boards: `a`, where setup runs, and `b`.
fn new_folder(root: &Path, b: Value) -> Team {
    let team = Team::new(root);
    run(&team, &[], &mut |_| true).unwrap();
    board(root, "a", json!({}));
    board(root, "b", b);
    team
}

#[test]
fn the_first_teammate_is_the_default_everywhere_under_the_name_it_got() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = new_folder(root, json!({}));
    let first = |body: Value| call(&team, "POST", "profiles/a/teammates/first", body);
    for (bad, status) in [(json!({}), 400), (json!({ "ai": "gpt" }), 400), (json!({ "ai": "codex", "name": "you" }), 400), (json!({ "ai": "codex", "name": "x".repeat(25) }), 400), (json!({ "ai": "codex", "name": "Claude" }), 409), (json!({ "ai": "codex", "also": "claude" }), 400)] {
        assert_eq!(first(bad.clone()).0, status, "{bad}");
    }
    assert!(!root.join("huddle-presets.json").exists(), "a refused one leaves nothing behind");

    let (status, list) = first(json!({ "ai": "codex", "name": "  Rusty   the 2nd " }));
    assert_eq!((status, &list["default"], &list["needsFirst"]), (201, &json!("rusty-the-2nd"), &json!(false)));
    let one = &list["teammates"][0];
    assert_eq!((list["teammates"].as_array().unwrap().len(), &one["label"], &one["aiOf"], &one["isDefault"]), (1, &json!("Rusty the 2nd"), &json!("codex"), &json!(true)));
    assert_eq!(read(&root.join("teammates.json")), json!({ "default": "rusty-the-2nd", "jobs": { "alerts": "rusty-the-2nd", "small": "rusty-the-2nd" } }));
    assert_eq!(team.people("b").unwrap()["default"], "rusty-the-2nd");
    // The older settings follow, so nothing falls back to Claude.
    assert_eq!(read(&root.join("profiles/a/profile.json"))["provider"], "codex");
    // A second tap, or another window.
    let before = files(root);
    assert_eq!(first(json!({ "ai": "claude" })).0, 409);
    assert_eq!(files(root), before);
}

/// Alerts and small jobs read text from outside: setup and the one-time move never give them to Grok or Gemini.
#[test]
fn nothing_automatic_gives_a_job_that_reads_outside_text_to_grok_or_gemini() {
    let jobs = |body: Value| {
        let tmp = tempfile::tempdir().unwrap();
        let team = new_folder(tmp.path(), json!({}));
        assert_eq!(call(&team, "POST", "profiles/a/teammates/first", body).0, 201);
        read(&tmp.path().join("teammates.json"))["jobs"].clone()
    };
    for ai in ["grok", "gemini"] {
        assert_eq!(jobs(json!({ "ai": ai })), json!({}));
        assert_eq!(jobs(json!({ "ai": ai, "also": ["codex"] })), json!({}));
        assert_eq!(jobs(json!({ "ai": ai, "also": ["claude"] })), json!({ "alerts": "claude", "small": "claude" }));
    }
    assert_eq!(jobs(json!({ "ai": "codex", "also": ["grok", "claude"] })), json!({ "alerts": "codex", "small": "claude" }));

    // A Mac with only Grok, moved: its teammate is the default and has no such job. Codex keeps what the move gave it.
    for (ai, want) in [("grok", json!({})), ("codex", json!({ "alerts": "codex", "small": "codex" }))] {
        let tmp = tempfile::tempdir().unwrap();
        board(tmp.path(), "a", json!({ "provider": ai }));
        let team = Team::new(tmp.path());
        move_boards(&team, &InUse { ready: vec![ai], tickets: &|_: &str| HashSet::from([ai.to_string()]) }, &mut |_| true).unwrap();
        let saved = read(&tmp.path().join("teammates.json"));
        assert_eq!((&saved["default"], &saved["jobs"]), (&json!(ai), &want));
    }
}

#[test]
fn a_second_ai_joins_and_a_board_that_picked_another_ai_keeps_it() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = new_folder(root, json!({ "provider": "grok" }));
    // Mentioned before setup: that one gets the name.
    team.ensure_ai("a", "codex").unwrap();
    assert_eq!(team.people("a").unwrap()["needsFirst"], true);
    let (status, list) = call(&team, "POST", "profiles/a/teammates/first", json!({ "ai": "codex", "name": "Momo", "also": ["claude", "codex"] }));
    assert_eq!((status, &list["default"]), (201, &json!("momo")));
    let all = read(&root.join("huddle-presets.json"));
    assert_eq!(names(&all), ["momo", "claude", "grok"]);
    assert_eq!(team.people("b").unwrap()["default"], "grok");
}

#[test]
fn a_teammate_the_user_made_means_no_setup_one_a_review_added_does_not() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = new_folder(root, json!({}));
    write(&root.join("huddle-presets.json"), json!([{ "name": "security", "prompt": "Look.", "provider": "claude", "addedBy": "review" }]));
    assert_eq!(team.people("a").unwrap()["needsFirst"], true);
    write(&root.join("huddle-presets.json"), json!([{ "name": "security", "prompt": "Look.", "provider": "claude", "addedBy": null }]));
    assert_eq!(team.people("a").unwrap()["needsFirst"], false);
    assert_eq!(call(&team, "POST", "profiles/a/teammates/first", json!({ "ai": "claude" })).0, 409);
}

#[test]
fn core_agent_only_changes_future_work() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    old_folder(root);
    let team = Team::new(root);
    run(&team, &["claude"], &mut |_| true).unwrap();
    let pick = |slug: &str, scope: &str, name: &str| {
        let (s, v) = call(&team, "POST", &format!("profiles/{slug}/teammates/default"), json!({ "name": name, "scope": scope }));
        assert_eq!(s, 200, "{v}");
        v
    };
    let old = read(&root.join("profiles/a/profile.json"));
    assert_eq!(call(&team, "POST", "profiles/a/teammates/default", json!({"scope":"core","name":"qa"})).0, 400);
    let first = pick("b", "core", "claude");
    assert_eq!(team.people("a").unwrap()["default"], "claude");
    assert_eq!(read(&root.join("profiles/a/profile.json")), old);
    assert_eq!(team.who("a").default().unwrap()["name"], "codex");
    board(root, "new", json!({"provider":"codex"}));
    assert_eq!(team.people("new").unwrap()["default"], "claude");
    assert_eq!(pick("a", "board", "qa")["boardOverride"], "qa");
    pick("a", "core", "codex");
    let back = pick("a", "core", "claude");
    assert_ne!(first["coreRevision"], back["coreRevision"]);
    assert_eq!(back["default"], "qa");
    assert_eq!(pick("a", "inherit", "")["default"], "claude");
    pick("b", "core", "codex");
    assert_eq!(Team::new(root).people("a").unwrap()["default"], "codex");
}

fn defaults_fixture(root: &Path) -> Team {
    old_folder(root);
    let team = Team::new(root);
    run(&team, &["claude"], &mut |_| true).unwrap();
    team
}

#[test]
fn guarded_defaults_reject_stale_tabs() {
    let tmp = tempfile::tempdir().unwrap();
    let team = defaults_fixture(tmp.path());
    let save = |body| call(&team, "POST", "profiles/a/teammates/default", body);
    let old = json!({"coreRevision":0,"default":"codex","boardOverride":null});
    team.set_core("b","claude").unwrap();
    assert_eq!(save(json!({"scope":"board","name":"qa","expected":old})).0,409);
    let first = json!({"coreRevision":1,"default":"claude","boardOverride":null});
    assert_eq!(save(json!({"scope":"board","name":"qa","expected":first})).0,200);
    assert_eq!(save(json!({"scope":"inherit","expected":first})).0,409);
    assert_eq!(team.people("a").unwrap()["default"],"qa");
}

#[test]
fn guarded_defaults_validate_both_before_saving() {
    let tmp = tempfile::tempdir().unwrap();
    let team = defaults_fixture(tmp.path());
    let save = |local: &str| call(&team, "POST", "profiles/a/teammates/default",
        json!({"scope":"core","name":"claude","boardOverride":local,"expected":{"coreRevision":0,"default":"codex","boardOverride":null}}));
    assert_eq!(save("gone").0,404);
    assert_eq!(team.people("a").unwrap()["coreRevision"],0);
    assert_eq!(save("qa").0,200);
    assert_eq!(team.people("a").unwrap()["default"],"qa");
    assert_eq!(team.people("b").unwrap()["default"],"claude");
}

#[test]
fn guarded_defaults_transfer_and_restore_only_affected_rows() {
    use ckanban_board_prompts::team::{layers::Level, removal::Takers};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = defaults_fixture(root);
    team.set_core("b","reviewer").unwrap();
    team.set_default("b","reviewer",Level::Board).unwrap();
    team.set_default("c","codex",Level::Board).unwrap();
    write(&root.join("profiles/a/huddle-presets.json"),json!([{"name":"reviewer","prompt":"Local."}]));
    let t = team.delete_target("b","reviewer",Some("global"),false).unwrap();
    assert!(team.holds(&t).default_everywhere);
    let plan = team.plan_removal(&t,&Takers{default:Some("claude".into()),..Default::default()}).unwrap();
    team.apply_removal("b","reviewer",Level::Global,&plan).unwrap();
    assert_eq!(team.people("a").unwrap()["default"],"reviewer");
    assert_eq!(team.people("b").unwrap()["boardOverride"],"claude");
    assert_eq!(team.people("c").unwrap()["default"],"codex");
    assert_eq!(team.people("b").unwrap()["coreRevision"],2);
    let file = root.join("huddle-presets.json");
    let before = read(&file);
    let mut reused = before.clone();
    reused.as_array_mut().unwrap().push(json!({"name":"reviewer","prompt":"New."}));
    write(&file,reused);
    assert_eq!(team.people("b").unwrap()["default"],"claude");
    write(&file,before);
    team.inherit_core("b").unwrap();
    team.undo_removal("b",Level::Global,&mut [plan],0).unwrap();
    assert_eq!(team.people("b").unwrap()["coreAgent"],"reviewer");
    assert_eq!(team.people("b").unwrap()["coreRevision"],3);
    assert_eq!(team.people("b").unwrap()["boardOverride"],Value::Null);
    assert_eq!(team.people("a").unwrap()["boardOverride"],Value::Null);
}

#[test]
fn guarded_defaults_rename_keeps_the_local_version() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = defaults_fixture(root);
    team.set_core("b","reviewer").unwrap();
    write(&root.join("profiles/a/huddle-presets.json"),json!([{"name":"reviewer","prompt":"Local."}]));
    team.rename_preset("b","reviewer",Some(&json!("checker")),Some("global")).unwrap();
    assert_eq!(team.people("b").unwrap()["coreRevision"],2);
    assert_eq!(team.people("b").unwrap()["default"],"checker");
    assert_eq!(team.people("a").unwrap()["default"],"reviewer");
    team.rename_preset("a","reviewer",Some(&json!("mine")),Some("board")).unwrap();
    assert_eq!(team.people("a").unwrap()["boardOverride"],"mine");
}

#[cfg(unix)]
#[test]
fn guarded_defaults_roll_back_when_the_shared_write_fails() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = defaults_fixture(root);
    // Only the second atomic replacement fails. The board directory remains writable.
    let original = fs::metadata(root).unwrap().permissions();
    fs::set_permissions(root, fs::Permissions::from_mode(0o500)).unwrap();
    let result = call(&team,"POST","profiles/a/teammates/default",json!({"scope":"core","name":"claude","boardOverride":"qa"}));
    fs::set_permissions(root,original).unwrap();
    assert_eq!(result.0,500);
    assert_eq!(team.people("a").unwrap()["coreRevision"],0);
    assert_eq!(team.people("a").unwrap()["boardOverride"],Value::Null);
}

#[test]
fn guarded_defaults_settings_and_team_requests() {
    let tmp = tempfile::tempdir().unwrap();
    let team = defaults_fixture(tmp.path());
    let save = |body| {
        let (status, list) = call(&team, "POST", "profiles/a/teammates/default", body);
        assert_eq!(status, 200, "{list}");
        list
    };
    let legacy = json!({"coreRevision":0,"default":"codex","boardOverride":null});
    let inherited = json!({"coreRevision":1,"default":"claude","boardOverride":null});
    let overridden = json!({"coreRevision":1,"default":"codex","boardOverride":"codex"});
    let first = save(json!({"scope":"core","name":"claude","expected":legacy}));
    assert_eq!(first["default"],"claude");
    assert_eq!(first["boardOverride"],Value::Null);
    for reset_name in ["codex", ""] {
        let local = save(json!({"scope":"board","name":"codex","expected":inherited}));
        assert_eq!(local["boardOverride"],"codex");
        let reset = save(json!({"scope":"inherit","name":reset_name,"expected":overridden}));
        assert_eq!(reset["default"],"claude");
        assert_eq!(reset["boardOverride"],Value::Null);
    }
    assert_eq!(team.people("b").unwrap()["default"],"claude");
}

#[test]
fn legacy_first_face_matches_the_gallery_even_when_mint_is_taken() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let team = new_folder(root, json!({}));
    write(&root.join("avatars.json"), json!({"you":{"animal":"monkey","tile":"mint"}}));
    let (status, gallery) = call(&team, "GET", "profiles/a/teammate-gallery", Value::Null);
    assert_eq!(status, 200);
    let preview = &gallery["faces"]["monkey"];
    assert_eq!(preview["animal"], "monkey");
    assert_ne!(preview["tile"], "mint");
    assert_eq!(call(&team, "POST", "profiles/a/teammates/first", json!({"name":"Developer","ai":"codex"})).0, 201);
    assert_eq!(&read(&root.join("avatars.json"))["developer"], preview);
}

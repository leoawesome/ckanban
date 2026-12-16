//! R11b: the team's files and routes over a temp data folder: what the contract tests can't reach in board mode yet
//! (the squads test needs R2a's ticket writes first), plus the cards that wait for R2a and R11a.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use ckanban_board_prompts::team::routes::{self, Call};
use ckanban_board_prompts::team::{Fail, LearningCards, Team, TicketCards};
use serde_json::{Value, json};

fn board(root: &Path, slug: &str) {
    let dir = root.join("profiles").join(slug);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("profile.json"), r#"{"name":"B","slug":"b","path":"/tmp/x","createdAt":"2026-11-01T00:00:00.000Z"}"#).unwrap();
}

fn call(team: &Team, method: &str, path: &str, body: Value, from_run: bool) -> (u16, Value) {
    let parts: Vec<String> = path.split('/').filter(|p| !p.is_empty()).map(String::from).collect();
    assert!(routes::claims(method, &parts), "{method} {path} is a team route");
    let text = if body.is_null() { String::new() } else { body.to_string() };
    let a = routes::answer(team, &Call { method, parts: &parts, scope: None, from_run, body: text.as_bytes() });
    (a.status, a.value)
}

fn read(p: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(p).unwrap()).unwrap()
}

/// The file's text without each teammate's `updatedAt` line (the save stamps the time; a squad seat naming a gallery
/// entry picks the teammate edited last).
fn without_saved_at(text: &str) -> String {
    let mut out = String::new();
    for l in text.split_inclusive('\n') {
        if l.trim_start().starts_with("\"updatedAt\": \"20") {
            // The line before it ends with a comma it no longer needs.
            if out.ends_with(",\n") {
                out.truncate(out.len() - 2);
                out.push('\n');
            }
            continue;
        }
        out.push_str(l);
    }
    out
}

#[test]
fn squads_make_teammates_refuse_a_taken_name_and_wait_for_their_cards() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    let squad = json!({ "name": "walk-squad", "roster": [{ "handle": "walker", "role": "Walker", "prompt": "Walk." }] });

    let (s, v) = call(&team, "POST", "profiles/b/squads", json!({ "squad": squad, "scope": "board" }), false);
    assert_eq!(s, 201, "{v}");
    assert_eq!(v["teammates"], json!({ "created": ["walker"], "reused": [] }));
    assert_eq!(v["squad"]["roster"], json!([{ "handle": "walker", "preset": "walker" }]));
    assert_eq!(v["squad"]["source"], "board");
    let presets = without_saved_at(&fs::read_to_string(root.join("profiles/b/huddle-presets.json")).unwrap());
    assert_eq!(
        presets,
        "[\n  {\n    \"name\": \"walker\",\n    \"prompt\": \"Walk.\",\n    \"provider\": \"claude\",\n    \"model\": null,\n    \"effort\": null,\n    \"providerPicked\": false,\n    \"gallery\": null,\n    \"mode\": \"tagged\",\n    \"workspace\": \"shared\",\n    \"lead\": false,\n    \"canEdit\": false,\n    \"addedBy\": null,\n    \"addedAt\": null\n  }\n]\n"
    );
    assert!(read(&root.join("profiles/b/huddle-templates.json"))[0]["name"] == "walk-squad");

    let (s, v) = call(&team, "POST", "profiles/b/squads", json!({ "squad": squad }), false);
    assert_eq!(s, 409);
    assert!(v["error"].as_str().unwrap().starts_with("a squad named \"walk-squad\" already exists (Walk squad)"));
    let (s, v) = call(&team, "POST", "profiles/b/squads", json!({ "squad": { "name": "walk-squad", "description": "v2", "roster": squad["roster"] }, "replace": true }), false);
    assert_eq!(s, 201);
    assert_eq!(v["teammates"], json!({ "created": [], "reused": ["walker"] }));
    assert_eq!(v["squad"]["description"], "v2");

    assert_eq!(call(&team, "POST", "profiles/b/squads", json!({ "squad": squad, "card": { "nope": 1 } }), false).0, 400);
    assert_eq!(call(&team, "POST", "profiles/b/squads", json!({ "squad": squad, "card": [] }), false).0, 400);
    assert_eq!(call(&team, "POST", "profiles/b/squads", json!({ "squad": squad, "replace": true, "card": { "ticketId": "t_missing", "uuid": "u1" } }), false).0, 404);
    let (s, v) = call(&team, "POST", "profiles/b/squads", json!({ "squad": squad }), true);
    assert_eq!(s, 403);
    assert!(v["error"].as_str().unwrap().starts_with("a board or huddle run can't save squads"));
    assert_eq!(call(&team, "POST", "profiles/nope/squads", json!({ "squad": squad }), false), (404, json!({ "error": "board nope not found" })));
    assert_eq!(call(&team, "POST", "profiles/b/squads", json!({ "squad": squad, "scope": "everywhere" }), false).0, 400);

    // A ticket's card waits for R2a, a huddle's for R11a: refused before anything is written.
    let tdir = root.join("profiles/b/tickets/t_20261101_ab12");
    fs::create_dir_all(&tdir).unwrap();
    fs::write(tdir.join("ticket.md"), "---\nid: t_20261101_ab12\n---\n").unwrap();
    let before = fs::read_to_string(root.join("profiles/b/huddle-templates.json")).unwrap();
    let carded = json!({ "squad": { "name": "other", "roster": [{ "role": "Talker" }] }, "card": { "ticketId": "t_20261101_ab12", "uuid": "tu_9" } });
    let (s, v) = call(&team, "POST", "profiles/b/squads", carded.clone(), false);
    assert_eq!(s, 503, "{v}");
    let learn = json!({ "squad": squad, "replace": true, "card": { "huddleId": "h_x", "learningId": "l1" } });
    assert_eq!(call(&team, "POST", "profiles/b/squads", learn.clone(), false).0, 503);
    assert_eq!(fs::read_to_string(root.join("profiles/b/huddle-templates.json")).unwrap(), before);
    assert!(!read(&root.join("profiles/b/huddle-presets.json")).to_string().contains("talker"));

    // With them in, the cards are marked saved.
    #[derive(Default)]
    struct Cards(Mutex<Vec<Value>>);
    impl TicketCards for Cards {
        fn exists(&self, _: &str, id: &str) -> bool {
            id == "t_20261101_ab12"
        }
        fn mark_saved(&self, slug: &str, id: &str, uuid: &str, state: Value) -> Result<(), String> {
            self.0.lock().unwrap().push(json!([slug, id, uuid, state]));
            Ok(())
        }
    }
    impl LearningCards for Cards {
        fn check(&self, _: &str, _: &str, lid: &str) -> Result<(), Fail> {
            if lid == "l1" { Ok(()) } else { Err(Fail::new(404, format!("no learning {lid} in huddle h_x"))) }
        }
        fn mark_saved(&self, slug: &str, hid: &str, lid: &str, target: &str, scope: &str) -> Result<(), String> {
            self.0.lock().unwrap().push(json!([slug, hid, lid, target, scope]));
            Ok(())
        }
    }
    let cards = Arc::new(Cards::default());
    team.set_ticket_cards(cards.clone());
    team.set_learning_cards(cards.clone());
    let (s, v) = call(&team, "POST", "profiles/b/squads", carded, false);
    assert_eq!(s, 201, "{v}");
    let (s, _) = call(&team, "POST", "profiles/b/squads", learn, false);
    assert_eq!(s, 201);
    let mut nope = json!({ "squad": squad, "replace": true, "card": { "huddleId": "h_x", "learningId": "l9" } });
    assert_eq!(call(&team, "POST", "profiles/b/squads", nope.take(), false).0, 404);
    let seen = cards.0.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0][3]["state"], "saved");
    assert_eq!(seen[0][3]["name"], "other");
    assert_eq!(seen[0][3]["scope"], "board");
    assert_eq!(seen[0][3]["teammates"], json!({ "created": ["talker"], "reused": [] }));
    assert!(seen[0][3]["at"].as_str().unwrap().ends_with('Z'));
    assert_eq!(seen[1], json!(["b", "h_x", "l1", "walk-squad", "repo"]));
}

#[test]
fn teammates_move_between_levels_and_reset() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": "Walker", "prompt": "Walk." }), false);
    assert_eq!((s, v["source"].clone()), (201, json!("board")));
    let (s, v) = call(&team, "PUT", "profiles/b/huddle-presets/walker", json!({ "prompt": "Again.", "scope": "global" }), false);
    assert_eq!((s, v["source"].clone(), v["prompt"].clone()), (200, json!("global"), json!("Again.")));
    assert_eq!(read(&root.join("profiles/b/huddle-presets.json")), json!([]));
    assert_eq!(read(&root.join("huddle-presets.json"))[0]["name"], "walker");
    // Deleting goes to the level in effect (global here).
    let (s, v) = call(&team, "DELETE", "profiles/b/huddle-presets/walker", Value::Null, false);
    assert_eq!((s, v["reset"].clone()), (200, json!(false)));
    assert_eq!(read(&root.join("huddle-presets.json")), json!([]));
    assert_eq!(call(&team, "DELETE", "profiles/b/huddle-presets/walker", Value::Null, false).0, 404);
    assert_eq!(call(&team, "DELETE", "profiles/b/huddle-presets/reviewer", Value::Null, false).0, 409);
    // A name that says "built-in" is a 409 too, as in Bun.
    assert_eq!(call(&team, "DELETE", "profiles/b/huddle-presets/built-in", Value::Null, false).0, 409);
    let (_, v) = call(&team, "PUT", "profiles/b/huddle-presets/reviewer", json!({ "prompt": "Mine." }), false);
    assert_eq!((v["source"].clone(), v["base"].clone()), (json!("board"), json!("builtin")));
    // Built-ins are gallery entries now, not teammates: nothing shows again in its place.
    let (_, v) = call(&team, "DELETE", "profiles/b/huddle-presets/reviewer", Value::Null, false);
    assert_eq!(v["reset"], false);
    assert!(v["presets"].as_array().unwrap().iter().all(|p| p["name"] != "reviewer"));
    // The body is required where Bun reads one; other methods and lengths are 404.
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", Value::Null, false), (400, json!({ "error": "invalid JSON body" })));
    assert_eq!(call(&team, "GET", "profiles/b/huddle-presets/x", Value::Null, false).0, 404);
    assert_eq!(call(&team, "GET", "profiles/b/huddle-presets/x", Value::Null, true).0, 403);
    assert_eq!(call(&team, "PATCH", "profiles/b/huddle-templates/x", json!({}), false).0, 404);
    // A damaged file reads as empty, like Bun's readList.
    fs::write(root.join("profiles/b/huddle-templates.json"), "{oops").unwrap();
    let (s, v) = call(&team, "GET", "profiles/b/huddle-templates", Value::Null, false);
    assert_eq!(s, 200);
    assert!(v.as_array().unwrap().iter().all(|t| t["source"] == "builtin"));
}

#[test]
fn role_notes_are_markdown_files_by_scope() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    let (s, v) = call(&team, "PUT", "profiles/b/huddle-notes/reviewer/general", json!({ "notes": [{ "text": "Read the tests first." }] }), false);
    assert_eq!((s, v), (200, json!([{ "text": "Read the tests first.", "by": "you", "date": null, "huddle": null }])));
    assert_eq!(
        fs::read_to_string(root.join("huddle-notes/reviewer.md")).unwrap(),
        "# Huddle notes: role reviewer, all repos\n<!-- Newest first. The first 30 lines go into new agents' instructions. -->\n\n- Read the tests first. <!-- by you -->\n"
    );
    call(&team, "PUT", "profiles/b/huddle-notes/_all/repo", json!({ "notes": [{ "text": "No git here." }] }), false);
    // Files that aren't a role's are left out; index-like names come first, as in a JS object.
    fs::write(root.join("huddle-notes/Bad Name.md"), "- x\n").unwrap();
    fs::write(root.join("huddle-notes/123.md"), "- y\n").unwrap();
    let parts: Vec<String> = ["profiles", "b", "huddle-notes"].map(String::from).to_vec();
    let a = routes::answer(&team, &Call { method: "GET", parts: &parts, scope: None, from_run: false, body: b"" });
    let text = ckanban_core::datafile::to_text(&a.value, ckanban_core::datafile::Layout::Compact);
    assert!(text.starts_with(r#"{"notes":{"123":{"general":[{"text":"y""#), "{text}");
    assert!(text.contains(r#""_all":{"general":[],"repo":[{"text":"No git here.""#));
    assert!(!text.contains("Bad Name"));
    assert!(text.ends_with(r#""cap":30}"#));
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-notes/reviewer/everywhere", json!({ "notes": [] }), false).0, 400);
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-notes/Bad Role!/general", json!({ "notes": [] }), false).0, 400);
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-notes/reviewer/general", json!({ "x": 1 }), false), (400, json!({ "error": "notes must be a list" })));
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-notes/reviewer/general", json!({ "notes": [] }), true).0, 403);
    // A board name can't walk out of profiles/.
    assert_eq!(call(&team, "GET", "profiles/../huddle-notes", Value::Null, false).0, 404);
}

/// The AIs as a test board sees them: Claude ready or not, Codex ready with two models.
struct Ais {
    claude: bool,
}

impl ckanban_board_prompts::team::ai::AiSource for Ais {
    fn ais(&self) -> Vec<AiInfo> {
        let mut list = choice::offline_ais();
        list[0].ready = self.claude;
        list[0].why = (!self.claude).then(|| "Claude isn't signed in.".to_string());
        list[1] = AiInfo {
            id: "codex",
            ready: true,
            why: None,
            at_limit: false,
            reset_at: None,
            models: vec![
                ModelChoice { id: "gpt-6.1-sol".into(), label: "GPT-6.1 Sol".into(), efforts: ["low", "medium", "high", "xhigh"].map(String::from).to_vec(), default: true, default_effort: Some("medium".into()) },
                ModelChoice { id: "gpt-6.1-mini".into(), label: "GPT-6.1 Mini".into(), efforts: ["low", "medium"].map(String::from).to_vec(), default: false, default_effort: None },
            ],
        };
        list
    }
}

use ckanban_board_prompts::provider::ModelChoice;
use ckanban_board_prompts::provider::choice::{self, AiInfo};

#[test]
fn old_teammate_and_squad_files_load_and_changed_builtins_stay_the_users() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    // As older boards wrote them: a label, a Claude model and no AI; a changed built-in; fields this board can't read.
    let old = json!([
        { "name": "old-helper", "role": "Old helper", "prompt": "Help out. Then stop.", "model": "sonnet", "mode": "tagged", "workspace": "shared", "lead": false, "canEdit": false },
        { "name": "reviewer", "role": "My reviewer", "prompt": "Review my way.", "model": null, "mode": "tagged", "workspace": "shared", "lead": false, "canEdit": false },
        { "name": "odd", "prompt": "Odd one.", "provider": "openai", "addedBy": 5, "effort": 3, "providerPicked": "yes" },
    ]);
    fs::write(root.join("profiles/b/huddle-presets.json"), old.to_string()).unwrap();
    fs::write(root.join("profiles/b/huddle-templates.json"), json!([{ "name": "pair", "label": "Pair", "roster": [{ "preset": "old-helper", "model": "sonnet" }] }]).to_string()).unwrap();

    let (s, list) = call(&team, "GET", "profiles/b/huddle-presets", Value::Null, false);
    assert_eq!(s, 200);
    let names: Vec<&str> = list.as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
    // @main and the user's own; the built-ins the user never changed are gallery entries, not teammates.
    assert_eq!(names, ["main", "reviewer", "odd", "old-helper"]);
    let get = |n: &str| list.as_array().unwrap().iter().find(|p| p["name"] == n).unwrap().clone();
    let reviewer = get("reviewer");
    assert_eq!((reviewer["builtin"].clone(), reviewer["gallery"].clone(), reviewer["prompt"].clone()), (json!(false), json!("reviewer"), json!("Review my way.")));
    assert!(reviewer.get("role").is_none());
    let old_helper = get("old-helper");
    assert_eq!((old_helper["provider"].clone(), old_helper["model"].clone(), old_helper["about"].clone()), (json!("claude"), json!("sonnet"), json!("Help out.")));
    assert_eq!(get("odd")["provider"], "claude");
    assert_eq!(get("main")["builtin"], true);
    // The squad file still loads.
    let (s, squads) = call(&team, "GET", "profiles/b/huddle-templates", Value::Null, false);
    assert_eq!(s, 200);
    assert!(squads.as_array().unwrap().iter().any(|t| t["name"] == "pair"));

    // Claude can't run: the old Claude teammate follows the gallery rule (Codex, its default model, closest effort).
    team.set_ais(Arc::new(Ais { claude: false }));
    let (_, list) = call(&team, "GET", "profiles/b/huddle-presets", Value::Null, false);
    let old_helper = list.as_array().unwrap().iter().find(|p| p["name"] == "old-helper").unwrap().clone();
    assert_eq!((old_helper["provider"].clone(), old_helper["model"].clone(), old_helper["providerPicked"].clone()), (json!("codex"), json!("gpt-6.1-sol"), json!(false)));
    // Nothing was written back.
    assert_eq!(read(&root.join("profiles/b/huddle-presets.json")), old);
}

#[test]
fn saving_checks_the_ai_model_and_effort_and_switching_ai_resets_the_model() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    team.set_ais(Arc::new(Ais { claude: true }));
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": "t", "prompt": "Test.", "provider": "claude", "model": "opus", "effort": "max" }), false);
    assert_eq!(s, 201, "{v}");
    assert_eq!((v["provider"].clone(), v["model"].clone(), v["effort"].clone(), v["providerPicked"].clone()), (json!("claude"), json!("opus"), json!("max"), json!(true)));
    // To Codex with no model named: its default model, and Claude's max becomes Codex's closest, xhigh.
    let (s, v) = call(&team, "PUT", "profiles/b/huddle-presets/t", json!({ "provider": "codex" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!((v["provider"].clone(), v["model"].clone(), v["effort"].clone()), (json!("codex"), json!("gpt-6.1-sol"), json!("xhigh")));
    // A choice the AI would refuse is never saved.
    let before = fs::read_to_string(root.join("profiles/b/huddle-presets.json")).unwrap();
    let (s, v) = call(&team, "PUT", "profiles/b/huddle-presets/t", json!({ "model": "opus" }), false);
    assert_eq!(s, 400);
    assert!(v["error"].as_str().unwrap().starts_with("Codex has no model \"opus\""), "{v}");
    let (s, v) = call(&team, "PUT", "profiles/b/huddle-presets/t", json!({ "model": "gpt-6.1-mini", "effort": "high" }), false);
    assert_eq!(s, 400);
    assert!(v["error"].as_str().unwrap().contains("offers the efforts low, medium"), "{v}");
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-presets/t", json!({ "provider": "openai" }), false).0, 400);
    assert_eq!(fs::read_to_string(root.join("profiles/b/huddle-presets.json")).unwrap(), before);
}

#[test]
fn the_gallery_lists_entries_with_this_boards_ai_and_adds_teammates_from_them() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    team.set_ais(Arc::new(Ais { claude: true }));
    let (s, g) = call(&team, "GET", "profiles/b/teammate-gallery", Value::Null, false);
    assert_eq!(s, 200);
    let entries = g["entries"].as_array().unwrap();
    let names: Vec<&str> = entries.iter().map(|e| e["name"].as_str().unwrap()).collect();
    assert!(!names.contains(&"main") && names.contains(&"qa-lead") && names.contains(&"blast-radius"));
    let designer = entries.iter().find(|e| e["name"] == "designer").unwrap();
    assert_eq!((designer["provider"].clone(), designer["reason"].clone(), designer["have"].clone()), (json!("claude"), json!("because Claude is signed in"), Value::Null));
    assert_eq!(designer["standInText"], "When Claude can't run, uses Codex in huddles.");
    assert!(designer["avatar"]["animal"].is_string());
    assert_eq!(g["ais"].as_array().unwrap().len(), 4);

    // Added to this board by default; a taken name gets a suffix; the reply says where it went.
    let (s, v) = call(&team, "POST", "profiles/b/teammate-gallery/designer", Value::Null, false);
    assert_eq!(s, 201, "{v}");
    assert_eq!((v["teammate"]["name"].clone(), v["scope"].clone(), v["where"].clone()), (json!("designer"), json!("board"), json!("this board")));
    assert_eq!((v["teammate"]["gallery"].clone(), v["teammate"]["providerPicked"].clone(), v["teammate"]["provider"].clone()), (json!("designer"), json!(false), json!("claude")));
    let (s, v) = call(&team, "POST", "profiles/b/teammate-gallery/designer", json!({ "scope": "global" }), false);
    assert_eq!(s, 201, "{v}");
    assert_eq!((v["teammate"]["name"].clone(), v["where"].clone()), (json!("designer-2"), json!("all boards")));
    let (_, g) = call(&team, "GET", "profiles/b/teammate-gallery", Value::Null, false);
    let designer = g["entries"].as_array().unwrap().iter().find(|e| e["name"] == "designer").unwrap().clone();
    assert_eq!(designer["have"], json!({ "name": "designer", "scope": "board" }));
    // Undo is a plain delete.
    let parts: Vec<String> = ["profiles", "b", "huddle-presets", "designer-2"].map(String::from).to_vec();
    let a = routes::answer(&team, &Call { method: "DELETE", parts: &parts, scope: Some("global".into()), from_run: false, body: b"" });
    assert_eq!(a.status, 200, "{}", a.value);
    assert_eq!(read(&root.join("huddle-presets.json")), json!([]));

    // Only Codex can run: the gallery says so, and adds on Codex with its default model and effort.
    team.set_ais(Arc::new(Ais { claude: false }));
    let (_, g) = call(&team, "GET", "profiles/b/teammate-gallery", Value::Null, false);
    assert_eq!(g["default"]["provider"], "codex");
    assert_eq!(g["default"]["reason"], "because this board only has Codex");
    assert_eq!(g["default"]["standInText"], "When Codex can't run, no other AI here can stand in.");
    let (_, v) = call(&team, "POST", "profiles/b/teammate-gallery/qa-lead", Value::Null, false);
    assert_eq!((v["teammate"]["provider"].clone(), v["teammate"]["model"].clone(), v["teammate"]["effort"].clone()), (json!("codex"), json!("gpt-6.1-sol"), json!("medium")));
    // Auto-add (a review or squad) marks who added it.
    let v = team.add_from_gallery("b", "security", None, Some("review")).unwrap();
    assert_eq!(v["teammate"]["addedBy"], "review");
    assert!(v["teammate"]["addedAt"].as_str().unwrap().ends_with('Z'));

    assert_eq!(call(&team, "POST", "profiles/b/teammate-gallery/main", Value::Null, false).0, 404);
    assert_eq!(call(&team, "POST", "profiles/b/teammate-gallery/nope", Value::Null, false).0, 404);
    assert_eq!(call(&team, "POST", "profiles/b/teammate-gallery/qa", Value::Null, true).0, 403);
    assert_eq!(call(&team, "POST", "profiles/b/teammate-gallery/qa", json!({ "scope": "everywhere" }), false).0, 400);
    assert_eq!(call(&team, "GET", "profiles/nope/teammate-gallery", Value::Null, false).0, 404);
}

#[test]
fn renaming_a_teammate_updates_the_squads_that_name_it() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    fs::create_dir_all(root.join("profiles/c")).unwrap();
    fs::write(root.join("profiles/c/profile.json"), r#"{"name":"C","slug":"c","path":"/tmp/y","createdAt":"2026-11-02T00:00:00.000Z"}"#).unwrap();
    let team = Team::new(root);
    let save = |name: &str, scope: &str| assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": name, "prompt": "Help.", "scope": scope }), false).0, 201);
    save("pixel", "board");
    save("wide", "global");
    let squad = |slug: &str, name: &str, roster: Value, scope: &str| {
        let (s, v) = call(&team, "POST", &format!("profiles/{slug}/huddle-templates"), json!({ "name": name, "roster": roster, "scope": scope }), false);
        assert_eq!(s, 201, "{v}");
    };
    squad("b", "looks", json!([{ "preset": "designer", "teammate": "pixel" }, { "preset": "pixel", "handle": "px" }, { "preset": "qa" }]), "board");
    squad("b", "all-hands", json!([{ "preset": "wide" }]), "global");
    squad("c", "c-squad", json!([{ "preset": "wide" }]), "board");

    // A board teammate: this board's squads follow it (the pin and the seat), the handle stays.
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/pixel/rename", json!({ "name": "brush" }), true).0, 403);
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/pixel/rename", json!({ "name": "Brush" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["teammate"]["name"], "brush");
    assert_eq!(v["squads"], json!(["b:looks"]));
    let looks = &read(&root.join("profiles/b/huddle-templates.json"))[0];
    assert_eq!(looks["roster"], json!([{ "preset": "designer", "teammate": "brush" }, { "preset": "brush", "handle": "px" }, { "preset": "qa" }]));
    assert!(read(&root.join("profiles/b/huddle-presets.json")).as_array().unwrap().iter().all(|p| p["name"] != "pixel"));

    // An all-boards teammate: the all-boards squads and every board's.
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/wide/rename", json!({ "name": "everyone" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["squads"], json!(["global:all-hands", "c:c-squad"]));
    assert_eq!(read(&root.join("huddle-templates.json"))[0]["roster"], json!([{ "preset": "everyone" }]));
    assert_eq!(read(&root.join("profiles/c/huddle-templates.json"))[0]["roster"], json!([{ "preset": "everyone" }]));

    // Refused: a taken name, @main, a teammate the board doesn't have, no name.
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/brush/rename", json!({ "name": "everyone" }), false).0, 409);
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/brush/rename", json!({ "name": "main" }), false).0, 409);
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/main/rename", json!({ "name": "boss" }), false).0, 400);
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/nobody/rename", json!({ "name": "x" }), false).0, 404);
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/brush/rename", json!({}), false).0, 400);

    // The squads list shows who fills each seat.
    let (_, list) = call(&team, "GET", "profiles/b/huddle-templates", Value::Null, false);
    let looks = list.as_array().unwrap().iter().find(|t| t["name"] == "looks").unwrap();
    assert_eq!(looks["roster"][0]["fill"], json!({ "state": "teammate", "teammate": "brush", "inPlaceOf": "designer", "choices": [] }));
    assert_eq!(looks["roster"][2]["fill"]["state"], "gallery");
}

#[test]
fn a_gallery_teammate_follows_the_gallerys_prompt_until_the_user_edits_it() {
    use ckanban_board_prompts::team::presets::prompt_hash;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    team.set_ais(Arc::new(Ais { claude: true }));
    team.add_from_gallery("b", "security", None, Some("review")).unwrap();
    let live = call(&team, "GET", "profiles/b/teammate-gallery", Value::Null, false).1["entries"].as_array().unwrap().iter().find(|e| e["name"] == "security").unwrap()["prompt"].clone();
    // The gallery's prompt changed since it was added (a later version of the board): it shows the new one.
    let file = root.join("profiles/b/huddle-presets.json");
    let mut saved = read(&file);
    saved[0]["prompt"] = json!("An older security prompt.");
    saved[0]["galleryPrompt"] = json!(prompt_hash("An older security prompt."));
    fs::write(&file, saved.to_string()).unwrap();
    let get = |team: &Team| call(team, "GET", "profiles/b/huddle-presets", Value::Null, false).1.as_array().unwrap().iter().find(|p| p["name"] == "security").unwrap().clone();
    assert_eq!(get(&team)["prompt"], live);
    // A save that leaves the prompt alone keeps following it.
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-presets/security", json!({ "effort": "high" }), false).0, 200);
    assert_eq!(read(&file)[0]["galleryPrompt"], json!(prompt_hash(live.as_str().unwrap())));
    // Edited by the user: it keeps the user's words from then on.
    assert_eq!(call(&team, "PUT", "profiles/b/huddle-presets/security", json!({ "prompt": "My own security check." }), false).0, 200);
    assert!(read(&file)[0].get("galleryPrompt").is_none_or(Value::is_null));
    assert_eq!(get(&team)["prompt"], "My own security check.");
}

#[test]
fn renaming_an_old_changed_builtin_keeps_its_gallery_link_and_a_builtin_name_is_free() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    fs::write(root.join("profiles/b/huddle-presets.json"), json!([{ "name": "reviewer", "prompt": "Review my way." }]).to_string()).unwrap();
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/reviewer/rename", json!({ "name": "my-rev" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["teammate"]["gallery"], "reviewer");
    assert_eq!(read(&root.join("profiles/b/huddle-presets.json"))[0]["gallery"], "reviewer");
    // A gallery entry's name the user has no teammate of is free, as it is for a new teammate.
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/my-rev/rename", json!({ "name": "designer" }), false);
    assert_eq!(s, 200, "{v}");
}

/// Claude and Codex can run; Codex offers low to xhigh on its one model.
struct TwoAis;
impl ckanban_board_prompts::team::ai::AiSource for TwoAis {
    fn ais(&self) -> Vec<ckanban_board_prompts::provider::choice::AiInfo> {
        use ckanban_board_prompts::provider::{CODEX, ModelChoice, choice::AiInfo};
        let mut list = ckanban_board_prompts::provider::choice::offline_ais();
        list[1] = AiInfo {
            id: CODEX,
            ready: true,
            why: None,
            at_limit: false,
            reset_at: None,
            models: vec![ModelChoice { id: "gpt-6.1-sol".into(), label: "GPT".into(), efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()], default: true, default_effort: Some("medium".into()) }],
        };
        list
    }
}

#[test]
fn a_twin_is_made_once_reused_after_and_carries_no_gallery_link() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Arc::new(Team::new(root));
    team.set_ais(Arc::new(TwoAis));
    // @reviewer from the gallery (linked to its entry), on Claude at max effort.
    let (s, v) = call(&team, "POST", "profiles/b/teammate-gallery/reviewer", json!({}), false);
    assert_eq!(s, 201, "{v}");
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": "reviewer", "provider": "claude", "effort": "max", "lead": false }), false).0, 201);

    // Two taps at the same moment make one twin.
    let a = { let t = team.clone(); std::thread::spawn(move || t.twin("b", "reviewer", "codex")) };
    let b2 = { let t = team.clone(); std::thread::spawn(move || t.twin("b", "reviewer", "codex")) };
    let (ra, rb) = (a.join().unwrap().unwrap(), b2.join().unwrap().unwrap());
    assert_eq!([ra.1, rb.1].iter().filter(|x| **x).count(), 1, "exactly one tap made it");
    let twin = ra.0;
    assert_eq!(twin["name"], "reviewer-codex");
    assert_eq!(twin["twinOf"], "reviewer");
    assert_eq!((twin["provider"].clone(), twin["model"].clone(), twin["effort"].clone()), (json!("codex"), Value::Null, json!("xhigh")));
    assert_eq!(twin["gallery"], Value::Null, "no gallery link: a squad's @reviewer seat must not take the twin");
    assert_eq!(twin["prompt"], read(&root.join("profiles/b/huddle-presets.json"))[0]["prompt"]);
    let file = read(&root.join("profiles/b/huddle-presets.json"));
    assert_eq!(file.as_array().unwrap().iter().filter(|p| p["twinOf"] == "reviewer").count(), 1);
    assert!(file[0].get("twinOf").is_none(), "other teammates get no twinOf field");

    // A later tap reuses it.
    let (again, made) = team.twin("b", "reviewer", "codex").unwrap();
    assert!(!made);
    assert_eq!(again["name"], "reviewer-codex");
    // A squad seat naming the gallery entry is still filled by @reviewer, even though the twin was saved last.
    let own = team.own_teammates("b");
    assert_eq!(ckanban_board_prompts::team::seats::fill(&own, "reviewer", None), ckanban_board_prompts::team::seats::Fill::Teammate("reviewer".into()));

    // Refusals: same AI, @main, a twin of a twin, an unknown teammate.
    assert!(team.twin("b", "reviewer", "claude").unwrap_err().message.contains("already runs on Claude"));
    assert_eq!(team.twin("b", "main", "codex").unwrap_err().status, 400);
    assert!(team.twin("b", "reviewer-codex", "claude").unwrap_err().message.contains("a twin has no twin"));
    assert_eq!(team.twin("b", "nobody", "codex").unwrap_err().status, 404);
}

#[test]
fn a_twin_renamed_to_a_gallery_name_is_not_that_gallery_teammate() {
    use ckanban_board_prompts::team::seats::{Fill, fill};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    team.set_ais(Arc::new(TwoAis));
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": "checker", "prompt": "Check.", "provider": "claude" }), false).0, 201);
    assert_eq!(team.twin("b", "checker", "codex").unwrap().0["name"], "checker-codex");
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/checker-codex/rename", json!({ "name": "security" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!((v["teammate"]["twinOf"].clone(), v["teammate"]["gallery"].clone()), (json!("checker"), Value::Null));
    // Nor does the gallery say the user has it, or a squad's @security seat take the twin.
    let (_, g) = call(&team, "GET", "profiles/b/teammate-gallery", json!({}), false);
    let e = g["entries"].as_array().unwrap().iter().find(|e| e["name"] == "security").unwrap();
    assert_eq!(e["have"], Value::Null, "{e}");
    assert_eq!(fill(&team.own_teammates("b"), "security", None), Fill::Gallery("security".into()));
    // Renamed away again it still has no link.
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets/security/rename", json!({ "name": "checker-two" }), false).0, 200);
    let file = read(&root.join("profiles/b/huddle-presets.json"));
    let t = file.as_array().unwrap().iter().find(|p| p["name"] == "checker-two").unwrap();
    assert_eq!((t["twinOf"].clone(), t["gallery"].clone()), (json!("checker"), Value::Null));
}

#[test]
fn a_taken_twin_name_gets_a_number_and_a_rename_moves_the_twin_link() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    team.set_ais(Arc::new(TwoAis));
    for n in ["designer", "designer-codex"] {
        assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": n, "prompt": "Design.", "provider": "claude" }), false).0, 201);
    }
    let (twin, made) = team.twin("b", "designer", "codex").unwrap();
    assert!(made);
    assert_eq!(twin["name"], "designer-codex-2");
    assert_eq!(team.twin("b", "designer", "codex").unwrap().0["name"], "designer-codex-2");

    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/designer/rename", json!({ "name": "pixel" }), false);
    assert_eq!(s, 200, "{v}");
    let file = read(&root.join("profiles/b/huddle-presets.json"));
    let t = file.as_array().unwrap().iter().find(|p| p["name"] == "designer-codex-2").unwrap();
    assert_eq!(t["twinOf"], "pixel", "the twin keeps its name and follows the rename");
    let (again, made) = team.twin("b", "pixel", "codex").unwrap();
    assert!(!made);
    assert_eq!(again["name"], "designer-codex-2");

    // An all-boards teammate gets an all-boards twin.
    assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": "wide", "prompt": "Wide.", "provider": "claude", "scope": "global" }), false).0, 201);
    let (w, _) = team.twin("b", "wide", "codex").unwrap();
    assert_eq!(w["source"], "global");
}


/// The lines of a notes file (each note with its source comment), or none when there is no file.
fn note_lines(p: &Path) -> Vec<String> {
    fs::read_to_string(p).map(|t| t.lines().filter(|l| l.starts_with("- ")).map(String::from).collect()).unwrap_or_default()
}

#[test]
fn renaming_a_teammate_moves_its_notes_in_both_scopes_and_merges_onto_existing_ones() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    for (slug, at) in [("c", "02"), ("d", "03")] {
        fs::create_dir_all(root.join(format!("profiles/{slug}"))).unwrap();
        fs::write(root.join(format!("profiles/{slug}/profile.json")), format!(r#"{{"name":"{slug}","slug":"{slug}","path":"/tmp/{slug}","createdAt":"2026-11-{at}T00:00:00.000Z"}}"#)).unwrap();
    }
    let team = Team::new(root);
    let save = |slug: &str, name: &str, scope: &str| assert_eq!(call(&team, "POST", &format!("profiles/{slug}/huddle-presets"), json!({ "name": name, "prompt": "Help.", "scope": scope }), false).0, 201);
    let notes = |slug: &str, role: &str, scope: &str, texts: &[&str]| {
        let ns: Vec<Value> = texts.iter().map(|t| json!({ "text": t })).collect();
        assert_eq!(call(&team, "PUT", &format!("profiles/{slug}/huddle-notes/{role}/{scope}"), json!({ "notes": ns }), false).0, 200);
    };
    let g = |name: &str| root.join(format!("huddle-notes/{name}.md"));
    let at = |slug: &str, name: &str| root.join(format!("profiles/{slug}/huddle-notes/{name}.md"));
    let all_before = {
        notes("b", "_all", "general", &["For everyone."]);
        notes("b", "_all", "repo", &["For everyone here."]);
        (fs::read_to_string(g("_all")).unwrap(), fs::read_to_string(at("b", "_all")).unwrap())
    };

    // An all-boards teammate: its all-boards notes and every board's move, except a board with its own teammate of
    // that name (that board's notes are its own teammate's).
    save("b", "wide", "global");
    save("d", "wide", "board");
    notes("b", "wide", "general", &["Global one."]);
    notes("b", "wide", "repo", &["Board b one."]);
    notes("c", "wide", "repo", &["Board c one."]);
    notes("d", "wide", "repo", &["Board d's own teammate."]);
    // A notes file left under the new name (an old teammate's): merged, identical text once.
    notes("c", "everyone", "repo", &["Board c one.", "Left from before."]);
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/wide/rename", json!({ "name": "everyone" }), false);
    assert_eq!(s, 200, "{v}");
    assert!(!at("b", "wide").exists() && !at("c", "wide").exists());
    assert_eq!(note_lines(&g("everyone")), ["- Global one. <!-- by you -->"]);
    // Board d's own "wide" is still told the all-boards "wide" notes: copied, not moved.
    assert_eq!(note_lines(&g("wide")), ["- Global one. <!-- by you -->"]);
    assert!(fs::read_to_string(g("everyone")).unwrap().starts_with("# Huddle notes: role everyone, all repos\n"));
    assert_eq!(note_lines(&at("b", "everyone")), ["- Board b one. <!-- by you -->"]);
    assert_eq!(note_lines(&at("c", "everyone")), ["- Board c one. <!-- by you -->", "- Left from before. <!-- by you -->"]);
    assert_eq!(note_lines(&at("d", "wide")), ["- Board d's own teammate. <!-- by you -->"]);
    assert!(!at("d", "everyone").exists());

    // A board teammate: this board's notes, and the all-boards ones under its name when no other teammate has that
    // name; another board's file under that name isn't its own.
    save("b", "pixel", "board");
    notes("b", "pixel", "repo", &["Pixel here."]);
    notes("b", "pixel", "general", &["Pixel everywhere.", "Shared line."]);
    notes("c", "pixel", "repo", &["Not b's pixel."]);
    notes("b", "brush", "general", &["Shared line.", "Brush before."]);
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/pixel/rename", json!({ "name": "brush" }), false);
    assert_eq!(s, 200, "{v}");
    assert!(!at("b", "pixel").exists() && !g("pixel").exists());
    assert_eq!(note_lines(&at("b", "brush")), ["- Pixel here. <!-- by you -->"]);
    assert_eq!(note_lines(&g("brush")), ["- Shared line. <!-- by you -->", "- Brush before. <!-- by you -->", "- Pixel everywhere. <!-- by you -->"]);
    assert_eq!(note_lines(&at("c", "pixel")), ["- Not b's pixel. <!-- by you -->"]);

    // A board teammate in place of an all-boards one of the same name: the all-boards notes stay with that one.
    save("b", "twin", "global");
    save("b", "twin", "board");
    notes("b", "twin", "general", &["The all-boards twin's."]);
    notes("b", "twin", "repo", &["The board twin's."]);
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/twin/rename", json!({ "name": "solo", "scope": "board" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!(note_lines(&g("twin")), ["- The all-boards twin's. <!-- by you -->"]);
    assert!(!g("solo").exists());
    assert_eq!(note_lines(&at("b", "solo")), ["- The board twin's. <!-- by you -->"]);

    // Every teammate's notes are never moved; removing a teammate keeps its notes.
    assert_eq!((fs::read_to_string(g("_all")).unwrap(), fs::read_to_string(at("b", "_all")).unwrap()), all_before);
    assert_eq!(call(&team, "DELETE", "profiles/b/huddle-presets/brush", Value::Null, false).0, 200);
    assert_eq!(note_lines(&at("b", "brush")), ["- Pixel here. <!-- by you -->"]);
}

#[test]
fn renaming_with_no_file_under_the_new_name_keeps_every_raw_line() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    let save = |name: &str, scope: &str| assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": name, "prompt": "Help.", "scope": scope }), false).0, 201);
    let at = |name: &str| root.join(format!("profiles/b/huddle-notes/{name}.md"));
    let lines = |p: &Path| fs::read_to_string(p).unwrap().lines().map(String::from).collect::<Vec<_>>();
    fs::create_dir_all(root.join("huddle-notes")).unwrap();
    fs::create_dir_all(root.join("profiles/b/huddle-notes")).unwrap();

    // No file under the new name: the file moves as it is, hand-written lines that aren't "- text" included.
    save("scribe", "board");
    let hand = "# Huddle notes: role scribe, this repo\n\n- Parsed one. <!-- by you -->\n* A star bullet.\nFree text Leo typed.\n-no space dash\n";
    fs::write(at("scribe"), hand).unwrap();
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/scribe/rename", json!({ "name": "writer" }), false);
    assert_eq!(s, 200, "{v}");
    assert!(!at("scribe").exists());
    let got = lines(&at("writer"));
    assert_eq!(got[0], "# Huddle notes: role writer, this repo");
    for l in ["- Parsed one. <!-- by you -->", "* A star bullet.", "Free text Leo typed.", "-no space dash"] {
        assert!(got.iter().any(|g| g == l), "{l:?} kept in {got:?}");
    }
}

#[test]
fn renaming_onto_existing_notes_merges_every_new_line_once() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    let save = |name: &str, scope: &str| assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": name, "prompt": "Help.", "scope": scope }), false).0, 201);
    let at = |name: &str| root.join(format!("profiles/b/huddle-notes/{name}.md"));
    let lines = |p: &Path| fs::read_to_string(p).unwrap().lines().map(String::from).collect::<Vec<_>>();
    fs::create_dir_all(root.join("huddle-notes")).unwrap();
    fs::create_dir_all(root.join("profiles/b/huddle-notes")).unwrap();

    // Merging onto a file already there: every moved line the target doesn't have yet is added, raw lines too, and a
    // line is a duplicate when its note text matches (spaces and source aside).
    save("inker", "board");
    fs::write(at("inker"), "# Huddle notes: role inker, this repo\n\n- Two   spaces here. <!-- from @qa, 2026-12-01 -->\nRaw shared line.\nOnly inker raw.\n- Inker only. <!-- by you -->\n").unwrap();
    fs::write(at("pen"), "# Huddle notes: role pen, this repo\n\n- Pen first. <!-- by you -->\n- Two spaces here. <!-- by you -->\nRaw shared line.\n").unwrap();
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/inker/rename", json!({ "name": "pen" }), false);
    assert_eq!(s, 200, "{v}");
    assert!(!at("inker").exists());
    let got = lines(&at("pen"));
    for l in ["- Pen first. <!-- by you -->", "- Two spaces here. <!-- by you -->", "Raw shared line.", "- Inker only. <!-- by you -->", "Only inker raw."] {
        assert_eq!(got.iter().filter(|g| *g == l).count(), 1, "{l:?} once in {got:?}");
    }
    assert!(!got.iter().any(|g| g.contains("Two   spaces")), "{got:?}");
}

#[test]
fn a_notes_file_that_cant_be_written_keeps_its_old_file_and_the_rest_move() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    board(root, "b");
    let team = Team::new(root);
    let save = |name: &str, scope: &str| assert_eq!(call(&team, "POST", "profiles/b/huddle-presets", json!({ "name": name, "prompt": "Help.", "scope": scope }), false).0, 201);
    let g = |name: &str| root.join(format!("huddle-notes/{name}.md"));
    let at = |name: &str| root.join(format!("profiles/b/huddle-notes/{name}.md"));
    let lines = |p: &Path| fs::read_to_string(p).unwrap().lines().map(String::from).collect::<Vec<_>>();
    fs::create_dir_all(root.join("huddle-notes")).unwrap();
    fs::create_dir_all(root.join("profiles/b/huddle-notes")).unwrap();

    // A notes file that can't be written doesn't stop the rest, and its old file stays with every line.
    save("wide", "global");
    fs::write(g("wide"), "- Global wide. <!-- by you -->\n").unwrap();
    fs::write(at("wide"), "- Board wide. <!-- by you -->\n").unwrap();
    fs::create_dir_all(g("broad")).unwrap(); // the new all-boards file's place is taken by a folder
    let (s, v) = call(&team, "POST", "profiles/b/huddle-presets/wide/rename", json!({ "name": "broad" }), false);
    assert_eq!(s, 200, "{v}");
    assert_eq!(lines(&g("wide")), ["- Global wide. <!-- by you -->"]);
    assert!(!at("wide").exists());
    assert_eq!(lines(&at("broad")), ["- Board wide. <!-- by you -->"]);
    assert_eq!(v["notesNotMoved"].as_array().map(Vec::len), Some(1), "{v}");
}

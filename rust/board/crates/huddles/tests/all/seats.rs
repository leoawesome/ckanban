//! Squads name teammates only, and a huddle that needs a teammate the board doesn't have adds it from the gallery:
//! on a board where only Codex can run, the important review squad and a single "Reviewer: security" seat start on
//! Codex, each added teammate gets one huddle line and one ticket note, and nothing asks for a Claude model.

use std::fs;
use std::sync::Arc;

use ckanban_board_huddles::api::StandIn;
use ckanban_board_huddles::bus::Bus;
use ckanban_board_huddles::huddles::Huddles;
use ckanban_board_huddles::huddles::auto::one_reviewer;
use ckanban_board_huddles::huddles::service::{AutoStart, Origin};
use ckanban_board_huddles::index::Index;
use ckanban_board_huddles::provider::ModelChoice;
use ckanban_board_huddles::provider::choice::{self, AiInfo};
use ckanban_board_huddles::team::Team;
use ckanban_board_huddles::team::ai::AiSource;
use ckanban_board_huddles::tickets::writer::Tickets;
use serde_json::{Map, Value, json};

/// Claude signed out, Codex ready with one model: a board that only has Codex.
struct CodexOnly;

impl AiSource for CodexOnly {
    fn ais(&self) -> Vec<AiInfo> {
        let mut list = choice::offline_ais();
        list[0].ready = false;
        list[0].why = Some("Claude isn't signed in.".into());
        list[1] = AiInfo {
            id: "codex",
            ready: true,
            why: None,
            at_limit: false,
            reset_at: None,
            models: vec![ModelChoice {
                id: "gpt-6.1-sol".into(),
                label: "GPT-6.1 Sol".into(),
                efforts: ["low", "medium", "high"].map(String::from).to_vec(),
                default: true,
                default_effort: Some("medium".into()),
            }],
        };
        list
    }
}

struct Board {
    _d: tempfile::TempDir,
    root: std::path::PathBuf,
    tickets: Arc<Tickets>,
    hs: Arc<Huddles>,
    team: Arc<Team>,
}

fn board() -> Board {
    let d = tempfile::tempdir().unwrap();
    let root = d.path().join("data");
    let project = d.path().join("project");
    fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
    fs::create_dir_all(&project).unwrap();
    let profile = json!({ "name": "B", "slug": "b", "path": project, "createdAt": "2026-11-01T00:00:00.000Z" });
    fs::write(root.join("profiles/b/profile.json"), profile.to_string()).unwrap();
    let tickets = Tickets::new(Index::new(&root), Arc::new(Bus::new()), Arc::new(StandIn), Arc::new(|s: &str| s.to_string()));
    let team = Arc::new(Team::new(&root));
    team.set_ais(Arc::new(CodexOnly));
    let hs = Huddles::new(&root, team.clone());
    hs.attach(tickets.clone(), Arc::new(StandIn));
    Board { _d: d, root, tickets, hs, team }
}

fn ticket(b: &Board, title: &str) -> String {
    let mut m = Map::new();
    m.insert("title".into(), title.into());
    m.insert("body".into(), "Host.".into());
    b.tickets.create("b", m).unwrap().id.clone()
}

fn auto() -> Origin {
    Origin { auto: Some(AutoStart { reason: "Billing feature".into(), asked: None, trigger: Some("important".into()) }), by_user: None, how: Default::default() }
}

fn messages(b: &Board, hid: &str) -> Vec<String> {
    fs::read_to_string(b.root.join(format!("profiles/b/huddles/{hid}.messages.jsonl")))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap()["text"].as_str().unwrap_or("").to_string())
        .collect()
}

fn saved_teammates(b: &Board) -> Vec<Value> {
    serde_json::from_str::<Value>(&fs::read_to_string(b.root.join("profiles/b/huddle-presets.json")).unwrap()).unwrap().as_array().unwrap().clone()
}

fn notes(b: &Board, id: &str) -> Vec<String> {
    b.tickets.comments("b", id).iter().map(|c| c["text"].as_str().unwrap_or("").to_string()).collect()
}

#[test]
fn the_important_squad_starts_on_a_codex_only_board_and_adds_its_teammates_from_the_gallery() {
    let b = board();
    let t = ticket(&b, "Billing");
    let h = b.hs.create_by("b", &t, vec![], None, None, Some("auto-review-important"), None, &auto(), &CodexOnly.ais()).unwrap();
    let hid = h["id"].as_str().unwrap().to_string();

    // Every seat named a gallery entry the board didn't have: each is now a teammate of this board, on Codex with its
    // default model and effort, marked as added by a review.
    let saved = saved_teammates(&b);
    let names: Vec<&str> = saved.iter().map(|p| p["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["reviewer", "security", "blast-radius", "qa", "qa-lead"]);
    for p in &saved {
        assert_eq!(p["provider"], "codex", "{p}");
        assert_eq!(p["model"], "gpt-6.1-sol");
        assert_eq!(p["effort"], "medium");
        assert_eq!(p["gallery"], p["name"]);
        assert_eq!(p["addedBy"], "review");
        assert!(p["addedAt"].is_string() && p["updatedAt"].is_string());
    }
    // The helpers run as those teammates; no seat carries a Claude model.
    let helpers: Vec<&Value> = h["participants"].as_array().unwrap().iter().filter(|p| p["kind"] == "agent").collect();
    // Two QA testers share the one qa teammate (the squad's seat has count 2).
    let handles: Vec<&str> = helpers.iter().map(|p| p["handle"].as_str().unwrap()).collect();
    assert_eq!(handles, ["reviewer", "security", "blast-radius", "qa-1", "qa-2", "qa-lead"]);
    for p in &helpers {
        assert!(names.contains(&p["preset"].as_str().unwrap()), "{p}");
        assert!(!["opus", "sonnet", "haiku"].contains(&p["model"].as_str().unwrap_or("")), "{p}");
    }
    let text = serde_json::to_string(&h).unwrap();
    assert!(!text.contains("\"sonnet\"") && !text.contains("\"opus\""));

    // One line in the huddle, one note on the ticket.
    let added = "Added @reviewer, @security, @blast-radius, @qa and @qa-lead from the gallery, on Codex.";
    let lines = messages(&b, &hid);
    assert_eq!(lines.iter().filter(|l| l.as_str() == added).count(), 1, "{lines:?}");
    assert!(lines[0].starts_with("Auto huddle started"));
    let ns = notes(&b, &t);
    assert_eq!(ns.iter().filter(|n| n.starts_with(added)).count(), 1, "{ns:?}");
    assert!(ns[0].contains(&format!("huddle {hid} added it to this board")));

    // A second start finds them: nothing is added twice and no new line is posted.
    b.hs.close("b", &hid, None, false).unwrap();
    let t2 = ticket(&b, "Billing 2");
    let h2 = b.hs.create_by("b", &t2, vec![], None, None, Some("auto-review-important"), None, &auto(), &CodexOnly.ais()).unwrap();
    assert_eq!(saved_teammates(&b).len(), 5);
    assert!(!messages(&b, h2["id"].as_str().unwrap()).iter().any(|l| l.starts_with("Added @")));
    assert!(notes(&b, &t2).is_empty());
}

#[test]
fn a_reviewer_security_line_adds_security_from_the_gallery_on_codex() {
    let b = board();
    let t = ticket(&b, "Origin guard");
    // What auto.rs builds for a "Reviewer: security" section: that teammate alone, no lead.
    let h = b.hs.create_by("b", &t, vec![one_reviewer("security", true)], None, None, None, None, &auto(), &CodexOnly.ais()).unwrap();
    let hid = h["id"].as_str().unwrap();
    let saved = saved_teammates(&b);
    assert_eq!(saved.len(), 1);
    assert_eq!((saved[0]["name"].as_str(), saved[0]["provider"].as_str(), saved[0]["addedBy"].as_str()), (Some("security"), Some("codex"), Some("review")));
    let helpers: Vec<&Value> = h["participants"].as_array().unwrap().iter().filter(|p| p["kind"] == "agent").collect();
    assert_eq!(helpers.len(), 1);
    assert_eq!(helpers[0]["handle"], "security");
    assert_eq!(helpers[0]["lead"], false);
    assert!(messages(&b, hid).contains(&"Added @security from the gallery, on Codex.".to_string()));
    assert!(notes(&b, &t)[0].starts_with("Added @security from the gallery, on Codex."));

    // A name that is neither a teammate nor a gallery entry runs as a one-off seat of that role (nothing is saved).
    let t2 = ticket(&b, "Other");
    let h2 = b.hs.create_by("b", &t2, vec![one_reviewer("perf-checker", false)], None, None, None, None, &auto(), &CodexOnly.ais()).unwrap();
    let p = h2["participants"].as_array().unwrap().iter().find(|p| p["kind"] == "agent").unwrap().clone();
    assert_eq!((p["handle"].as_str(), p["preset"].clone()), (Some("perf-checker"), Value::Null));
    assert_eq!(saved_teammates(&b).len(), 1);
}

#[test]
fn a_gallery_seat_runs_as_the_users_teammate_made_from_it_and_a_swap_picks_another() {
    let b = board();
    // Two teammates made from the designer entry; "pixel" was edited last.
    b.team.save_preset("b", Some(&json!({ "name": "designer", "prompt": "Design.", "gallery": "designer" })), Some(&json!("board"))).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    b.team.save_preset("b", Some(&json!({ "name": "pixel", "prompt": "Design my way.", "gallery": "designer" })), Some(&json!("board"))).unwrap();
    b.team
        .save_template("b", Some(&json!({ "name": "looks", "roster": [{ "preset": "designer", "model": "opus" }, { "preset": "qa" }] })), Some(&json!("board")))
        .unwrap();
    // Saved with names only: the old seat model is dropped.
    let file: Value = serde_json::from_str(&fs::read_to_string(b.root.join("profiles/b/huddle-templates.json")).unwrap()).unwrap();
    assert_eq!(file[0]["roster"], json!([{ "preset": "designer" }, { "preset": "qa" }]));
    // The start form sees who fills each seat.
    let view = b.team.templates_view("b").into_iter().find(|t| t["name"] == "looks").unwrap();
    assert_eq!(view["roster"][0]["fill"], json!({ "state": "teammate", "teammate": "pixel", "inPlaceOf": "designer", "choices": ["pixel", "designer"] }));
    assert_eq!(view["roster"][1]["fill"]["state"], "gallery");

    let t = ticket(&b, "Looks");
    let h = b.hs.create("b", &t, vec![], None, None, Some("looks"), None).unwrap();
    let handles: Vec<&str> = h["participants"].as_array().unwrap().iter().filter(|p| p["kind"] == "agent").map(|p| p["handle"].as_str().unwrap()).collect();
    assert_eq!(handles, ["pixel", "qa"]);
    // The helper's preset is the teammate seated, not the gallery entry: its notes are the ones it is told.
    let presets: Vec<&str> = h["participants"].as_array().unwrap().iter().filter(|p| p["kind"] == "agent").map(|p| p["preset"].as_str().unwrap()).collect();
    assert_eq!(presets, ["pixel", "qa"]);
    // A squad a user started marks the teammate it added as added by a squad.
    assert_eq!(saved_teammates(&b).iter().find(|p| p["name"] == "qa").unwrap()["addedBy"], "squad");
    b.hs.close("b", h["id"].as_str().unwrap(), None, false).unwrap();

    // Swap: the start form sends the squad's roster back with `teammate` on the seat.
    let t2 = ticket(&b, "Looks again");
    let roster = vec![json!({ "preset": "designer", "teammate": "designer" }), json!({ "preset": "qa" })];
    let h2 = b.hs.create("b", &t2, roster, None, None, Some("looks"), None).unwrap();
    let first = h2["participants"].as_array().unwrap().iter().find(|p| p["kind"] == "agent").unwrap().clone();
    assert_eq!((first["handle"].as_str(), first["preset"].as_str()), (Some("designer"), Some("designer")));
}

/// An AI source whose read waits until it is let go (like the first probe of each AI's program).
struct SlowAis {
    gate: std::sync::Mutex<bool>,
    open: std::sync::Condvar,
    entered: std::sync::mpsc::SyncSender<()>,
}

impl AiSource for SlowAis {
    fn ais(&self) -> Vec<AiInfo> {
        let _ = self.entered.try_send(());
        let mut shut = self.gate.lock().unwrap();
        while *shut {
            shut = self.open.wait(shut).unwrap();
        }
        CodexOnly.ais()
    }
}

fn call(hs: &Huddles, method: &str, path: &str, body: Value) -> (u16, Value) {
    let parts: Vec<String> = path.split('/').map(String::from).collect();
    let bytes = body.to_string().into_bytes();
    let r = ckanban_board_huddles::huddles::routes::Req { method, parts: &parts, query: "", run: None, agent: None, source: Some("ui".into()), body: &bytes, user: None };
    ckanban_board_huddles::huddles::routes::answer(hs, &r)
}

#[test]
fn starting_a_huddle_while_the_ais_are_read_doesnt_hold_up_other_huddles() {
    let b = board();
    let t1 = ticket(&b, "Running");
    let h1 = b.hs.create("b", &t1, vec![json!({ "preset": "security" })], None, None, None, None).unwrap();
    let hid1 = h1["id"].as_str().unwrap().to_string();

    // From now on reading the AIs waits until the test lets it go.
    let (entered_tx, entered) = std::sync::mpsc::sync_channel(8);
    let slow = Arc::new(SlowAis { gate: std::sync::Mutex::new(true), open: std::sync::Condvar::new(), entered: entered_tx });
    b.team.set_ais(slow.clone());
    let t2 = ticket(&b, "Starting");
    let hs = b.hs.clone();
    let starting = std::thread::spawn(move || call(&hs, "POST", "profiles/b/huddles", json!({ "ticketId": t2, "roster": [{ "preset": "security" }] })));
    entered.recv_timeout(std::time::Duration::from_secs(10)).expect("the start reads the AIs");

    // Meanwhile the user writes in the other huddle: it goes through at once.
    let (done_tx, done) = std::sync::mpsc::channel();
    let hs = b.hs.clone();
    let path = format!("profiles/b/huddles/{hid1}/messages");
    let posting = std::thread::spawn(move || {
        let out = call(&hs, "POST", &path, json!({ "text": "Still here?" }));
        let _ = done_tx.send(out.0);
    });
    let posted = done.recv_timeout(std::time::Duration::from_secs(3));

    *slow.gate.lock().unwrap() = false;
    slow.open.notify_all();
    let (status, started) = starting.join().unwrap();
    posting.join().unwrap();
    assert_eq!(posted, Ok(201), "a message to another huddle waited for the AIs to be read");
    assert_eq!(status, 201, "{started}");
    assert_eq!(started["participants"].as_array().unwrap().iter().filter(|p| p["kind"] == "agent").count(), 1);
}

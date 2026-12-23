//! Gallery roles run on existing bots and never install a new teammate.

use std::fs;
use std::sync::Arc;

use ckanban_board_huddles::api::StandIn;
use ckanban_board_huddles::bus::Bus;
use ckanban_board_huddles::huddles::Huddles;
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
                older: false,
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
    board_with(json!([{"name":"codex","aiOf":"codex","provider":"codex","model":"gpt-6.1-sol","effort":"medium"}]))
}

/// A board whose saved teammates are `rows`: the setup turns exactly those into bots, and adds none for the other AIs.
fn board_with(rows: Value) -> Board {
    let d = tempfile::tempdir().unwrap();
    let root = d.path().join("data");
    let project = d.path().join("project");
    fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
    fs::create_dir_all(&project).unwrap();
    let profile = json!({ "name": "B", "slug": "b", "path": project, "createdAt": "2026-11-01T00:00:00.000Z" });
    fs::write(root.join("profiles/b/profile.json"), profile.to_string()).unwrap();
    let tickets = Tickets::new(Index::new(&root), Arc::new(Bus::new()), Arc::new(StandIn), Arc::new(|s: &str| s.to_string()));
    fs::write(root.join("teammates.json"), r#"{"coreAgent":"codex"}"#).unwrap();
    fs::write(root.join("huddle-presets.json"), rows.to_string()).unwrap();
    ckanban_board_huddles::team::bots::Store::new(&root).initialize().unwrap();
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

#[test]
fn important_squad_preserves_its_host_modes_and_budget_without_creating_teammates() {
    let b = board();
    for _ in 0..2 {
        let t = ticket(&b, "Billing");
        let h = b.hs.create_by("b", &t, vec![], None, Some(5.0), Some("auto-review-important"), None, &auto(), &CodexOnly.ais()).unwrap();
        let helpers: Vec<_> = h["participants"].as_array().unwrap().iter().filter(|p| p["kind"] == "agent").collect();
        assert_eq!(helpers.iter().map(|p|p["handle"].as_str().unwrap()).collect::<Vec<_>>(), ["reviewer","security","blast-radius","qa-1","qa-2","qa-lead"]);
        assert_eq!(h["host"],"qa-lead");
        assert_eq!(h["maxCostUsd"],5.0);
        assert_eq!(helpers[5]["lead"],true);
        assert_eq!(helpers[3]["mode"],"monitor");
        for p in helpers {
            assert_eq!(p["preset"],"codex");
            assert_eq!(p["savedAi"]["provider"],"codex");
            assert_eq!(p["savedAi"]["model"],"gpt-6.1-sol");
            assert_eq!(p["savedAi"]["effort"],"medium");
            assert!(!p["prompt"].as_str().unwrap().is_empty());
        }
        let lines = messages(&b,h["id"].as_str().unwrap());
        assert!(lines[0].starts_with("Auto huddle started"));
        assert!(!lines.iter().any(|x|x.contains("from the gallery")));
        assert!(!b.root.join("profiles/b/huddle-presets.json").exists());
        assert!(b.tickets.comments("b",&t).is_empty());
    }
}

#[test]
fn a_swap_keeps_the_gallery_job_and_uses_only_the_selected_bot() {
    let b=board_with(json!([
        {"name":"codex","aiOf":"codex","provider":"codex","model":"gpt-6.1-sol","effort":"medium"},
        {"name":"claude","aiOf":"claude","provider":"claude"},
    ]));
    let t=ticket(&b,"Swap");
    let catalogue=b.team.room_catalogue("b").unwrap();
    let id=&catalogue.bots.bots.iter().find(|b| b.profile.name=="claude").unwrap().id;
    let row=json!({"preset":"security","botId":id,"provider":"codex","account":"ignore"});
    let h=b.hs.create("b",&t,vec![row],None,None,None,None).unwrap();
    let p=&h["participants"][2];
    assert_eq!(p["handle"],"security");
    assert_eq!(p["roleId"],"security");
    assert_eq!(p["botId"],*id);
    assert_eq!(p["savedAi"]["provider"],"claude");
    assert!(p["savedAi"]["account"].is_null());
    assert!(!p["prompt"].as_str().unwrap().is_empty());
    assert!(!b.root.join("profiles/b/huddle-presets.json").exists());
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
    let r = ckanban_board_huddles::huddles::routes::Req { method, parts: &parts, query: "", run: None, agent: None, source: Some("ui".into()), body: &bytes, user: None, live: None };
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

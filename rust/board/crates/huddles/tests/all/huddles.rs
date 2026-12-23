//! R11a: huddle rooms through their routes on a temp data folder (no runs: the stand-in runner). The contract tests
//! (`test/contract/huddle*.test.ts`) check the same against Bun; these cover what they can't reach without helper runs:
//! a hand-in accepted and in conflict, the guard against file edits, the board's own summary, Done closing a huddle.

use std::fs;
use std::path::Path;
use std::sync::Arc;

use ckanban_board_huddles::api::StandIn;
use ckanban_board_huddles::bus::Bus;
use ckanban_board_huddles::huddles::Huddles;
use ckanban_board_huddles::huddles::copies;
use ckanban_board_huddles::huddles::routes::{Req, answer};
use ckanban_board_huddles::index::Index;
use ckanban_board_huddles::team::Team;
use ckanban_board_huddles::tickets::writer::Tickets;
use serde_json::{Map, Value, json};

struct Board {
    _d: tempfile::TempDir,
    root: std::path::PathBuf,
    project: std::path::PathBuf,
    tickets: Arc<Tickets>,
    hs: Arc<Huddles>,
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
    fs::write(root.join("teammates.json"), r#"{"coreAgent":"codex"}"#).unwrap();
    fs::write(root.join("huddle-presets.json"), r#"[{"name":"codex","aiOf":"codex","provider":"codex","model":"gpt-6.1-sol","effort":"medium"}]"#).unwrap();
    ckanban_board_huddles::team::bots::Store::new(&root).initialize().unwrap();
    let team = Arc::new(Team::new(&root));
    let hs = Huddles::new(&root, team.clone());
    hs.attach(tickets.clone(), Arc::new(StandIn));
    team.set_learning_cards(hs.clone());
    Board { _d: d, root, project, tickets, hs }
}

fn ticket(b: &Board, title: &str) -> String {
    let mut m = Map::new();
    m.insert("title".into(), title.into());
    m.insert("body".into(), "Host.".into());
    b.tickets.create("b", m).unwrap().id.clone()
}

fn call(b: &Board, method: &str, path: &str, body: Value, run: Option<&str>, agent: Option<&str>) -> (u16, Value) {
    let parts: Vec<String> = format!("profiles/b/huddles{path}").split('/').filter(|x| !x.is_empty()).map(str::to_string).collect();
    let (path_only, query) = match path.split_once('?') {
        Some((_, q)) => (parts.clone(), q.to_string()),
        None => (parts.clone(), String::new()),
    };
    let path_only: Vec<String> = path_only.into_iter().map(|p| p.split('?').next().unwrap().to_string()).collect();
    let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
    let r = Req { method, parts: &path_only, query: &query, run: run.map(str::to_string), agent: agent.map(str::to_string), source: None, body: &body, user: None, live: None };
    answer(&b.hs, &r)
}

fn on_disk(b: &Board, hid: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(b.root.join(format!("profiles/b/huddles/{hid}.json"))).unwrap()).unwrap()
}

fn messages(b: &Board, hid: &str) -> Vec<Value> {
    fs::read_to_string(b.root.join(format!("profiles/b/huddles/{hid}.messages.jsonl"))).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

fn token(b: &Board, hid: &str, handle: &str) -> String {
    on_disk(b, hid)["participants"].as_array().unwrap().iter().find(|p| p["handle"] == handle).unwrap()["token"].as_str().unwrap().to_string()
}

#[test]
fn start_post_findings_and_close_with_the_boards_summary() {
    let b = board();
    let t = ticket(&b, "Roster host");
    assert_eq!(call(&b, "POST", "", json!({}), None, None).0, 400);
    assert_eq!(call(&b, "POST", "", json!({ "ticketId": t }), Some(&format!("b/{t}")), None).0, 403);
    assert_eq!(call(&b, "POST", "", json!({ "ticketId": "t_missing", "roster": [{ "preset": "reviewer" }] }), None, None).0, 404);
    let (st, h) = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }], "topic": "Login" }), None, None);
    assert_eq!(st, 201, "{h}");
    let hid = h["id"].as_str().unwrap().to_string();
    assert!(!h.to_string().contains("token"));
    assert_eq!(h["participants"].as_array().unwrap().iter().map(|p| p["handle"].as_str().unwrap()).collect::<Vec<_>>(), ["you", "main", "reviewer"]);
    assert_eq!(h["brief"]["text"], "Topic: Login");
    let file = fs::read_to_string(b.root.join(format!("profiles/b/huddles/{hid}.json"))).unwrap();
    assert!(file.ends_with("}\n") && file.contains("\n  \"id\": "));
    assert!(messages(&b, &hid)[0]["text"].as_str().unwrap().starts_with(&format!("Huddle started on ticket {t} \"Roster host\" with @reviewer (")));
    assert_eq!(call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).0, 409);

    // The user posts; a helper proves who it is; the host's run is @main.
    let (st, m) = call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "hello @reviewer" }), None, None);
    assert_eq!(st, 201);
    assert_eq!(m["mentions"], json!(["reviewer"]));
    let agent = format!("{hid}/reviewer/{}", token(&b, &hid, "reviewer"));
    let run = format!("b/{t}");
    let (_, m) = call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@main fine", "kind": "finding" }), Some(&run), Some(&agent));
    assert_eq!((m["from"].as_str(), m["kind"].as_str()), (Some("reviewer"), Some("finding")));
    assert_eq!(call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "x" }), None, Some(&format!("{hid}/reviewer/bad"))).0, 403);
    assert_eq!(call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "noted" }), Some(&run), None).1["from"], "main");
    assert_eq!(call(&b, "GET", "/current", Value::Null, Some(&run), Some(&agent)).1["you"], "reviewer");
    // Nothing runs, so @main's wake waits: its cursor stays before the finding.
    let main = on_disk(&b, &hid)["participants"][1].clone();
    assert!(main["cursor"].as_f64().unwrap() < 3.0);

    let (st, f) = call(&b, "POST", &format!("/{hid}/findings"), json!({ "action": "add", "text": "Hidden on phones" }), None, None);
    assert_eq!(st, 200);
    assert_eq!(f[0]["id"], "f1");
    assert_eq!(call(&b, "POST", &format!("/{hid}/findings"), json!({ "action": "add" }), Some(&run), Some(&agent)).0, 403);
    assert_eq!(call(&b, "POST", &format!("/{hid}/findings"), json!({ "action": "resolve", "id": "f1" }), None, None).1[0]["resolvedBy"], "you");

    // The host-state "needs you" view.
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@you look" }), Some(&run), None);
    let states = b.hs.host_states("b");
    assert_eq!(states[&t]["tagged"], 1);
    assert_eq!(states[&t]["helpers"], 1);

    let (st, closed) = call(&b, "POST", &format!("/{hid}/close"), json!({}), None, None);
    assert_eq!(st, 200);
    assert_eq!(closed["status"], "closed");
    assert_eq!(closed["summary"], format!("huddles/{hid}/summary.md"));
    let summary = fs::read_to_string(b.root.join(format!("profiles/b/tickets/{t}/outputs/huddles/{hid}/summary.md"))).unwrap();
    assert!(summary.starts_with("# Huddle summary\n"));
    assert!(summary.contains("- [x] Hidden on phones (pinned by @you, resolved by @you)"));
    assert_eq!(call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "late" }), None, None).0, 409);
    assert_eq!(call(&b, "GET", "?open=1", Value::Null, None, None).1, json!([]));
}

#[test]
fn a_file_edit_from_outside_cant_raise_rights() {
    let b = board();
    let t = ticket(&b, "Guarded");
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    let file = b.root.join(format!("profiles/b/huddles/{hid}.json"));
    let mut h = on_disk(&b, &hid);
    h["participants"][2]["lead"] = json!(true);
    h["maxCostUsd"] = json!(500);
    h["status"] = json!("closed");
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(&file, serde_json::to_string_pretty(&h).unwrap()).unwrap();
    let (_, v) = call(&b, "GET", &format!("/{hid}"), Value::Null, None, None);
    assert_eq!(v["huddle"]["participants"][2]["lead"], false);
    assert_eq!(v["huddle"]["maxCostUsd"], 20);
    assert_eq!(v["huddle"]["status"], "live");
    // The note comes after the read that found it, with the next change.
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "hi" }), None, None);
    assert!(messages(&b, &hid).iter().any(|m| m["text"].as_str().unwrap().starts_with("Huddle file edited outside the board.")));
}

#[test]
fn hand_ins_are_accepted_into_the_folder_or_conflict() {
    let b = board();
    let t = ticket(&b, "Hand-in host");
    let (_, h) = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "role": "Fixer", "prompt": "Fix.", "canEdit": true, "handle": "fixer" }] }), None, None);
    let hid = h["id"].as_str().unwrap().to_string();
    let agent = format!("{hid}/fixer/{}", token(&b, &hid, "fixer"));
    let run = format!("b/{t}");
    assert_eq!(call(&b, "POST", &format!("/{hid}/hand-ins"), json!({ "summary": "x" }), Some(&run), Some(&agent)).0, 409);
    // The copy R11c would make: a plain copy with its base.
    let copy = b.root.join("copies/fixer");
    fs::create_dir_all(&copy).unwrap();
    fs::write(b.project.join("same.txt"), "same").unwrap();
    fs::write(copy.join("same.txt"), "same").unwrap();
    let c = copy.to_string_lossy().to_string();
    copies::write_state(&c, &copies::CopyState { base: copies::scan(&copy, "folder").unwrap(), handed: None }).unwrap();
    let mut hj = on_disk(&b, &hid);
    hj["participants"][2]["copy"] = json!({ "dir": c, "kind": "folder" });
    fs::write(b.root.join(format!("profiles/b/huddles/{hid}.json")), serde_json::to_string_pretty(&hj).unwrap()).unwrap();
    // The guard keeps the board's own copy field: a copy set by a file edit doesn't count.
    assert_eq!(call(&b, "POST", &format!("/{hid}/hand-ins"), json!({ "summary": "x" }), Some(&run), Some(&agent)).0, 409);
    b.hs.op(|hs| hs.update_p("b", &hid, "fixer", ckanban_board_huddles::huddles::service::obj([("copy", json!({ "dir": c, "kind": "folder" }))]))).unwrap();
    fs::write(copy.join("new.txt"), "new\n").unwrap();
    let (st, c1) = call(&b, "POST", &format!("/{hid}/hand-ins"), json!({ "summary": "Added new.txt" }), Some(&run), Some(&agent));
    assert_eq!(st, 201, "{c1}");
    assert_eq!(c1["files"][0]["change"], "added");
    assert_eq!(call(&b, "POST", &format!("/{hid}/hand-ins/c1/accept"), json!({}), Some(&run), Some(&agent)).0, 403);
    let (st, ok) = call(&b, "POST", &format!("/{hid}/hand-ins/c1/accept"), json!({}), None, None);
    assert_eq!(st, 200, "{ok}");
    assert_eq!(ok["status"], "accepted");
    assert_eq!(fs::read_to_string(b.project.join("new.txt")).unwrap(), "new\n");
    // The host's folder changed the same file: a conflict, nothing written.
    fs::write(copy.join("same.txt"), "mine").unwrap();
    fs::write(b.project.join("same.txt"), "theirs").unwrap();
    call(&b, "POST", &format!("/{hid}/hand-ins"), json!({ "summary": "Changed same.txt" }), Some(&run), Some(&agent));
    let (_, c2) = call(&b, "POST", &format!("/{hid}/hand-ins/c2/accept"), json!({}), None, None);
    assert_eq!(c2["status"], "conflict");
    assert_eq!(c2["conflicts"], json!(["same.txt"]));
    assert_eq!(fs::read_to_string(b.project.join("same.txt")).unwrap(), "theirs");
    assert!(messages(&b, &hid).last().unwrap()["text"].as_str().unwrap().contains("weren't brought in"));
}

#[test]
fn learnings_wait_for_the_user_and_save_as_teammates() {
    let b = board();
    let t = ticket(&b, "Learning host");
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    let agent = format!("{hid}/reviewer/{}", token(&b, &hid, "reviewer"));
    let run = format!("b/{t}");
    let p = json!({ "name": "Phone Walker", "role": "Phone walker", "prompt": "Walk it.", "why": "Nobody checks." });
    assert_eq!(call(&b, "POST", &format!("/{hid}/teammates"), p.clone(), None, None).0, 400);
    let (st, l1) = call(&b, "POST", &format!("/{hid}/teammates"), p, Some(&run), Some(&agent));
    assert_eq!(st, 201, "{l1}");
    assert_eq!((l1["id"].as_str(), l1["status"].as_str()), (Some("l1"), Some("pending")));
    assert_eq!(call(&b, "GET", &format!("/{hid}"), Value::Null, None, None).1["huddle"]["learningsPending"], 1);
    assert_eq!(call(&b, "PATCH", &format!("/{hid}/learnings/l1"), json!({ "scope": "repo" }), None, None).1["scope"], "repo");
    let (st, saved) = call(&b, "POST", &format!("/{hid}/learnings/l1/save"), Value::Null, None, None);
    assert_eq!(st, 200, "{saved}");
    assert_eq!(saved["target"], "phone-walker");
    let presets: Value = serde_json::from_str(&fs::read_to_string(b.root.join("profiles/b/huddle-presets.json")).unwrap()).unwrap();
    // (The @reviewer the huddle's start added from the gallery is in the file too.)
    assert!(presets.as_array().unwrap().iter().any(|p| p["name"] == "phone-walker"), "{presets}");
    assert_eq!(call(&b, "POST", &format!("/{hid}/learnings/l1/save"), Value::Null, None, None).0, 409);
}

#[test]
fn status_mode_participants_invite_and_seen() {
    let b = board();
    let t = ticket(&b, "Room host");
    let other = ticket(&b, "Api side");
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }], "maxParticipants": 4 }), None, None).1["id"].as_str().unwrap().to_string();
    let agent = format!("{hid}/reviewer/{}", token(&b, &hid, "reviewer"));
    let run = format!("b/{t}");
    let (st, p) = call(&b, "POST", &format!("/{hid}/status"), json!({ "status": "blocked", "reason": "needs the API" }), Some(&run), Some(&agent));
    assert_eq!(st, 200);
    assert!(p.get("token").is_none());
    assert_eq!(messages(&b, &hid).last().unwrap()["mentions"], json!(["main"]));
    let (st, added) = call(&b, "POST", &format!("/{hid}/participants"), json!({ "preset": "qa", "focus": "the form" }), None, None);
    assert_eq!(st, 201);
    assert_eq!(added["added"][0]["mode"], "monitor");
    assert_eq!(call(&b, "POST", &format!("/{hid}/participants"), json!({ "preset": "security", "count": 2 }), None, None).0, 409);
    assert_eq!(call(&b, "POST", &format!("/{hid}/participants/qa/restart"), json!({}), None, None).0, 409);
    assert_eq!(call(&b, "POST", &format!("/{hid}/participants/qa/stop"), json!({}), None, None).0, 200);
    let (st, inv) = call(&b, "POST", &format!("/{hid}/invite"), json!({ "ticketId": other }), None, None);
    assert_eq!(st, 201);
    assert_eq!(inv["handle"], "api-main");
    let (st, seen) = call(&b, "POST", &format!("/{hid}/seen"), json!({ "seq": 1e9 }), None, None);
    assert_eq!(st, 200);
    assert_eq!(seen["forYou"], 0);
    assert_eq!(call(&b, "POST", &format!("/{hid}/seen"), json!({ "seq": "x" }), None, None).0, 400);
    let early = call(&b, "POST", &format!("/{hid}/close-request"), json!({ "reason": "done" }), Some(&run), None);
    assert_eq!(early.0, 409);
}

#[test]
fn closed_when_the_host_is_deleted() {
    let b = board();
    let t = ticket(&b, "Gone");
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    b.hs.op(|hs| hs.close_for_ticket("b", &t, ckanban_board_huddles::huddles::model::DELETED));
    assert_eq!(on_disk(&b, &hid)["status"], "closed");
    assert!(!Path::new(&b.root.join(format!("profiles/b/tickets/{t}/outputs/huddles/{hid}/summary.md"))).exists());
}

#[test]
fn an_edit_cant_move_a_huddle_onto_another_id() {
    let b = board();
    let t = ticket(&b, "Moved");
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    let mut h = on_disk(&b, &hid);
    h["id"] = json!("h_other");
    h["maxCostUsd"] = json!(500);
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(b.root.join(format!("profiles/b/huddles/{hid}.json")), serde_json::to_string_pretty(&h).unwrap()).unwrap();
    let (_, v) = call(&b, "GET", &format!("/{hid}"), Value::Null, None, None);
    assert_eq!(v["huddle"]["id"], hid.as_str());
    assert_eq!(v["huddle"]["maxCostUsd"], 20);
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "hi" }), None, None);
    assert!(!b.root.join("profiles/b/huddles/h_other.json").exists());
}

#[test]
fn reads_while_changing_never_look_like_an_outside_edit() {
    let b = Arc::new(board());
    let t = ticket(&b, "Busy");
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let readers: Vec<_> = (0..3)
        .map(|_| {
            let (b, hid, stop) = (b.clone(), hid.clone(), stop.clone());
            std::thread::spawn(move || {
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    call(&b, "GET", &format!("/{hid}"), Value::Null, None, None);
                }
            })
        })
        .collect();
    for i in 0..60 {
        assert_eq!(call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": format!("m{i}") }), None, None).0, 201);
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    for r in readers {
        r.join().unwrap();
    }
    assert!(!messages(&b, &hid).iter().any(|m| m["text"].as_str().unwrap().contains("edited outside")));
    // The start line and the 60 messages. Starting a room adds nobody to Team.
    assert_eq!(on_disk(&b, &hid)["seq"], 61);
}

#[test]
fn a_starts_view_of_each_live_huddle_working_quiet_or_asked_to_close() {
    use ckanban_board_huddles::huddles::start::{CLOSE_REQUESTED, QUIET, WORKING};
    let b = board();
    let t = ticket(&b, "Start host");
    assert!(b.hs.live_for_start("b", &t).is_empty());
    let hid = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    let state = || b.hs.live_for_start("b", &t).into_iter().map(|h| (h.id, h.state, h.hand_in_waiting)).collect::<Vec<_>>();
    // The helper was tagged and hasn't answered: still working.
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@reviewer look at the login" }), None, None);
    assert_eq!(state(), [(hid.clone(), WORKING, false)]);
    // Everyone read everything: quiet, nobody asked to close.
    for p in ["main", "reviewer"] {
        b.hs.op(|hs| hs.update_p("b", &hid, p, ckanban_board_huddles::huddles::service::obj([("cursor", json!(999))]))).unwrap();
    }
    assert_eq!(state(), [(hid.clone(), QUIET, false)]);
    // @main asks to close once the summary is written.
    let summary = b.root.join(format!("profiles/b/tickets/{t}/outputs/huddles/{hid}/summary.md"));
    fs::create_dir_all(summary.parent().unwrap()).unwrap();
    fs::write(&summary, "# Summary\n").unwrap();
    let (st, v) = call(&b, "POST", &format!("/{hid}/close-request"), json!({ "reason": "done" }), Some(&format!("b/{t}")), None);
    assert_eq!(st, 200, "{v}");
    assert_eq!(state(), [(hid.clone(), CLOSE_REQUESTED, false)]);
    assert!(b.hs.live_for_start("b", &t)[0].finished());
    // A hand-in still waits: not finished.
    b.hs.op(|hs| hs.update("b", &hid, |x| {
        x.insert("handIns".into(), json!([{ "id": "c1", "from": "reviewer", "status": "waiting" }]));
    })).unwrap();
    assert_eq!(state(), [(hid.clone(), CLOSE_REQUESTED, true)]);
    assert!(!b.hs.live_for_start("b", &t)[0].finished());
    // Closed: nothing holds a start.
    call(&b, "POST", &format!("/{hid}/close"), json!({}), None, None);
    assert!(b.hs.live_for_start("b", &t).is_empty());
}

/// A huddle whose @main asked to close (summary written, everyone has read everything), and its host ticket.
fn asked_to_close(b: &Board) -> (String, String) {
    let t = ticket(b, "Close host");
    let hid = call(b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }] }), None, None).1["id"].as_str().unwrap().to_string();
    for p in ["main", "reviewer"] {
        b.hs.op(|hs| hs.update_p("b", &hid, p, ckanban_board_huddles::huddles::service::obj([("cursor", json!(999))]))).unwrap();
    }
    let summary = b.root.join(format!("profiles/b/tickets/{t}/outputs/huddles/{hid}/summary.md"));
    fs::create_dir_all(summary.parent().unwrap()).unwrap();
    fs::write(&summary, "# Summary\n").unwrap();
    let (st, v) = call(b, "POST", &format!("/{hid}/close-request"), json!({ "reason": "done" }), Some(&format!("b/{t}")), None);
    assert_eq!(st, 200, "{v}");
    (t, hid)
}

fn close_at_ms(b: &Board, hid: &str) -> f64 {
    let at = on_disk(b, hid)["closeRequest"]["closeAt"].as_str().unwrap().to_string();
    chrono::DateTime::parse_from_rfc3339(&at).unwrap().timestamp_millis() as f64
}

fn waits_for(b: &Board, hid: &str) -> Value {
    call(b, "GET", &format!("/{hid}"), Value::Null, None, None).1["huddle"]["closeWaitsFor"].clone()
}

#[test]
fn a_requested_close_waits_its_grace_and_stays_open_while_something_waits_for_you() {
    let b = board();
    let (t, hid) = asked_to_close(&b);
    let at = close_at_ms(&b, &hid);
    let asked = chrono::DateTime::parse_from_rfc3339(on_disk(&b, &hid)["closeRequest"]["at"].as_str().unwrap()).unwrap().timestamp_millis() as f64;
    assert_eq!(at - asked, 10.0 * 60_000.0);
    assert!(messages(&b, &hid).last().unwrap()["text"].as_str().unwrap().contains("closes by itself in 10 min"));
    // Inside the grace: nothing happens.
    assert!(!b.hs.op(|hs| hs.close_check("b", &hid, at - 1.0)).unwrap());
    let later = at + 1.0;
    let check = || b.hs.op(|hs| hs.close_check("b", &hid, later)).unwrap();
    let set = |k: &str, v: Value| {
        let k = k.to_string();
        b.hs.op(|hs| hs.update("b", &hid, move |x| {
            x.insert(k, v);
        }))
        .unwrap();
    };
    // Each guard keeps it open, and says why.
    set("handIns", json!([{ "id": "c1", "from": "reviewer", "status": "waiting" }]));
    assert!(!check());
    assert_eq!(waits_for(&b, &hid), "a hand-in waits for your decision");
    set("handIns", json!([{ "id": "c1", "from": "reviewer", "status": "accepted" }]));
    set("findings", json!([{ "id": "f1", "text": "x", "status": "open" }]));
    assert!(!check());
    assert_eq!(waits_for(&b, &hid), "a finding is still open");
    set("findings", json!([{ "id": "f1", "text": "x", "status": "resolved" }]));
    set("learnings", json!([{ "id": "l1", "from": "reviewer", "status": "pending", "teammate": { "name": "x" } }]));
    assert!(!check());
    assert_eq!(waits_for(&b, &hid), "a learning waits for your review");
    set("learnings", json!([{ "id": "l1", "from": "reviewer", "status": "saved", "teammate": { "name": "x" } }]));
    // A helper's message to the user, unread.
    let agent = format!("{hid}/reviewer/{}", token(&b, &hid, "reviewer"));
    let (st, m) = call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@you one question before it closes" }), Some(&format!("b/{t}")), Some(&agent));
    assert_eq!(st, 201, "{m}");
    assert!(!check());
    assert_eq!(waits_for(&b, &hid), "a message for you is unread");
    call(&b, "POST", &format!("/{hid}/seen"), json!({ "seq": 999 }), None, None);
    assert_eq!(waits_for(&b, &hid), Value::Null);
    assert_eq!(on_disk(&b, &hid)["status"], "live");
    // Nothing waits: the sweep closes it, and the ticket's chat gets one line with the summary.
    b.hs.close_due("b", later);
    assert_eq!(on_disk(&b, &hid)["status"], "closed");
    let note = b.tickets.get("b", &t).unwrap().json["boardNotes"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(note["text"], "The huddle closed by itself: @main asked to close it (done) and nothing was waiting for you.");
    assert_eq!(note["file"], format!("huddles/{hid}/summary.md"));
    assert_eq!(note["ticketId"], t.as_str());
}

#[test]
fn new_work_after_the_ask_calls_off_the_timed_close_and_a_fresh_ask_counts_down_again() {
    let b = board();
    let (t, hid) = asked_to_close(&b);
    let run = format!("b/{t}");
    let agent = format!("{hid}/reviewer/{}", token(&b, &hid, "reviewer"));
    // A helper's message that wakes no helper keeps the ask.
    assert_eq!(call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@main all checked" }), Some(&run), Some(&agent)).0, 201);
    assert!(on_disk(&b, &hid)["closeRequest"].is_object());
    // The user re-engages a helper: the ask (and its timer, already past by then) goes.
    let past = close_at_ms(&b, &hid) + 1.0;
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@reviewer also check the logout" }), None, None);
    assert!(on_disk(&b, &hid)["closeRequest"].is_null());
    assert!(messages(&b, &hid).iter().any(|m| m["text"].as_str().unwrap().starts_with("The ask to close is called off: @you wrote")));
    assert!(!b.hs.op(|hs| hs.close_check("b", &hid, past)).unwrap());
    b.hs.close_due("b", past);
    assert_eq!(on_disk(&b, &hid)["status"], "live");
    // A plain message from the user calls it off too.
    for p in ["main", "reviewer"] {
        b.hs.op(|hs| hs.update_p("b", &hid, p, ckanban_board_huddles::huddles::service::obj([("cursor", json!(999))]))).unwrap();
    }
    assert_eq!(call(&b, "POST", &format!("/{hid}/close-request"), json!({ "reason": "done again" }), Some(&run), None).0, 200);
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "wait, one thing" }), None, None);
    assert!(on_disk(&b, &hid)["closeRequest"].is_null());
    // @main asks again once the round is done: a new countdown, and the sweep closes it when that passes.
    for p in ["main", "reviewer"] {
        b.hs.op(|hs| hs.update_p("b", &hid, p, ckanban_board_huddles::huddles::service::obj([("cursor", json!(999))]))).unwrap();
    }
    assert_eq!(call(&b, "POST", &format!("/{hid}/close-request"), json!({ "reason": "done for real" }), Some(&run), None).0, 200);
    let at = close_at_ms(&b, &hid);
    assert!(at > past);
    b.hs.close_due("b", at + 1.0);
    assert_eq!(on_disk(&b, &hid)["status"], "closed");
}

#[test]
fn start_asks_instead_of_closing_a_huddle_kept_open_or_with_something_for_you() {
    use ckanban_board_huddles::huddles::start::CLOSE_REQUESTED;
    let b = board();
    // Keep open: the ask stays, but a Start no longer counts it finished.
    let (t, hid) = asked_to_close(&b);
    assert!(b.hs.live_for_start("b", &t)[0].finished());
    assert_eq!(call(&b, "POST", &format!("/{hid}/keep-open"), json!({}), None, None).0, 200);
    let h = &b.hs.live_for_start("b", &t)[0];
    assert!(h.state != CLOSE_REQUESTED && !h.finished(), "{h:?}");
    // Each thing that waits for the user holds the start the same way.
    let cases: [(&str, Value); 3] = [
        ("findings", json!([{ "id": "f1", "text": "x", "status": "open" }])),
        ("learnings", json!([{ "id": "l1", "from": "reviewer", "status": "pending", "teammate": { "name": "x" } }])),
        ("handIns", json!([{ "id": "c1", "from": "reviewer", "status": "waiting" }])),
    ];
    for (k, v) in cases {
        let (t, hid) = asked_to_close(&b);
        b.hs.op(|hs| hs.update("b", &hid, |x| {
            x.insert(k.into(), v.clone());
        }))
        .unwrap();
        let h = &b.hs.live_for_start("b", &t)[0];
        assert!(!h.finished(), "{k}: {h:?}");
        // A waiting hand-in alone keeps the ask's state (the box says a hand-in waits).
        assert_eq!(h.state == CLOSE_REQUESTED, k == "handIns", "{k}: {h:?}");
    }
    // An unread message for the user.
    let (t, hid) = asked_to_close(&b);
    let agent = format!("{hid}/reviewer/{}", token(&b, &hid, "reviewer"));
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@you one question first" }), Some(&format!("b/{t}")), Some(&agent));
    let h = &b.hs.live_for_start("b", &t)[0];
    assert!(h.state != CLOSE_REQUESTED && !h.finished(), "{h:?}");
}

#[test]
fn the_needs_you_alert_waits_out_the_timed_close_and_says_what_holds_it() {
    let b = board();
    let (t, hid) = asked_to_close(&b);
    let state = || b.hs.host_states("b")[&t].clone();
    // Counting down: no close alert, and the board's own close ask isn't "1 for you".
    assert_eq!(state()["closeRequest"], true);
    assert_eq!(state()["closeAsk"], Value::Null);
    assert_eq!(state()["tagged"], 0);
    assert_eq!(messages(&b, &hid).last().unwrap()["seq"], on_disk(&b, &hid)["closeRequest"]["seq"]);
    let set = |f: Box<dyn FnOnce(&mut serde_json::Map<String, Value>)>| b.hs.op(|hs| hs.update("b", &hid, f)).unwrap();
    // A hand-in waits, still inside the grace: nothing yet.
    set(Box::new(|x| {
        x.insert("handIns".into(), json!([{ "id": "c1", "from": "reviewer", "status": "waiting" }]));
    }));
    assert_eq!(state()["closeAsk"], Value::Null);
    // The close time passed and the hand-in holds it: the alert says so, and the sweep marks it once (an event).
    let past = ckanban_core::time::iso(ckanban_core::time::now_ms() - 1000.0);
    set(Box::new(move |x| {
        x["closeRequest"]["closeAt"] = json!(past);
    }));
    assert_eq!(state()["closeAsk"], "Huddle stays open: a hand-in waits for your decision");
    b.hs.close_due("b", ckanban_core::time::now_ms());
    let held = on_disk(&b, &hid)["closeRequest"]["heldAt"].clone();
    assert!(held.is_string());
    b.hs.close_due("b", ckanban_core::time::now_ms() + 5.0);
    assert_eq!(on_disk(&b, &hid)["closeRequest"]["heldAt"], held, "marked once");
    // Only a working helper holds it: that clears by itself, no alert.
    set(Box::new(|x| {
        x.insert("handIns".into(), json!([{ "id": "c1", "from": "reviewer", "status": "accepted" }]));
    }));
    let seq = on_disk(&b, &hid)["seq"].clone();
    b.hs.op(|hs| hs.update_p("b", &hid, "reviewer", ckanban_board_huddles::huddles::service::obj([("cursor", seq)]))).unwrap();
    call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@reviewer one more look" }), None, None);
    // That tag called off the ask; @main asks again while the reviewer still works, and the time passes.
    assert_eq!(call(&b, "POST", &format!("/{hid}/close-request"), json!({ "reason": "done" }), Some(&format!("b/{t}")), None).0, 200);
    let past = ckanban_core::time::iso(ckanban_core::time::now_ms() - 1000.0);
    set(Box::new(move |x| {
        x["closeRequest"]["closeAt"] = json!(past);
    }));
    assert_eq!(waits_for(&b, &hid), "a teammate is still working");
    assert_eq!(state()["closeAsk"], Value::Null);
    // Kept open by the user: no alert either.
    b.hs.op(|hs| hs.update_p("b", &hid, "reviewer", ckanban_board_huddles::huddles::service::obj([("cursor", json!(999))]))).unwrap();
    call(&b, "POST", &format!("/{hid}/keep-open"), json!({}), None, None);
    assert_eq!(state()["closeAsk"], Value::Null);
}

#[test]
fn keep_open_cancels_the_timed_close_and_a_restart_keeps_the_timer() {
    let b = board();
    let (_t, hid) = asked_to_close(&b);
    let at = close_at_ms(&b, &hid);
    // The time is in the huddle's file: a fresh room on the same folder (a restart) still closes it when due.
    let team = Arc::new(Team::new(&b.root));
    let again = Huddles::new(&b.root, team);
    again.attach(b.tickets.clone(), Arc::new(ckanban_board_huddles::api::StandIn));
    assert!(!again.op(|hs| hs.close_check("b", &hid, at - 1.0)).unwrap());
    // Keep open: only the user; the ask stays, the timer goes.
    assert_eq!(call(&b, "POST", &format!("/{hid}/keep-open"), json!({}), Some(&format!("b/{_t}")), None).0, 403);
    let (st, v) = call(&b, "POST", &format!("/{hid}/keep-open"), json!({}), None, None);
    assert_eq!(st, 200, "{v}");
    assert!(v["closeRequest"].get("closeAt").is_none());
    assert!(v["closeRequest"]["keptOpenAt"].is_string());
    b.hs.close_due("b", at + 60_000.0);
    assert!(!again.op(|hs| hs.close_check("b", &hid, at + 60_000.0)).unwrap());
    assert_eq!(on_disk(&b, &hid)["status"], "live");
    // The user's Close still works, with its line in the chat.
    call(&b, "POST", &format!("/{hid}/close"), json!({}), None, None);
    assert_eq!(on_disk(&b, &hid)["status"], "closed");
    let notes = b.tickets.get("b", &_t).unwrap().json["boardNotes"].clone();
    assert_eq!(notes.as_array().unwrap().last().unwrap()["text"], "You closed the huddle.");
}

#[test]
fn the_ticket_is_woken_only_when_idle_in_planning_or_review() {
    use std::sync::Mutex;
    struct Spy(Mutex<Vec<String>>);
    impl ckanban_board_huddles::huddles::HuddleRunner for Spy {
        fn chat_ticket(&self, _slug: &str, ticket: &str, text: String) -> Option<futures_util::future::BoxFuture<'static, Result<(), String>>> {
            self.0.lock().unwrap().push(format!("{ticket}: {text}"));
            Some(Box::pin(std::future::ready(Ok(()))))
        }
    }
    for (status, woken) in [("backlog", false), ("planning", true), ("review", true), ("in_progress", false)] {
        let b = board();
        let spy = Arc::new(Spy(Mutex::new(Vec::new())));
        b.hs.set_runner(spy.clone());
        let (t, hid) = asked_to_close(&b);
        let mut patch = Map::new();
        patch.insert("sessionStarted".into(), true.into());
        b.tickets.update_with("b", &t, |_| Ok(patch)).unwrap();
        b.tickets.update_with("b", &t, |_| {
            let mut m = Map::new();
            m.insert("status".into(), status.into());
            Ok(m)
        })
        .unwrap();
        let at = close_at_ms(&b, &hid);
        assert!(b.hs.op(|hs| hs.close_check("b", &hid, at + 1.0)).unwrap());
        let asks = spy.0.lock().unwrap().clone();
        assert_eq!(asks.len(), usize::from(woken), "{status}: {asks:?}");
        if woken {
            assert!(asks[0].contains(&format!("huddles/{hid}/summary.md")), "{asks:?}");
            // The board's own message: never shown as the user's words, so the meeting's answer still waits for them.
            let shown = ckanban_board_huddles::sessions::markers::user_text(&Value::from(asks[0].split_once(": ").unwrap().1)).unwrap();
            assert_eq!((shown.kind, shown.wake.as_deref()), ("board", Some("the meeting is over")), "{asks:?}");
        }
    }
}

#[test]
fn a_held_seat_holds_back_no_idle_nudge_and_one_paused_for_good_lets_the_huddle_go_quiet() {
    use ckanban_board_huddles::huddles::service::obj;
    use ckanban_board_huddles::huddles::start::QUIET;
    let b = board();
    let t = ticket(&b, "Held host");
    let (st, h) = call(&b, "POST", "", json!({ "ticketId": t, "roster": [{ "preset": "reviewer" }, { "preset": "qa" }] }), None, None);
    assert_eq!(st, 201, "{h}");
    let hid = h["id"].as_str().unwrap().to_string();
    // @qa asks @reviewer something; @reviewer is paused (no AI can run, no known reset) and can't answer.
    let agent = format!("{hid}/qa/{}", token(&b, &hid, "qa"));
    let (st, _) = call(&b, "POST", &format!("/{hid}/messages"), json!({ "text": "@reviewer can you check the login?" }), Some(&format!("b/{t}")), Some(&agent));
    assert_eq!(st, 201);
    let paused = json!({ "state": "paused", "since": "2026-12-01T00:00:00.000Z", "until": null, "reason": "Claude isn't signed in", "from": "claude", "to": null });
    b.hs.op(|hs| {
        for p in ["main", "qa"] {
            hs.update_p("b", &hid, p, obj([("cursor", json!(999)), ("status", json!("idle"))])).unwrap();
        }
        hs.update_p("b", &hid, "reviewer", obj([("status", json!("paused")), ("aiState", paused.clone())])).unwrap();
    });
    // Nothing else goes on: the host is nudged after the idle time, the held seat doesn't switch that off.
    let later = ckanban_core::time::now_ms() + 3_600_000.0;
    b.hs.op(|hs| hs.idle_check("b", &hid, later)).unwrap();
    assert!(messages(&b, &hid).iter().any(|m| m["text"].as_str().unwrap_or("").starts_with("Huddle idle for ")), "no idle nudge");
    // Paused with no time to come back, it doesn't keep the huddle from going quiet either.
    b.hs.op(|hs| hs.update_p("b", &hid, "main", obj([("cursor", json!(999))]))).unwrap();
    assert_eq!(b.hs.live_for_start("b", &t)[0].state, QUIET);
}

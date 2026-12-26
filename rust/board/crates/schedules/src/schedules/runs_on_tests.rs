//! Schedule choices and legacy waits on a real store.


use std::sync::Arc;

use serde_json::{Value, json};

use super::files::Obj;
use super::{Deps, Schedules};
use crate::api::StandIn;
use crate::core::{Core, Services};
use crate::families::Families;
use crate::git::landing::Git;
use crate::git::ops::mem::MemBoard;
use crate::runloop::RunLoop;
use crate::runloop::board::{RunLoopDeps, RunLoopOptions};
use crate::team::Team;

pub(super) struct Board {
    pub(super) d: tempfile::TempDir,
    core: Arc<Core>,
    runs: Arc<RunLoop>,
    pub(super) s: Arc<Schedules>,
    team: Arc<Team>,
}

fn board() -> Board {
    board_with("no", |t| t.to_string())
}

/// `ask_error`: how every side call fails; `mask`: hides the saved keys.
pub(super) fn board_with(ask_error: &'static str, mask: fn(&str) -> String) -> Board {
    let d = tempfile::tempdir().unwrap();
    let project = d.path().join("project");
    std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
    std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
    let mem = MemBoard::default();
    mem.profiles.lock().push(profile);
    let core = Core::new(d.path(), Services::stand_ins());
    let git = Git::new(d.path(), Arc::new(mem));
    let families = Families::new(core.tickets.clone(), core.reads.clone());
    let runs = RunLoop::new(RunLoopDeps {
        root: d.path().to_path_buf(),
        tickets: core.tickets.clone(),
        bus: core.bus.clone(),
        families: families.clone(),
        git,
        sessions: Arc::new(StandIn),
        huddles: Arc::new(StandIn),
        browsers: None,
        devices: Arc::new(StandIn),
        satellite: Arc::new(StandIn),
        opts: RunLoopOptions::new("/nonexistent/claude-for-tests"),
    });
    let s = Schedules::new(Deps {
        root: d.path().to_path_buf(),
        tickets: core.tickets.clone(),
        bus: core.bus.clone(),
        families,
        runs: runs.clone(),
        satellite: Arc::new(StandIn),
        side: Arc::new(move |_| Box::pin(async move { crate::runs::side_call::SideCallResult::Err { error: ask_error.into(), cost_usd: None } })),
        passes: super::passbook::PassBook::new(d.path(), Arc::new(mask)),
        port: 0,
    });
    let team = Arc::new(Team::new(d.path()));
    team.set_ais(runs.clone());
    s.set_team(team.clone());
    let weak = Arc::downgrade(&s);
    team.set_rename_hook(Arc::new(move |o: &str, n: &str, b: &[String]| weak.upgrade().map(|s| s.rename_teammate(o, n, b)).unwrap_or_default()));
    Board { d, core, runs, s, team }
}

fn o(v: Value) -> Obj {
    v.as_object().cloned().unwrap()
}

fn input(extra: Value) -> Obj {
    let mut m = o(json!({ "name": "Daily", "title": "Check {date}", "body": "Look.", "cron": "0 9 * * *" }));
    m.extend(o(extra));
    m
}

/// Fires schedule `id` now (blocking, as the routes do) and answers its History entry and ticket.
async fn fire(b: &Board, id: &str) -> (Value, Option<Arc<crate::index::ticket::Tk>>) {
    let (s, id2) = (b.s.clone(), id.to_string());
    let e = tokio::task::spawn_blocking(move || s.run_schedule_now("b", &id2, None).unwrap()).await.unwrap();
    let t = e.get("ticketId").and_then(Value::as_str).and_then(|t| b.core.tickets.get("b", t));
    (e, t)
}

async fn create(b: &Board, extra: Value) -> Result<Obj, (u16, String)> {
    let (s, inp) = (b.s.clone(), input(extra));
    tokio::task::spawn_blocking(move || s.create_schedule("b", &inp, &Value::from("user"))).await.unwrap()
}

fn file(b: &Board, id: &str) -> String {
    std::fs::read_to_string(b.d.path().join(format!("profiles/b/schedules/{id}.json"))).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn schedule_fires_without_a_pin_or_wait() {
    let b = board();
    std::fs::write(b.d.path().join("claude-accounts.json"), r#"{"active":"b","out":{"b":9900000000000000}}"#).unwrap();
    let sc = create(&b, json!({ "model": "sonnet" })).await.unwrap();
    for k in ["teammate", "provider", "effort", "account"] {
        assert!(!sc.contains_key(k), "{k} isn't written when unset");
    }
    let (e, t) = fire(&b, sc["id"].as_str().unwrap()).await;
    assert_eq!(e["kind"], "fired");
    assert!(e.get("note").is_none());
    let t = t.unwrap();
    assert_eq!(t.s("model"), Some("sonnet"));
    for k in ["provider", "accountPin", "waitsForAi", "teammate"] {
        assert!(t.get(k).is_none(), "{k} on a new ticket");
    }
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn codex_puts_its_ai_and_effort_on_the_ticket() {
    let b = board();
    let sc = create(&b, json!({ "provider": "codex", "effort": "high" })).await.unwrap();
    let (_, t) = fire(&b, sc["id"].as_str().unwrap()).await;
    let t = t.unwrap();
    assert_eq!((t.s("provider"), t.s("effort"), t.get("accountPin")), (Some("codex"), Some("high"), None));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_teammate_schedule_runs_as_the_teammate_and_stops_when_it_is_gone() {
    let b = board();
    b.team.save_preset("b", Some(&json!({ "name": "designer", "prompt": "You design screens.", "provider": "codex", "effort": "high" })), Some(&json!("board"))).unwrap();
    let e = create(&b, json!({ "teammate": "@ghost" })).await.unwrap_err();
    assert_eq!(e.0, 400);
    let sc = create(&b, json!({ "teammate": "@designer", "provider": "gemini", "account": "default", "model": "opus", "skipIfRunning": false })).await.unwrap();
    assert_eq!((sc["teammate"].as_str(), sc.get("provider"), sc.get("account"), &sc["model"]), (Some("designer"), None, None, &Value::Null));
    let sid = sc["id"].as_str().unwrap().to_string();
    let (_, t) = fire(&b, &sid).await;
    let t = t.unwrap();
    assert_eq!((t.s("teammate"), t.s("teammatePrompt"), t.s("provider"), t.s("effort")), (Some("designer"), Some("You design screens."), Some("codex"), Some("high")));
    assert!(crate::runloop::prompt::teammate_instructions(&t, "designer", "").unwrap().contains("Your instructions as @designer:\n\nYou design screens."));
    let row = b.s.list_schedule_rows("b").into_iter().next().unwrap();
    assert_eq!(row["teammateAi"]["provider"], "codex");
    assert!(row.get("teammateGone").is_none());
    // Renamed: the schedule follows.
    let out = b.team.rename_preset("b", "designer", Some(&json!("pixel")), None).unwrap();
    assert_eq!(out["schedules"], json!([format!("b:{sid}")]));
    assert_eq!(b.s.get_schedule("b", &sid).unwrap()["teammate"], "pixel");
    // Gone: no ticket, one plain History line.
    b.team.delete_preset("b", "pixel", None).unwrap();
    let row = b.s.list_schedule_rows("b").into_iter().next().unwrap();
    assert_eq!(row["teammateGone"], true);
    let before = b.core.tickets.list("b").tickets.len();
    let (e, t) = fire(&b, &sid).await;
    assert!(t.is_none());
    assert_eq!((e["kind"].as_str(), e["message"].as_str()), (Some("error"), Some("Didn't run: @pixel no longer exists")));
    assert_eq!(b.core.tickets.list("b").tickets.len(), before);
    // Still editable (the gone teammate is only checked when the edit sets it).
    let s = b.s.clone();
    let id2 = sid.clone();
    tokio::task::spawn_blocking(move || s.update_schedule("b", &id2, &o(json!({ "enabled": false })), &Value::from("user")).unwrap()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_old_schedule_file_keeps_its_bytes_through_an_edit_and_a_fire() {
    let b = board();
    let dir = b.d.path().join("profiles/b/schedules");
    std::fs::create_dir_all(&dir).unwrap();
    let old = json!({
        "id": "oldsched", "name": "Old", "title": "Old {date}", "cron": "0 9 * * *", "mode": "auto", "body": "Hi.", "enabled": false,
        "skipIfRunning": true, "tags": [], "quiet": false, "model": "sonnet", "partOf": null, "browsers": null,
        "createdAt": "2026-11-01T00:00:00.000Z", "updatedAt": "2026-11-01T00:00:00.000Z", "lastFiredAt": null, "lastError": null, "nextRunAt": null
    });
    let text = format!("{}\n", serde_json::to_string_pretty(&old).unwrap());
    std::fs::write(dir.join("oldsched.json"), &text).unwrap();
    let s = b.s.clone();
    tokio::task::spawn_blocking(move || s.update_schedule("b", "oldsched", &o(json!({ "name": "Old" })), &Value::from("user")).unwrap()).await.unwrap();
    // Every edit sets updatedAt, as before; everything else stays byte for byte.
    let mut after: Value = serde_json::from_str(&file(&b, "oldsched")).unwrap();
    after["updatedAt"] = old["updatedAt"].clone();
    assert_eq!(format!("{}\n", serde_json::to_string_pretty(&after).unwrap()), text, "an edit that changes nothing keeps the file");
    let (_, t) = fire(&b, "oldsched").await;
    assert_eq!(t.unwrap().s("model"), Some("sonnet"));
    let after: Value = serde_json::from_str(&file(&b, "oldsched")).unwrap();
    let keys: Vec<&String> = after.as_object().unwrap().keys().collect();
    let want: Vec<&String> = old.as_object().unwrap().keys().collect();
    assert_eq!(keys, want, "a fire only sets lastFiredAt, no new keys");
}

/// A deletion's last check and the name's removal hold `Team::naming_closed`: a schedule saved meanwhile waits, then
/// finds the teammate gone, so no schedule is left naming a deleted teammate.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_schedule_saved_while_its_teammate_is_deleted_waits_and_is_refused() {
    let b = board();
    b.team.save_preset("b", Some(&json!({ "name": "goner", "prompt": "Help.", "provider": "claude" })), Some(&json!("board"))).unwrap();
    let (team, file, (tx, rx)) = (b.team.clone(), b.d.path().join("profiles/b/huddle-presets.json"), std::sync::mpsc::channel());
    let gate = std::thread::spawn(move || {
        let _closed = team.naming_closed();
        tx.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        // As the deletion's last step does.
        std::fs::write(&file, "[]").unwrap();
    });
    rx.recv().unwrap();
    let t0 = std::time::Instant::now();
    let e = create(&b, json!({ "teammate": "@goner" })).await.unwrap_err();
    assert!(t0.elapsed() >= std::time::Duration::from_millis(250), "it waited for the deletion");
    assert_eq!(e.0, 400, "{}", e.1);
    gate.join().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stale_pin_does_not_hold_a_ready_ticket_or_override_a_user_wait() {
    let b = board();
    let sc = create(&b, json!({"provider":"claude"})).await.unwrap();
    let (_, t) = fire(&b, sc["id"].as_str().unwrap()).await;
    let id = t.unwrap().id.clone();
    for user in [true, false] {
        b.core.tickets.patch("b", &id, o(json!({"status":"ready","accountPin":"b","waitsForAi":{
            "provider":"claude","account":"b","why":"Old B wait","userSet":user,"resetAt":"2099-01-01T00:00:00Z"
        }}))).unwrap();
        let runs = b.runs.clone();
        tokio::task::spawn_blocking(move || runs.limit_tick()).await.unwrap();
        let t = b.core.tickets.get("b", &id).unwrap();
        assert_eq!(t.get("waitsForAi").is_some_and(Value::is_object), user);
    }
}

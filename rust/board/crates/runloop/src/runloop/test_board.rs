use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunLoop, RunLoopDeps, RunLoopOptions};
use crate::api::StandIn;
use crate::core::{Core, Services};
use crate::families::Families;
use crate::git::landing::Git;
use crate::git::ops::{BoardOps, mem::MemBoard};

pub(in crate::runloop) struct Board {
    _d: tempfile::TempDir,
    pub core: Arc<Core>,
    pub runs: Arc<RunLoop>,
}

pub(in crate::runloop) fn board() -> Board {
    let d = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
    std::fs::create_dir_all(d.path().join("project")).unwrap();
    let profile = json!({ "name": "B", "slug": "b", "path": d.path().join("project"), "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
    std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
    let (core, runs) = open(d.path(), profile);
    Board { _d: d, core, runs }
}

/// The board's core and run loop, read from its folder (a restart reads the same files).
pub(in crate::runloop) fn open(root: &std::path::Path, profile: Value) -> (Arc<Core>, Arc<RunLoop>) {
    open_with(root, mem(profile), RunLoopOptions::new("/nonexistent/claude-for-tests"))
}

/// `open` with a clock the test moves.
pub(in crate::runloop) fn open_at(root: &std::path::Path, profile: Value, now: Arc<dyn Fn() -> f64 + Send + Sync>) -> (Arc<Core>, Arc<RunLoop>) {
    open_with(root, mem(profile), RunLoopOptions { now, ..RunLoopOptions::new("/nonexistent/claude-for-tests") })
}

fn mem(profile: Value) -> Arc<MemBoard> {
    let mem = MemBoard::default();
    mem.profiles.lock().push(profile);
    Arc::new(mem)
}

/// `open` with the test's own options (a stand-in for Claude, shorter waits).
pub(in crate::runloop) fn open_with(root: &std::path::Path, ops: Arc<dyn BoardOps>, opts: RunLoopOptions) -> (Arc<Core>, Arc<RunLoop>) {
    let late = super::wiring::LateRuns::new();
    let mut services = Services::stand_ins();
    services.runs = late.clone();
    let core = Core::new(root, services);
    let runs = RunLoop::new(RunLoopDeps {
        root: root.to_path_buf(),
        tickets: core.tickets.clone(),
        bus: core.bus.clone(),
        families: Families::new(core.tickets.clone(), core.reads.clone()),
        git: Git::new(root, ops),
        sessions: Arc::new(StandIn),
        huddles: Arc::new(StandIn),
        browsers: None,
        devices: Arc::new(StandIn),
        satellite: Arc::new(StandIn),
        opts,
    });
    late.set(runs.clone());
    (core, runs)
}

pub(in crate::runloop) fn ticket(b: &Board, title: &str, fields: Value) -> String {
    let mut m = Map::new();
    m.insert("title".into(), title.into());
    m.insert("body".into(), "".into());
    let id = b.core.tickets.create("b", m).unwrap().id.clone();
    b.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
    id
}

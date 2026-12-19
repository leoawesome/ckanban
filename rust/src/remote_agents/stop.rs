//! Revocation runs on the blocking pool after admitted board writes finish.
//! Iterate immutable board indexes one at a time. Each cancellation checks the live owner.
#[cfg(test)]
use std::path::Path;

use ckanban_board::runloop::RunLoop;

use super::Touched;

/// The note on a ticket whose run a revoke stopped.
pub fn note(name: &str) -> String {
    format!("Run stopped because the remote agent \"{name}\" was revoked.")
}

pub fn stop_runs(runs: &RunLoop, agent: &str, name: &str, history: &[Touched]) -> (usize, usize) {
    let index = &runs.tickets.index;
    let (mut stopped, mut queued) = (0, 0);
    index.wait_loaded(std::time::Duration::from_secs(600));
    for slug in index.board_slugs() {
        let Some(list) = index.peek(&slug) else { continue };
        // Old releases wrote only the display name. Restrict that fallback to their recorded
        // tickets. A new key with the same name never matches an ID-bearing start.
        let legacy = history.iter().filter(|t| t.profile.as_ref().is_none_or(|p| p == &slug))
            .filter(|t| list.get(&t.ticket).is_some_and(|tk| tk.get("startedBy").is_some_and(|by| by.get("remoteAgentId").is_none())))
            .map(|t| t.ticket.as_str());
        for id in list.remote_work(agent).chain(legacy) {
            match runs.cancel_owned(&slug, id, |now| {
                let by = now.get("startedBy");
                started_by(by) == Some(name) && by.and_then(|v| v.get("remoteAgentId")).is_none_or(|key| key == agent)
            }) {
                Some(true) => {
                    runs.note(&slug, id, &queued_note(name));
                    queued += 1;
                }
                Some(false) => {
                    runs.note(&slug, id, &note(name));
                    stopped += 1;
                }
                None => {}
            }
        }
    }
    (stopped, queued)
}

/// The note on a waiting Ready ticket a revoke moved back to Backlog.
pub fn queued_note(name: &str) -> String {
    format!("Moved back to Backlog because the remote agent \"{name}\" was revoked.")
}

/// The remote agent a ticket's `startedBy` names, if any.
fn started_by(v: Option<&serde_json::Value>) -> Option<&str> {
    v.and_then(|b| b.get("remoteAgent")).and_then(serde_json::Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_an_agents_own_start_counts() {
        assert_eq!(started_by(Some(&json!({ "remoteAgent": "Grok" }))), Some("Grok"));
        assert_eq!(started_by(Some(&json!({ "ticketId": "t_1", "depth": 1 }))), None);
        assert_eq!(started_by(Some(&serde_json::Value::Null)), None);
        assert_eq!(started_by(None), None);
        assert_eq!(note("Grok"), "Run stopped because the remote agent \"Grok\" was revoked.");
        assert_eq!(queued_note("Grok"), "Moved back to Backlog because the remote agent \"Grok\" was revoked.");
    }
}

#[cfg(test)]
mod regression {
    use super::*;
    use crate::remote_agents::Store;
    use ckanban_board::{api::StandIn, core::{Core, Services}, families::Families,
        git::{landing::Git, ops::mem::MemBoard}, runloop::{RunLoopDeps, RunLoopOptions}};
    use serde_json::json;
    use std::sync::Arc;

    fn board(root: &Path) -> Arc<RunLoop> {
        std::fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
        let profile = json!({"name":"B","slug":"b","path":root,"workspace":"folder","createdAt":"2026-11-01T00:00:00.000Z"});
        std::fs::write(root.join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let mem = MemBoard::default();
        mem.profiles.lock().push(profile);
        let core = Core::new(root, Services::stand_ins());
        RunLoop::new(RunLoopDeps {
            root: root.to_owned(), tickets: core.tickets.clone(), bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git: Git::new(root, Arc::new(mem)), sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn), browsers: None, devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn), opts: RunLoopOptions::new("/nonexistent/claude-for-tests"),
        })
    }

    fn ready(runs: &RunLoop, agent: &str) -> String {
        let t = runs.tickets.create("b", json!({"title":"Waiting","status":"ready"}).as_object().unwrap().clone()).unwrap();
        runs.tickets.mark_started_by("b", &t.id, Some(json!({"remoteAgent":"A","remoteAgentId":agent})));
        t.id.clone()
    }

    #[tokio::test(flavor="multi_thread")]
    async fn older_work_survives_history_rollover_and_restart() {
        let dir = super::super::tests::tempfile_dir();
        let store = Store::load(dir.as_path());
        let a = store.create("A").unwrap().0;
        let id = ready(&board(dir.as_path()), &a.id);
        store.record(&a.id, "create_ticket", Some(id.clone()), Some("b".into()), false);
        for i in 0..201 {
            store.record(&a.id, "update_ticket", Some(format!("t_20261211_{i:03}")), Some("b".into()), false);
        }
        let runs = board(dir.as_path());
        let history = store.started(&a.id).unwrap().1;
        assert_eq!(store.list()[0].tickets.len(), 200);
        runs.tickets.index.load_all();
        assert_eq!(stop_runs(&runs, "new-key", "A", &[]), (0,0));
        assert_eq!(stop_runs(&runs, &a.id, "A", &history), (0,1));
        assert_eq!(runs.tickets.get("b", &id).unwrap().status, "backlog");
    }

    #[tokio::test(flavor="multi_thread")]
    async fn revoke_drains_an_accepted_start_before_stopping() {
        let dir = super::super::tests::tempfile_dir();
        let store = Store::load(dir.as_path());
        let a = store.create("A").unwrap().0;
        let runs = board(dir.as_path());
        let admitted = store.admit(&a.id, "A").unwrap();
        let writer = runs.clone();
        let worker = store.clone();
        let agent = a.id.clone();
        let job = std::thread::spawn(move || {
            let history = worker.started(&agent).unwrap().1;
            worker.revoke(&agent).unwrap();
            stop_runs(&runs, &agent, "A", &history)
        });
        store.revoked(&a.id).await;
        assert!(store.admit(&a.id, "A").is_none());
        ready(&writer, &a.id);
        drop(admitted);
        assert_eq!(job.join().unwrap(), (0,1));
    }

    #[tokio::test(flavor="multi_thread")]
    async fn old_name_only_work_needs_the_original_keys_history() {
        let dir = super::super::tests::tempfile_dir();
        let runs = board(&dir);
        let id = ready(&runs, "old");
        runs.tickets.mark_started_by("b", &id, Some(json!({"remoteAgent":"A"})));
        let store = Store::load(&dir);
        let a = store.create("A").unwrap().0;
        let mut old = serde_json::to_value(&a).unwrap();
        old.as_object_mut().unwrap().remove("legacyTickets");
        old["tickets"] = json!([{"ticket":id,"profile":"b"}]);
        std::fs::write(dir.join(super::super::FILE), json!({"agents":[old]}).to_string()).unwrap();
        let loaded = Store::load(&dir);
        let history = loaded.started(&a.id).unwrap().1;
        assert_eq!(stop_runs(&runs, "replacement", "A", &[]), (0,0));
        assert_eq!(stop_runs(&runs, &a.id, "A", &history), (0,1));
    }

    #[tokio::test(flavor="multi_thread")]
    async fn user_start_after_ready_snapshot_is_left_alone() {
        let dir = super::super::tests::tempfile_dir();
        let runs = board(dir.as_path());
        let id = ready(&runs, "old");
        let snapshot = runs.tickets.list("b");
        runs.tickets.patch("b", &id, json!({"status":"in_progress","startedBy":null}).as_object().unwrap().clone()).unwrap();
        assert_eq!(snapshot.remote_work("old").next(), Some(id.as_str()));
        assert_eq!(runs.cancel_owned("b", &id, |t| started_by(t.get("startedBy")) == Some("A")), None);
        assert_eq!(runs.tickets.get("b", &id).unwrap().status, "in_progress");
    }
}

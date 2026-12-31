//! A run that ends while the disk is full: it stays registered and waits for room before its end is written, so the
//! comment, the card's status and the report to its main ticket come once and in order, and nothing newer can be
//! overwritten. A restart ends the wait (the next start puts the ticket back in Ready); a normal one waits for the run.
//!
//! Blocking, on the blocking pool: never call these with the board's choice (`decide`) or a ticket's lock held.

use std::time::Duration;

use serde_json::{Map, Value, json};

use super::board::{ActiveRun, RunLoop, obj};

/// How often it looks for room again.
pub const ROOM_WAIT_MS: u64 = 30_000;
/// How soon a wait notices a restart or a deleted ticket.
const LOOK_MS: u64 = 200;
/// What its card says meanwhile.
pub const NO_ROOM_LINE: &str = "Finished. Waiting for free space on the disk to save the result";

/// An error of the board's writes, as text, that says the disk is full.
pub fn is_full(message: &str) -> bool {
    message.contains("No space left")
}

impl RunLoop {
    /// Waits until the ticket's folder takes a small file. Another error than a full disk doesn't wait. True: Stop was
    /// pressed meanwhile (also by a move).
    pub(super) fn wait_for_room(&self, run: &ActiveRun) -> bool {
        if self.tickets.room(&run.slug, &run.id).is_ok_or_other() {
            return false;
        }
        self.wait_more(run)
    }

    fn wait_more(&self, run: &ActiveRun) -> bool {
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        let before = run.st.lock().stop_requested;
        eprintln!("[board] {slug}/{id}: no space left on the disk, the run's end waits");
        // Its process is gone: not "quiet for 5 min", and no alert about a hanging one.
        self.tickets.show(slug, id, obj(json!({ "lastActivity": NO_ROOM_LINE, "lastActivityAt": null, "stalled": null, "waitingOn": null })));
        loop {
            let mut left = self.opts.room_wait_ms;
            while left > 0 {
                if self.gives_up(run) {
                    return false;
                }
                let step = left.min(LOOK_MS);
                std::thread::sleep(Duration::from_millis(step));
                left -= step;
            }
            if self.gives_up(run) {
                return false;
            }
            if self.tickets.room(slug, id).is_ok_or_other() {
                eprintln!("[board] {slug}/{id}: room again, the run ends");
                return !before && run.st.lock().stop_requested;
            }
        }
    }

    /// The board stops, or the ticket is being deleted (that may be what makes room).
    fn gives_up(&self, run: &ActiveRun) -> bool {
        self.shutting_down() || run.st.lock().deleting
    }

    /// `patch_quiet` for the write that ends a run: on a full disk it waits for room and writes again. A Stop or a move
    /// that came meanwhile counts. False: it didn't end as `patch` says (stopped meanwhile, or the board stops), so
    /// what follows a normal end is left out.
    pub(super) fn end_patch(&self, slug: &str, id: &str, mut patch: Map<String, Value>) -> bool {
        let Some(run) = self.run_of(slug, id) else {
            self.patch_quiet(slug, id, patch);
            return true;
        };
        let mut as_meant = true;
        loop {
            match self.patch(slug, id, patch.clone()) {
                Ok(_) => return as_meant,
                Err(e) if is_full(&e.message) => {
                    let stopped = self.wait_more(&run);
                    if self.gives_up(&run) {
                        return false;
                    }
                    if stopped {
                        as_meant = false;
                        self.note(slug, id, "Run stopped by user.");
                        patch.extend(self.end_status(&run));
                        patch.extend(obj(json!({ "outcome": "stopped", "error": null, "lastActivity": null, "limit": null })));
                        patch.extend(self.drop_auto_wait(slug, id));
                    }
                }
                Err(e) => {
                    eprintln!("[board] {slug}/{id}: {}", e.message);
                    return true;
                }
            }
        }
    }

    /// A run that ends before or without its process: a comment and the card's end.
    pub(super) fn end_early(&self, run: &ActiveRun, comment: &str, extra: Map<String, Value>) {
        let (slug, id) = (run.slug.as_str(), run.id.as_str());
        let stopped = self.wait_for_room(run);
        self.note(slug, id, if stopped { "Run stopped by user." } else { comment });
        let mut p = self.end_status(run);
        p.extend(extra);
        if stopped {
            p.extend(obj(json!({ "outcome": "stopped", "error": null })));
        }
        self.end_patch(slug, id, p);
    }
}

trait Room {
    fn is_ok_or_other(&self) -> bool;
}

impl Room for std::io::Result<()> {
    /// There is room, or a write fails for a reason that waiting doesn't cure.
    fn is_ok_or_other(&self) -> bool {
        !self.as_ref().is_err_and(|e| is_full(&e.to_string()) || e.kind() == std::io::ErrorKind::StorageFull)
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    use std::time::Duration;

    use serde_json::{Value, json};

    use super::super::board::{RunLoop, RunLoopOptions};
    use super::super::test_board;
    use super::super::types::ChatOptions;
    use super::super::wiring::RunHooks;
    use super::NO_ROOM_LINE;
    use crate::core::Core;
    use crate::git::ops::mem::MemBoard;
    use crate::tickets::hooks::BoardHooks;

    /// The hook a move or a deletion stops a run with.
    struct Hooks(RunHooks);
    impl BoardHooks for Hooks {
        fn stop_run(&self, slug: &str, id: &str, target: Option<&str>) -> futures_util::future::BoxFuture<'static, ()> {
            self.0.stop_run(slug, id, target)
        }
    }

    struct Full {
        d: tempfile::TempDir,
        mem: Arc<MemBoard>,
        core: Arc<Core>,
        runs: Arc<RunLoop>,
        full: Arc<AtomicBool>,
        /// Full from the moment the run's comment is written.
        after_comment: Arc<AtomicBool>,
        /// Refuses one write, then has room.
        full_once: Arc<AtomicBool>,
    }

    /// A board whose stand-in for Claude answers at once with `result`, whose disk is full while `full` is on.
    fn board(result: &str) -> Full {
        let d = tempfile::tempdir().unwrap();
        for p in ["profiles/b/tickets", "project"] {
            std::fs::create_dir_all(d.path().join(p)).unwrap();
        }
        let profile = json!({ "name": "B", "slug": "b", "path": d.path().join("project"), "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let bin = d.path().join("claude");
        let line = json!({ "type": "result", "subtype": "success", "is_error": false, "result": result });
        // It waits for `go`, and ends by itself once the test's folder or the test is gone: a test that returned right after
        // writing `go` deleted both before the script looked, and it looped for days.
        std::fs::write(&bin, format!("#!/bin/sh\necho x >> '{0}/started'\nwhile [ ! -e '{0}/go' ]; do [ -d '{0}' ] && kill -0 $PPID 2>/dev/null || exit 1; sleep 0.05; done\ncat <<'END'\n{line}\nEND\n", d.path().display())).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let opts = RunLoopOptions { room_wait_ms: 50, ..RunLoopOptions::new(bin.to_string_lossy()) };
        let mem = Arc::new(MemBoard::default());
        mem.add_profile(profile);
        let (core, runs) = test_board::open_with(d.path(), mem.clone(), opts);
        let full = Arc::new(AtomicBool::new(false));
        let after_comment = Arc::new(AtomicBool::new(false));
        let full_once = Arc::new(AtomicBool::new(false));
        let (f, c, o) = (full.clone(), after_comment.clone(), full_once.clone());
        let commented = |file: &std::path::Path| std::fs::read_to_string(file.with_file_name("comments.jsonl")).is_ok_and(|t| t.contains("Built it."));
        core.tickets.stand_in_disk(Arc::new(move |file| if f.load(SeqCst) || o.swap(false, SeqCst) || (c.load(SeqCst) && commented(file)) { Err(std::io::Error::from_raw_os_error(libc::ENOSPC)) } else { Ok(()) }));
        Full { d, mem, core, runs, full, after_comment, full_once }
    }

    /// The stand-in's loop never outlives its test, also one that ends without writing `go`.
    #[tokio::test]
    async fn the_stand_in_ends_once_its_folder_is_gone() {
        let b = board(DONE);
        let mut c = tokio::process::Command::new("/bin/sh").arg(b.d.path().join("claude")).kill_on_drop(true).spawn().unwrap();
        until(|| b.d.path().join("started").exists()).await;
        assert!(c.try_wait().unwrap().is_none(), "it waits");
        drop(b);
        tokio::time::timeout(Duration::from_secs(10), c.wait()).await.expect("it ends by itself").unwrap();
    }

    impl Full {
        fn ticket(&self, fields: Value) -> String {
            let id = self.core.tickets.create("b", json!({ "title": "T", "body": "" }).as_object().unwrap().clone()).unwrap().id.clone();
            self.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
            // The git side reads its own list.
            self.mem.add("b", Value::Object(self.get(&id).json.clone()));
            id
        }
        fn get(&self, id: &str) -> Arc<crate::index::ticket::Tk> {
            self.core.tickets.get("b", id).unwrap()
        }
        fn notes(&self, id: &str) -> Vec<String> {
            self.core.tickets.comments("b", id).iter().map(|c| c["text"].as_str().unwrap().to_string()).collect()
        }
        /// Starts it and lets it answer once the disk is full.
        async fn end_on_full(&self, id: &str) {
            let (r, i) = (self.runs.clone(), id.to_string());
            assert_eq!(tokio::task::spawn_blocking(move || r.start("b", &i, None, None)).await.unwrap(), None);
            until(|| self.d.path().join("started").exists()).await;
            self.full.store(true, SeqCst);
            std::fs::write(self.d.path().join("go"), "").unwrap();
            until(|| self.get(id).s("lastActivity") == Some(NO_ROOM_LINE) || !self.runs.is_running("b", id)).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        async fn room_again(&self, id: &str) {
            self.full.store(false, SeqCst);
            until(|| !self.runs.is_running("b", id)).await;
        }
    }

    #[track_caller]
    fn until(f: impl Fn() -> bool) -> impl Future<Output = ()> {
        let at = std::panic::Location::caller();
        async move {
        for _ in 0..400 {
            if f() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("{at}: didn't happen in 20 s");
        }
    }

    const DONE: &str = "All good.\nCKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":null,\"summary\":\"Built it.\"}";

    /// `link`: how the ticket belongs to its main ticket.
    async fn ends_once(link: Value) {
        let b = board(DONE);
        let tool = link["tool"] == true;
        // A task's end reaches its main ticket through the running plan, another ticket's by itself.
        let main = b.ticket(if tool { json!({ "main": true, "status": "review", "plan": { "state": "running" } }) } else { json!({ "main": true, "status": "done" }) });
        let mut fields = json!({ "status": "ready" });
        for (k, v) in link.as_object().unwrap() {
            fields[k] = if v == "main" { main.clone().into() } else { v.clone() };
        }
        let id = b.ticket(fields);
        b.end_on_full(&id).await;
        assert!(b.runs.is_running("b", &id), "it waits, still registered");
        assert!(b.runs.active_work() > 0, "a normal restart waits for it");
        let t = b.get(&id);
        assert_eq!((t.status.as_str(), t.s("lastActivity"), t.is("lastActivityAt"), t.is("stalled")), ("in_progress", Some(NO_ROOM_LINE), false, false));
        assert!(b.notes(&id).is_empty());
        b.room_again(&id).await;
        let t = b.get(&id);
        assert_eq!((t.status.as_str(), t.s("outcome"), t.s("lastActivity")), (if tool { "done" } else { "review" }, Some("done"), Some("Starting…")), "the line it had before the wait");
        assert_eq!(b.notes(&id).iter().filter(|n| *n == "Built it.").count(), 1, "{:?}", b.notes(&id));
        until(|| b.get(&main).is("results")).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let told = b.get(&main).get("results").unwrap().clone();
        assert_eq!(told.as_array().unwrap().iter().filter(|x| x["ticketId"] == id.as_str() && x["outcome"] == "done").count(), 1, "{told}");
        // No small test file is left behind.
        let left: Vec<_> = std::fs::read_dir(b.core.tickets.ticket_dir("b", &id)).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with(".room")).collect();
        assert!(left.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_run_that_ends_on_a_full_disk_ends_once_there_is_room() {
        ends_once(json!({ "partOf": "main" })).await;
        ends_once(json!({ "parentId": "main", "tool": true, "kind": "build" })).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stop_or_a_move_while_it_waits_counts() {
        for to_done in [false, true] {
            let b = board(DONE);
            let id = b.ticket(json!({ "status": "ready" }));
            b.end_on_full(&id).await;
            let (r, i) = (b.runs.clone(), id.clone());
            let moved = to_done.then(|| {
                let (t, i) = (b.core.tickets.clone(), id.clone());
                b.core.tickets.set_hooks(Arc::new(Hooks(RunHooks { runs: b.runs.clone() })));
                tokio::task::spawn_blocking(move || t.update("b", &i, json!({ "status": "done" }).as_object().unwrap(), true).map(|_| ()))
            });
            if !to_done {
                assert!(tokio::task::spawn_blocking(move || r.stop("b", &i)).await.unwrap());
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
            // Checked once the run is over: a failure before that would leave it waiting for ever.
            let waiting = b.get(&id);
            b.room_again(&id).await;
            if let Some(m) = moved {
                m.await.unwrap().unwrap();
            }
            let t = b.get(&id);
            assert_eq!((t.status.as_str(), t.s("outcome")), (if to_done { "done" } else { "review" }, Some("stopped")));
            assert_eq!(b.notes(&id), ["Run stopped by user."]);
            assert_eq!((waiting.status.as_str(), waiting.s("lastActivity")), ("in_progress", Some("Stopping…")), "the press shows at once");
        }
    }

    /// Room for the test file and the comment, none for the ticket's own file.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_disk_that_fills_again_after_the_comment_writes_it_once() {
        for stop in [false, true] {
            let b = board(DONE);
            let id = b.ticket(json!({ "status": "ready" }));
            b.after_comment.store(true, SeqCst);
            let (r, i) = (b.runs.clone(), id.clone());
            assert_eq!(tokio::task::spawn_blocking(move || r.start("b", &i, None, None)).await.unwrap(), None);
            let run = b.runs.run_of("b", &id).unwrap();
            std::fs::write(b.d.path().join("go"), "").unwrap();
            until(|| b.get(&id).s("lastActivity") == Some(NO_ROOM_LINE) || !b.runs.is_running("b", &id)).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(b.runs.is_running("b", &id));
            if stop {
                let (r, x) = (b.runs.clone(), run.clone());
                tokio::task::spawn_blocking(move || r.stop_run(&x)).await.unwrap();
            }
            b.after_comment.store(false, SeqCst);
            b.room_again(&id).await;
            assert_eq!(b.get(&id).s("outcome"), Some(if stop { "stopped" } else { "done" }));
            assert_eq!(b.notes(&id).iter().filter(|n| *n == "Built it.").count(), 1);
            assert_eq!(b.notes(&id).len(), if stop { 2 } else { 1 });
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_restart_or_deleting_the_ticket_ends_the_wait() {
        let b = board(DONE);
        let id = b.ticket(json!({ "status": "ready" }));
        b.end_on_full(&id).await;
        b.core.tickets.set_hooks(Arc::new(Hooks(RunHooks { runs: b.runs.clone() })));
        let (t, i) = (b.core.tickets.clone(), id.clone());
        let gone = tokio::task::spawn_blocking(move || t.delete("b", &i));
        tokio::time::timeout(Duration::from_secs(5), gone).await.expect("deleting doesn't wait for room").unwrap().unwrap();
        assert!(b.core.tickets.get("b", &id).is_none());

        let b = board(DONE);
        let id = b.ticket(json!({ "status": "ready" }));
        b.end_on_full(&id).await;
        let at = std::time::Instant::now();
        b.runs.shutdown().await;
        assert!(at.elapsed() < Duration::from_secs(3), "{:?}", at.elapsed());
        assert!(!b.runs.is_running("b", &id));
        assert_eq!(b.get(&id).status, "in_progress", "as today: the next start puts it back in Ready");
    }

    /// A form answer the board couldn't take is sent again at once and arrives, once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_form_answer_can_be_sent_again() {
        let b = board(DONE);
        let text = format!("{} Which colour? Blue", super::super::rules::ANSWER_PREFIX);
        let send = |id: &str| {
            let (r, i, text) = (b.runs.clone(), id.to_string(), text.clone());
            tokio::task::spawn_blocking(move || r.chat("b", &i, &text, ChatOptions { writer: super::super::writer::By::User.into(), ..Default::default() }).map(|_| ()).map_err(|e| e.message))
        };
        let count = |id: &str| b.get(id).get("queued").and_then(Value::as_array).map_or(0, |q| q.iter().filter(|m| m["text"] == text.as_str()).count());
        // Its write fails.
        let id = b.ticket(json!({ "status": "review" }));
        b.full.store(true, SeqCst);
        assert!(send(&id).await.unwrap().unwrap_err().to_lowercase().contains("no space left"));
        b.full.store(false, SeqCst);
        assert_eq!(send(&id).await.unwrap(), Ok(()));
        assert!(b.runs.is_running("b", &id), "the second one arrives");
        // The same again (a double press): still one.
        assert_eq!(send(&id).await.unwrap(), Ok(()));
        assert!(count(&id) <= 1);
        until(|| b.d.path().join("started").exists()).await;
        // Refused while it stops.
        let run = b.runs.run_of("b", &id).unwrap();
        let other = text.replace("Blue", "Red");
        let say = |text: String| {
            let (r, i) = (b.runs.clone(), id.clone());
            tokio::task::spawn_blocking(move || r.chat("b", &i, &text, ChatOptions::default()).map(|_| ()).map_err(|e| e.message))
        };
        run.st.lock().stop_requested = true;
        let refused = say(other.clone()).await.unwrap();
        run.st.lock().stop_requested = false;
        assert!(refused.is_err(), "{refused:?}");
        assert_eq!(say(other.clone()).await.unwrap(), Ok(()));
        assert_eq!(say(other.clone()).await.unwrap(), Ok(()));
        let sent = b.get(&id).get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
        assert_eq!(sent.iter().filter(|m| m["text"] == other.as_str()).count(), 1, "{sent:?}");
        std::fs::write(b.d.path().join("go"), "").unwrap();
        until(|| !b.runs.is_running("b", &id)).await;
    }

    /// The start failed but the answer was kept in the queue: sent again, it starts the run and is there once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_form_answer_kept_after_a_failed_start_starts_when_sent_again() {
        let b = board(DONE);
        let text = format!("{} Which colour? Blue", super::super::rules::ANSWER_PREFIX);
        let id = b.ticket(json!({ "status": "review" }));
        let send = || {
            let (r, i, text) = (b.runs.clone(), id.clone(), text.clone());
            tokio::task::spawn_blocking(move || r.chat("b", &i, &text, ChatOptions { writer: super::super::writer::By::User.into(), ..Default::default() }).map(|_| ()).map_err(|e| e.message))
        };
        let count = || b.get(&id).get("queued").and_then(Value::as_array).map_or(0, |q| q.iter().filter(|m| m["text"] == text.as_str()).count());
        b.full_once.store(true, SeqCst);
        assert!(send().await.unwrap().is_err());
        assert!(!b.runs.is_running("b", &id));
        assert_eq!(count(), 1, "the failed start keeps it");
        assert_eq!(send().await.unwrap(), Ok(()));
        assert!(b.runs.is_running("b", &id), "said ok, so it starts");
        assert!(count() <= 1);
        // A double press still sends it once.
        assert_eq!(send().await.unwrap(), Ok(()));
        assert!(count() <= 1);
        std::fs::write(b.d.path().join("go"), "").unwrap();
        until(|| !b.runs.is_running("b", &id)).await;
        assert_eq!(std::fs::read_to_string(b.d.path().join("started")).unwrap().lines().count(), 1);
    }
}

//! Starts the board again after its daemon is gone, when launchd doesn't. launchd can hold back a job's KeepAlive and
//! StartInterval starts for the whole login session (`launchctl print gui/<uid>` shows `on-demand count = 1`, the job
//! `pended nondemand spawn`), so after a crash or a force-kill neither KeepAlive nor the watchdog brought the board back.
//! `launchctl kickstart` is a demand start, which launchd doesn't hold back.
//!
//! When launchd runs the daemon, it starts one small helper (start_again.sh, `/bin/sh`) that sleeps on a pipe only the
//! daemon holds open. The daemon gone, however it ended, is the pipe's end: no polling while it runs, and no pid that
//! could be another program's by then. The helper then kickstarts the job without `-k`, which does nothing when launchd
//! already started it (KeepAlive) and fails when the job was unloaded (stopped on purpose).
//! - The daemon told to stop by a signal (`Helper::stop`: bootout, `kickstart -k`, a logout, `kill`) sends the helper
//!   away: what happens next is launchd's, as without a helper.
//! - A restart the board asked for (`Helper::restart`): kickstarted as soon as the daemon has ended.
//! - A daemon that lived under 5 minutes is started again after 10 s, then 20, 40, 80, 160 and 240 s at most.
//!   `start-again` in the data folder keeps the count; a waiting helper leaves once a newer daemon's helper wrote it.

use std::io::{PipeReader, PipeWriter, Write};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread::JoinHandle;

use super::launchd::{run_by_launchd, target};

const SCRIPT: &str = include_str!("start_again.sh");
/// In the data folder, written by the helper: its pid, its start (epoch seconds) and the quick ends in a row.
pub const STATE_FILE: &str = "start-again";

/// The daemon's end of the pipe; the helper acts once it is closed.
pub struct Helper {
    pipe: Mutex<PipeWriter>,
    starting: JoinHandle<()>,
}

impl Helper {
    /// Call before any other thread exists: a program started between the pipe's creation and its close-on-exec flag
    /// would hold it open. The helper itself is started on a thread, since asking launchctl can take seconds.
    pub fn start() -> Option<Helper> {
        if super::LINUX {
            return None;
        }
        let (reader, writer) = std::io::pipe().ok()?;
        let starting = std::thread::spawn(move || spawn(reader));
        Some(Helper { pipe: Mutex::new(writer), starting })
    }

    /// The daemon was told to stop: the helper goes and starts nothing.
    pub fn stop(&self) {
        self.say("stop\n");
    }

    /// The daemon ends for a restart the board asked for: the helper starts it again without a wait.
    pub fn restart(&self) {
        self.say("restart\n");
    }

    /// Fails only when the helper is gone or never started: then there is nobody to tell.
    fn say(&self, word: &str) {
        let _ = self.pipe.lock().unwrap_or_else(|e| e.into_inner()).write_all(word.as_bytes());
    }

    /// Before the process ends: a daemon that fails within milliseconds still leaves its helper.
    pub fn finish(self) {
        let _ = self.starting.join();
    }
}

fn spawn(pipe: PipeReader) {
    if !run_by_launchd() {
        return;
    }
    let state = crate::settings::data_root().join(STATE_FILE);
    let spawned = Command::new("/bin/sh")
        .args(["-c", SCRIPT, "ckanban-start-again", &std::process::id().to_string(), &target()])
        .arg(state)
        // Its own process group: launchd stops the job's group with the daemon.
        .process_group(0)
        .stdin(pipe)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Err(e) = spawned {
        eprintln!("ckanban-rs: couldn't start the helper that starts the board again after a crash ({e}); launchd's KeepAlive still should");
    }
}

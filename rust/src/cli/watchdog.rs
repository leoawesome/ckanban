//! `ckanban watchdog` and `ckanban fix`: when launchd can't start the daemon (its job stuck in "spawn scheduled" with
//! exit 78 and the run count climbing, as on 5 Dec 2026), unload and load the job again.
//!
//! launchd runs `watchdog` every minute (the `io.ckanban.watchdog` job, launchd.rs); each run checks once and exits.
//! - The daemon answers on its port: healthy, the state is reset. Any program that takes the connection counts; only
//!   `fix` also asks who it is (`on_port`).
//! - Its job isn't loaded at all: the user stopped it on purpose (or uninstalled): nothing. Unless the watchdog's own
//!   reload unloaded it and couldn't load it again (`unloadedByWatchdog`): then it is down like any other case.
//! - A restart is under way (the `daemon-restarting` marker, written by `ckanban restart` and by the daemon as it
//!   stops, removed when it starts, ignored after RESTART_GRACE_MS): nothing.
//! - Otherwise it reloads only once the board has been down for DOWN_WAIT_MS across runs, at most MAX_RELOADS times
//!   in a row; then it gives up (one Mac notification) until the board has answered for HEALTHY_RESET_MS or `ckanban
//!   fix` runs. Time the Mac slept doesn't count as down (a gap over SLEEP_GAP_MS between runs restarts the timer).
//!
//! The port and data folder are read as the daemon reads them, its plist's EnvironmentVariables first
//! (launchd.rs `daemon_root_and_port`), and every launchctl, plutil and osascript call has a time limit.
//!
//! Each reload or giving up goes to the daemon's log and to `watchdog-notices.json`, which the daemon sends as one
//! helper message when it starts (board_mode.rs `send_watchdog_notices`). `fix` does the same check and reloads at
//! once, and sets up the watchdog job itself when it is missing (launchd.rs `ensure_watchdog`). State is `watchdog.json`
//! in the data folder; `watchdog.lock` keeps two runs from acting at once.

use std::fs::OpenOptions;
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::launchd::Print;
use super::{launchd, out};

/// How long the board must be down (across watchdog runs) before a reload, and between reloads.
pub const DOWN_WAIT_MS: f64 = 3.0 * 60_000.0;
/// A restart marker older than this is ignored: the restart itself may be what got stuck.
pub const RESTART_GRACE_MS: f64 = 2.0 * 60_000.0;
/// Reloads in a row without the board coming back before the watchdog gives up.
pub const MAX_RELOADS: u32 = 3;
/// After reloads, how long the board must answer before the count starts again (a daemon that dies 10 s after each
/// start isn't reloaded forever).
pub const HEALTHY_RESET_MS: f64 = 5.0 * 60_000.0;
/// A gap this long since the last run that found the board down means the Mac slept: the down timer starts again.
pub const SLEEP_GAP_MS: f64 = 3.0 * 60_000.0;
/// After its bootout, how long the watchdog waits for the daemon to stop before `launchctl kill SIGKILL`: its shutdown
/// may take SHUTDOWN_LIMIT (25 s) plus its 10 s guard (main.rs).
const KILL_AFTER: Duration = Duration::from_secs(36);
/// The longest the watchdog waits for the job to be gone after its bootout.
const GONE_WAIT: Duration = Duration::from_secs(42);
/// How long `fix` waits for another check to finish (CKANBAN_FIX_LOCK_WAIT_MS in tests).
fn fix_lock_wait() -> Duration {
    let ms = std::env::var("CKANBAN_FIX_LOCK_WAIT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(30_000);
    Duration::from_millis(ms)
}
/// At most this many queued notices are kept (older ones are dropped).
const MAX_NOTICES: usize = 20;
/// How long `fix` waits for the board to answer after a reload (CKANBAN_FIX_WAIT_MS in tests).
fn fix_wait() -> Duration {
    let ms = std::env::var("CKANBAN_FIX_WAIT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(20_000);
    Duration::from_millis(ms)
}

const STATE_FILE: &str = "watchdog.json";
const NOTICES_FILE: &str = "watchdog-notices.json";
const MARKER_FILE: &str = "daemon-restarting";
const LOCK_FILE: &str = "watchdog.lock";

/// What the watchdog remembers between runs.
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    /// When a run first saw the board down (epoch ms); None while healthy or during a restart.
    pub down_since: Option<f64>,
    /// Reloads in a row since the board last answered for HEALTHY_RESET_MS.
    pub reloads: u32,
    pub last_reload_at: Option<f64>,
    /// MAX_RELOADS didn't help: no more reloads until the board answers for HEALTHY_RESET_MS or `ckanban fix` runs.
    pub gave_up: bool,
    /// The watchdog's reload booted the job out and couldn't load it again: "not loaded" is down, not stopped on purpose.
    pub unloaded_by_watchdog: bool,
    /// When the board answered again after reloads (epoch ms); the count is reset HEALTHY_RESET_MS later.
    pub healthy_since: Option<f64>,
    /// The last run that found the board down (epoch ms), to tell time asleep from time down.
    pub last_check_at: Option<f64>,
}

/// The parts of `launchctl print` the watchdog looks at.
#[derive(Default, Debug, PartialEq)]
pub struct Job {
    /// `running`, `spawn scheduled`, `not running`, ...
    pub state: String,
    pub runs: Option<u64>,
    /// `78: EX_CONFIG`, ...
    pub last_exit: Option<String>,
    /// The plist the job was loaded from (`path = ...`).
    pub path: Option<String>,
}

/// Reads the top-level `key = value` lines of `launchctl print` (one tab deep; nested blocks are deeper).
pub fn parse_print(text: &str) -> Job {
    let mut j = Job::default();
    for line in text.lines() {
        let Some(rest) = line.strip_prefix('\t') else { continue };
        if rest.starts_with('\t') {
            continue;
        }
        let Some((k, v)) = rest.split_once(" = ") else { continue };
        match k.trim() {
            "state" => j.state = v.trim().to_string(),
            "runs" => j.runs = v.trim().parse().ok(),
            "last exit code" => j.last_exit = Some(v.trim().to_string()),
            "path" => j.path = Some(v.trim().to_string()).filter(|p| !p.is_empty()),
            _ => {}
        }
    }
    j
}

/// What one check saw.
pub struct Seen<'a> {
    /// The daemon accepted a connection on its port.
    pub answers: bool,
    /// `launchctl print` of the daemon's job; None: not loaded.
    pub print: Option<&'a str>,
    /// launchctl didn't answer in time: `print` is None, but whether the job is loaded isn't known.
    pub no_answer: bool,
    /// When the restart marker was written (epoch ms), if it is there.
    pub restart_marked_at: Option<f64>,
    pub now: f64,
    /// `ckanban fix`: act at once, whatever the state says.
    pub fix: bool,
}

#[derive(Debug, PartialEq)]
pub enum Action {
    /// The board answers.
    Healthy,
    /// The job isn't loaded (and the watchdog didn't unload it): stopped on purpose; the watchdog leaves it alone.
    NotLoaded,
    /// launchctl didn't answer in time: nothing this time, and what is known so far is kept for the next check.
    Unknown,
    /// `fix` and the job isn't loaded: load it from its plist.
    Load,
    /// A restart is under way.
    Restarting,
    /// Down, but not for long enough yet.
    Waiting { down_ms: f64 },
    /// Unload and load the job again (or only load it, when the watchdog's last reload left it unloaded).
    Reload,
    /// MAX_RELOADS didn't help: stop and tell the user once.
    GiveUp,
    /// Gave up earlier: nothing until healthy or `fix`.
    GaveUp,
}

/// The decision, as a pure function of what was seen and the state: the action and the state to save.
pub fn decide(seen: &Seen, state: &State) -> (Action, State) {
    if seen.answers {
        // After reloads the count only starts again once the board has kept answering for a while.
        if state.reloads == 0 && !state.gave_up {
            return (Action::Healthy, State::default());
        }
        let since = state.healthy_since.filter(|t| *t <= seen.now).unwrap_or(seen.now);
        if seen.now - since >= HEALTHY_RESET_MS {
            return (Action::Healthy, State::default());
        }
        let s = State { healthy_since: Some(since), down_since: None, unloaded_by_watchdog: false, last_check_at: None, ..state.clone() };
        return (Action::Healthy, s);
    }
    let slept = state.last_check_at.is_some_and(|t| seen.now - t > SLEEP_GAP_MS);
    if seen.no_answer && !seen.fix {
        // After a sleep the old time stays, so the next check still sees the gap.
        let last_check_at = if slept { state.last_check_at } else { state.last_check_at.map(|_| seen.now) };
        return (Action::Unknown, State { healthy_since: None, last_check_at, ..state.clone() });
    }
    if seen.print.is_none() && !seen.no_answer && (seen.fix || !state.unloaded_by_watchdog) {
        if seen.fix {
            return (Action::Load, State { unloaded_by_watchdog: state.unloaded_by_watchdog, ..State::default() });
        }
        return (Action::NotLoaded, State::default());
    }
    let mut s = state.clone();
    s.healthy_since = None;
    s.last_check_at = Some(seen.now);
    if seen.fix {
        s.gave_up = false;
        s.reloads = 1;
        s.last_reload_at = Some(seen.now);
        s.down_since = s.down_since.or(Some(seen.now));
        return (Action::Reload, s);
    }
    if state.gave_up {
        // Unchanged, so the state file isn't rewritten every minute.
        return (Action::GaveUp, State { healthy_since: None, ..state.clone() });
    }
    if seen.restart_marked_at.is_some_and(|at| seen.now - at < RESTART_GRACE_MS && at <= seen.now) {
        s.down_since = None;
        return (Action::Restarting, s);
    }
    if slept {
        s.down_since = Some(seen.now);
    }
    let down_since = *s.down_since.get_or_insert(seen.now);
    let since = s.last_reload_at.map_or(down_since, |r| r.max(down_since));
    if seen.now - since < DOWN_WAIT_MS {
        return (Action::Waiting { down_ms: seen.now - down_since }, s);
    }
    if s.reloads >= MAX_RELOADS {
        s.gave_up = true;
        return (Action::GiveUp, s);
    }
    s.reloads += 1;
    s.last_reload_at = Some(seen.now);
    (Action::Reload, s)
}

/// One queued notice for the daemon to send when it starts.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Notice {
    pub at: f64,
    /// `reload` (reloaded), `reload-failed` (macOS refused) or `gave-up`.
    pub kind: String,
    pub text: String,
}

fn now_ms() -> f64 {
    ckanban_core::time::now_ms()
}

/// Local date and time for a notice, as `Sat 5 Dec at 14:05` (notices may be sent days later).
fn when(ms: f64) -> String {
    use chrono::{Local, TimeZone};
    Local.timestamp_millis_opt(ms as i64).single().map(|d| d.format("%a %-d %b at %H:%M").to_string()).unwrap_or_default()
}

/// Local date and time for the log, as `2026-12-05 14:05:09`.
fn stamp(ms: f64) -> String {
    use chrono::{Local, TimeZone};
    Local.timestamp_millis_opt(ms as i64).single().map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string()).unwrap_or_default()
}

/// `ckanban restart` and the daemon as it stops: the watchdog leaves the board alone for a moment.
pub fn mark_restart(root: &Path) {
    let _ = std::fs::write(root.join(MARKER_FILE), format!("{}", now_ms() as u64));
}

/// The daemon is up: the restart is over.
pub fn clear_restart_mark(root: &Path) {
    let _ = std::fs::remove_file(root.join(MARKER_FILE));
}

fn restart_marked_at(root: &Path) -> Option<f64> {
    std::fs::read_to_string(root.join(MARKER_FILE)).ok()?.trim().parse().ok()
}

fn read_state(root: &Path) -> State {
    std::fs::read_to_string(root.join(STATE_FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn write_state(root: &Path, s: &State) {
    let file = root.join(STATE_FILE);
    if *s == State::default() {
        let _ = std::fs::remove_file(file);
        return;
    }
    let tmp = root.join(format!("{STATE_FILE}.tmp-{}", std::process::id()));
    if std::fs::write(&tmp, serde_json::to_vec_pretty(s).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(&tmp, file);
    }
}

/// The queued notices (an empty list when there are none or the file is unreadable).
pub fn read_notices(root: &Path) -> Vec<Notice> {
    std::fs::read_to_string(root.join(NOTICES_FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// The helper message for the queued notices: its title and text, None when there are none. After a give-up, only it
/// and what came later are told: the reloads before it didn't bring the board back.
pub fn notice_message(list: &[Notice]) -> Option<(String, String)> {
    let from = list.iter().rposition(|n| n.kind == "gave-up").unwrap_or(0);
    let kept = list.get(from..).filter(|k| !k.is_empty())?;
    let title = if kept.iter().all(|n| n.kind == "reload") { "The board was restarted for you" } else { "The board was down for a while" };
    let body = kept.iter().map(|n| n.text.as_str()).collect::<Vec<_>>().join(" ");
    Some((title.to_string(), body))
}

/// `ckanban uninstall`: the watchdog's and the start-again helper's files in the data folder go too.
pub fn remove_files(root: &Path) {
    for f in [STATE_FILE, NOTICES_FILE, MARKER_FILE, LOCK_FILE, super::start_again::STATE_FILE] {
        let _ = std::fs::remove_file(root.join(f));
    }
}

/// Drops the queued notices once the daemon sent them.
pub fn clear_notices(root: &Path) {
    let _ = std::fs::remove_file(root.join(NOTICES_FILE));
}

fn queue_notice(root: &Path, n: Notice) {
    let mut list = read_notices(root);
    list.push(n);
    let skip = list.len().saturating_sub(MAX_NOTICES);
    let tmp = root.join(format!("{NOTICES_FILE}.tmp-{}", std::process::id()));
    if std::fs::write(&tmp, serde_json::to_vec_pretty(&list[skip..]).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(&tmp, root.join(NOTICES_FILE));
    }
}

fn log_path(root: &Path) -> PathBuf {
    root.join("daemon.log")
}

/// One line in the daemon's log.
fn log(root: &Path, line: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path(root)) {
        let _ = writeln!(f, "ckanban watchdog {}: {line}", stamp(now_ms()));
    }
}

/// A macOS notification (osascript), for when the watchdog gives up: the board can't tell anyone itself.
fn mac_notification(text: &str) {
    let q = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!("display notification \"{}\" with title \"ckanban\"", q(text));
    launchd::run_limited("osascript", &["-e", &script], launchd::child_limit(), false);
}

/// The daemon accepts a connection on its port (it binds the port first thing, before the board loads).
fn answers(port: u16) -> bool {
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok()
}

/// How long `fix` and `open` wait for the port's health answer.
const HEALTH_WAIT: Duration = Duration::from_secs(3);

/// Who answers `GET /api/health` on the port.
#[derive(Debug, PartialEq, Clone, Copy)]
pub(super) enum OnPort {
    Board,
    /// An answer that isn't ckanban's (no `"claude":` in it, the same look as install.sh).
    Other,
    /// Nobody, or no answer in time: a slow or stopping board looks like this too, so it is never called another program.
    Silent,
}

pub(super) fn on_port(port: u16) -> OnPort {
    match super::http::send(port, &format!("localhost:{port}"), "GET", "/api/health", &[], None, Some(HEALTH_WAIT)) {
        None => OnPort::Silent,
        Some(a) if String::from_utf8_lossy(&a.body).contains("\"claude\":") => OnPort::Board,
        Some(_) => OnPort::Other,
    }
}

/// What `fix` says when another program has the board's port.
pub(super) fn port_taken(port: u16, root: &Path) -> String {
    let free = if port == 7790 { 7791 } else { 7790 };
    format!(
        "Another program uses port {port}, so the board can't start. Close it, or set another port in {}, for example \"port\": {free}, then run: ckanban restart",
        root.join("config.json").display()
    )
}

/// What launchd says about the job, in plain words.
fn job_words(job: &Job) -> String {
    let failing = job.last_exit.as_deref().is_some_and(|e| !e.starts_with("0") && !e.starts_with("(never exited)"));
    let runs = job.runs.map(|n| format!(", {n} {}", if n == 1 { "try" } else { "tries" })).unwrap_or_default();
    match job.state.as_str() {
        "running" => "its program is running but not answering".into(),
        _ if failing => format!("macOS keeps failing to start it (last exit {}{runs})", job.last_exit.as_deref().unwrap_or("")),
        "" => "macOS isn't starting it".into(),
        s => format!("macOS isn't starting it (state: {s}{runs})"),
    }
}

/// Holds `watchdog.lock` while it lives.
struct Lock(#[allow(dead_code)] std::fs::File);

/// `watchdog.lock`, trying for up to `wait` (zero: once); None when another run holds it all that time.
fn lock(root: &Path, wait: Duration) -> Option<Lock> {
    let f = OpenOptions::new().create(true).truncate(false).write(true).open(root.join(LOCK_FILE)).ok()?;
    let until = std::time::Instant::now() + wait;
    loop {
        // SAFETY: flock on a file descriptor we own.
        if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Some(Lock(f));
        }
        if std::time::Instant::now() >= until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// `ckanban watchdog` (fix false: quiet, exits 0) and `ckanban fix` (fix true: says what it found and did; exits 0 when
/// the board answers at the end, else 1; then sets up the watchdog job when it is missing).
pub fn run(fix: bool) -> u8 {
    let plist = launchd::daemon_plist_json();
    let (root, port) = launchd::daemon_root_and_port(plist.as_ref());
    if let Err(e) = std::fs::create_dir_all(&root) {
        eprintln!("{e}");
        return 1;
    }
    let Some(_lock) = lock(&root, if fix { fix_lock_wait() } else { Duration::ZERO }) else {
        if fix {
            out("Another check of the board is running right now. Run ckanban fix again in a minute.");
            return 1;
        }
        return 0;
    };
    let code = check(fix, &root, port);
    if fix {
        match launchd::ensure_watchdog() {
            Ok(launchd::Ensured::Written | launchd::Ensured::Loaded) => log(&root, "ckanban fix: set up the watchdog job"),
            Ok(_) => {}
            Err(e) => eprintln!("Couldn't set up the watchdog that restarts the board when macOS can't ({e}); the board works without it."),
        }
    }
    code
}

/// Unloads and loads the daemon's job from `plist` (its file is checked first, so a missing one never leaves the job
/// unloaded), waiting for a slow shutdown and killing a stuck one. The reason when it didn't work.
fn reload_daemon(label: &str, plist: &Path) -> Result<(), String> {
    if !plist.exists() {
        return Err(format!("its launchd file {} is missing", plist.display()));
    }
    match launchd::reload_and_start(label, plist, GONE_WAIT, Some(KILL_AFTER)) {
        0 => Ok(()),
        code => Err(format!("launchctl bootstrap exit {code}")),
    }
}

/// One check (and what it did), under the lock.
fn check(fix: bool, root: &Path, port: u16) -> u8 {
    let url = format!("http://localhost:{port}");
    let label = launchd::label();
    let up = answers(port);
    let (print, no_answer) = match if up { Print::NotLoaded } else { launchd::print_job(&label) } {
        Print::Loaded(text) => (Some(text), false),
        Print::NotLoaded => (None, false),
        Print::NoAnswer => (None, true),
    };
    let now = now_ms();
    let state = read_state(root);
    let seen = Seen { answers: up, print: print.as_deref(), no_answer, restart_marked_at: restart_marked_at(root), now, fix };
    let (action, mut next) = decide(&seen, &state);
    if next != state {
        write_state(root, &next);
    }
    let job = print.as_deref().map(parse_print).unwrap_or_default();
    let say = |s: &str| {
        if fix {
            out(s)
        }
    };
    // After a reload: the job's state ("not loaded" stays down when the watchdog unloaded it), and our bootout's restart
    // marker (the daemon writes one as it stops) is ours, so it mustn't hold off the next run.
    let after_reload = |next: &mut State, r: &Result<(), String>| {
        clear_restart_mark(root);
        next.unloaded_by_watchdog = r.is_err() && !matches!(launchd::print_job(&label), Print::Loaded(_));
        write_state(root, next);
    };
    match action {
        Action::Healthy if fix && on_port(port) == OnPort::Other => {
            out(&port_taken(port, root));
            return 1;
        }
        Action::Healthy => say(&format!("The board is running fine at {url}. Nothing to fix.")),
        Action::NotLoaded | Action::Unknown | Action::Restarting | Action::Waiting { .. } | Action::GaveUp => {}
        Action::Load => {
            let plist = launchd::plist_path_of(&label);
            if !plist.exists() {
                out(launchd::NOT_SET_UP);
                return 1;
            }
            out("The board was stopped. Starting it again...");
            let r = reload_daemon(&label, &plist);
            if r.is_ok() {
                next.unloaded_by_watchdog = false;
                write_state(root, &next);
            }
            match &r {
                Ok(()) => log(root, "ckanban fix: the board was stopped; started it again (launchctl bootstrap exit 0)"),
                Err(e) => log(root, &format!("ckanban fix: the board was stopped; starting it again failed ({e})")),
            }
            return fix_result(port, &url, root, r);
        }
        Action::Reload => {
            let plist = job.path.as_deref().map(PathBuf::from).unwrap_or_else(|| launchd::plist_path_of(&label));
            let why = if print.is_some() {
                job_words(&job)
            } else if no_answer {
                "macOS didn't say in time how its launchd job is doing".into()
            } else { "its launchd job was unloaded by the last reload, which macOS refused".into() };
            say(&format!("The board isn't answering: {why}. Reloading it..."));
            let r = reload_daemon(&label, &plist);
            after_reload(&mut next, &r);
            let who = if fix { "ckanban fix" } else { "the watchdog" };
            let try_n = format!("try {} of {MAX_RELOADS}", next.reloads);
            let (kind, text) = match &r {
                Ok(()) => {
                    log(root, &format!("{who}: the board wasn't answering ({why}); reloaded its launchd job ({try_n}, launchctl bootstrap exit 0)"));
                    let text = if fix {
                        format!("On {} the board wasn't running, so ckanban fix started it again.", when(now))
                    } else {
                        format!("The board stopped answering on {} and macOS couldn't start it again, so the watchdog reloaded it ({try_n}).", when(next.down_since.unwrap_or(now)))
                    };
                    ("reload", text)
                }
                Err(e) => {
                    let then = if fix { "" } else { " It tries again in 3 minutes." };
                    log(root, &format!("{who}: the board wasn't answering ({why}); reloading its launchd job failed ({try_n}: {e}).{then}"));
                    ("reload-failed", format!("On {} the board was down and reloading it failed ({e}).{then}", when(now)))
                }
            };
            queue_notice(root, Notice { at: now, kind: kind.into(), text });
            if fix {
                return fix_result(port, &url, root, r);
            }
        }
        Action::GiveUp => {
            let text = format!("The board couldn't restart itself after {MAX_RELOADS} tries. Run ckanban fix or restart your Mac.");
            log(root, &format!("the watchdog gave up: the board is still down after {MAX_RELOADS} reloads ({}). It tries again after ckanban fix or once the board is back.", job_words(&job)));
            queue_notice(root, Notice { at: now, kind: "gave-up".into(), text: format!("The board was down and couldn't restart itself after {MAX_RELOADS} tries (the watchdog gave up on {}).", when(now)) });
            mac_notification(&text);
        }
    }
    0
}

/// After `fix` loaded the job: waits for the board to answer and says how it went.
fn fix_result(port: u16, url: &str, root: &Path, r: Result<(), String>) -> u8 {
    if let Err(e) = r {
        out(&format!("macOS refused to start the board ({e}). Restart your Mac, then run ckanban fix again. Log: {}", log_path(root).display()));
        return 1;
    }
    let until = std::time::Instant::now() + fix_wait();
    loop {
        if answers(port) {
            out(&format!("Done: the board is back at {url}."));
            return 0;
        }
        if std::time::Instant::now() >= until {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    out(&format!("Reloaded, but the board isn't answering yet. Check again in a minute; if it stays down, restart your Mac. Log: {}", log_path(root).display()));
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_port_example_is_never_the_port_that_is_taken() {
        let said = port_taken(7777, Path::new("/d"));
        assert_eq!(said, "Another program uses port 7777, so the board can't start. Close it, or set another port in /d/config.json, for example \"port\": 7790, then run: ckanban restart");
        assert!(port_taken(7790, Path::new("/d")).contains("\"port\": 7791"));
    }

    const STUCK: &str = "gui/501/io.ckanban.daemon = {\n\tactive count = 0\n\tpath = /Users/x/Library/LaunchAgents/io.ckanban.daemon.plist\n\ttype = LaunchAgent\n\tstate = spawn scheduled\n\n\tprogram = /x/ckanban-rs\n\targuments = {\n\t\t/x/ckanban-rs\n\t\tstart\n\t}\n\n\tenvironment = {\n\t\tstate = nested\n\t}\n\n\truns = 41\n\tlast exit code = 78: EX_CONFIG\n}\n";
    const RUNNING: &str = "gui/501/io.ckanban.daemon = {\n\tstate = running\n\truns = 1\n\tpid = 5\n\tlast exit code = (never exited)\n}\n";
    const MIN: f64 = 60_000.0;

    fn seen(answers: bool, print: Option<&str>, now: f64) -> Seen<'_> {
        Seen { answers, print, no_answer: false, restart_marked_at: None, now, fix: false }
    }

    #[test]
    fn parses_top_level_lines_only() {
        assert_eq!(
            parse_print(STUCK),
            Job { state: "spawn scheduled".into(), runs: Some(41), last_exit: Some("78: EX_CONFIG".into()), path: Some("/Users/x/Library/LaunchAgents/io.ckanban.daemon.plist".into()) }
        );
        assert_eq!(parse_print(RUNNING).path, None);
        assert_eq!(parse_print(RUNNING).state, "running");
        assert_eq!(parse_print(""), Job::default());
    }

    #[test]
    fn launchctl_without_an_answer_forgets_nothing_and_does_nothing() {
        let s = State { down_since: Some(1.0 * MIN), reloads: 2, last_reload_at: Some(2.0 * MIN), last_check_at: Some(4.0 * MIN), unloaded_by_watchdog: true, ..Default::default() };
        let silent = |now: f64| Seen { no_answer: true, ..seen(false, None, now) };
        let (a, n) = decide(&silent(5.0 * MIN), &s);
        assert_eq!((a, &n), (Action::Unknown, &State { last_check_at: Some(5.0 * MIN), ..s.clone() }));
        // The next check goes on from there.
        assert_eq!(decide(&seen(false, None, 6.0 * MIN), &n).0, Action::Reload);
        // Nothing known yet: still nothing. After a sleep the next check still sees the gap and waits again.
        assert_eq!(decide(&silent(5.0 * MIN), &State::default()), (Action::Unknown, State::default()));
        let (_, n) = decide(&silent(60.0 * MIN), &s);
        assert!(matches!(decide(&seen(false, Some(STUCK), 61.0 * MIN), &n).0, Action::Waiting { .. }));
        // `fix` was asked for: it reloads, without calling the board stopped.
        assert_eq!(decide(&Seen { fix: true, ..silent(5.0 * MIN) }, &s).0, Action::Reload);
    }

    #[test]
    fn healthy_without_reloads_resets_at_once() {
        let s = State { down_since: Some(1.0), last_check_at: Some(2.0), ..Default::default() };
        assert_eq!(decide(&seen(true, None, 10.0), &s), (Action::Healthy, State::default()));
    }

    #[test]
    fn after_reloads_the_count_resets_only_once_healthy_for_five_minutes() {
        let s = State { down_since: Some(1.0), reloads: 2, last_reload_at: Some(2.0), last_check_at: Some(3.0), unloaded_by_watchdog: true, ..Default::default() };
        let (a, n) = decide(&seen(true, None, 10.0 * MIN), &s);
        assert_eq!(a, Action::Healthy);
        assert_eq!(n, State { reloads: 2, last_reload_at: Some(2.0), healthy_since: Some(10.0 * MIN), ..Default::default() });
        // Still answering 4 minutes later: the count stays.
        let (_, n2) = decide(&seen(true, None, 14.0 * MIN), &n);
        assert_eq!(n2.reloads, 2);
        assert_eq!(n2.healthy_since, Some(10.0 * MIN));
        // Five minutes: reset.
        assert_eq!(decide(&seen(true, None, 15.0 * MIN), &n2).1, State::default());
        // Dies before that: the third reload, then the give-up, not a fresh count of 3.
        let (_, d) = decide(&seen(false, Some(STUCK), 11.0 * MIN), &n);
        assert_eq!((d.healthy_since, d.reloads, d.down_since), (None, 2, Some(11.0 * MIN)));
        let (a, d) = decide(&seen(false, Some(STUCK), 14.0 * MIN), &d);
        assert_eq!((a, d.reloads), (Action::Reload, 3));
        let (a, d) = decide(&seen(false, Some(STUCK), 17.0 * MIN), &d);
        assert_eq!(a, Action::GiveUp);
        // A daemon that lives a minute after each start, forever: never more than 3 reloads and 1 give-up.
        let (mut st, mut t, mut reloads, mut gave_up) = (State::default(), 0.0, 0, 0);
        for i in 0..200 {
            let up = i % 5 == 4;
            let (a, n) = decide(&seen(up, if up { None } else { Some(STUCK) }, t), &st);
            reloads += (a == Action::Reload) as u32;
            gave_up += (a == Action::GiveUp) as u32;
            st = n;
            t += MIN;
        }
        assert_eq!((reloads, gave_up), (3, 1));
        // Gave up and comes back for good: reset after five minutes.
        let (_, back) = decide(&seen(true, None, 300.0 * MIN), &d);
        assert!(back.gave_up);
        assert_eq!(decide(&seen(true, None, 305.0 * MIN), &back).1, State::default());
    }

    #[test]
    fn not_loaded_is_left_alone_and_fix_loads_it() {
        let s = State { down_since: Some(1.0), reloads: 2, ..Default::default() };
        assert_eq!(decide(&seen(false, None, 10.0), &s), (Action::NotLoaded, State::default()));
        let f = Seen { fix: true, ..seen(false, None, 10.0) };
        assert_eq!(decide(&f, &s).0, Action::Load);
    }

    #[test]
    fn not_loaded_after_the_watchdogs_own_failed_reload_counts_as_down() {
        let s = State { down_since: Some(0.0), reloads: 1, last_reload_at: Some(0.0), last_check_at: Some(2.0 * MIN), unloaded_by_watchdog: true, ..Default::default() };
        let (a, n) = decide(&seen(false, None, 3.0 * MIN), &s);
        assert_eq!(a, Action::Reload);
        assert_eq!(n.reloads, 2);
        assert!(n.unloaded_by_watchdog);
        // Counts toward the 3, then gives up (the Mac notification), still unloaded.
        let s3 = State { reloads: 3, last_reload_at: Some(0.0), ..s.clone() };
        assert_eq!(decide(&seen(false, None, 3.0 * MIN), &s3).0, Action::GiveUp);
        // Waits between tries like any other down.
        assert!(matches!(decide(&seen(false, None, 1.0 * MIN), &s).0, Action::Waiting { .. }));
        // fix loads it and keeps the flag until it worked.
        let (a, n) = decide(&Seen { fix: true, ..seen(false, None, 3.0 * MIN) }, &s);
        assert_eq!(a, Action::Load);
        assert!(n.unloaded_by_watchdog);
    }

    #[test]
    fn time_asleep_does_not_count_as_down() {
        // Down at 0, the Mac sleeps, the next run is 2 hours later: the timer starts again.
        let (_, s) = decide(&seen(false, Some(STUCK), 0.0), &State::default());
        let (a, s) = decide(&seen(false, Some(STUCK), 120.0 * MIN), &s);
        assert_eq!(a, Action::Waiting { down_ms: 0.0 });
        assert_eq!(s.down_since, Some(120.0 * MIN));
        // Runs a minute apart after waking: reloads 3 minutes after the wake.
        let (_, s) = decide(&seen(false, Some(STUCK), 121.0 * MIN), &s);
        let (_, s) = decide(&seen(false, Some(STUCK), 122.0 * MIN), &s);
        assert_eq!(decide(&seen(false, Some(STUCK), 123.0 * MIN), &s).0, Action::Reload);
        // Also after a reload: sleep right after it doesn't make the next one come at once.
        let r = State { down_since: Some(0.0), reloads: 1, last_reload_at: Some(3.0 * MIN), last_check_at: Some(3.0 * MIN), ..Default::default() };
        assert!(matches!(decide(&seen(false, Some(STUCK), 60.0 * MIN), &r).0, Action::Waiting { .. }));
    }

    #[test]
    fn waits_three_minutes_then_reloads() {
        let (a, s) = decide(&seen(false, Some(STUCK), 1000.0), &State::default());
        assert_eq!(a, Action::Waiting { down_ms: 0.0 });
        assert_eq!(s.down_since, Some(1000.0));
        assert_eq!(s.last_check_at, Some(1000.0));
        let (a, s) = decide(&seen(false, Some(STUCK), 1000.0 + 2.0 * MIN), &s);
        assert_eq!(a, Action::Waiting { down_ms: 2.0 * MIN });
        let (a, s) = decide(&seen(false, Some(STUCK), 1000.0 + 2.5 * MIN), &s);
        assert!(matches!(a, Action::Waiting { .. }));
        let (a, s) = decide(&seen(false, Some(STUCK), 1000.0 + 3.0 * MIN), &s);
        assert_eq!(a, Action::Reload);
        assert_eq!((s.reloads, s.last_reload_at), (1, Some(1000.0 + 3.0 * MIN)));
        // The next reload waits another three minutes.
        let (a, _) = decide(&seen(false, Some(STUCK), 1000.0 + 5.0 * MIN), &s);
        assert!(matches!(a, Action::Waiting { .. }));
    }

    #[test]
    fn running_but_not_answering_counts_as_down() {
        let s = State { down_since: Some(0.0), last_check_at: Some(3.0 * MIN), ..Default::default() };
        assert_eq!(decide(&seen(false, Some(RUNNING), 4.0 * MIN), &s).0, Action::Reload);
    }

    #[test]
    fn gives_up_after_three_reloads_until_healthy_or_fix() {
        let mut s = State::default();
        let mut t = 0.0;
        let mut reloads = 0;
        let mut gave_up = 0;
        for _ in 0..40 {
            let (a, n) = decide(&seen(false, Some(STUCK), t), &s);
            match a {
                Action::Reload => reloads += 1,
                Action::GiveUp => gave_up += 1,
                _ => {}
            }
            s = n;
            t += MIN;
        }
        assert_eq!((reloads, gave_up), (3, 1));
        assert!(s.gave_up);
        assert_eq!(decide(&seen(false, Some(STUCK), t), &s).0, Action::GaveUp);
        // fix acts at once and starts the count again.
        let (a, n) = decide(&Seen { fix: true, ..seen(false, Some(STUCK), t) }, &s);
        assert_eq!(a, Action::Reload);
        assert!(!n.gave_up);
        assert_eq!(n.reloads, 1);
        // Answering for five minutes also clears it.
        let (_, h) = decide(&seen(true, None, t), &s);
        assert_eq!(decide(&seen(true, None, t + 5.0 * MIN), &h).1, State::default());
    }

    #[test]
    fn a_fresh_restart_marker_holds_off_and_an_old_one_is_ignored() {
        let s = State { down_since: Some(0.0), last_check_at: Some(9.0 * MIN), ..Default::default() };
        let fresh = Seen { restart_marked_at: Some(10.0 * MIN - 30_000.0), ..seen(false, Some(STUCK), 10.0 * MIN) };
        let (a, n) = decide(&fresh, &s);
        assert_eq!(a, Action::Restarting);
        assert_eq!(n.down_since, None);
        let old = Seen { restart_marked_at: Some(10.0 * MIN - 3.0 * MIN), ..seen(false, Some(STUCK), 10.0 * MIN) };
        assert_eq!(decide(&old, &s).0, Action::Reload);
        // fix doesn't wait for a restart.
        let f = Seen { fix: true, ..fresh };
        assert_eq!(decide(&f, &s).0, Action::Reload);
    }

    #[test]
    fn job_in_plain_words() {
        assert_eq!(job_words(&parse_print(STUCK)), "macOS keeps failing to start it (last exit 78: EX_CONFIG, 41 tries)");
        assert_eq!(job_words(&parse_print(RUNNING)), "its program is running but not answering");
    }

    #[test]
    fn notice_message_after_a_give_up_leaves_out_the_failed_reloads() {
        let n = |kind: &str, text: &str| Notice { at: 0.0, kind: kind.into(), text: text.into() };
        assert_eq!(notice_message(&[]), None);
        assert_eq!(notice_message(&[n("reload", "a"), n("reload", "b")]), Some(("The board was restarted for you".into(), "a b".into())));
        assert_eq!(notice_message(&[n("reload", "a"), n("reload-failed", "b")]).unwrap().0, "The board was down for a while");
        let gave = [n("reload", "a"), n("reload", "b"), n("reload", "c"), n("gave-up", "g"), n("reload", "fix")];
        assert_eq!(notice_message(&gave), Some(("The board was down for a while".into(), "g fix".into())));
        assert!(when(0.0).contains(" at "));
    }

    #[test]
    fn lock_waits_then_gives_up_and_files_are_removed() {
        let dir = std::env::temp_dir().join(format!("ck-watchdog-lock-{}-{}", std::process::id(), now_ms() as u64));
        std::fs::create_dir_all(&dir).unwrap();
        let held = lock(&dir, Duration::ZERO).expect("free");
        let t = std::time::Instant::now();
        assert!(lock(&dir, Duration::from_millis(300)).is_none());
        assert!(t.elapsed() >= Duration::from_millis(300));
        drop(held);
        // Free again. Not at once: another test starting a program at this moment gives the child a copy of the lock
        // until it runs its program (the file is close-on-exec), which on a busy Mac can take a moment.
        assert!(lock(&dir, Duration::from_secs(2)).is_some());
        write_state(&dir, &State { reloads: 1, ..Default::default() });
        mark_restart(&dir);
        queue_notice(&dir, Notice { at: 0.0, kind: "reload".into(), text: "x".into() });
        remove_files(&dir);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notices_queue_and_clear() {
        let dir = std::env::temp_dir().join(format!("ck-watchdog-{}-{}", std::process::id(), now_ms() as u64));
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..25 {
            queue_notice(&dir, Notice { at: i as f64, kind: "reload".into(), text: format!("n{i}") });
        }
        let list = read_notices(&dir);
        assert_eq!(list.len(), MAX_NOTICES);
        assert_eq!(list[0].text, "n5");
        clear_notices(&dir);
        assert!(read_notices(&dir).is_empty());
        mark_restart(&dir);
        assert!(restart_marked_at(&dir).is_some());
        clear_restart_mark(&dir);
        assert!(restart_marked_at(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

//! `ckanban install`, `restart`, `uninstall` and `open` (`src/cli/cli.ts`, `src/cli/launchd.ts`,
//! `src/cli/uninstall-extras.ts`): the launchd job `io.ckanban.daemon`, its plist byte for byte as Bun writes it, and
//! the watchdog job `io.ckanban.watchdog` next to it (watchdog.rs).
//!
//! Tests may point these at a test job: CKANBAN_LAUNCHD_LABEL (the daemon's label; the watchdog's is
//! `<label>.watchdog`) and CKANBAN_LAUNCHAGENTS (the plist folder).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::Value;

use super::agents::{Agent, Registry};
use super::watchdog::{OnPort, on_port};
use super::{board_port, home, out};

pub const LABEL: &str = "io.ckanban.daemon";
/// The watchdog job (watchdog.rs): runs `ckanban-rs watchdog` every minute and exits.
pub const WATCHDOG_LABEL: &str = "io.ckanban.watchdog";
/// How often launchd runs the watchdog, in seconds.
pub const WATCHDOG_INTERVAL_S: u32 = 60;
/// How long a restart that holds new work waits for runs to end (`RESTART_MAX_WAIT_MS`), in minutes.
const RESTART_MAX_WAIT_MIN: u64 = ckanban_board::runloop::rules::RESTART_MAX_WAIT_MS / 60_000;
/// How long a restart waits for a quiet moment before it holds new work (`RESTART_QUIET_MAX_MS`), in hours.
const RESTART_QUIET_MAX_H: u64 = ckanban_board::runloop::rules::RESTART_QUIET_MAX_MS / 3_600_000;
/// Each uninstall step's limit (`STEP_LIMIT_MS`).
const STEP_LIMIT: Duration = Duration::from_secs(15);

/// The daemon's launchd label: CKANBAN_LAUNCHD_LABEL (tests), else `io.ckanban.daemon`.
pub fn label() -> String {
    std::env::var("CKANBAN_LAUNCHD_LABEL").ok().filter(|l| !l.is_empty()).unwrap_or_else(|| LABEL.to_string())
}

/// The watchdog's label: `io.ckanban.watchdog`, or `<label>.watchdog` for a test label.
pub fn watchdog_label() -> String {
    let l = label();
    if l == LABEL { WATCHDOG_LABEL.to_string() } else { format!("{l}.watchdog") }
}

/// The plists' folder: CKANBAN_LAUNCHAGENTS (tests), else ~/Library/LaunchAgents.
fn agents_dir() -> PathBuf {
    match std::env::var_os("CKANBAN_LAUNCHAGENTS") {
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => PathBuf::from(home()).join("Library").join("LaunchAgents"),
    }
}

pub fn plist_path_of(label: &str) -> PathBuf {
    agents_dir().join(format!("{label}.plist"))
}

fn plist_path() -> PathBuf {
    plist_path_of(&label())
}

fn uid() -> u32 {
    // SAFETY: getuid(2) can't fail.
    unsafe { libc::getuid() }
}

fn domain() -> String {
    format!("gui/{}", uid())
}

pub fn target_of(label: &str) -> String {
    format!("{}/{label}", domain())
}

fn target() -> String {
    target_of(&label())
}

pub(super) fn board_url() -> String {
    format!("http://localhost:{}", board_port())
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}


/// The watchdog's plist: runs `<exe> watchdog` every WATCHDOG_INTERVAL_S seconds, once per run (no KeepAlive, no
/// RunAtLoad); what it prints goes to the daemon's log. Same environment as the daemon's plist, so it finds the same
/// data folder and port. For a test label (watchdog_test_env) the test's variables are added, so its watchdog never
/// checks the real board.
pub fn watchdog_plist_xml(label: &str, exe: &str, path: &str, log_file: &str, home: &str) -> String {
    let extra: String = watchdog_test_env().iter().map(|(k, v)| format!("    <key>{k}</key>\n    <string>{}</string>\n", esc(v))).collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{}</string>
    <string>watchdog</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{}</string>
    <key>HOME</key>
    <string>{}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
{extra}  </dict>
  <key>StartInterval</key>
  <integer>{WATCHDOG_INTERVAL_S}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>{}</string>
  <key>StandardErrorPath</key>
  <string>{}</string>
</dict>
</plist>
"#,
        esc(label),
        esc(exe),
        esc(path),
        esc(home),
        esc(log_file),
        esc(log_file)
    )
}

/// With a test label (CKANBAN_LAUNCHD_LABEL), the variables that point the watchdog at the test job and its data
/// folder; empty for the real board.
fn watchdog_test_env() -> Vec<(&'static str, String)> {
    if label() == LABEL {
        return Vec::new();
    }
    ["CKANBAN_LAUNCHD_LABEL", "CKANBAN_LAUNCHAGENTS", "CKANBAN_HOME", "CKANBAN_PORT"]
        .into_iter()
        .filter_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()).map(|v| (k, v)))
        .collect()
}

/// `plistXml`: `program_args` is [binary] for a built CLI; "start" is appended. `label` is LABEL but in tests.
/// ProcessType Interactive: without it macOS throttles the daemon's CPU and disk, and with it every run, build and test.
pub fn plist_xml(label: &str, program_args: &[String], path: &str, log_file: &str, home: &str) -> String {
    let args: Vec<String> = program_args.iter().map(|a| format!("    <string>{}</string>", esc(a))).collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{}</string>
  <key>ProgramArguments</key>
  <array>
{}
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{}</string>
    <key>HOME</key>
    <string>{}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>{}</string>
  <key>StandardErrorPath</key>
  <string>{}</string>
</dict>
</plist>
"#,
        esc(label),
        args.join("\n"),
        esc(path),
        esc(home),
        esc(log_file),
        esc(log_file)
    )
}

/// Runs a command with its output dropped; its exit code (1 when it can't start).
fn quiet(cmd: &str, args: &[&str]) -> i32 {
    code_of(Command::new(cmd).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status())
}

/// Runs a command with its output shown; its exit code.
fn sh(cmd: &str, args: &[&str]) -> i32 {
    code_of(Command::new(cmd).args(args).status())
}

pub(super) fn code_of(s: std::io::Result<std::process::ExitStatus>) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    match s {
        Ok(s) => s.code().or_else(|| s.signal().map(|x| 128 + x)).unwrap_or(1),
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

pub(super) fn exit_code(code: i32) -> u8 {
    (code & 0xff) as u8
}

pub fn install() -> u8 {
    let root = crate::settings::data_root();
    let plist = plist_path();
    for d in [root.as_path(), plist.parent().unwrap_or(Path::new("/"))] {
        if let Err(e) = std::fs::create_dir_all(d) {
            eprintln!("{e}");
            return 1;
        }
    }
    let h = home();
    let dirs = daemon_path_dirs(&h);
    let exe = ckanban_core::this_program().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let log = root.join("daemon.log").to_string_lossy().into_owned();
    if let Err(e) = std::fs::write(&plist, plist_xml(&label(), std::slice::from_ref(&exe), &dirs.join(":"), &log, &h)) {
        eprintln!("{e}");
        return 1;
    }
    let plist_s = plist.to_string_lossy().into_owned();
    let code = reload_and_start(&label(), &plist, Duration::from_secs(5), None);
    if code != 0 {
        eprintln!("launchctl bootstrap failed");
        return exit_code(code);
    }
    out(&format!("Installed {plist_s}\nBoard: {}\nLogs: {log}", board_url()));
    if let Some(why) = install_watchdog(&exe, &dirs.join(":"), &log, &h) {
        eprintln!("Couldn't set up the watchdog that restarts the board when macOS can't ({why}); the board works without it.");
    }
    0
}

/// The daemon's PATH: this shell's, then common tool locations first-class, so the daemon finds claude/git/gh even
/// from a minimal shell.
pub(super) fn daemon_path_dirs(h: &str) -> Vec<String> {
    let extra = [format!("{h}/.local/bin"), format!("{h}/.bun/bin"), "/opt/homebrew/bin".into(), "/usr/local/bin".into(), "/usr/bin".into(), "/bin".into()];
    let mut dirs: Vec<String> = Vec::new();
    let path = std::env::var("PATH").unwrap_or_default();
    for d in path.split(':').filter(|d| !d.is_empty()).map(str::to_string).chain(extra) {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    dirs
}

/// Writes and loads the watchdog's plist (it never runs at load, so this doesn't touch the daemon). The reason when it
/// didn't work.
fn install_watchdog(exe: &str, path: &str, log: &str, home: &str) -> Option<String> {
    let wl = watchdog_label();
    let plist = plist_path_of(&wl);
    if let Err(e) = std::fs::write(&plist, watchdog_plist_xml(&wl, exe, path, log, home)) {
        return Some(e.to_string());
    }
    let code = reload(&wl, &plist);
    (code != 0).then(|| format!("launchctl bootstrap exited with {code}"))
}

/// The longest a launchctl, plutil or osascript call from the watchdog, `fix` or `install` may take before it is
/// killed: when launchd is wedged (the very case the watchdog is for) launchctl can hang, and a watchdog run that never
/// exits is never started again (launchd doesn't overlap runs of a StartInterval job).
pub fn child_limit() -> Duration {
    let ms = std::env::var("CKANBAN_CHILD_LIMIT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000);
    Duration::from_millis(ms)
}
/// `launchctl bootout` may wait for the job's process to stop (launchd's own exit timeout is 20 s).
const BOOTOUT_LIMIT: Duration = Duration::from_secs(30);

/// `run_limited`'s code for a command killed at its limit.
const TIMED_OUT: i32 = 124;

/// Runs a command with a time limit: its exit code (1 when it can't start, `TIMED_OUT` when it was killed at the limit) and
/// its stdout when `capture`. Its stderr is dropped.
pub fn run_limited(cmd: &str, args: &[&str], limit: Duration, capture: bool) -> (i32, Vec<u8>) {
    let mut c = Command::new(cmd);
    c.args(args).stdin(Stdio::null()).stderr(Stdio::null()).stdout(if capture { Stdio::piped() } else { Stdio::null() });
    let mut child = match c.spawn() {
        Ok(c) => c,
        Err(_) => return (1, Vec::new()),
    };
    let reader = child.stdout.take().map(|mut so| {
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = std::io::Read::read_to_end(&mut so, &mut b);
            b
        })
    });
    let deadline = std::time::Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let stdout = reader.and_then(|r| r.join().ok()).unwrap_or_default();
    match status {
        Some(s) => (code_of(Ok(s)), stdout),
        None => (TIMED_OUT, stdout),
    }
}

fn launchctl(args: &[&str]) -> i32 {
    run_limited("launchctl", args, child_limit(), false).0
}

/// Whether launchd has this job loaded (`launchctl print` succeeds).
pub fn loaded(label: &str) -> bool {
    quiet("launchctl", &["print", &target_of(label)]) == 0
}

/// What `launchctl print gui/<uid>/<label>` said.
#[derive(Debug, PartialEq)]
pub enum Print {
    /// The job is loaded: its text.
    Loaded(String),
    NotLoaded,
    /// No answer within `child_limit` (a very busy Mac): nothing is known about the job.
    NoAnswer,
}

pub fn print_job(label: &str) -> Print {
    match run_limited("launchctl", &["print", &target_of(label)], child_limit(), true) {
        (0, out) => Print::Loaded(String::from_utf8_lossy(&out).into_owned()),
        (TIMED_OUT, _) => Print::NoAnswer,
        _ => Print::NotLoaded,
    }
}

/// Unloads the job (when loaded) and loads it again from its plist: bootout, then a wait of up to 5 s for it to be
/// gone (bootout returns before it is, and bootstrap fails until then), then bootstrap up to 5 times, 500 ms apart.
/// bootstrap's exit code. The watchdog's own job uses this; the daemon's job uses `reload_and_start`.
pub fn reload(label: &str, plist: &Path) -> i32 {
    reload_waiting(label, plist, Duration::from_secs(5), None)
}

/// `reload`, waiting up to `gone_wait` for the job to be gone after the bootout; with `kill_after`, a job still there
/// that long after the bootout gets `launchctl kill SIGKILL` (a daemon whose shutdown hangs).
pub fn reload_waiting(label: &str, plist: &Path, gone_wait: Duration, kill_after: Option<Duration>) -> i32 {
    let target = target_of(label);
    let plist_s = plist.to_string_lossy().into_owned();
    let start = std::time::Instant::now();
    run_limited("launchctl", &["bootout", &target], BOOTOUT_LIMIT, false);
    let mut killed = false;
    while start.elapsed() < gone_wait {
        if launchctl(&["print", &target]) != 0 {
            break;
        }
        if !killed && kill_after.is_some_and(|k| start.elapsed() >= k) {
            launchctl(&["kill", "SIGKILL", &target]);
            killed = true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let mut code = 1;
    for _ in 0..5 {
        code = launchctl(&["bootstrap", &domain(), &plist_s]);
        if code == 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    code
}

/// `reload_waiting` for the daemon's job, then `launchctl kickstart` (no `-k`: a job already running is left alone) once
/// bootstrap worked. launchd may hold back a job's RunAtLoad and KeepAlive starts for good (`launchctl print` shows
/// `pended nondemand spawn = speculative` and `runs = 0`), so the board stayed down after `install` and `fix`; a
/// kickstart is a demand start, which it doesn't hold back. bootstrap's exit code.
pub fn reload_and_start(label: &str, plist: &Path, gone_wait: Duration, kill_after: Option<Duration>) -> i32 {
    let code = reload_waiting(label, plist, gone_wait, kill_after);
    if code == 0 {
        launchctl(&["kickstart", &target_of(label)]);
    }
    code
}

/// The daemon's plist as JSON (`plutil -convert json`, so XML and binary plists both work), None when it is missing
/// or unreadable.
pub fn daemon_plist_json() -> Option<Value> {
    let plist = plist_path();
    if !plist.exists() {
        return None;
    }
    let p = plist.to_string_lossy().into_owned();
    let (code, out) = run_limited("plutil", &["-convert", "json", "-o", "-", &p], child_limit(), true);
    if code != 0 {
        return None;
    }
    serde_json::from_slice(&out).ok()
}

/// A variable as the daemon sees it: its plist's EnvironmentVariables first, else this process's environment.
/// Empty values count as unset.
pub fn daemon_var(plist: Option<&Value>, key: &str) -> Option<String> {
    plist
        .and_then(|j| j.get("EnvironmentVariables"))
        .and_then(|e| e.get(key))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| std::env::var(key).ok())
        .filter(|v| !v.is_empty())
}

/// The daemon's data folder and port, read as the daemon reads them (CKANBAN_HOME, else HOME/.claude-kanban; then
/// CKANBAN_PORT, else config.json's `port`, else 7777), with its plist's EnvironmentVariables first, so the watchdog
/// never checks a different port or folder than the daemon uses.
pub fn daemon_root_and_port(plist: Option<&Value>) -> (PathBuf, u16) {
    let root = match daemon_var(plist, "CKANBAN_HOME") {
        Some(h) => PathBuf::from(h),
        None => PathBuf::from(daemon_var(plist, "HOME").unwrap_or_default()).join(".claude-kanban"),
    };
    let config = std::fs::read_to_string(root.join("config.json")).ok();
    let port = crate::settings::board_port(daemon_var(plist, "CKANBAN_PORT").as_deref(), config.as_deref());
    (root, port)
}

/// What `ensure_watchdog` did.
#[derive(Debug, PartialEq)]
pub enum Ensured {
    /// The daemon isn't installed (no plist): nothing.
    NotInstalled,
    /// The watchdog's plist was up to date and loaded.
    Ready,
    /// Its plist was written (missing or out of date) and loaded.
    Written,
    /// Its plist was up to date but not loaded: loaded.
    Loaded,
}

/// Sets up the watchdog job on an install that predates it (or after its binary moved), without `install`, which
/// rewrites the daemon's plist (a hand-edited one included). The daemon's plist is only read: the watchdog runs the
/// daemon's binary (its ProgramArguments[0] when that is `ckanban-rs`, else this binary) with the daemon's PATH and
/// HOME, its output going to the daemon's log. Run by the daemon at start under launchd (`ensure_watchdog_at_start`)
/// and by `ckanban fix`. Blocking (launchctl, plutil): never on a request path.
pub fn ensure_watchdog() -> Result<Ensured, String> {
    if !plist_path().exists() {
        return Ok(Ensured::NotInstalled);
    }
    let parsed = daemon_plist_json();
    let j = parsed.as_ref();
    let program = j
        .and_then(|j| j.get("ProgramArguments"))
        .and_then(|a| a.get(0))
        .and_then(Value::as_str)
        .filter(|p| Path::new(p).file_name().is_some_and(|f| f == "ckanban-rs"))
        .map(str::to_string);
    let exe = match program {
        Some(p) => p,
        None => ckanban_core::this_program().map_err(|e| e.to_string())?.to_string_lossy().into_owned(),
    };
    let path = daemon_var(j, "PATH").unwrap_or_default();
    let h = daemon_var(j, "HOME").unwrap_or_else(home);
    let (root, _) = daemon_root_and_port(j);
    let log = root.join("daemon.log").to_string_lossy().into_owned();
    let wl = watchdog_label();
    let plist = plist_path_of(&wl);
    let xml = watchdog_plist_xml(&wl, &exe, &path, &log, &h);
    let same = std::fs::read_to_string(&plist).is_ok_and(|t| t == xml);
    if !same {
        if let Some(d) = plist.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(&plist, &xml).map_err(|e| e.to_string())?;
    } else if launchctl(&["print", &target_of(&wl)]) == 0 {
        return Ok(Ensured::Ready);
    }
    // The watchdog never runs at load, so loading it doesn't touch the daemon.
    let code = reload(&wl, &plist);
    if code != 0 {
        return Err(format!("launchctl bootstrap exited with {code}"));
    }
    Ok(if same { Ensured::Loaded } else { Ensured::Written })
}

/// Whether launchd runs this process as the daemon's job: the job is loaded and its pid is this process or its parent,
/// so a test daemon or one started by hand never touches the real jobs.
fn run_by_launchd() -> bool {
    let Print::Loaded(print) = print_job(&label()) else { return false };
    let pid = print.lines().find_map(|l| l.trim().strip_prefix("pid = ")).and_then(|p| p.trim().parse::<u32>().ok());
    // SAFETY: getppid(2) can't fail.
    let parent = unsafe { libc::getppid() } as u32;
    pid.is_some_and(|p| p == std::process::id() || p == parent)
}

/// The daemon, at start: when launchd runs it (`run_by_launchd`), `ensure_watchdog`, logged to stderr (the daemon's
/// log) when it changed something or failed.
pub fn ensure_watchdog_at_start() {
    if !run_by_launchd() {
        return;
    }
    match ensure_watchdog() {
        Ok(Ensured::Written | Ensured::Loaded) => eprintln!("ckanban-rs: set up the watchdog that restarts the board when macOS can't ({})", watchdog_label()),
        Ok(_) => {}
        Err(e) => eprintln!("ckanban-rs: couldn't set up the watchdog that restarts the board when macOS can't ({e})"),
    }
}

/// The daemon, ending for a restart the board asked for: when launchd runs it (`run_by_launchd`), leaves a helper that
/// waits up to 60 s for this process to be gone, then `launchctl kickstart` (no `-k`: a job launchd already started
/// again is left alone). launchd may hold back the KeepAlive start that should follow (`pended nondemand spawn`), which
/// left the board down; a kickstart is a demand start, which it doesn't hold back. The helper has its own process group,
/// since launchd stops the job's group with it.
pub fn start_again_after_exit() {
    use std::os::unix::process::CommandExt;
    if !run_by_launchd() {
        return;
    }
    let script = "i=0; while kill -0 \"$1\" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done; exec launchctl kickstart \"$2\"";
    let spawned = Command::new("/bin/sh")
        .args(["-c", script, "sh", &std::process::id().to_string(), &target()])
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    match spawned {
        Ok(_) => eprintln!("ckanban-rs: launchd starts it again once it has stopped (launchctl kickstart)"),
        Err(e) => eprintln!("ckanban-rs: couldn't ask launchd to start it again ({e}); launchd's KeepAlive still should"),
    }
}

/// Asks the daemon to restart once no run is active (new work keeps starting meanwhile): how many runs are active
/// now, or None when it can't be asked.
pub(super) fn graceful_restart() -> Option<u32> {
    let port = board_port();
    let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
    headers.extend(super::http::identity());
    let res = super::http::send(port, &format!("localhost:{port}"), "POST", "/api/restart", &headers, Some("{}".into()), Some(Duration::from_secs(5)))?;
    if !(200..300).contains(&res.status) {
        return None;
    }
    let v: Value = serde_json::from_slice(&res.body).ok()?;
    // Number(running) || 0
    let n = match v.get("running") {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => super::args::js_number(s),
        Some(Value::Bool(true)) => 1.0,
        _ => 0.0,
    };
    Some(if n.is_finite() && n > 0.0 { n as u32 } else { 0 })
}

/// After `ckanban update` swapped the binary: whether the daemon is installed, and how many runs are active while its
/// quiet restart waits (None: it couldn't be asked, so launchd restarted it at once).
pub fn restart_after_update() -> (bool, Option<u32>) {
    if !loaded(&label()) {
        return (false, None);
    }
    let waiting = graceful_restart();
    if waiting.is_none() {
        super::watchdog::mark_restart(&crate::settings::data_root());
        quiet("launchctl", &["kickstart", "-k", &target()]);
    }
    (true, waiting)
}

pub fn restart(now: bool) -> u8 {
    if !loaded(&label()) {
        eprintln!("daemon not installed; run: ckanban install");
        return 1;
    }
    let waiting = if now { None } else { graceful_restart() };
    match waiting {
        None => {
            // The watchdog leaves a board that is restarting alone (the daemon marks it too as it stops).
            super::watchdog::mark_restart(&crate::settings::data_root());
            let code = sh("launchctl", &["kickstart", "-k", &target()]);
            if code != 0 {
                return exit_code(code);
            }
            out(&format!("Restarted. Board: {}", board_url()));
        }
        Some(0) => out(&format!("Restarting. Board: {}", board_url())),
        Some(n) => out(&restart_waiting(n)),
    }
    0
}

/// What `ckanban restart` says while the restart waits for `n` active runs.
pub fn restart_waiting(n: u32) -> String {
    let (runs, are) = if n == 1 { ("run", "is") } else { ("runs", "are") };
    // A board run asked: its own end is what the restart waits for, so it can't wait here.
    let run = if std::env::var_os("CKANBAN_TICKET").is_some_and(|t| !t.is_empty()) {
        " Work left for after the restart: call the ckanban follow_up tool with waitsFor {\"restart\": true} and end your run; the board wakes you once it is back."
    } else {
        ""
    };
    format!(
        "Restart waiting: {n} {runs} {are} active. New work keeps starting; the board restarts as soon as nothing is running (after {RESTART_QUIET_MAX_H} hours it holds new work and restarts within {RESTART_MAX_WAIT_MIN} minutes). Use `ckanban restart --now` to restart at once.{run}"
    )
}

/// What `open` and `fix` say when the background service was never set up, or was uninstalled.
pub(super) const NOT_SET_UP: &str = "The board isn't set up to run in the background. Run: ckanban install";

/// `ckanban open`. Without the service it opens only a board that answers (started by hand).
pub fn open() -> u8 {
    if !plist_path().exists() && !loaded(&label()) && on_port(board_port()) != OnPort::Board {
        out(NOT_SET_UP);
        return 1;
    }
    sh("open", &[&board_url()]);
    0
}

/// Phone access is on (`RemoteAccess.active()`): remote.json enabled with a host and a login.
fn remote_active() -> bool {
    let file = crate::settings::data_root().join("remote.json");
    let Ok(v) = std::fs::read_to_string(file).map(|t| serde_json::from_str::<Value>(&t).unwrap_or(Value::Null)) else { return false };
    let s = |k: &str| v.get(k).and_then(Value::as_str).is_some_and(|x| !x.is_empty());
    v.get("enabled") == Some(&Value::Bool(true)) && s("host") && s("allowedLogin")
}

/// Turning phone access off: `ckanban remote off` (this binary, remote.rs) in a child, so the step limit can stop
/// a Tailscale that hangs. The reason when it didn't work.
fn remote_off() -> Option<String> {
    let exe = match ckanban_core::this_program() {
        Ok(e) => e,
        Err(e) => return Some(e.to_string()),
    };
    let mut cmd = Command::new(exe);
    cmd.args(["remote", "off"]);
    let child = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return Some(e.to_string()),
    };
    let mut se = child.stderr.take().expect("piped");
    let reader = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = std::io::Read::read_to_end(&mut se, &mut b);
        String::from_utf8_lossy(&b).into_owned()
    });
    let deadline = std::time::Instant::now() + STEP_LIMIT;
    let status = loop {
        if let Ok(Some(s)) = child.try_wait() {
            break s;
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Some(format!("no answer after {} seconds", STEP_LIMIT.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let err = reader.join().unwrap_or_default();
    let first = |s: &str| s.lines().next().unwrap_or("").to_string();
    if !status.success() {
        return Some(first(err.trim()));
    }
    err.lines().find_map(|l| l.strip_prefix("Warning: ")).map(first)
}

/// `ckanban uninstall`: phone access off, the MCP removed from Claude Code and Codex, the launchd job and its plist
/// gone. Each failing step is one line on stderr; the exit is always 0. Board data stays.
pub fn uninstall() -> u8 {
    uninstall_extras();
    // The watchdog first, so it can't reload the daemon while it goes.
    let wl = watchdog_label();
    quiet("launchctl", &["bootout", &target_of(&wl)]);
    let _ = std::fs::remove_file(plist_path_of(&wl));
    sh("launchctl", &["bootout", &target()]);
    let _ = std::fs::remove_file(plist_path());
    super::watchdog::remove_files(&crate::settings::data_root());
    remove_menu_app();
    out("Uninstalled ckanban daemon");
    say_what_stays();
    0
}

/// `uninstall`'s last line: the boards and the program aren't removed.
pub(super) fn say_what_stays() {
    let boards = crate::settings::data_root();
    match ckanban_core::this_program() {
        Ok(exe) => out(&format!("Your boards stay in {} and the program in {}.", boards.display(), exe.display())),
        Err(_) => out(&format!("Your boards stay in {}.", boards.display())),
    }
}

/// `uninstall`'s steps before the background job goes, the same on every system: phone access off, the MCP removed
/// from Claude Code and Codex. Each failing step is one line on stderr.
pub(super) fn uninstall_extras() {
    if remote_active() {
        if let Some(why) = remote_off() {
            eprintln!("Couldn't turn off phone access ({why}); run \"ckanban remote off\" later.");
        }
    }
    let reg = Registry::new();
    for s in reg.status() {
        // Not registered, or Claude Code isn't installed (nothing to remove it with): fine.
        if !s.installed || (s.agent == Agent::Claude && !s.available) {
            continue;
        }
        if let Err(e) = reg.uninstall(s.agent, STEP_LIMIT) {
            let why = e.split('\n').next().unwrap_or("");
            eprintln!("Couldn't remove ckanban from {} ({why}); run \"ckanban mcp uninstall --{}\" later.", s.agent.label(), s.agent.id());
        }
    }
}

/// Where the installer puts the menu bar app (macos/menubar): `~/Applications/ckanban status.app`.
pub fn menu_app_path() -> PathBuf {
    PathBuf::from(home()).join("Applications").join("ckanban status.app")
}

/// Match install.sh, including bundles installed before these checks were added.
fn is_menu_app(app: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    let contents = app.join("Contents");
    let macos = contents.join("MacOS");
    let info = contents.join("Info.plist");
    let exe = macos.join("ckanban-status");
    for dir in [app.parent().unwrap(), app, &contents, &macos] {
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return false;
        }
    }
    if !info.symlink_metadata().is_ok_and(|m| m.is_file())
        || !exe.symlink_metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    {
        return false;
    }
    let Some(path) = info.to_str() else { return false };
    let matches = |key: &str, expected: &[u8]| {
        let (status, value) = run_limited("/usr/libexec/PlistBuddy", &["-c", key, path], child_limit(), true);
        status == 0 && value == expected
    };
    matches("Print :CFBundleIdentifier", b"io.ckanban.status\n")
        && matches("Print :CFBundleExecutable", b"ckanban-status\n")
}

/// Takes the menu bar app away, if the installer put it there: its login item off, the app quit, then removed.
fn remove_menu_app() {
    let app = menu_app_path();
    if !is_menu_app(&app) {
        return;
    }
    let exe = app.join("Contents").join("MacOS").join("ckanban-status");
    run_limited(&exe.to_string_lossy(), &["--login", "off"], child_limit(), false);
    quiet("pkill", &["-x", "ckanban-status"]);
    // The login command ran code outside this process. Check the path again before deleting it.
    if !is_menu_app(&app) {
        return;
    }
    match std::fs::remove_dir_all(&app) {
        Ok(()) => out("Removed the ckanban status menu bar app"),
        Err(e) => eprintln!("Couldn't remove {} ({e}); drag it to the Bin to remove it.", app.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn menu_removal_only_touches_our_bundle() {
        use std::fs;
        use std::os::unix::fs::{symlink, PermissionsExt};

        // Isolate HOME and pkill from both the real installation and other tests.
        if std::env::var_os("CKANBAN_TEST_MENU_CHILD").is_some() {
            assert_eq!(std::env::var_os("HOME"), std::env::var_os("CKANBAN_TEST_MENU_CHILD"));
            remove_menu_app();
            return;
        }
        let tmp = std::env::temp_dir().join(format!("ck-menu-{}", std::process::id()));
        let root = tmp.as_path();
        fs::create_dir(root).unwrap();
        let script = |path: &Path, body: &str| {
            fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        script(&root.join("pkill"), "echo quit >> \"$HOME/actions\"");
        let remove = || {
            assert!(Command::new(std::env::current_exe().unwrap())
                .arg("menu_removal_only_touches_our_bundle")
                .env("HOME", root).env("CKANBAN_TEST_MENU_CHILD", root).env("PATH", root)
                .status().unwrap().success());
        };
        let app = root.join("Applications/ckanban status.app");
        let contents = app.join("Contents");
        fs::create_dir_all(contents.join("MacOS")).unwrap();
        fs::write(app.join("keep"), "mine").unwrap();
        remove();
        assert!(app.join("keep").exists());
        let info = contents.join("Info.plist");
        let plist = include_str!("../../../macos/menubar/Info.plist");
        fs::write(&info, plist.replace("io.ckanban.status", "other.app")).unwrap();
        script(&contents.join("MacOS/ckanban-status"), "echo \"$@\" >> \"$HOME/actions\"");
        remove();
        assert!(app.join("keep").exists());
        fs::write(info, plist).unwrap();
        let other = root.join("other");
        fs::rename(&app, &other).unwrap();
        symlink(&other, &app).unwrap();
        remove();
        assert!(app.is_symlink());
        assert!(!root.join("actions").exists());
        fs::remove_file(&app).unwrap();
        fs::rename(other, &app).unwrap();
        remove();
        assert!(!app.exists());
        assert_eq!(fs::read_to_string(root.join("actions")).unwrap(), "--login off\nquit\n");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn plist_escapes_values() {
        let x = plist_xml(LABEL, &["/a&b/ck".into()], "/x<y>", "/l.log", "/h");
        assert!(x.contains("    <string>/a&amp;b/ck</string>\n    <string>start</string>"));
        assert!(x.contains("<string>/x&lt;y&gt;</string>"));
        assert!(x.ends_with("</plist>\n"));
        assert!(x.contains("<string>io.ckanban.daemon</string>"));
    }

    /// Without a ProcessType macOS throttles the daemon's CPU and disk, and every run, build and test it starts.
    #[test]
    fn plist_asks_for_normal_priority() {
        let x = plist_xml(LABEL, &["/ck".into()], "/p", "/l.log", "/h");
        assert!(x.contains("  <key>ProcessType</key>\n  <string>Interactive</string>\n"));
    }

    #[test]
    fn watchdog_plist_runs_every_minute_once() {
        let x = watchdog_plist_xml("io.ckanban.watchdog", "/a&b/ck", "/p", "/l.log", "/h");
        assert!(x.contains("<string>io.ckanban.watchdog</string>"));
        assert!(x.contains("    <string>/a&amp;b/ck</string>\n    <string>watchdog</string>"));
        assert!(x.contains("<key>StartInterval</key>\n  <integer>60</integer>"));
        assert!(x.contains("<key>RunAtLoad</key>\n  <false/>"));
        assert!(!x.contains("KeepAlive"));
    }
}

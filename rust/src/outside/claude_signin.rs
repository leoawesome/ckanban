//! Claude Code's own sign-in, from the board (`/api/claude-signin*`): the strip at the top of the board and its
//! three-step sheet.
//! - The status: `claude auth status` (JSON `loggedIn`, `authMethod`, `loginExpiresAt`, about 1 s, no network) runs in
//!   the background, at start, every 10 minutes, right after a sign-in and soon after a run shows a sign-in error; the
//!   answer is cached and requests only read the cache. The expiry warnings are only for a Claude account sign-in
//!   (`authMethod` "claude.ai"): with an API key, a token or a cloud provider runs work without one, so no strip. No
//!   `claude` at all is its own red strip ("missing").
//! - Only a clear signed-out answer blocks Claude. While
//!   Claude is signed out the check runs every minute, so a sign-in in a terminal is seen soon.
//! - The sign-in: `claude auth login --claudeai` on plain pipes. It prints `visit: <link>` and `Paste code here if
//!   prompted >`, reads one `CODE#STATE` line, then prints `Login successful.` (exit 0) or `Couldn't log in: ...`
//!   (exit 1). One at a time: a new start, Cancel or 10 minutes kill the old one, with its whole process group. The
//!   Mac's browser is kept shut (`BROWSER` is a no-op). Start, paste and cancel are for the user only.
//! - A sign-in left behind by a daemon that was killed hard: its pid and start time are in `claude-signin-child.json`
//!   while it runs; the next daemon stops it, only if that pid is still a `claude auth login` group leader that
//!   started at the recorded time (a reused pid is left alone).
//! - The pasted code is written to the child's stdin and nowhere else: never logged, stored or sent back; the child's
//!   output is only matched, never shown.
//! - The user's other Claude accounts (`ckanban_core::claude_accounts`, `/api/claude-signin/accounts*`): the list, the
//!   choice, "Switch by itself" and Remove. `start` with `account` signs in one of them instead of Claude Code's own
//!   sign-in: the same steps in that account's folder, and it counts only once Claude Code confirms it there. While
//!   another account does the work of a signed-out main one, there is no "signed out" strip.
//! - One phone notification when the sign-in will run out within 3 days (once per expiry date), and one when Claude is
//!   signed out (again only after a sign-in); what was sent is in `claude-signin.json`. None while no board works on Claude
//!   and another AI is ready.
//!
//! Claude-only: Claude Code's own account (`claude auth ...`); another provider brings its own sign-in (`Provider::setup`).

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Duration;

use ckanban_core::claude_accounts::{self, MAIN, Pool, Signing, Who};
use ckanban_core::time::{iso, now_ms, parse_date};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, watch};

use super::{Answer, Call, Emit};

/// Sends one notification to the user's phone and other channels: (title, body).
pub type Tell = Arc<dyn Fn(String, String) + Send + Sync>;

/// Whether anything on the board needs Claude (the rule of the page's strip): Some(false) when no board works on it and
/// another AI is ready; None while the board doesn't know its AIs yet. Blocking.
pub type Needed = Arc<dyn Fn() -> Option<bool> + Send + Sync>;

/// `Needed` from what the board knows: `list` is `GET /api/providers`, `used` whether a board works on Claude.
pub fn needed(list: Option<&[Value]>, used: impl FnOnce() -> bool) -> Option<bool> {
    let other = list?.iter().any(|p| p["id"] != "claude" && p["installed"] == true && p["signedIn"] != false);
    Some(!other || used())
}

const DAY_MS: f64 = 86_400_000.0;
/// How soon the status is checked again while a notification waits for the board to know its AIs.
const UNKNOWN_EVERY: Duration = Duration::from_secs(5);
/// How often the status is checked while Claude is signed out.
const SIGNED_OUT_EVERY: Duration = Duration::from_secs(60);
const TERMINAL: &str = if ckanban_core::host::MAC { "Open Terminal on the Mac and run: claude auth login" } else { "Open a terminal on the computer and run: claude auth login" };

fn missing() -> String {
    format!("The board couldn't find Claude Code on this {}. {TERMINAL}", ckanban_core::host::MACHINE)
}
fn unexpected() -> String {
    format!("Claude's sign-in didn't start the way the board expected. {TERMINAL}")
}
const REJECTED: &str = "Claude didn't accept that code. It may be incomplete, used already or from an older sign-in. Tap Start again for a new link.";
const TIMED_OUT: &str = "This sign-in was open for 10 minutes, so it stopped. Tap Start again for a new link.";
const REPLACED: &str = "This sign-in was replaced by a newer one (another tab or device started one). Tap Start again for a new link.";
const ENDED: &str = "This sign-in has ended. Tap Start again for a new link.";
const NOT_WHOLE: &str = "That isn't the whole code. Copy all of it, including the # in the middle.";

/// The sign-in link, only once something follows it (a link split across two reads isn't taken half).
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(https://[^\s]*/oauth/authorize\?[^\s]+)\s").expect("link"));
static ANSI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07").expect("ansi"));
/// Claude Code's own sign-in errors as a run's last message shows them (`signInError` in the web page).
static SIGN_IN_ERROR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)not logged in|please run /login|invalid api key|oauth token (has )?expired|authentication_error").expect("sign-in"));

pub struct Options {
    pub bin: String,
    /// How long a sign-in may stay open.
    pub timeout: Duration,
    /// How long `start` waits for the link before it answers.
    pub link_wait: Duration,
    /// How long `paste` waits for Claude's verdict before it answers (the sheet then follows the events).
    pub paste_wait: Duration,
    pub status_timeout: Duration,
    /// How often the status is checked.
    pub every: Duration,
    /// The yellow strip and its notification start this many days before the sign-in runs out.
    pub warn_days: f64,
}

impl Options {
    pub fn new() -> Self {
        Options {
            bin: std::env::var("CKANBAN_CLAUDE_BIN").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "claude".into()),
            timeout: Duration::from_secs(600),
            link_wait: Duration::from_secs(20),
            paste_wait: Duration::from_secs(45),
            status_timeout: Duration::from_secs(20),
            every: Duration::from_secs(600),
            warn_days: 3.0,
        }
    }
}

impl Default for Options {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone, Default, Debug)]
struct Status {
    checked_at: Option<f64>,
    logged_in: Option<bool>,
    expires_at: Option<String>,
    /// `authMethod` from `claude auth status`: "claude.ai" (a Claude account, which runs out), "api_key",
    /// "api_key_helper", "oauth_token", "third_party" or "none". None from a Claude Code too old to say.
    auth_method: Option<String>,
    /// The board couldn't find `claude` at all.
    missing: bool,
}

/// What one `claude auth status` said.
enum Read {
    Answer { logged_in: bool, expires_at: Option<String>, auth_method: Option<String>, who: Who },
    /// `claude` isn't there (not installed, or not on the daemon's PATH).
    Missing,
}

/// The file that holds the running sign-in's pid while it runs.
const CHILD_FILE: &str = "claude-signin-child.json";

/// Markers a board run passes down (as `PARENT_MARKERS` in `artifact.rs`): the status check drops only these, so it
/// sees the same API key, token or cloud provider settings as the runs.
const PARENT_MARKERS: [&str; 9] = [
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_PID",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
];

/// The added account a sign-in is for (None in `Login`: Claude Code's own sign-in).
#[derive(Clone)]
pub struct Target {
    id: String,
    dir: PathBuf,
    /// Not on the list yet: its folder goes again when the sign-in doesn't work out.
    new: bool,
}

struct Login {
    id: u64,
    account: Option<Target>,
    /// "starting" (no link yet), "waiting" (for the code), "checking" (code sent), "done", "failed".
    state: &'static str,
    url: Option<String>,
    error: Option<String>,
    started_at: f64,
    stdin: Option<ChildStdin>,
    stop: Option<oneshot::Sender<()>>,
}

impl Login {
    fn json(&self, with_url: bool) -> Value {
        let mut v = json!({
            "id": self.id,
            "state": self.state,
            "url": if with_url { self.url.clone().map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
            "error": self.error,
            "startedAt": iso(self.started_at),
        });
        if let Some(a) = &self.account {
            v["account"] = a.id.clone().into();
        }
        v
    }
}

pub struct ClaudeSignIn {
    o: Options,
    /// The user's Claude accounts (None in tests without them).
    pool: Option<Arc<Pool>>,
    /// The data folder (`claude-signin.json`).
    root: PathBuf,
    emit: Emit,
    tell: OnceLock<Tell>,
    /// None (tests): Claude is always needed.
    needed: OnceLock<Needed>,
    /// A notification waits until the board knows its AIs.
    waits: AtomicBool,
    status: Mutex<Status>,
    readiness: Mutex<Readiness>,
    login: Mutex<Option<Login>>,
    next: AtomicU64,
    /// Bumped on every change of the sign-in, so `start` and `paste` can wait for the next one.
    changed: watch::Sender<u64>,
    checking: AtomicBool,
    /// A check was asked for while one ran: run again once it ends (a sign-in's check isn't lost to an older read).
    again: AtomicBool,
    /// When the last check was asked for after a run's sign-in error (at most one a minute).
    asked_at: Mutex<f64>,
}

/// Whether the child goes without the daemon's variable `k`.
fn dropped(k: &str, login: bool) -> bool {
    PARENT_MARKERS.contains(&k) || (login && k.starts_with("CLAUDE_CODE_"))
}

/// The child's environment: the daemon's own (as `claude -p` runs get it, so the sign-in lands where the runs read
/// it) without the markers of a Claude session, which can make Claude take a fake code; the Mac's browser kept shut.
/// The status check keeps every other `CLAUDE_CODE_*` setting (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`...)
/// so it answers for the runs; the sign-in drops them all. `folder`: another account's own config folder.
fn command(bin: &str, args: &[&str], folder: Option<&std::path::Path>) -> Command {
    let mut cmd = Command::new(bin);
    cmd.args(args);
    let login = args.get(1) == Some(&"login");
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy();
        if dropped(&k, login) {
            cmd.env_remove(k.as_ref());
        }
    }
    // Claude Code opens its link with $BROWSER (checked on 2.1.328): a no-op keeps the Mac's browser shut.
    cmd.env("BROWSER", "/usr/bin/true");
    if let Some(d) = folder {
        cmd.env("CLAUDE_CONFIG_DIR", d);
    }
    cmd.current_dir(ckanban_core::home::home_dir());
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd
}

/// The sign-in child, leader of its own process group. `kill` stops the whole group while the child is still ours (not
/// yet waited for, so its pid can't have been reused); dropped unwaited (the daemon stopping), it does the same.
struct Group {
    child: tokio::process::Child,
    pid: Option<u32>,
}

impl Group {
    fn new(child: tokio::process::Child) -> Self {
        let pid = child.id();
        Group { child, pid }
    }

    /// Not reaped yet (running, or exited but not waited for): the pid, and so the group id, can't have been reused.
    /// `WNOWAIT` only looks; it reaps nothing.
    fn unreaped(pid: u32) -> bool {
        // SAFETY: waitid fills `info`, a plain C struct; WNOWAIT leaves the child as it is.
        unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) == 0
        }
    }

    /// Exited (a zombie, still holding its pid) or gone; never reaps.
    fn exited(pid: u32) -> bool {
        // SAFETY: as in `unreaped`.
        unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            let r = libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT);
            #[cfg(target_os = "linux")]
            let child = info.si_pid();
            #[cfg(not(target_os = "linux"))]
            let child = info.si_pid;
            r != 0 || child != 0
        }
    }

    /// Waits for the child to exit without reaping it, so its group can still be stopped safely.
    async fn exit(&self) {
        let Some(pid) = self.pid else { return std::future::pending().await };
        while !Self::exited(pid) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// After the exit: stops what it left in its group, then reaps it for its exit code.
    async fn finish(&mut self) -> i32 {
        self.kill_now();
        let code = self.child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1);
        self.pid = None;
        code
    }

    fn kill_now(&mut self) {
        // The child may already have exited (its stdin closed) and left helpers in its group: they go too.
        if let Some(pid) = self.pid.filter(|p| Self::unreaped(*p)) {
            // SAFETY: a plain signal to the child's own process group.
            unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        }
        let _ = self.child.start_kill();
    }

    async fn kill(&mut self) {
        self.kill_now();
        let _ = self.child.wait().await;
        self.pid = None;
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        if self.pid.is_some() {
            self.kill_now();
        }
    }
}

/// `[[dd-]hh:]mm:ss` from `ps -o etime=`, in seconds.
fn etime_secs(t: &str) -> Option<f64> {
    let (days, rest) = match t.split_once('-') {
        Some((d, r)) => (d.parse::<f64>().ok()?, r),
        None => (0.0, t),
    };
    let mut secs = 0.0;
    for part in rest.split(':') {
        secs = secs * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(days * 86_400.0 + secs)
}

/// At daemon start: stops a sign-in an earlier daemon left running (killed hard, it couldn't). Only when the recorded
/// pid is still a `claude auth login --claudeai` that leads its own group and started within 10 s of the recorded
/// time; a pid reused by anything else is left alone. The record is removed either way. Blocking (`ps`).
fn stop_left_behind(file: &std::path::Path) -> bool {
    let Some(rec) = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return false };
    let _ = std::fs::remove_file(file);
    let (Some(pid), Some(started)) = (rec["pid"].as_u64(), rec["startedAt"].as_f64()) else { return false };
    // Written by this daemon (a sign-in started already): it is live, not left behind.
    if pid <= 1 || pid > i32::MAX as u64 || rec["daemon"].as_u64() == Some(std::process::id() as u64) {
        return false;
    }
    let Ok(out) = std::process::Command::new("/bin/ps").args(["-o", "pgid=,etime=,command=", "-p", &pid.to_string()]).output() else { return false };
    let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let mut it = line.split_whitespace();
    let (Some(pgid), Some(etime)) = (it.next(), it.next()) else { return false };
    let command = it.collect::<Vec<_>>().join(" ");
    let leader = pgid.parse::<u64>().ok() == Some(pid);
    let same_start = etime_secs(etime).is_some_and(|e| ((now_ms() - e * 1000.0) - started).abs() <= 10_000.0);
    if !(leader && same_start && command.ends_with(" auth login --claudeai")) {
        return false;
    }
    // SAFETY: a plain signal to that sign-in's own process group.
    unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) == 0 }
}

/// Removes the sign-in record only while it still holds `pid`: a replaced sign-in's cleanup runs while the new one
/// writes its own, and must not take that away. Blocking.
fn remove_record(file: &std::path::Path, pid: u32) {
    let rec = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    if rec.is_some_and(|r| r["pid"].as_u64() == Some(pid as u64)) {
        let _ = std::fs::remove_file(file);
    }
}

/// The days left, rounded up (0 once it has run out).
fn days_left(expires_at: Option<&str>, now: f64) -> Option<f64> {
    let at = parse_date(expires_at?)?;
    Some(((at - now) / DAY_MS).ceil().max(0.0))
}

impl ClaudeSignIn {
    pub fn new(o: Options, root: PathBuf, emit: Emit, pool: Option<Arc<Pool>>) -> Arc<Self> {
        let (changed, _) = watch::channel(0);
        Arc::new(ClaudeSignIn {
            o,
            pool,
            root,
            emit,
            tell: OnceLock::new(),
            needed: OnceLock::new(),
            waits: AtomicBool::new(false),
            status: Mutex::new(Status::default()),
            readiness: Mutex::new(Readiness::default()),
            login: Mutex::new(None),
            // From the clock, so a sheet left open across a daemon restart can't match a new sign-in's number.
            next: AtomicU64::new(now_ms() as u64),
            changed,
            checking: AtomicBool::new(false),
            again: AtomicBool::new(false),
            asked_at: Mutex::new(f64::NEG_INFINITY),
        })
    }

    /// How the board sends the two notifications (set once by the board).
    pub fn set_tell(&self, tell: Tell) {
        let _ = self.tell.set(tell);
    }

    /// Whether anything needs Claude: without that nobody is told (set once by the board).
    pub fn set_needed(&self, needed: Needed) {
        let _ = self.needed.set(needed);
    }

    /// The status check: soon after start, then every `every`.
    pub fn start(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let file = me.root.join(CHILD_FILE);
            let _ = tokio::task::spawn_blocking(move || stop_left_behind(&file)).await;
            tokio::time::sleep(Duration::from_secs(3)).await;
            loop {
                me.check().await;
                if let Some(p) = &me.pool {
                    p.refresh(false).await;
                }
                me.rest(SIGNED_OUT_EVERY).await;
            }
        });
    }

    /// Waits until the next check: `signed_out` at most while Claude is signed out, also when a check asked for in
    /// between (`check_soon`) found that.
    async fn rest(&self, signed_out: Duration) {
        let every = if self.waits.load(Ordering::SeqCst) { UNKNOWN_EVERY.min(self.o.every) } else { self.o.every };
        let end = tokio::time::Instant::now() + every;
        while let left = end.saturating_duration_since(tokio::time::Instant::now()) && !left.is_zero() {
            tokio::time::sleep(left.min(signed_out)).await;
            if self.readiness.lock().signed_in == Some(false) {
                return;
            }
        }
    }

    /// A board event: a run whose last message is Claude Code's sign-in error, or a chat whose reply ended with it, asks
    /// for a check (at most once a minute). Only looks at the one event; never at other tickets.
    pub fn on_event(self: &Arc<Self>, ty: &str, body: &Value) {
        let text = match ty {
            "session.updated" => &body["session"]["lastMessage"]["text"],
            "chat.updated" if body["chat"]["running"] != true => &body["chat"]["error"],
            _ => return,
        };
        if body["session"]["lastMessage"]["role"].as_str() == Some("user") || !text.as_str().is_some_and(|t| SIGN_IN_ERROR.is_match(t)) {
            return;
        }
        self.check_soon();
    }

    /// A run ended on a sign-in error: checks in the background, at most once a minute.
    fn check_soon(self: &Arc<Self>) {
        let now = now_ms();
        {
            let mut at = self.asked_at.lock();
            if now - *at < 60_000.0 {
                return;
            }
            *at = now;
        }
        let me = self.clone();
        tokio::spawn(async move { me.check().await });
    }

    /// What the strip shows: `warning` is "missing" (no `claude`), "signed-out", "expiring" or null. The expiry counts
    /// only for a Claude account sign-in; other ways in (API key, token, cloud provider) have no strip while signed in.
    fn status_json(&self) -> Value {
        let s = self.status.lock().clone();
        let now = now_ms();
        let account = s.auth_method.as_deref().is_none_or(|m| m == "claude.ai");
        let expires_at = s.expires_at.clone().filter(|_| account);
        let days = days_left(expires_at.as_deref(), now);
        let past = expires_at.as_deref().and_then(parse_date).is_some_and(|at| at <= now);
        let warning = match (s.logged_in, days) {
            _ if s.missing => Some("missing"),
            // Another account does the work: the Claude card shows which one is signed out.
            (Some(false), _) if self.covered() => None,
            (Some(true), _) if past && self.covered() => None,
            (Some(false), _) => Some("signed-out"),
            (Some(true), _) if past => Some("signed-out"),
            (Some(true), Some(d)) if d <= self.o.warn_days => Some("expiring"),
            _ => None,
        };
        json!({
            "checked": s.checked_at.is_some(),
            "checkedAt": s.checked_at.map(iso),
            "loggedIn": s.logged_in,
            "authMethod": s.auth_method,
            "expiresAt": expires_at,
            "daysLeft": days.map(|d| d as i64),
            "warning": warning,
            // For the help sheet's fallback when `ckanban` isn't on the Terminal's PATH (a source install has no
            // ~/.local/bin/ckanban): this daemon's own program, which takes every `ckanban` command.
            "ckanbanPath": (warning == Some("missing")).then(|| ckanban_core::this_program().ok()).flatten().map(|p| p.to_string_lossy().into_owned()),
        })
    }

    /// The main account can't work now and another one does.
    fn covered(&self) -> bool {
        self.pool.as_ref().is_some_and(|p| p.covers_main())
    }

    /// The answer of every route and the event: the status and the sign-in in progress (its link only for the user's
    /// own start and paste answers).
    fn state(&self, with_url: bool) -> Value {
        let login = self.login.lock().as_ref().map(|l| l.json(with_url)).unwrap_or(Value::Null);
        json!({ "status": self.status_json(), "login": login })
    }

    fn changed(&self) {
        self.changed.send_modify(|n| *n += 1);
        (self.emit)(json!({ "type": "claude-signin.updated", "state": self.state(false) }));
    }

    /// "Check again" (Settings): Claude’s sign-in asked now, and waited for.
    pub async fn check_now(self: &Arc<Self>) {
        let _ = tokio::time::timeout(Duration::from_secs(45), async {
            self.check().await;
            // One was running already: it looks once more for this call.
            while self.checking.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
    }

    /// Runs `claude auth status` once (one at a time) and keeps the answer.
    pub async fn check(self: &Arc<Self>) {
        if self.checking.swap(true, Ordering::SeqCst) {
            self.again.store(true, Ordering::SeqCst);
            return;
        }
        loop {
            self.again.store(false, Ordering::SeqCst);
            let read = self.read_status().await;
            if let (Some(p), Some(Read::Answer { logged_in, who, .. })) = (&self.pool, &read) {
                p.main_is(Some(*logged_in), who.clone());
            }
            {
                let mut state = self.readiness.lock();
                state.signed_in = match &read {
                    Some(Read::Answer { logged_in, expires_at, auth_method, .. }) => {
                        let answer = (*logged_in, expires_at.clone(), auth_method.clone());
                        if state.last.as_ref() != Some(&answer) {
                            state.last = Some(answer);
                            state.changes += 1;
                        }
                        Some(*logged_in)
                    }
                    _ => None,
                };
            }
            if let Some(read) = read {
                let checked_at = Some(now_ms());
                *self.status.lock() = match read {
                    Read::Answer { logged_in, expires_at, auth_method, .. } => Status { checked_at, logged_in: Some(logged_in), expires_at, auth_method, missing: false },
                    Read::Missing => Status { checked_at, missing: true, ..Status::default() },
                };
                self.changed();
                self.maybe_tell().await;
            }
            if !self.again.load(Ordering::SeqCst) {
                break;
            }
        }
        self.checking.store(false, Ordering::SeqCst);
        // Asked for in the moment between the last look and the flag going down.
        if self.again.swap(false, Ordering::SeqCst) {
            Box::pin(self.check()).await;
        }
    }

    /// None when the answer couldn't be read (a slow or odd `claude`): the last answer stays.
    async fn read_status(&self) -> Option<Read> {
        let mut cmd = command(&self.o.bin, &["auth", "status"], None);
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(Read::Missing),
            Err(_) => return None,
        };
        let out = tokio::time::timeout(self.o.status_timeout, child.wait_with_output()).await.ok()?.ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let start = text.find('{')?;
        let v: Value = serde_json::from_str(text[start..].trim_end()).ok()?;
        let logged_in = v.get("loggedIn")?.as_bool()?;
        let expires_at = v.get("loginExpiresAt").and_then(Value::as_str).filter(|s| parse_date(s).is_some()).map(str::to_string);
        let auth_method = v.get("authMethod").and_then(Value::as_str).map(str::to_string);
        Some(Read::Answer { logged_in, expires_at, auth_method, who: claude_accounts::who_of(&v) })
    }

    /// The notifications, each once: no Claude Code, the coming expiry (per expiry date) and being signed out (until
    /// signed in). None while nothing needs Claude (`Needed`), and then it isn't marked as told: it comes once
    /// something does.
    async fn maybe_tell(&self) {
        let st = self.status_json();
        let file = self.root.join("claude-signin.json");
        let f2 = file.clone();
        let mut told: Value = tokio::task::spawn_blocking(move || std::fs::read(&f2).ok().and_then(|b| serde_json::from_slice(&b).ok()))
            .await
            .ok()
            .flatten()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        let before = told.clone();
        let mut say: Option<(String, String)> = None;
        if st["warning"] != json!("missing") {
            told["missingTold"] = false.into();
        }
        match st["warning"].as_str() {
            Some("missing") => {
                if told["missingTold"] != json!(true) {
                    told["missingTold"] = true.into();
                    say = Some(("The board can't find Claude Code".into(), "Tasks can't run until it does. Open the board and tap How to fix.".into()));
                }
            }
            Some("signed-out") => {
                if told["signedOutTold"] != json!(true) {
                    told["signedOutTold"] = true.into();
                    say = Some(("Claude is signed out".into(), "Tasks can't run until you sign Claude back in. Open the board and tap Sign in.".into()));
                }
            }
            Some("expiring") => {
                told["signedOutTold"] = false.into();
                let at = st["expiresAt"].clone();
                if told["warnedFor"] != at {
                    told["warnedFor"] = at;
                    let d = st["daysLeft"].as_f64().unwrap_or(0.0);
                    let when = match d as i64 {
                        0 => "today".to_string(),
                        1 => "in 1 day".to_string(),
                        n => format!("in {n} days"),
                    };
                    say = Some((format!("Claude's sign-in runs out {when}"), "Open the board and tap Sign in to keep tasks running.".into()));
                }
            }
            _ => {
                if st["loggedIn"] == json!(true) {
                    told["signedOutTold"] = false.into();
                }
            }
        }
        self.waits.store(false, Ordering::SeqCst);
        if say.is_some()
            && let Some(f) = self.needed.get().cloned()
        {
            let needed = tokio::task::spawn_blocking(move || f()).await.unwrap_or(Some(true));
            if needed != Some(true) {
                self.waits.store(needed.is_none(), Ordering::SeqCst);
                say = None;
                let mark = match st["warning"].as_str() {
                    Some("missing") => "missingTold",
                    Some("signed-out") => "signedOutTold",
                    _ => "warnedFor",
                };
                match before.get(mark) {
                    Some(v) => told[mark] = v.clone(),
                    None => drop(told.as_object_mut().and_then(|m| m.remove(mark))),
                }
            }
        }
        if told != before {
            let text = serde_json::to_string(&told).unwrap_or_default();
            let _ = tokio::task::spawn_blocking(move || ckanban_core::atomic::atomic_write(&file, text)).await;
        }
        if let (Some((title, body)), Some(tell)) = (say, self.tell.get()) {
            tell(title, body);
        }
    }

    /// What one sheet sees of its own sign-in `id`: the sign-in when it is still the current one, else "replaced".
    fn state_of(&self, id: u64, with_url: bool) -> Value {
        let (mine, other) = {
            let g = self.login.lock();
            (g.as_ref().filter(|l| l.id == id).map(|l| l.json(with_url)), g.is_some())
        };
        let why = if other { REPLACED } else { ENDED };
        let login = mine.unwrap_or_else(|| json!({ "id": id, "state": "failed", "url": null, "error": why, "startedAt": null }));
        json!({ "status": self.status_json(), "login": login })
    }

    /// Stops the sign-in `id` (any, when None) if it is the current one (its task kills the child).
    fn stop_current(&self, id: Option<u64>) -> bool {
        let old = {
            let mut g = self.login.lock();
            if g.as_ref().is_some_and(|l| id.is_none_or(|id| l.id == id)) { g.take() } else { None }
        };
        match old {
            Some(mut l) => {
                if let Some(stop) = l.stop.take() {
                    let _ = stop.send(());
                }
                true
            }
            None => false,
        }
    }

    /// Changes the sign-in `id` if it is still the current one.
    fn update(&self, id: u64, f: impl FnOnce(&mut Login)) -> bool {
        let done = {
            let mut g = self.login.lock();
            match g.as_mut().filter(|l| l.id == id) {
                Some(l) => {
                    f(l);
                    true
                }
                None => false,
            }
        };
        if done {
            self.changed();
        }
        done
    }

    fn fail(&self, id: u64, error: String) {
        self.update(id, |l| {
            l.state = "failed";
            l.error = Some(error);
            l.stdin = None;
            l.stop = None;
        });
    }

    /// Waits until the sign-in `id` leaves `from` (or ends, or `max` passes).
    async fn wait_leaves(&self, id: u64, from: &str, max: Duration) {
        let mut rx = self.changed.subscribe();
        let _ = tokio::time::timeout(max, async {
            loop {
                let still = self.login.lock().as_ref().is_some_and(|l| l.id == id && l.state == from);
                if !still {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await;
    }

    /// Starts a new sign-in (the old one is stopped) and answers once its link is known.
    pub async fn begin(self: &Arc<Self>, account: Option<(Target, Signing)>) -> Value {
        let (account, hold) = account.unzip();
        self.stop_current(None);
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (stop_tx, stop_rx) = oneshot::channel();
        *self.login.lock() = Some(Login { id, account: account.clone(), state: "starting", url: None, error: None, started_at: now_ms(), stdin: None, stop: Some(stop_tx) });
        self.changed();
        let me = self.clone();
        tokio::spawn(async move { me.run(id, account, hold, stop_rx).await });
        self.wait_leaves(id, "starting", self.o.link_wait).await;
        // Still no link: say so (the child is stopped).
        let late = self.login.lock().as_ref().is_some_and(|l| l.id == id && l.state == "starting");
        if late {
            if let Some(stop) = self.login.lock().as_mut().filter(|l| l.id == id).and_then(|l| l.stop.take()) {
                let _ = stop.send(());
            }
            self.fail(id, unexpected());
        }
        self.state_of(id, true)
    }

    /// `_hold`: the account can't be removed until its Claude Code is gone.
    async fn run(self: Arc<Self>, id: u64, account: Option<Target>, _hold: Option<Signing>, stop: oneshot::Receiver<()>) {
        self.clone().sign_in(id, account.as_ref(), stop).await;
        // Whatever way it ended: a new account that isn't on the list now leaves no sign-in and no folder behind.
        if let (Some(p), Some(t)) = (&self.pool, account.filter(|t| t.new)) {
            p.forget_new(&t.id).await;
        }
    }

    async fn sign_in(self: Arc<Self>, id: u64, account: Option<&Target>, stop: oneshot::Receiver<()>) {
        let mut cmd = command(&self.o.bin, &["auth", "login", "--claudeai"], account.map(|t| t.dir.as_path()));
        // Its own process group, so a stop takes whatever it started with it.
        cmd.stdin(Stdio::piped()).process_group(0);
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                return self.fail(id, if e.kind() == std::io::ErrorKind::NotFound { missing() } else { unexpected() });
            }
        };
        let mut child = Group::new(child);
        let (file, pid) = (self.root.join(CHILD_FILE), child.pid);
        if let Some(pid) = pid {
            let (f, rec) = (file.clone(), json!({ "pid": pid, "startedAt": now_ms(), "daemon": std::process::id() }).to_string());
            let _ = tokio::task::spawn_blocking(move || ckanban_core::atomic::atomic_write(&f, rec)).await;
        }
        self.clone().watch(id, account, stop, &mut child).await;
        child.kill().await;
        if let Some(pid) = pid {
            let _ = tokio::task::spawn_blocking(move || remove_record(&file, pid)).await;
        }
    }

    /// The sign-in's life once started: its link, then Claude's verdict, or a stop or the timeout (the caller kills
    /// what is left).
    async fn watch(self: Arc<Self>, id: u64, account: Option<&Target>, mut stop: oneshot::Receiver<()>, group: &mut Group) {
        let stdin = group.child.stdin.take();
        if !self.update(id, |l| l.stdin = stdin) {
            return;
        }
        // Both streams into one text (only matched, never shown or logged), a note on each chunk.
        let text = Arc::new(Mutex::new(String::new()));
        let (tx, mut rx) = mpsc::unbounded_channel::<()>();
        let mut readers = Vec::new();
        let child = &mut group.child;
        for s in [child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), child.stderr.take().map(|s| Box::new(s) as _)].into_iter().flatten() {
            let (text, tx) = (text.clone(), tx.clone());
            readers.push(tokio::spawn(async move {
                let mut s = s;
                let mut buf = vec![0u8; 4096];
                loop {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut t = text.lock();
                            if t.len() < 64 * 1024 {
                                t.push_str(&String::from_utf8_lossy(&buf[..n]));
                            }
                            drop(t);
                            let _ = tx.send(());
                        }
                    }
                }
            }));
        }
        drop(tx);
        let deadline = tokio::time::sleep(self.o.timeout);
        tokio::pin!(deadline);
        let mut reading = true;
        // None: the 10 minutes ran out.
        let ended = loop {
            tokio::select! {
                _ = &mut stop => return,
                _ = &mut deadline => break false,
                _ = group.exit() => break true,
                got = rx.recv(), if reading => {
                    if got.is_none() {
                        reading = false;
                        continue;
                    }
                    let link = {
                        let t = text.lock();
                        LINK.captures(&ANSI.replace_all(&t, "")).map(|c| c[1].to_string())
                    };
                    if let Some(url) = link {
                        let mut set = false;
                        {
                            let mut g = self.login.lock();
                            if let Some(l) = g.as_mut().filter(|l| l.id == id && l.state == "starting") {
                                l.url = Some(url);
                                l.state = "waiting";
                                set = true;
                            }
                        }
                        if set {
                            self.changed();
                        }
                    }
                }
            }
        };
        if !ended {
            group.kill().await;
            return self.fail(id, TIMED_OUT.into());
        }
        let code = group.finish().await;
        // The last words can arrive just after the exit.
        for r in readers {
            let _ = tokio::time::timeout(Duration::from_secs(1), r).await;
        }
        let out = ANSI.replace_all(&text.lock(), "").into_owned();
        if code == 0 && out.contains("Login successful") {
            // Another account counts only once Claude Code confirms it in its own folder ("checking" until then).
            if let (Some(t), Some(p)) = (account, &self.pool) {
                let me = self.clone();
                if let Err(why) = p.signed_in(&t.id, t.new, move || me.login.lock().as_ref().is_some_and(|l| l.id == id)).await {
                    return self.fail(id, why);
                }
            }
            self.update(id, |l| {
                l.state = "done";
                l.error = None;
                l.stdin = None;
                l.stop = None;
            });
            if account.is_some() {
                return;
            }
            if let Some(p) = &self.pool {
                p.main_signed_in();
            }
            self.readiness.lock().changes += 1;
            self.check().await;
        } else if out.contains("Couldn't log in") {
            self.fail(id, REJECTED.into());
        } else {
            self.fail(id, unexpected());
        }
    }

    /// Types the pasted code into the waiting sign-in and waits for Claude's verdict. The code goes to the child's
    /// stdin only.
    pub async fn paste(&self, id: u64, raw: &str) -> Result<Value, Answer> {
        let code = raw.trim();
        if code.is_empty() {
            return Err(Answer::error(400, "Paste the code first."));
        }
        if !code.contains('#') || code.chars().any(char::is_whitespace) || code.len() > 4096 {
            return Err(Answer::error(400, NOT_WHOLE));
        }
        let taken = {
            let mut g = self.login.lock();
            g.as_mut().filter(|l| l.id == id && l.state == "waiting").and_then(|l| l.stdin.take())
        };
        let Some(mut stdin) = taken else {
            let replaced = self.login.lock().as_ref().is_some_and(|l| l.id != id);
            return Err(Answer::error(409, if replaced { REPLACED } else { ENDED }));
        };
        self.update(id, |l| l.state = "checking");
        let mut line = Vec::with_capacity(code.len() + 1);
        line.extend_from_slice(code.as_bytes());
        line.push(b'\n');
        let wrote = stdin.write_all(&line).await.is_ok() && stdin.flush().await.is_ok();
        line.iter_mut().for_each(|b| *b = 0);
        if !wrote {
            self.fail(id, unexpected());
            return Ok(self.state_of(id, false));
        }
        self.update(id, |l| l.stdin = Some(stdin));
        self.wait_leaves(id, "checking", self.o.paste_wait).await;
        Ok(self.state_of(id, false))
    }

    /// Cancel: stops the sign-in `id` and forgets it; a newer one (another device's) is left alone.
    pub fn cancel(&self, id: u64) {
        if self.stop_current(Some(id)) {
            self.changed();
        }
    }

    /// The account `start` was asked for: none or the main one is Claude Code's own sign-in, "new" makes a folder.
    async fn target(&self, account: Option<String>) -> Result<Option<(Target, Signing)>, Answer> {
        let Some(id) = account.filter(|a| a != MAIN) else { return Ok(None) };
        let Some(p) = self.pool.clone().filter(|p| id == "new" || p.known(&id)) else { return Err(Answer::error(404, "No such account.")) };
        tokio::task::spawn_blocking(move || {
            if id == "new" {
                let (id, dir) = p.new_folder()?;
                let hold = p.hold(&id, true).ok_or("No such account.")?;
                return Ok((Target { id, dir, new: true }, hold));
            }
            p.old_folder(&id).map(|(dir, hold)| (Target { id, dir, new: false }, hold))
        })
        .await
        .map_err(|e| Answer::error(500, e.to_string()))?
        .map(Some)
        .map_err(|e| Answer::error(409, e))
    }

    pub async fn answer(self: &Arc<Self>, c: &Call<'_>) -> Option<Answer> {
        if c.parts.first().map(String::as_str) != Some("claude-signin") {
            return None;
        }
        let sub = c.parts.get(1).map(String::as_str);
        Some(match (c.parts.len(), c.method, sub) {
            (1, "GET", _) => Answer::Json(200, self.state(false)),
            (2, "POST", Some("start")) => {
                if let Err(a) = (c.user)("Signing Claude in") {
                    return Some(a);
                }
                let account = super::body_json(c.body).ok().and_then(|b| b.get("account").and_then(Value::as_str).map(str::to_string));
                match self.target(account).await {
                    Ok(t) => Answer::Json(200, self.begin(t).await),
                    Err(a) => a,
                }
            }
            (2, "GET", Some("accounts")) => {
                let Some(p) = self.pool.clone() else { return Some(Answer::error(404, "not found")) };
                // The list opened: the sign-ins and usage are asked in the background, and an event brings the news.
                if c.query.split('&').any(|q| q == "check=1") {
                    let p = p.clone();
                    tokio::spawn(async move { p.refresh(true).await });
                }
                Answer::Json(200, accounts_view(p).await)
            }
            (3, "POST", Some("accounts")) => {
                if let Err(a) = (c.user)("Changing Claude's accounts") {
                    return Some(a);
                }
                let Some(p) = self.pool.clone() else { return Some(Answer::error(404, "not found")) };
                let b = match super::body_json(c.body) {
                    Ok(b) => b,
                    Err(a) => return Some(a),
                };
                match self.change_accounts(&p, &c.parts[2], &b).await {
                    Ok(()) => Answer::Json(200, accounts_view(p).await),
                    Err(a) => a,
                }
            }
            (2, "POST", Some("paste")) => {
                if let Err(a) = (c.user)("Signing Claude in") {
                    return Some(a);
                }
                let b = match super::body_json(c.body) {
                    Ok(b) => b,
                    Err(a) => return Some(a),
                };
                let Some(id) = b.get("id").and_then(Value::as_u64) else { return Some(Answer::error(400, "id is required")) };
                match self.paste(id, b.get("code").and_then(Value::as_str).unwrap_or("")).await {
                    Ok(v) => Answer::Json(200, v),
                    Err(a) => a,
                }
            }
            (2, "POST", Some("cancel")) => {
                if let Err(a) = (c.user)("Signing Claude in") {
                    return Some(a);
                }
                let b = match super::body_json(c.body) {
                    Ok(b) => b,
                    Err(a) => return Some(a),
                };
                let Some(id) = b.get("id").and_then(Value::as_u64) else { return Some(Answer::error(400, "id is required")) };
                self.cancel(id);
                Answer::Json(200, self.state(false))
            }
            _ => Answer::error(404, "not found"),
        })
    }

    /// `choose {id}`, `auto {on}`, `credit {on}` and `remove {id}`: the user's changes to the list.
    async fn change_accounts(&self, p: &Arc<Pool>, what: &str, b: &Value) -> Result<(), Answer> {
        let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        if matches!(what, "choose" | "remove") && !p.known(&id) {
            return Err(Answer::error(404, "No such account."));
        }
        match what {
            "choose" => {
                let me = p.clone();
                tokio::task::spawn_blocking(move || me.choose(&id)).await.map_err(|e| Answer::error(500, e.to_string()))?.map_err(|e| Answer::error(409, e))
            }
            "auto" => {
                let Some(on) = b.get("on").and_then(Value::as_bool) else { return Err(Answer::error(400, "on is required")) };
                let me = p.clone();
                tokio::task::spawn_blocking(move || me.set_auto(on)).await.map_err(|e| Answer::error(500, e.to_string()))?.map_err(|e| Answer::error(500, e))
            }
            "credit" => {
                let Some(on) = b.get("on").and_then(Value::as_bool) else { return Err(Answer::error(400, "on is required")) };
                let me = p.clone();
                tokio::task::spawn_blocking(move || me.set_credit(on)).await.map_err(|e| Answer::error(500, e.to_string()))?.map_err(|e| Answer::error(500, e))
            }
            // Finished also when the caller goes away: half a removal would leave a signed-out account on the list.
            "remove" => {
                // A sign-in still open for it (on another device, say) stops first: its Claude Code could write the account
                // back into the folder.
                if p.signing(&id) {
                    let current = self.login.lock().as_ref().filter(|l| l.account.as_ref().is_some_and(|t| t.id == id)).map(|l| l.id);
                    if let Some(n) = current {
                        self.cancel(n);
                    }
                    let _ = tokio::time::timeout(Duration::from_secs(10), async {
                        while p.signing(&id) {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    })
                    .await;
                }
                let me = p.clone();
                tokio::spawn(async move { me.remove(&id).await }).await.map_err(|e| Answer::error(500, e.to_string()))?.map_err(|(s, e)| Answer::error(s, e))
            }
            _ => Err(Answer::error(404, "not found")),
        }
    }
}

async fn accounts_view(p: Arc<Pool>) -> Value {
    tokio::task::spawn_blocking(move || p.view()).await.unwrap_or(Value::Null)
}

/// The sign-in state the board's AI list reads (`Catalog::set_claude_login`).
#[derive(Default)]
struct Readiness {
    signed_in: Option<bool>,
    last: Option<(bool, Option<String>, Option<String>)>,
    changes: u64,
}

pub struct CanRun(pub Arc<ClaudeSignIn>);

impl ckanban_board::provider::catalog::ClaudeLogin for CanRun {
    /// Another account that does the work counts as signed in: runs start on that one.
    fn signed_in(&self) -> Option<bool> {
        let main = self.0.readiness.lock().signed_in;
        if main == Some(false) && self.0.covered() { Some(true) } else { main }
    }
    fn changes(&self) -> u64 {
        let main = self.0.readiness.lock().changes;
        main + self.0.pool.as_ref().map_or(0, |p| p.changes())
    }
    fn check_soon(&self) {
        self.0.check_soon();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn only_a_clear_signed_out_counts() {
        let d = tmp("can-run");
        // "slow" hangs, "bad" breaks.
        let script = r#"#!/bin/sh
[ "$1" = auth ] || exit 1
dir=$(dirname "$0")
s=$(cat "$dir/state" 2>/dev/null)
case "$s" in
  in) echo '{"loggedIn": true, "authMethod": "claude.ai"}';;
  out) echo '{"loggedIn": false, "authMethod": "none"}'; exit 1;;
  slow) exec sleep 30;;
  *) echo oops >&2; exit 1;;
esac
"#;
        let o = Options { bin: fake(&d, script), status_timeout: SHORT_TIMEOUT, ..Options::new() };
        let s = ClaudeSignIn::new(o, d.clone(), Arc::new(|_| {}), None);
        let set = |st: &str| std::fs::write(d.join("state"), st).unwrap();
        // Nothing checked yet: not known, so Claude counts as able to run.
        assert_eq!(s.readiness.lock().signed_in, None);
        set("in");
        s.check_now().await;
        assert_eq!(s.readiness.lock().signed_in, Some(true));
        let before = s.readiness.lock().changes;
        for hiccup in ["bad", "slow"] {
            set(hiccup);
            s.check_now().await;
            assert_eq!(s.readiness.lock().signed_in, None, "{hiccup}");
        }
        assert_eq!(s.readiness.lock().changes, before, "a failed check is no news");
        set("out");
        s.check_now().await;
        assert_eq!(s.readiness.lock().signed_in, Some(false));
        assert!(s.readiness.lock().changes > before);
        // A failed check after "signed out": not sure any more.
        set("bad");
        s.check_now().await;
        assert_eq!(s.readiness.lock().signed_in, None);

        let _ = std::fs::remove_dir_all(&d);
    }

    fn fake(dir: &std::path::Path, script: &str) -> String {
        let bin = dir.join("claude");
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin.to_string_lossy().into_owned()
    }

    /// How long a test gives the fake `claude` to print its link: the board's own wait. A fresh script on a busy Mac
    /// (other builds, security software checking each new file) can take several seconds to start, and a test only
    /// waits as long as it needs.
    const LINK_WAIT: Duration = Duration::from_secs(20);
    /// The "left open" stop in the tests that wait for it: long enough for a slow start to write its pid first.
    const SHORT_TIMEOUT: Duration = Duration::from_secs(8);

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ck-claude-signin-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    const SCRIPT: &str = r#"#!/bin/sh
if [ "$1" = auth ] && [ "$2" = status ]; then
  echo '{"loggedIn": false}'
  exit 1
fi
[ -n "$CLAUDECODE" ] && echo "leaked session env"
echo "Opening browser to sign in…"
echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=abc"
printf 'Paste code here if prompted > '
read line
if [ "$line" = "good#code" ]; then echo "Login successful."; exit 0; fi
echo "Couldn't log in: That code wasn't accepted."
exit 1
"#;

    fn sign(dir: &std::path::Path, script: &str) -> (Arc<ClaudeSignIn>, Arc<Mutex<Vec<Value>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let ev = events.clone();
        let o = Options { bin: fake(dir, script), link_wait: LINK_WAIT, paste_wait: Duration::from_secs(5), ..Options::new() };
        (ClaudeSignIn::new(o, dir.to_path_buf(), Arc::new(move |v| ev.lock().push(v)), None), events)
    }

    #[tokio::test]
    async fn start_paste_success_and_rejection() {
        let d = tmp("flow");
        let (s, events) = sign(&d, SCRIPT);
        let v = s.begin(None).await;
        assert_eq!(v["login"]["state"], "waiting", "{v}");
        assert_eq!(v["login"]["url"], "https://claude.com/cai/oauth/authorize?code=true&state=abc");
        // Without the # the code is refused before it reaches Claude.
        let id = v["login"]["id"].as_u64().unwrap();
        assert!(s.paste(id, "nohash").await.is_err());
        let v = s.paste(id, "good#code").await.unwrap();
        assert_eq!(v["login"]["state"], "done", "{v}");
        // Nothing the board sent out carries the code.
        assert!(!serde_json::to_string(&*events.lock()).unwrap().contains("good#code"));
        let v = s.begin(None).await;
        assert_eq!(v["login"]["state"], "waiting");
        let id = v["login"]["id"].as_u64().unwrap();
        let v = s.paste(id, "bad#code").await.unwrap();
        assert_eq!(v["login"]["state"], "failed");
        assert_eq!(v["login"]["error"], REJECTED);
        assert!(!serde_json::to_string(&v).unwrap().contains("bad#code"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn a_new_start_and_cancel_kill_the_old_child() {
        let d = tmp("kill");
        let script = SCRIPT.replace("[ -n \"$CLAUDECODE\" ]", "echo $$ >> \"$(dirname \"$0\")/pids\"\n[ -n \"$CLAUDECODE\" ]");
        let (s, _) = sign(&d, &script);
        let first = s.begin(None).await["login"]["id"].as_u64().unwrap();
        let v = s.begin(None).await;
        let second = v["login"]["id"].as_u64().unwrap();
        assert_eq!(second, first + 1);
        // The first sheet's Cancel and paste leave the newer sign-in alone.
        s.cancel(first);
        assert_eq!(s.state(false)["login"]["state"], "waiting");
        let Err(Answer::Json(409, e)) = s.paste(first, "good#code").await else { panic!("old paste not refused") };
        assert_eq!(e["error"], REPLACED);
        assert_eq!(s.state(false)["login"]["state"], "waiting");
        s.cancel(second);
        assert!(s.state(false)["login"].is_null());
        tokio::time::sleep(Duration::from_millis(300)).await;
        let pids = std::fs::read_to_string(d.join("pids")).unwrap();
        for pid in pids.lines() {
            let alive = std::process::Command::new("/bin/kill").args(["-0", pid]).status().unwrap().success();
            assert!(!alive, "child {pid} still running");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn missing_claude_and_odd_output_say_to_use_terminal() {
        let d = tmp("odd");
        let (s, _) = sign(&d, "#!/bin/sh\necho hello\nsleep 30\n");
        let v = s.begin(None).await;
        assert_eq!(v["login"]["state"], "failed");
        assert!(v["login"]["error"].as_str().unwrap().contains("claude auth login"));
        let o = Options { bin: d.join("nope").to_string_lossy().into_owned(), ..Options::new() };
        let s = ClaudeSignIn::new(o, d.clone(), Arc::new(|_| {}), None);
        let v = s.begin(None).await;
        assert_eq!(v["login"]["error"], missing());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn status_and_notifications_once() {
        let d = tmp("status");
        let soon = iso(now_ms() + 2.5 * DAY_MS);
        let script = format!("#!/bin/sh\ncat \"$(dirname \"$0\")/status\"\n");
        let (s, _) = sign(&d, &script);
        let told = Arc::new(Mutex::new(Vec::<String>::new()));
        let t2 = told.clone();
        s.set_tell(Arc::new(move |title, _| t2.lock().push(title)));
        std::fs::write(d.join("status"), format!(r#"{{"loggedIn": true, "loginExpiresAt": "{soon}"}}"#)).unwrap();
        s.check().await;
        let st = s.status_json();
        assert_eq!((st["warning"].as_str(), st["daysLeft"].as_f64()), (Some("expiring"), Some(3.0)));
        s.check().await;
        std::fs::write(d.join("status"), r#"{"loggedIn": false}"#).unwrap();
        s.check().await;
        s.check().await;
        assert_eq!(s.status_json()["warning"], "signed-out");
        assert_eq!(*told.lock(), vec!["Claude's sign-in runs out in 3 days".to_string(), "Claude is signed out".to_string()]);
        let far = iso(now_ms() + 20.0 * DAY_MS);
        std::fs::write(d.join("status"), format!(r#"{{"loggedIn": true, "loginExpiresAt": "{far}"}}"#)).unwrap();
        s.check().await;
        assert!(s.status_json()["warning"].is_null());
        // Signed in on paper but the expiry has passed: red, not "runs out today".
        let past = iso(now_ms() - 1000.0);
        std::fs::write(d.join("status"), format!(r#"{{"loggedIn": true, "loginExpiresAt": "{past}"}}"#)).unwrap();
        s.check().await;
        assert_eq!(s.status_json()["warning"], "signed-out");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn claude_is_needed_as_the_strip_says() {
        let ai = |id: &str, installed: bool, signed_in: Value| json!({ "id": id, "installed": installed, "signedIn": signed_in });
        let codex = |ok: Value| vec![ai("claude", false, Value::Null), ai("codex", true, ok)];
        // Only Codex; one that can't tell before a run counts as ready.
        assert_eq!(needed(Some(&codex(json!(true))), || false), Some(false));
        assert_eq!(needed(Some(&codex(Value::Null)), || false), Some(false));
        // Both, with a teammate on Claude.
        assert_eq!(needed(Some(&codex(json!(true))), || true), Some(true));
        // Only Claude: no other AI, or one that is signed out.
        assert_eq!(needed(Some(&codex(json!(false))), || false), Some(true));
        assert_eq!(needed(Some(&[ai("claude", true, json!(true)), ai("grok", false, Value::Null)]), || false), Some(true));
        assert_eq!(needed(None, || true), None);
    }

    #[tokio::test]
    async fn nobody_is_told_while_nothing_needs_claude() {
        for missing in [true, false] {
            let d = tmp(if missing { "quiet-missing" } else { "quiet-out" });
            let (s, _) = sign(&d, "#!/bin/sh\necho '{\"loggedIn\": false}'\n");
            if missing {
                std::fs::remove_file(d.join("claude")).unwrap();
            }
            let told = Arc::new(Mutex::new(0));
            let (t2, need) = (told.clone(), Arc::new(Mutex::new(None)));
            s.set_tell(Arc::new(move |_, _| *t2.lock() += 1));
            let n2 = need.clone();
            s.set_needed(Arc::new(move || *n2.lock()));
            // The AIs aren't known yet: it waits. Only another AI is used: silent, and not marked as told.
            for (now, waits) in [(None, true), (Some(false), false)] {
                *need.lock() = now;
                s.check().await;
                assert_eq!((*told.lock(), s.waits.load(Ordering::SeqCst)), (0, waits));
                assert!(!std::fs::read_to_string(d.join("claude-signin.json")).unwrap_or_default().contains("Told\":true"));
            }
            // A teammate on Claude came: told, once.
            *need.lock() = Some(true);
            s.check().await;
            s.check().await;
            assert_eq!(*told.lock(), 1);
            let _ = std::fs::remove_dir_all(&d);
        }
    }

    #[tokio::test]
    async fn the_macs_browser_stays_shut() {
        // A fake claude that opens its link the way Claude Code 2.1.328 does: with $BROWSER.
        let d = tmp("browser");
        let log = d.join("opened");
        let script = format!(
            "#!/bin/sh\n\"$BROWSER\" https://x/oauth/authorize?a=1 && echo \"browser $BROWSER\" >> '{0}'\n[ -n \"$CLAUDECODE$CLAUDE_CODE_ENTRYPOINT\" ] && echo leaked >> '{0}'\necho 'visit: https://x/oauth/authorize?a=1'\nread line\n",
            log.display()
        );
        let (s, _) = sign(&d, &script);
        let v = s.begin(None).await;
        assert_eq!(v["login"]["state"], "waiting", "{v}");
        s.cancel(v["login"]["id"].as_u64().unwrap());
        // BROWSER ran the no-op, and the board's Claude session variables didn't reach the child.
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "browser /usr/bin/true\n");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn a_sign_in_left_open_is_stopped() {
        let d = tmp("timeout");
        let script = SCRIPT.replace("[ -n \"$CLAUDECODE\" ]", "echo $$ > \"$(dirname \"$0\")/pid\"\n[ -n \"$CLAUDECODE\" ]");
        let o = Options { bin: fake(&d, &script), link_wait: LINK_WAIT, timeout: SHORT_TIMEOUT, ..Options::new() };
        let s = ClaudeSignIn::new(o, d.clone(), Arc::new(|_| {}), None);
        s.begin(None).await;
        // The stop comes 8 s after the start (time for a busy machine to start the script and
        // write its pid); a busy machine may take longer to report it.
        for _ in 0..300 {
            if s.state(false)["login"]["state"] == "failed" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let v = s.state(false);
        assert_eq!((v["login"]["state"].as_str(), v["login"]["error"].as_str()), (Some("failed"), Some(TIMED_OUT)));
        let pid = std::fs::read_to_string(d.join("pid")).unwrap();
        assert!(!std::process::Command::new("/bin/kill").args(["-0", pid.trim()]).status().unwrap().success());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn a_link_split_across_reads_is_taken_whole() {
        let d = tmp("split");
        let (s, _) = sign(&d, "#!/bin/sh\nprintf 'visit: https://claude.com/cai/oauth/authorize?code=true&st'\nsleep 0.3\nprintf 'ate=whole\\nPaste code here if prompted > '\nread line\n");
        let v = s.begin(None).await;
        assert_eq!(v["login"]["url"], "https://claude.com/cai/oauth/authorize?code=true&state=whole", "{v}");
        s.cancel(v["login"]["id"].as_u64().unwrap());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn no_claude_shows_its_own_strip_and_tells_once() {
        let d = tmp("missing");
        let o = Options { bin: d.join("nope").to_string_lossy().into_owned(), ..Options::new() };
        let s = ClaudeSignIn::new(o, d.clone(), Arc::new(|_| {}), None);
        let told = Arc::new(Mutex::new(Vec::<String>::new()));
        let t2 = told.clone();
        s.set_tell(Arc::new(move |title, _| t2.lock().push(title)));
        s.check().await;
        s.check().await;
        let st = s.status_json();
        assert_eq!((st["checked"].as_bool(), st["warning"].as_str()), (Some(true), Some("missing")), "{st}");
        // The help sheet's fallback: the board's own program.
        assert!(st["ckanbanPath"].as_str().is_some_and(|p| p.starts_with('/')), "{st}");
        assert_eq!(*told.lock(), vec!["The board can't find Claude Code".to_string()]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn api_keys_and_other_ways_in_have_no_strip() {
        let d = tmp("apikey");
        let (s, _) = sign(&d, "#!/bin/sh\ncat \"$(dirname \"$0\")/status\"\n");
        let past = iso(now_ms() - 1000.0);
        let soon = iso(now_ms() + DAY_MS);
        // What Claude Code 2.1.328 answers with ANTHROPIC_API_KEY, an apiKeyHelper, CLAUDE_CODE_OAUTH_TOKEN or a cloud
        // provider: loggedIn true, its authMethod, and maybe the expiry of an old Claude account sign-in still stored.
        for m in ["api_key", "api_key_helper", "oauth_token", "third_party"] {
            for at in [&past, &soon] {
                std::fs::write(d.join("status"), format!(r#"{{"loggedIn": true, "authMethod": "{m}", "loginExpiresAt": "{at}"}}"#)).unwrap();
                s.check().await;
                let st = s.status_json();
                assert!(st["warning"].is_null(), "{m}: {st}");
                assert_eq!(st["authMethod"], m);
            }
        }
        std::fs::write(d.join("status"), format!(r#"{{"loggedIn": true, "authMethod": "claude.ai", "loginExpiresAt": "{soon}"}}"#)).unwrap();
        s.check().await;
        assert_eq!(s.status_json()["warning"], "expiring");
        std::fs::write(d.join("status"), r#"{"loggedIn": false, "authMethod": "none"}"#).unwrap();
        s.check().await;
        assert_eq!(s.status_json()["warning"], "signed-out");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_status_check_sees_the_runs_settings_and_the_sign_in_does_not() {
        for k in ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] {
            assert!(!dropped(k, false), "{k}");
        }
        assert!(dropped("CLAUDE_CODE_USE_BEDROCK", true));
        assert!(!dropped("ANTHROPIC_API_KEY", true));
        for k in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID"] {
            assert!(dropped(k, false) && dropped(k, true), "{k}");
        }
    }

    fn alive(pid: &str) -> bool {
        std::process::Command::new("/bin/kill").args(["-0", pid.trim()]).status().unwrap().success()
    }

    /// Waits up to 20 s for `pid` to end (past SHORT_TIMEOUT, for the tests that wait for the timeout's stop).
    async fn gone(pid: &str) -> bool {
        for _ in 0..200 {
            if !alive(pid) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    /// A sign-in that starts a helper of its own (written to `kid`), as a real one could.
    const WITH_KID: &str = "#!/bin/sh\nsleep 60 &\necho $! > \"$(dirname \"$0\")/kid\"\necho 'visit: https://x/oauth/authorize?a=1'\nread line\n";

    #[tokio::test]
    async fn cancel_a_new_start_and_the_timeout_stop_what_the_sign_in_started() {
        let d = tmp("group");
        let (s, _) = sign(&d, WITH_KID);
        let v = s.begin(None).await;
        let kid = std::fs::read_to_string(d.join("kid")).unwrap();
        assert!(alive(&kid));
        // The record of the running sign-in is there while it runs and gone after.
        assert!(d.join(CHILD_FILE).exists());
        s.cancel(v["login"]["id"].as_u64().unwrap());
        assert!(gone(&kid).await, "cancel left {kid}");
        for _ in 0..50 {
            if !d.join(CHILD_FILE).exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!d.join(CHILD_FILE).exists());
        s.begin(None).await;
        let kid = std::fs::read_to_string(d.join("kid")).unwrap();
        let v = s.begin(None).await;
        assert!(gone(&kid).await, "a new start left {kid}");
        s.cancel(v["login"]["id"].as_u64().unwrap());
        let o = Options { bin: d.join("claude").to_string_lossy().into_owned(), link_wait: LINK_WAIT, timeout: SHORT_TIMEOUT, ..Options::new() };
        let s = ClaudeSignIn::new(o, d.clone(), Arc::new(|_| {}), None);
        s.begin(None).await;
        let kid2 = std::fs::read_to_string(d.join("kid")).unwrap();
        assert!(gone(&kid2).await, "the timeout left {kid2}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Starts the fake sign-in the way the board does (its own group), as if a daemon that is gone now had.
    fn orphan(dir: &std::path::Path, args: &[&str]) -> std::process::Child {
        use std::os::unix::process::CommandExt;
        let bin = fake(dir, "#!/bin/sh\nsleep 60\n");
        std::process::Command::new(bin).args(args).process_group(0).spawn().unwrap()
    }

    fn record(dir: &std::path::Path, pid: u32, started: f64) {
        std::fs::write(dir.join(CHILD_FILE), json!({ "pid": pid, "startedAt": started, "daemon": 1 }).to_string()).unwrap();
    }

    #[test]
    fn a_replaced_sign_in_leaves_the_new_ones_record() {
        let d = tmp("record");
        let file = d.join(CHILD_FILE);
        // The new sign-in already wrote its record: the old one's cleanup keeps it.
        record(&d, 222, now_ms());
        remove_record(&file, 111);
        assert!(file.exists());
        // Its own record: removed. No record or a broken one: nothing happens.
        remove_record(&file, 222);
        assert!(!file.exists());
        remove_record(&file, 222);
        std::fs::write(&file, "not json").unwrap();
        remove_record(&file, 222);
        assert!(file.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_sign_in_left_by_a_killed_daemon_is_stopped_and_nothing_else() {
        let d = tmp("left");
        let file = d.join(CHILD_FILE);
        // Its own sign-in, started at the recorded time: stopped, the record gone.
        let mut c = orphan(&d, &["auth", "login", "--claudeai"]);
        std::thread::sleep(Duration::from_millis(300));
        record(&d, c.id(), now_ms());
        assert!(stop_left_behind(&file));
        assert!(c.wait().unwrap().code().is_none());
        assert!(!file.exists());
        // The pid now belongs to something that started at another time (a reused pid): left alone.
        let mut c = orphan(&d, &["auth", "login", "--claudeai"]);
        record(&d, c.id(), now_ms() - 3_600_000.0);
        assert!(!stop_left_behind(&file));
        assert!(c.try_wait().unwrap().is_none());
        let _ = c.kill();
        let _ = c.wait();
        // Something else entirely with that pid: left alone.
        let mut c = orphan(&d, &["mcp", "serve"]);
        record(&d, c.id(), now_ms());
        assert!(!stop_left_behind(&file));
        assert!(c.try_wait().unwrap().is_none());
        let _ = c.kill();
        let _ = c.wait();
        // A sign-in that isn't its group's leader (not one the board started): left alone.
        let bin = fake(&d, "#!/bin/sh\nsleep 60\n");
        let mut c = std::process::Command::new(bin).args(["auth", "login", "--claudeai"]).spawn().unwrap();
        record(&d, c.id(), now_ms());
        assert!(!stop_left_behind(&file));
        assert!(c.try_wait().unwrap().is_none());
        let _ = c.kill();
        let _ = c.wait();
        // This daemon's own live sign-in: left alone.
        let mut c = orphan(&d, &["auth", "login", "--claudeai"]);
        std::fs::write(&file, json!({ "pid": c.id(), "startedAt": now_ms(), "daemon": std::process::id() }).to_string()).unwrap();
        assert!(!stop_left_behind(&file));
        assert!(c.try_wait().unwrap().is_none());
        let _ = c.kill();
        let _ = c.wait();
        // No record, a gone pid, junk: nothing to do.
        assert!(!stop_left_behind(&file));
        record(&d, 999_999, now_ms());
        assert!(!stop_left_behind(&file));
        std::fs::write(&file, "junk").unwrap();
        assert!(!stop_left_behind(&file));
        assert_eq!(etime_secs("01:02"), Some(62.0));
        assert_eq!(etime_secs("1-02:03:04"), Some(93_784.0));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A reply that failed asked for a check in between: a sign-in from Terminal mustn't stay unseen for the long wait,
    /// since the chat refuses Retry until then.
    #[tokio::test]
    async fn a_sign_out_found_in_between_is_looked_at_again_soon() {
        let d = tmp("rest");
        let (s, _) = sign(&d, SCRIPT);
        let step = Duration::from_millis(50);
        let (me, waits) = (s.clone(), Duration::from_secs(5));
        let rest = tokio::spawn(async move { tokio::time::timeout(waits, me.rest(step)).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        s.readiness.lock().signed_in = Some(false);
        assert!(rest.await.unwrap().is_ok(), "it slept on");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn a_chat_that_ends_on_a_sign_in_error_asks_for_a_check() {
        let d = tmp("chat-error");
        let asked = |body: Value| {
            let (s, _) = sign(&d, SCRIPT);
            s.on_event("chat.updated", &body);
            let at = *s.asked_at.lock();
            at > 0.0
        };
        let out = "Not logged in · Please run /login";
        assert!(asked(json!({ "chat": { "running": false, "error": out } })));
        assert!(!asked(json!({ "chat": { "running": true, "error": out } })), "it works again");
        assert!(!asked(json!({ "chat": { "running": false, "error": null } })));
        assert!(!asked(json!({ "chat": { "running": false, "error": "claude exited with code 1" } })));
        assert!(!asked(json!({ "chat": { "running": false, "error": null, "title": out } })), "the user's own words");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn sign_in_errors_ask_for_a_check() {
        assert!(SIGN_IN_ERROR.is_match("Not logged in · Please run /login"));
        assert!(!SIGN_IN_ERROR.is_match("All done"));
        assert_eq!(days_left(Some("2026-01-04T00:00:00.000Z"), parse_date("2026-01-01T12:00:00.000Z").unwrap()), Some(3.0));
        assert_eq!(days_left(Some("2025-01-04T00:00:00.000Z"), parse_date("2026-01-01T12:00:00.000Z").unwrap()), Some(0.0));
    }
}

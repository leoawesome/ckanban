//! Board browsers (port of `src/browser/board-browsers.ts`, the Browsers window): real Google Chromes the board starts
//! itself, one per set of logins, each with its own data folder (`<data>/browsers/<id>/`), driven over its local
//! debugging port. A run gets each chosen browser as its own MCP server (`ckanban browser-mcp`, still Bun's command).
//!
//! Logins are only saved when Chrome quits cleanly, so the board never kills one: it asks Chrome to close over its
//! port (`Browser.close`) and waits. Chrome runs detached (its own session), so a daemon stop or restart, Bun's or
//! this one's, leaves it running, and the next daemon adopts it again from its `DevToolsActivePort` file (the port
//! must answer as that very Chrome and be bound to this Mac only). That is how the Rust board picks up the Chromes Bun
//! started before the switch, and how Bun picks up Rust's after a switch back: `board-browsers.json` (`running`) is
//! written in Bun's exact format, and either side checks each Chrome again before using it.
//!
//! Hidden (headless) browsers close after `IDLE_MS` without a run, unless "keep running" is on; those start with the
//! board and again if they die. One started with a window (Look around) goes back to hidden once it is
//! signed in and its window has sat unused for `HIDE_AFTER_MS` (`hide_when_calm`). The state sits behind one lock never held across an await; one start, close or
//! switch at a time per browser (`serial`).
//!
//! A run that picked a browser holds it only while it uses it: `grant` gives the run's tool server a secret, its first
//! browser call `claim`s the browser (starting it if needed), and the hold ends when the run ends (`release`) or after
//! `LEASE_IDLE_MS` with no browser call (`expire_leases`). Holds and secrets live in memory only.

use ckanban_core::host::MACHINE;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use ckanban_core::datafile::{formats, read_json, write_json};
use ckanban_core::jskeys::order_map;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{Map, Value, json};

use super::cdp::{self, PORT_FILE, PageTarget, PortFile, ShotSize};
use super::js;
use super::sign_in::{self, ByAddress, PageSignIn};
use crate::prompts::js::{slice16, trim};

#[path = "in_app.rs"]
mod in_app;
#[path = "sign_in_pause.rs"]
mod pause;
#[path = "plain_window.rs"]
mod plain;
#[path = "sign_in_switch.rs"]
mod switch;
pub use plain::{PLAIN_LIMIT_MS, PlainWindow, SIGNING_IN, is_google, plain_args};
pub(super) use in_app::Over;
pub(super) use switch::shows_sign_in;
pub use pause::{PAUSE_GRACE_MS, PAUSE_LIMIT_MS, PAUSE_NOTIFY_MS, PAUSE_WAIT_MS, Pause, PauseHooks, PauseState};

pub const BROWSERS_DIR: &str = "browsers";
/// Folders being removed go here first (outside `BROWSERS_DIR`, so they are never adopted again), then get deleted.
const REMOVED_DIR: &str = "browsers-removed";
const STATE_FILE: &str = "board-browsers.json";
/// Screenshots and other files a browser's tools save when no run folder is given.
pub const BROWSER_FILES_DIR: &str = "browser-files";

pub const IDLE_MS: f64 = 10.0 * 60_000.0;
/// A run lets go of a browser it hasn't called for this long (`LEASE_IDLE_MS`); its next call claims it again.
pub const LEASE_IDLE_MS: f64 = 5.0 * 60_000.0;
/// A browser running with a window goes back to hidden once it is signed in and its window has gone unused this long
/// in a row (`HIDE_AFTER_MS`): a window left open for days gets slowed down by macOS and Chrome.
pub const HIDE_AFTER_MS: f64 = 15.0 * 60_000.0;
/// The read-only look that says whether someone is using a window's tab: the Chrome window is the one in front and
/// this tab is the one showing in it.
const FOCUS_PROBE: &str = "document.hasFocus()";
/// Stop Chrome slowing down pages in a covered, minimised or background window (it froze WhatsApp Web for hours).
const NO_SLOWDOWN: [&str; 3] = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"];
pub const TICK_MS: u64 = 30_000;
const START_TIMEOUT_MS: u64 = 30_000;
const CLOSE_TIMEOUT_MS: u64 = 30_000;
const POLL_MS: u64 = 200;
/// A keep-running browser that won't start waits this long (doubling, up to 30 minutes) before the next try.
const RETRY_BASE_MS: f64 = 60_000.0;
const NAME_MAX: usize = 40;
const WINDOW: &str = "1280,900";
/// How many of a run's tabs are remembered for the ticket's list of pages.
const TABS_MAX: usize = 20;
const LIVE_TIMEOUT: Duration = Duration::from_secs(5);
/// A logged-out page must be seen this many ticks in a row before a signed-in site counts as logged out.
const OUT_TICKS: u32 = 2;
/// At most this many sites are remembered per browser.
const SITES_MAX: usize = 20;
const PROBE_TIMEOUT: Duration = Duration::from_millis(2000);
const INPUT_TIMEOUT: Duration = Duration::from_millis(8000);
const PROBES_PER_TICK: usize = 3;

static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,47}$").unwrap());
static HEADLESS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^| )--headless(=| |$)").unwrap());
static LOOPBACK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(127\.0\.0\.1|\[::1\]|localhost):\d+$").unwrap());
static PLIST_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<key>CFBundleShortVersionString</key>\s*<string>(\d+)\.").unwrap());

#[derive(Debug, Clone, PartialEq)]
pub struct BrowserError {
    pub status: u16,
    pub message: String,
}

pub(crate) fn err(status: u16, message: impl Into<String>) -> BrowserError {
    BrowserError { status, message: message.into() }
}

const NO_SUCH: &str = "There is no board browser with that name.";
/// Removing the last board browser is refused: "Any board browser" always needs one to start in.
const LAST_ONE: &str = "This is the only board browser, and tasks need one. Add another browser before you remove this one.";

pub fn valid_browser_id(v: &str) -> bool {
    ID_RE.is_match(v)
}

/// The MCP server name a run sees for a board browser (`serverName`).
pub fn server_name(id: &str) -> String {
    format!("browser-{id}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Hidden,
    Visible,
}

impl Mode {
    fn word(self) -> &'static str {
        match self {
            Mode::Hidden => "hidden",
            Mode::Visible => "visible",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SignInCheck {
    /// "in" or "out".
    pub state: String,
    pub site: Option<String>,
    pub at: String,
}

/// One board browser as `board-browsers.json` keeps it, in Bun's key order.
#[derive(Debug, Clone, PartialEq)]
pub struct BoardBrowser {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub last_site: Option<(String, String)>,
    pub keep_running: bool,
    pub signed_in: bool,
    pub start_url: Option<String>,
    pub check: Option<SignInCheck>,
    /// Per site: "in" or "out"; None until the first sign-in look.
    pub sites: Option<Map<String, Value>>,
    /// Sites the user signed in to by hand in its window, with when (`handSignIns`): site name and time only, at most
    /// `SITES_MAX`, oldest first.
    pub hand: Map<String, Value>,
    /// What it is for, in the user's words ("" when none, at most `NOTE_MAX` characters).
    pub note: String,
    pub sharing: Sharing,
    /// The one browser "Any board browser" starts in (exactly one in a list that isn't empty).
    pub default: bool,
    /// Sign in and Look around open inside the app (on unless the user turned it off), else in a Chrome window.
    pub in_app: bool,
}

/// How many tasks may use a board browser at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sharing {
    /// Several tasks at once, each in its own tab.
    Shared,
    /// One task at a time; the others wait their turn (a WhatsApp login, say).
    Single,
}

impl Sharing {
    pub fn word(self) -> &'static str {
        match self {
            Sharing::Shared => "shared",
            Sharing::Single => "single",
        }
    }
    pub fn parse(v: &Value) -> Option<Sharing> {
        match v.as_str()? {
            "shared" => Some(Sharing::Shared),
            "single" => Some(Sharing::Single),
            _ => None,
        }
    }
}

/// A WhatsApp browser (its id or name says so): one login that two tasks can't use at once.
pub fn is_whatsapp(id: &str, name: &str) -> bool {
    id.to_lowercase().contains("whatsapp") || name.to_lowercase().contains("whatsapp")
}

/// The sharing a browser gets when nobody chose one: single for WhatsApp, shared for the rest.
pub fn default_sharing(id: &str, name: &str) -> Sharing {
    if is_whatsapp(id, name) { Sharing::Single } else { Sharing::Shared }
}

impl BoardBrowser {
    pub fn to_json(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("id".into(), json!(self.id));
        m.insert("name".into(), json!(self.name));
        m.insert("createdAt".into(), json!(self.created_at));
        m.insert("lastUsedAt".into(), json!(self.last_used_at));
        m.insert("lastSite".into(), self.last_site.as_ref().map_or(Value::Null, |(s, a)| json!({ "site": s, "at": a })));
        m.insert("keepRunning".into(), json!(self.keep_running));
        m.insert("signedIn".into(), json!(self.signed_in));
        m.insert("startUrl".into(), json!(self.start_url));
        m.insert("check".into(), self.check.as_ref().map_or(Value::Null, |c| json!({ "state": c.state, "site": c.site, "at": c.at })));
        if let Some(s) = &self.sites {
            m.insert("sites".into(), Value::Object(order_map(s.clone())));
        }
        if !self.hand.is_empty() {
            m.insert("handSignIns".into(), Value::Object(self.hand.clone()));
        }
        m.insert("note".into(), json!(self.note));
        m.insert("sharing".into(), json!(self.sharing.word()));
        m.insert("default".into(), json!(self.default));
        // Saved only when off, so an older board reads the file as before.
        if !self.in_app {
            m.insert("inApp".into(), json!(false));
        }
        m
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Runtime {
    pub pid: Option<u32>,
    pub port: u16,
    pub path: String,
    pub mode: Mode,
    pub started_at: String,
}

impl Runtime {
    fn to_json(&self) -> Value {
        json!({ "pid": self.pid, "port": self.port, "path": self.path, "mode": self.mode.word(), "startedAt": self.started_at })
    }
    fn port_file(&self) -> PortFile {
        PortFile { port: self.port, path: self.path.clone() }
    }
}

/// Who listens on a port: the process, and whether it is a hidden Chrome.
#[derive(Debug, Clone, PartialEq)]
pub struct PortOwner {
    pub pid: u32,
    pub headless: bool,
    /// Runs from the board's own Chrome copy (`own_chrome`), not the user's Chrome.
    pub own_copy: bool,
}

type Fut<T> = BoxFuture<'static, T>;
type SpawnFn = Arc<dyn Fn(&[String]) -> Result<u32, String> + Send + Sync>;
type OwnerFn = Arc<dyn Fn(u16, PathBuf) -> Fut<Result<PortOwner, String>> + Send + Sync>;
type ProbeFn = Arc<dyn Fn(u16, String, &'static str) -> Fut<Option<Value>> + Send + Sync>;
/// Per browser: its lock and how many start, close or switch calls hold or wait for it.
type Ops = Mutex<HashMap<String, (Arc<tokio::sync::Mutex<()>>, usize)>>;

/// Everything that touches Chrome or the Mac, so tests can stand in for it (`BrowserDeps`).
#[derive(Clone)]
pub struct BrowserDeps {
    /// Google Chrome's binary, or None when it isn't installed.
    pub chrome_bin: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// The binary to start for `chrome_bin` (data folder, binary): the board's own copy of Chrome (`own_chrome`), made
    /// first if needed, or `chrome_bin` itself when no copy can be made.
    pub own_bin: Arc<dyn Fn(PathBuf, String) -> Fut<String> + Send + Sync>,
    /// Starts Chrome detached (its own session: a daemon stop never takes it down); its pid.
    pub spawn: SpawnFn,
    /// Which process listens on the port: bound to this Mac only, and Chrome on this data folder.
    pub owner: OwnerFn,
    pub alive: Arc<dyn Fn(u32) -> bool + Send + Sync>,
    pub matches: Arc<dyn Fn(PortFile) -> Fut<bool> + Send + Sync>,
    pub close: Arc<dyn Fn(PortFile) -> Fut<Result<(), String>> + Send + Sync>,
    pub pages: Arc<dyn Fn(u16) -> Fut<Option<Vec<PageTarget>>> + Send + Sync>,
    /// Runs a read-only expression in a tab (the sign-in check); None when it fails.
    pub probe: ProbeFn,
    /// A small JPEG of one tab (the ticket's live picture, `live_tab`), in memory only.
    pub shot: Arc<dyn Fn(u16, String, ShotSize) -> Fut<Result<Vec<u8>, String>> + Send + Sync>,
    /// A daemon.log line. Never page contents or full addresses.
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// Chrome's major version, for the hidden browser's user agent.
    pub chrome_major: Arc<dyn Fn() -> Fut<Option<String>> + Send + Sync>,
    /// How many person-sized windows a process has (the user's plain window, which has no port); None: can't tell.
    pub windows: Arc<dyn Fn(u32) -> Fut<Option<usize>> + Send + Sync>,
    /// Whether any process runs on this profile folder (Chrome's helpers included, which can outlive it for a moment).
    pub folder_used: Arc<dyn Fn(PathBuf) -> Fut<bool> + Send + Sync>,
    /// Asks a process to quit cleanly (SIGTERM): the user's plain window, which has no port to ask.
    pub quit: Arc<dyn Fn(u32) -> bool + Send + Sync>,
    /// Brings a process's windows in front of the others.
    pub front: Arc<dyn Fn(u32) + Send + Sync>,
    /// Whether Google's sign-in cookie is in the browser (port, a tab); None when the look failed.
    pub google_in: Arc<dyn Fn(u16, String) -> Fut<Option<bool>> + Send + Sync>,
    /// The board's clock (idle times), in ms.
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
    pub idle_ms: f64,
    pub start_timeout_ms: u64,
    pub close_timeout_ms: u64,
    pub poll_ms: u64,
}

impl BrowserDeps {
    pub fn real() -> Self {
        BrowserDeps {
            chrome_bin: Arc::new(find_chrome),
            own_bin: Arc::new(|root, bin| Box::pin(real_own_bin(root, bin))),
            spawn: Arc::new(spawn_detached),
            owner: Arc::new(|port, dir| Box::pin(real_owner(port, dir))),
            alive: Arc::new(pid_alive),
            matches: Arc::new(|pf| Box::pin(async move { cdp::port_matches(&pf, Duration::from_secs(2)).await })),
            close: Arc::new(|pf| Box::pin(async move { cdp::request_browser_close(&pf).await.map_err(|e| e.0) })),
            pages: Arc::new(|port| Box::pin(cdp::list_pages(port, Duration::from_secs(2)))),
            probe: Arc::new(|port, target, expr| Box::pin(async move { cdp::evaluate_in_page(port, &target, expr, PROBE_TIMEOUT).await })),
            shot: Arc::new(|port, target, size| Box::pin(async move { cdp::page_shot(port, &target, size, LIVE_TIMEOUT).await.map_err(|e| e.0) })),
            log: Arc::new(|line| println!("{line}")),
            chrome_major: Arc::new(|| Box::pin(real_chrome_major(find_chrome()))),
            windows: Arc::new(|pid| Box::pin(plain::mac_windows(pid))),
            folder_used: Arc::new(|dir| Box::pin(real_folder_used(dir))),
            quit: Arc::new(plain::sigterm),
            front: Arc::new(plain::to_front),
            google_in: Arc::new(|port, target| Box::pin(async move { cdp::google_signed_in(port, &target, Duration::from_secs(5)).await })),
            now: Arc::new(ckanban_core::time::now_ms),
            idle_ms: IDLE_MS,
            start_timeout_ms: START_TIMEOUT_MS,
            close_timeout_ms: CLOSE_TIMEOUT_MS,
            poll_ms: POLL_MS,
        }
    }
}

/// `findChrome`: `CKANBAN_CHROME_BIN` (tests' stub), then the usual places.
pub fn find_chrome() -> Option<String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let candidates = [
        std::env::var("CKANBAN_CHROME_BIN").ok().filter(|s| !s.is_empty()),
        Some("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string()),
        Some(format!("{home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")),
        // Linux: Google Chrome's packages, then Chromium.
        Some("/opt/google/chrome/chrome".to_string()),
        Some("/usr/bin/google-chrome-stable".to_string()),
        Some("/usr/bin/google-chrome".to_string()),
        Some("/usr/bin/chromium".to_string()),
        Some("/usr/bin/chromium-browser".to_string()),
        Some("/snap/bin/chromium".to_string()),
    ];
    candidates.into_iter().flatten().find(|p| Path::new(p).exists())
}

/// The board's own Chrome copy for `bin`, or `bin` when it can't be made (logged; browsers still work, only the Dock
/// mix-up stays).
async fn real_own_bin(root: PathBuf, bin: String) -> String {
    // The copy is a Mac app folder (it fixes the Dock); elsewhere Chrome itself is used.
    if !ckanban_core::host::MAC {
        return bin;
    }
    let b = bin.clone();
    let made = tokio::task::spawn_blocking(move || super::own_chrome::ensure(&root, Path::new(&b))).await;
    match made {
        Ok(Ok(exe)) => exe.to_string_lossy().to_string(),
        Ok(Err(e)) => {
            eprintln!("board browsers: using Google Chrome itself, its own copy couldn't be made: {e}");
            bin
        }
        Err(_) => bin,
    }
}

/// `kill(pid, 0)`: alive, or alive but not ours (EPERM).
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: signal 0 only checks the process exists.
    let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Starts Chrome in its own session, its output dropped; a thread waits for it so it never stays a zombie.
fn spawn_detached(argv: &[String]) -> Result<u32, String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new(&argv[0]);
    cmd.args(&argv[1..]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    // SAFETY: setsid is async-signal-safe; nothing else runs between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}

async fn output(argv: &[&str]) -> String {
    let run = tokio::process::Command::new(argv[0]).args(&argv[1..]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(Duration::from_secs(10), run).await {
        Ok(Ok(o)) => String::from_utf8_lossy(&o.stdout).into_owned(),
        _ => String::new(),
    }
}

/// True when a ps command line has exactly `--user-data-dir=<dir>` (`hasDataDir`).
pub fn has_data_dir(cmd: &str, dir: &str) -> bool {
    let flag = format!("--user-data-dir={dir}");
    let b = cmd.as_bytes();
    let mut from = 0;
    while let Some(off) = cmd[from..].find(&flag) {
        let i = from + off;
        let end = i + flag.len();
        if (i == 0 || b[i - 1] == b' ') && (end == b.len() || b[end] == b' ' || b[end] == b'\n') {
            return true;
        }
        from = end;
    }
    false
}

/// Whether a process names this folder as its `--user-data-dir`: Chrome itself or one of its helpers, one of which
/// writes the cookie file. True when the process list can't be read: then nobody may touch the folder's files.
async fn real_folder_used(dir: PathBuf) -> bool {
    let list = if ckanban_core::host::MAC {
        output(&["/bin/ps", "-axww", "-o", "command="]).await
    } else {
        tokio::task::spawn_blocking(|| ckanban_core::procs::args_map().into_values().collect::<Vec<_>>().join("\n")).await.unwrap_or_default()
    };
    let dir = dir.to_string_lossy();
    list.trim().is_empty() || list.lines().any(|l| has_data_dir(l, &dir))
}

/// lsof -F output's listeners (`parseListeners`).
pub fn parse_listeners(text: &str, port: u16) -> (Vec<u32>, Vec<String>) {
    let mut pids: Vec<u32> = Vec::new();
    let mut addrs = Vec::new();
    for line in text.split('\n') {
        if let Some(p) = line.strip_prefix('p') {
            let n = js::number(&json!(p));
            if n > 0.0 && n.fract() == 0.0 && !pids.contains(&(n as u32)) {
                pids.push(n as u32);
            }
        } else if let Some(a) = line.strip_prefix('n') {
            addrs.push(a.to_string());
        }
    }
    let suffix = format!(":{port}");
    (pids, addrs.into_iter().filter(|a| a.ends_with(&suffix)).collect())
}

pub fn loopback(addr: &str) -> bool {
    LOOPBACK_RE.is_match(addr)
}

async fn real_owner(port: u16, dir: PathBuf) -> Result<PortOwner, String> {
    let text = if ckanban_core::host::MAC {
        output(&["/usr/sbin/lsof", "-nP", "-a", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpn"]).await
    } else {
        tokio::task::spawn_blocking(move || ckanban_core::procs::listeners_text(port)).await.unwrap_or_default()
    };
    let (pids, addrs) = parse_listeners(&text, port);
    if pids.is_empty() || addrs.is_empty() {
        return Err("nothing listens on its port".into());
    }
    if pids.len() > 1 {
        return Err("more than one program listens on its port".into());
    }
    if !addrs.iter().all(|a| loopback(a)) {
        return Err(format!("its port is open to other computers, not only this {MACHINE}"));
    }
    let cmd = if ckanban_core::host::MAC {
        output(&["/bin/ps", "-ww", "-o", "command=", "-p", &pids[0].to_string()]).await
    } else {
        ckanban_core::procs::args(pids[0]).unwrap_or_default()
    };
    let cmd = cmd.trim();
    if !has_data_dir(cmd, &dir.to_string_lossy()) {
        return Err("its port belongs to another program".into());
    }
    Ok(PortOwner { pid: pids[0], headless: HEADLESS_RE.is_match(cmd), own_copy: super::own_chrome::runs_copy(cmd) })
}

async fn real_chrome_major(bin: Option<String>) -> Option<String> {
    let bin = PathBuf::from(bin?);
    let plist = bin.parent()?.parent()?.join("Info.plist");
    let text = tokio::fs::read_to_string(plist).await.ok()?;
    PLIST_RE.captures(&text).map(|c| c[1].to_string())
}

/// A normal Mac Chrome user agent: the headless default says "HeadlessChrome", which some sites turn away.
pub fn user_agent(major: Option<&str>) -> String {
    format!("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{}.0.0.0 Safari/537.36", major.unwrap_or("140"))
}

/// The argv that starts Chrome for one data folder (`chromeArgs`). No automation flag (sites distrust it).
pub fn chrome_args(bin: &str, dir: &str, mode: Mode, major: Option<&str>, url: Option<&str>) -> Vec<String> {
    let mut a = vec![
        bin.to_string(),
        format!("--user-data-dir={dir}"),
        "--remote-debugging-port=0".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        // Logins are locked with a key of the board's own, not the Mac keychain's Chrome key: the board's copy of
        // Chrome (`own_chrome`) is signed for this Mac only, and the keychain would ask the user about it.
        "--use-mock-keychain".into(),
    ];
    // Every mode: they matter most with a window, and cost nothing hidden.
    a.extend(NO_SLOWDOWN.iter().map(|f| f.to_string()));
    if mode == Mode::Hidden {
        a.extend(["--headless=new".to_string(), format!("--user-agent={}", user_agent(major)), format!("--window-size={WINDOW}")]);
    }
    a.push(url.unwrap_or("about:blank").to_string());
    a
}

/// "Fatt Interior WhatsApp" from "fatt-interior-whatsapp" (`nameFromId`).
pub fn name_from_id(id: &str) -> String {
    let words = |w: &str| -> Option<&'static str> {
        Some(match w {
            "whatsapp" => "WhatsApp",
            "linkedin" => "LinkedIn",
            "youtube" => "YouTube",
            "tiktok" => "TikTok",
            "github" => "GitHub",
            "x" => "X",
            _ => return None,
        })
    };
    let joined = id
        .split('-')
        .filter(|w| !w.is_empty())
        .map(|w| match words(w) {
            Some(x) => x.to_string(),
            None => {
                let mut c = w.chars();
                let first = c.next().map(|f| f.to_uppercase().collect::<String>()).unwrap_or_default();
                first + c.as_str()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    slice16(&joined, NAME_MAX).to_string()
}

/// `slugFor`: lowercase, accents taken off (NFKD), anything else a dash, at most 40 characters.
pub fn slug_for(name: &str) -> String {
    let low = name.to_lowercase();
    let nfkd: String = icu_normalizer::DecomposingNormalizerBorrowed::new_nfkd().normalize(&low).into_owned();
    let mut out = String::new();
    let mut dash = false;
    for c in nfkd.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let cut: String = trimmed.chars().take(40).collect();
    let cut = cut.trim_end_matches('-');
    if cut.is_empty() { "browser".into() } else { cut.to_string() }
}

fn clean_name(name: &Value) -> Result<String, BrowserError> {
    let Value::String(s) = name else { return Err(err(400, "Give the browser a name.")) };
    let clean = slice16(trim(&js::squash_spaces(s)), NAME_MAX).to_string();
    if clean.is_empty() {
        return Err(err(400, "Give the browser a name."));
    }
    Ok(clean)
}

/// `cleanStartUrl`: a web address (https added when it has no scheme), or None for null/"".
pub fn clean_start_url(v: &Value) -> Result<Option<String>, BrowserError> {
    let s = match v {
        Value::Null => return Ok(None),
        Value::String(s) if s.is_empty() => return Ok(None),
        Value::String(s) => trim(s).to_string(),
        _ => return Err(err(400, "The start page must be a web address.")),
    };
    let full = if js::has_scheme(&s) { s } else { format!("https://{s}") };
    match js::parse_url(&full) {
        Some(u) if u.scheme() == "https" || u.scheme() == "http" => Ok(Some(u.to_string())),
        _ => Err(err(400, "The start page must be a web address, like web.whatsapp.com.")),
    }
}

/// The fields a PATCH may change (each None when the request leaves it out).
#[derive(Debug, Clone, Copy, Default)]
pub struct BrowserChange<'a> {
    pub name: Option<&'a Value>,
    pub keep_running: Option<&'a Value>,
    pub start_url: Option<&'a Value>,
    pub note: Option<&'a Value>,
    pub sharing: Option<&'a Value>,
    pub default: Option<&'a Value>,
    pub in_app: Option<&'a Value>,
}

/// Who holds a browser, for the card's "Used now by": a task's run or a huddle helper working on a task.
#[derive(Debug, Clone, PartialEq)]
pub struct Holder {
    /// "task", "chat", "trip" (a teammate's visit from the Chat page: a chat that may wait), "huddle" or "web" (the user's own browser on a ticket, `web_tab.rs`; `id` is the ticket).
    pub kind: &'static str,
    pub slug: String,
    /// Chat id or ticket id (the host ticket for a huddle).
    pub id: String,
}

impl Holder {
    pub fn to_json(&self) -> Value {
        json!({ "kind": self.kind, "slug": self.slug, "id": self.id })
    }
}

/// The ticket's live picture of its run's tab (`live_tab`).
#[derive(Debug, Clone, PartialEq)]
pub struct LiveTab {
    /// The board browser: id and name.
    pub id: String,
    pub name: String,
    /// The tab's address and title now.
    pub url: String,
    pub title: String,
    pub jpeg: Vec<u8>,
}

/// A run's right to claim some browsers (`grant`), proven by its secret.
#[derive(Debug, Clone)]
struct Grant {
    token: String,
    ids: HashSet<String>,
    holder: Holder,
    /// The tabs they worked in so far, the newest last (at most `TABS_MAX`): the ticket's open pages.
    tabs: Vec<(String, String)>,
}

pub(super) fn new_token() -> String {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).expect("random bytes");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A window that waits for the task using its browser (`open_window_as`).
#[derive(Debug, Clone)]
struct PendingWindow {
    /// The sign-in window (without a debugging port), else the normal one.
    plain: bool,
    page: Option<String>,
    /// The paused run it is for (its lease key): the window is dropped when that run ends.
    by: Option<String>,
}

/// Live state that isn't saved, plus the saved lists.
#[derive(Default)]
struct State {
    browsers: Vec<BoardBrowser>,
    /// Insertion order kept (Bun's object order).
    running: Vec<(String, Runtime)>,
    /// Per browser: the runs holding it now (lease key) and when each last made a browser call.
    leases: HashMap<String, HashMap<String, f64>>,
    /// Per lease key: the browsers that run may claim, with its secret (kept in memory only).
    grants: HashMap<String, Grant>,
    idle_since: HashMap<String, f64>,
    empty_ticks: HashMap<String, u32>,
    /// Per browser with a window: its tabs and addresses (`tab_sig`) and since when it has been signed in with that
    /// window unused (`calm_since`).
    calm: HashMap<String, (String, f64)>,
    misses: HashMap<String, u32>,
    /// Per browser: a window asked for while a task uses it; it opens once that task is done.
    pending: HashMap<String, PendingWindow>,
    errors: HashMap<String, String>,
    busy: HashMap<String, &'static str>,
    /// Every Chrome the board drove, until it has ended: also one just started, and one that stopped answering its port
    /// and left `running`.
    chromes: HashSet<u32>,
    retry: HashMap<String, (f64, u32)>,
    checked_at: HashMap<String, String>,
    out_ticks: HashMap<String, u32>,
    login_tab: HashMap<String, String>,
    /// "<id> <site>" -> the tab of the open window that showed that site's login page: signed in by hand once it
    /// shows the site signed in.
    hand_wait: HashMap<String, String>,
    /// Running from Google Chrome itself, started before the board had its own copy: moved over once nothing uses it.
    old_bin: HashSet<String>,
    /// The user allows picking their own Chrome (Claude in Chrome) for a task (`ownChrome`, off by default).
    own_chrome: bool,
    /// The one-time setup that gave every browser its sharing and the list its default (`setup`): 0 until it ran.
    setup: u64,
    /// Sign-in pauses by lease key (`sign_in_pause.rs`): a run's tab reached a sign-in page and it waits for the user.
    pauses: HashMap<String, Pause>,
    /// Per browser: the user's plain window (no debugging port), open now (`plain_window.rs`).
    plain: HashMap<String, PlainWindow>,
    /// Per browser: the Chrome (port, path) whose normal window has its sign-in switch running (`sign_in_switch.rs`).
    guards: HashMap<String, (u16, String)>,
    /// Per browser: tabs the runs' tools said they work in (`report_tab`), so the sign-in switch never touches them.
    /// Forgotten when the browser stops (tab ids end with their Chrome).
    task_tabs: HashMap<String, HashSet<String>>,
}

impl State {
    fn get(&self, id: &str) -> Option<&BoardBrowser> {
        self.browsers.iter().find(|b| b.id == id)
    }
    fn get_mut(&mut self, id: &str) -> Option<&mut BoardBrowser> {
        self.browsers.iter_mut().find(|b| b.id == id)
    }
    fn rt(&self, id: &str) -> Option<&Runtime> {
        self.running.iter().find(|(k, _)| k == id).map(|(_, r)| r)
    }
    fn set_rt(&mut self, id: &str, rt: Runtime) {
        self.chromes.extend(rt.pid);
        match self.running.iter_mut().find(|(k, _)| k == id) {
            Some(e) => e.1 = rt,
            None => self.running.push((id.to_string(), rt)),
        }
    }
    fn del_rt(&mut self, id: &str) {
        self.running.retain(|(k, _)| k != id);
    }
    fn in_use(&self, id: &str) -> usize {
        self.leases.get(id).map_or(0, HashMap::len)
    }
    /// The runs holding `id` that aren't waiting in a sign-in pause on it (a paused run doesn't keep its window shut).
    fn in_use_unpaused(&self, id: &str) -> usize {
        self.leases.get(id).map_or(0, |l| l.keys().filter(|k| !self.paused_on(k, id)).count())
    }
    /// The run `key` waits in a sign-in pause on browser `id`.
    fn paused_on(&self, key: &str, id: &str) -> bool {
        self.pauses.get(key).is_some_and(|p| p.browser == id && p.state == PauseState::Waiting)
    }
    fn to_json(&self) -> Value {
        let mut running = Map::new();
        for (k, r) in &self.running {
            running.insert(k.clone(), r.to_json());
        }
        json!({
            "browsers": self.browsers.iter().map(|b| Value::Object(b.to_json())).collect::<Vec<_>>(),
            "running": Value::Object(order_map(running)),
            "ownChrome": self.own_chrome,
            "setup": self.setup,
        })
    }
}

/// The setup version `init` brings an older `board-browsers.json` up to (`setup`).
pub const SETUP_VERSION: u64 = 1;
/// The browser a new install, or a list with only WhatsApp browsers, gets as its default.
pub const EVERYDAY: &str = "Everyday";

/// Keeps exactly one default in a list that isn't empty: the first one marked, else the first shared browser, else
/// the first. True when it changed something.
pub fn fix_default(list: &mut [BoardBrowser]) -> bool {
    let marked: Vec<usize> = list.iter().enumerate().filter(|(_, b)| b.default).map(|(i, _)| i).collect();
    if marked.len() == 1 {
        return false;
    }
    if marked.len() > 1 {
        for &i in &marked[1..] {
            list[i].default = false;
        }
        return true;
    }
    let Some(i) = list.iter().position(|b| b.sharing == Sharing::Shared).or(if list.is_empty() { None } else { Some(0) }) else { return false };
    list[i].default = true;
    true
}

/// A browser's note from a request: text, spaces squashed, at most `NOTE_MAX` characters; null or "" clears it.
fn clean_note(v: &Value) -> Result<String, BrowserError> {
    match v {
        Value::Null => Ok(String::new()),
        Value::String(s) => Ok(slice16(trim(&js::squash_spaces(s)), super::chromes::NOTE_MAX).to_string()),
        _ => Err(err(400, "The note must be text.")),
    }
}

fn clean_sharing(v: &Value) -> Result<Sharing, BrowserError> {
    Sharing::parse(v).ok_or_else(|| err(400, "Sharing must be \"shared\" or \"single\"."))
}

fn now_iso() -> String {
    ckanban_core::time::iso(ckanban_core::time::now_ms())
}

/// Told when a signed-in browser is seen logged out: (id, name, site).
pub type LoggedOut = Arc<dyn Fn(&str, &str, Option<&str>) + Send + Sync>;
/// Told when a browser that was logged out of a site is seen signed in there again: (id, site).
pub type SignedIn = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// Whether a run (its lease key and holder) has its turn on a one-at-a-time browser (id): the device queue's hold of
/// the device named as the browser's id (`Browsers` plugs the device queue in). Not set: every claim is let through.
pub type TurnCheck = Arc<dyn Fn(&str, &Holder, &str) -> bool + Send + Sync>;
/// Whether a board (slug) may use a board browser (id): Err(the refusal) when it isn't on the board's list.
pub type BoardCheck = Arc<dyn Fn(&str, &str) -> Result<(), String> + Send + Sync>;

/// Refused claim on a one-at-a-time browser the run hasn't taken.
pub fn not_your_turn(name: &str, id: &str, huddle: bool) -> String {
    if huddle {
        return format!("\"{name}\" is a browser for one task at a time, and another task has it now. A teammate in a huddle can't wait in line for it: try again later, or work on without it and say so.");
    }
    format!(
        "\"{name}\" is a browser for one task at a time, and this task doesn't have it now. Take it first with the ckanban take_devices tool ([\"{id}\"]); if another task has it, the call waits and you keep your place in line. Then try again, and let go with release_devices when you are done."
    )
}

pub struct BoardBrowsers {
    root: PathBuf,
    pub dir: PathBuf,
    state: Mutex<State>,
    /// One start, close or switch at a time per browser: a lock per browser and how many wait for it.
    ops: Ops,
    on_change: Arc<dyn Fn() + Send + Sync>,
    on_logged_out: Mutex<Option<LoggedOut>>,
    on_signed_in: Mutex<Option<SignedIn>>,
    turn: Mutex<Option<TurnCheck>>,
    /// The board's browser list, held to on every grant and claim (`set_board_check`).
    board_check: Mutex<Option<BoardCheck>>,
    /// True once `init` has run the one-time setup and fixed the default: a run's browser plan waits for it
    /// (`wait_ready`), so the first runs after a start don't read a list without its default or opt-in.
    ready: tokio::sync::watch::Sender<bool>,
    d: BrowserDeps,
    ticking: AtomicBool,
    stopped: AtomicBool,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// What the board does when a sign-in pause changes, waits 2 minutes or runs out (`set_pause_hooks`).
    pause_hooks: Mutex<PauseHooks>,
    /// Wakes the runs' tools waiting in a sign-in pause.
    pause_wake: tokio::sync::Notify,
    /// Wakes what waits for a plain window (its watcher, and tasks waiting for the browser).
    plain_wake: tokio::sync::Notify,
    /// A ticket's title by (board, ticket), for the sign-in switch's page (`set_title_of`).
    title_of: Mutex<Option<TitleOf>>,
}

/// A ticket's title by (board slug, ticket id); None when it can't be read.
pub type TitleOf = Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;

impl BoardBrowsers {
    pub fn new(root: &Path, on_change: Arc<dyn Fn() + Send + Sync>, deps: BrowserDeps) -> Arc<Self> {
        let mut state = load(&root.join(STATE_FILE));
        let dir = root.join(BROWSERS_DIR);
        plain::hold_marked(&mut state, &dir, (deps.now)());
        Arc::new(BoardBrowsers {
            root: root.to_path_buf(),
            dir,
            state: Mutex::new(state),
            ops: Mutex::new(HashMap::new()),
            on_change,
            on_logged_out: Mutex::new(None),
            on_signed_in: Mutex::new(None),
            turn: Mutex::new(None),
            board_check: Mutex::new(None),
            ready: tokio::sync::watch::channel(false).0,
            d: deps,
            ticking: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            timer: Mutex::new(None),
            pause_hooks: Mutex::new(PauseHooks::default()),
            pause_wake: tokio::sync::Notify::new(),
            plain_wake: tokio::sync::Notify::new(),
            title_of: Mutex::new(None),
        })
    }

    pub fn set_on_signed_in(&self, f: SignedIn) {
        *self.on_signed_in.lock() = Some(f);
    }

    pub fn set_on_logged_out(&self, f: LoggedOut) {
        *self.on_logged_out.lock() = Some(f);
    }

    /// Waits until `init` has run the one-time setup (default, sharing, own-Chrome opt-in), at most `limit` (a board
    /// whose `init` never runs, as in some tests, goes on after it).
    pub async fn wait_ready(&self, limit: Duration) {
        let mut rx = self.ready.subscribe();
        let _ = tokio::time::timeout(limit, rx.wait_for(|r| *r)).await;
    }

    /// How the sign-in switch's page reads a waiting task's title.
    pub fn set_title_of(&self, f: TitleOf) {
        *self.title_of.lock() = Some(f);
    }

    /// How a claim on a one-at-a-time browser checks the run's turn (the device queue).
    pub fn set_turn_check(&self, f: TurnCheck) {
        *self.turn.lock() = Some(f);
    }

    /// How a board's browser list is checked (`Browsers::check_board_browser`): every grant leaves out and every
    /// claim refuses a browser outside the list of the run's board.
    pub fn set_board_check(&self, f: BoardCheck) {
        *self.board_check.lock() = Some(f);
    }

    /// The run's board (`holder.slug`) may use this browser; called with no state lock held.
    fn on_board_list(&self, slug: &str, id: &str) -> Result<(), String> {
        let check = self.board_check.lock().clone();
        check.map_or(Ok(()), |f| f(slug, id))
    }

    /// The browser's data folder; never anything outside `browsers/`, whatever the id.
    pub fn folder(&self, id: &str) -> Result<PathBuf, BrowserError> {
        if !valid_browser_id(id) {
            return Err(err(400, "That isn't a board browser's id."));
        }
        Ok(self.dir.join(id))
    }

    /// Written under the lock (a small file), so the file order is the state order.
    fn save_locked(&self, s: &State) {
        let file = self.root.join(STATE_FILE);
        if let Err(e) = write_json(&file, &s.to_json(), formats::BOARD_BROWSERS) {
            eprintln!("board browsers: can't write {}: {e}", file.display());
        }
    }

    fn save(&self) {
        {
            let s = self.state.lock();
            self.save_locked(&s);
        }
        (self.on_change)();
    }

    pub fn get(&self, id: &str) -> Option<BoardBrowser> {
        self.state.lock().get(id).cloned()
    }

    /// The Chromes the board drives now. Not the user's plain windows: no AI works there.
    pub fn pids(&self) -> Vec<u32> {
        self.state.lock().running.iter().filter_map(|(_, r)| r.pid).filter(|p| *p > 1).collect()
    }

    /// Every Chrome the board drove that hasn't ended, also one just started or one it lost touch with.
    pub fn live_pids(&self) -> Vec<u32> {
        let mut s = self.state.lock();
        s.chromes.retain(|p| *p > 1 && (self.d.alive)(*p));
        s.chromes.iter().copied().collect()
    }

    pub fn ids(&self) -> Vec<String> {
        self.state.lock().browsers.iter().map(|b| b.id.clone()).collect()
    }

    /// Whether a shared device's name only means a board browser several tasks use at once, each in its own tab
    /// ("chrome-" and its id, a name AIs made up): nobody has to wait for a turn there.
    pub fn needs_no_turn(&self, device: &str) -> bool {
        device.strip_prefix("chrome-").and_then(|id| self.get(id)).is_some_and(|b| b.sharing == Sharing::Shared)
    }

    /// Every browser as (id, is the default), in list order (what a run's browser plan reads).
    pub fn list_defaults(&self) -> Vec<(String, bool)> {
        self.state.lock().browsers.iter().map(|b| (b.id.clone(), b.default)).collect()
    }

    /// The sites a browser is signed in to, as a run's prompt names them: signed in by hand (newest first), then
    /// pages the sign-in check saw signed in, then copied logins (by name); a site its sign-in check now sees
    /// logged out is left out. Site names only, never a cookie. Blocking: reads the browser's small copied-logins
    /// record (no cookie store is opened), so call it off the async path.
    pub fn signed_in_sites(&self, id: &str) -> Vec<String> {
        let Some(b) = self.get(id) else { return Vec::new() };
        let copied = self.folder(id).map(|f| super::login_copy::read_record(&f)).unwrap_or_default();
        signed_in_sites_of(&b, copied.keys())
    }

    pub fn in_use(&self, id: &str) -> usize {
        self.state.lock().in_use(id)
    }

    /// The browser "Any board browser" starts in; None only while the list is empty.
    pub fn default_id(&self) -> Option<String> {
        self.state.lock().browsers.iter().find(|b| b.default).map(|b| b.id.clone())
    }

    /// Whether tasks may pick the user's own Chrome (Claude in Chrome).
    pub fn own_chrome(&self) -> bool {
        self.state.lock().own_chrome
    }

    /// Switches the own-Chrome opt-in. Picks of the user's Chrome already saved stay as they are when it goes off.
    pub fn set_own_chrome(&self, v: &Value) -> Result<(), BrowserError> {
        let Value::Bool(on) = v else { return Err(err(400, "ownChrome must be true or false.")) };
        {
            let mut s = self.state.lock();
            s.own_chrome = *on;
            self.save_locked(&s);
        }
        (self.on_change)();
        Ok(())
    }

    fn note(&self, id: &str, what: &str) {
        let label = self.state.lock().get(id).map(|b| format!("{} ({id})", b.name)).unwrap_or_else(|| id.to_string());
        (self.d.log)(&format!("[browsers] {label}: {what}"));
    }

    /// `{browsers: [...views], chrome: {installed, message}}` (`view`).
    pub fn view(&self) -> (Vec<Value>, Value) {
        let installed = (self.d.chrome_bin)().is_some();
        let s = self.state.lock();
        let list = s
            .browsers
            .iter()
            .map(|b| {
                let mut m = b.to_json();
                let state = if s.plain.contains_key(&b.id) { "visible" } else { s.busy.get(&b.id).copied().or_else(|| s.rt(&b.id).map(|r| r.mode.word())).unwrap_or("stopped") };
                m.insert("state".into(), json!(state));

                let (sign, site, at) = match &b.check {
                    None => ("Not checked", Value::Null, Value::Null),
                    Some(c) => {
                        let at = s.rt(&b.id).and(s.checked_at.get(&b.id)).filter(|x| !x.is_empty()).cloned().unwrap_or_else(|| c.at.clone());
                        if c.state == "out" { ("Needs sign-in", json!(c.site), json!(at)) } else { ("Signed in", Value::Null, json!(at)) }
                    }
                };
                m.insert("inApp".into(), json!(b.in_app));
                m.remove("handSignIns");
                let hand: Vec<Value> = b.hand.iter().rev().map(|(site, at)| json!({ "site": site, "at": at, "loggedOut": hand_logged_out(b, site) })).collect();
                m.insert("signedInByHand".into(), Value::Array(hand));
                m.insert("signIn".into(), json!(sign));
                m.insert("signInSite".into(), site);
                m.insert("checkedAt".into(), at);
                // A page the user opened on no ticket is their own: no task's, and nothing to name.
                let own = |k: &str| s.grants.get(k).is_some_and(|g| g.holder.kind == "web" && g.holder.slug.is_empty());
                let mut keys: Vec<&String> = s.leases.get(&b.id).map(|l| l.keys().filter(|k| !own(k)).collect()).unwrap_or_default();
                m.insert("inUse".into(), json!(keys.len()));
                keys.sort();
                let holders: Vec<Value> = keys.into_iter().filter_map(|k| Some((k, s.grants.get(k)?))).map(|(k, g)| {
                    let mut h = g.holder.to_json();
                    // It waits for the user to sign in: a queued window doesn't wait for it.
                    if s.paused_on(k, &b.id) {
                        h["paused"] = json!(true);
                    }
                    h
                }).collect();
                // The window without AI: since when, and the tasks waiting for it (they hold the browser; titles are
                // added by `browsers_view`).
                let plain = s.plain.get(&b.id).map_or(Value::Null, |p| json!({ "since": ckanban_core::time::iso(p.since.max(0.0)), "closing": p.done, "app": p.app.is_some(), "waiting": holders.clone() }));
                m.insert("plainWindow".into(), plain);
                m.insert("holders".into(), Value::Array(holders));
                m.insert("signInPending".into(), json!(s.pending.get(&b.id).is_some_and(|p| p.plain)));
                m.insert("signInWaits".into(), json!(s.pauses.values().filter(|p| p.browser == b.id && p.state == PauseState::Waiting).count()));
                m.insert("windowPending".into(), json!(s.pending.contains_key(&b.id)));
                m.insert("error".into(), json!(s.errors.get(&b.id)));
                m.insert("folder".into(), json!(self.dir.join(&b.id).to_string_lossy()));
                Value::Object(m)
            })
            .collect();
        let chrome = json!({
            "installed": installed,
            "message": if installed { Value::Null } else { json!("Board browsers need Google Chrome. Install it from google.com/chrome, then come back here.") },
        });
        (list, chrome)
    }

    /// One start, close or switch at a time per browser (`serial`).
    async fn serial<T>(self: &Arc<Self>, id: &str, f: impl std::future::Future<Output = T>) -> T {
        let lock = {
            let mut ops = self.ops.lock();
            let e = ops.entry(id.to_string()).or_insert_with(|| (Arc::new(tokio::sync::Mutex::new(())), 0));
            e.1 += 1;
            e.0.clone()
        };
        let out = {
            let _g = lock.lock().await;
            f.await
        };
        let mut ops = self.ops.lock();
        if let Some(e) = ops.get_mut(id) {
            e.1 -= 1;
            if e.1 == 0 {
                ops.remove(id);
            }
        }
        out
    }

    fn op_running(&self, id: &str) -> bool {
        self.ops.lock().contains_key(id)
    }

    // --- Startup -------------------------------------------------------------------------------------

    /// Adopts every folder in `browsers/` as a board browser, re-adopts Chromes still running from before a restart
    /// (Bun's or this board's), and starts the keep-running ones (`init`).
    pub async fn init(self: &Arc<Self>) {
        let _ = tokio::fs::create_dir_all(&self.dir).await;
        set_mode(&self.dir, 0o700);
        let mut names: Vec<String> = match std::fs::read_dir(&self.dir) {
            Ok(rd) => rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).filter_map(|e| e.file_name().into_string().ok()).collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        let mut changed = false;
        {
            let mut s = self.state.lock();
            let mut folders = HashSet::new();
            for name in names.iter().filter(|n| valid_browser_id(n)) {
                folders.insert(name.clone());
                if s.get(name).is_some() {
                    continue;
                }
                let dir = self.dir.join(name);
                s.browsers.push(BoardBrowser {
                    id: name.clone(),
                    name: name_from_id(name),
                    created_at: now_iso(),
                    last_used_at: None,
                    last_site: None,
                    keep_running: false,
                    // A folder with saved cookies was used and closed before: count it as signed in.
                    signed_in: dir.join("Default").join("Cookies").exists(),
                    start_url: name.contains("whatsapp").then(|| "https://web.whatsapp.com/".to_string()),
                    check: None,
                    sites: None,
                    hand: Map::new(),
                    note: String::new(),
                    sharing: default_sharing(name, &name_from_id(name)),
                    default: false,
                    in_app: true,
                });
                changed = true;
            }
            // A browser whose folder is gone (removed by hand) is forgotten.
            let before = s.browsers.len();
            s.browsers.retain(|b| folders.contains(&b.id));
            if s.browsers.len() != before {
                changed = true;
            }
            let known: HashSet<String> = s.browsers.iter().map(|b| b.id.clone()).collect();
            s.running.retain(|(k, _)| known.contains(k));
        }
        // The one-time setup and the default first (no Chrome is asked anything): runs wait for this, not for the
        // Chromes below to be picked up again.
        if self.setup().await {
            changed = true;
        }
        if fix_default(&mut self.state.lock().browsers) {
            changed = true;
        }
        if changed {
            self.save();
            changed = false;
        }
        self.ready.send_replace(true);
        // Sign-in windows the last board left: in the background, each browser held until its own is settled.
        let left: Vec<(String, bool)> = self.state.lock().plain.iter().map(|(id, p)| (id.clone(), p.app.is_some())).collect();
        for (id, app) in left {
            let me = self.clone();
            tokio::spawn(async move { if app { me.recover_in_app(&id).await } else { me.recover_plain(&id).await } });
        }
        for id in self.ids() {
            if self.signing_in(&id) {
                continue;
            }
            let was = self.state.lock().rt(&id).is_some();
            let live = self.adopt(&id).await;
            if live {
                let mode = self.state.lock().rt(&id).map(|r| r.mode);
                self.state.lock().idle_since.insert(id.clone(), (self.d.now)());
                self.note(&id, &format!("picked up again after the board started ({})", if mode == Some(Mode::Visible) { "window open" } else { "hidden" }));
            }
            if was != live {
                changed = true;
            }
        }
        if changed {
            self.save();
        }
        let keep: Vec<String> = {
            let s = self.state.lock();
            s.browsers.iter().filter(|b| b.keep_running && s.rt(&b.id).is_none()).map(|b| b.id.clone()).collect()
        };
        for id in keep {
            let me = self.clone();
            tokio::spawn(async move { me.keep_alive(&id).await });
        }
        self.move_to_own_copy();
    }

    /// The one-time setup (`SETUP_VERSION`) of a list saved before browsers had a default, a sharing mode and the
    /// own-Chrome opt-in, or of a new install. Sharing needs nothing here: a browser saved without one reads as single
    /// for WhatsApp, shared otherwise (`default_sharing`). The default is the first browser that isn't WhatsApp, else a
    /// new empty "Everyday" browser (its folder only: Chrome doesn't start). The opt-in goes on when a board, schedule
    /// or ticket already picks one of the user's Chromes (kind chrome or ask), so those picks stay valid; picks are
    /// never changed. Runs once: the file then says `setup: 1`. The look through every board's files runs once, on the
    /// blocking pool. True when it changed the state.
    async fn setup(self: &Arc<Self>) -> bool {
        if self.state.lock().setup >= SETUP_VERSION {
            return false;
        }
        let root = self.root.clone();
        let chrome = tokio::task::spawn_blocking(move || super::browser_setup::chrome_picked(&root)).await.unwrap_or(false);
        let mut s = self.state.lock();
        if !s.browsers.iter().any(|b| b.default) {
            match s.browsers.iter().position(|b| !is_whatsapp(&b.id, &b.name)) {
                Some(i) => s.browsers[i].default = true,
                None => match self.make_everyday(&s) {
                    Ok(b) => {
                        (self.d.log)(&format!("[browsers] {EVERYDAY} ({}): made as the default board browser", b.id));
                        s.browsers.push(b);
                    }
                    Err(e) => eprintln!("board browsers: can't make the {EVERYDAY} browser: {e}"),
                },
            }
        }
        if chrome && !s.own_chrome {
            s.own_chrome = true;
            (self.d.log)("[browsers] own Chrome allowed: a board, schedule or ticket already picks one");
        }
        s.setup = SETUP_VERSION;
        true
    }

    /// The empty "Everyday" default browser: its record and its folder (mode 0700); Chrome isn't started.
    fn make_everyday(&self, s: &State) -> std::io::Result<BoardBrowser> {
        let base = slug_for(EVERYDAY);
        let mut id = base.clone();
        let mut n = 2;
        while s.get(&id).is_some() || self.dir.join(&id).exists() {
            id = format!("{base}-{n}");
            n += 1;
        }
        std::fs::create_dir_all(&self.dir)?;
        set_mode(&self.dir, 0o700);
        mkdir_private(&self.dir.join(&id))?;
        // No browser is named "Everyday" here: one would not be WhatsApp, so it would have become the default.
        Ok(BoardBrowser {
            name: EVERYDAY.to_string(),
            id,
            created_at: now_iso(),
            last_used_at: None,
            last_site: None,
            keep_running: false,
            signed_in: false,
            start_url: None,
            check: None,
            sites: None,
            hand: Map::new(),
            note: String::new(),
            sharing: Sharing::Shared,
            default: true,
            in_app: true,
        })
    }

    /// Hidden browsers still running from Google Chrome itself (started before the board had its own copy) are closed
    /// cleanly and started again from the copy, so the Dock's Chrome icon never wakes them. One in use by a run, or
    /// with a window open, is left alone: it moves the next time it starts.
    fn move_to_own_copy(self: &Arc<Self>) {
        let ids: Vec<String> = {
            let s = self.state.lock();
            s.old_bin.iter().filter(|id| s.in_use(id) == 0 && !s.plain.contains_key(*id) && s.rt(id).is_some_and(|r| r.mode == Mode::Hidden)).cloned().collect()
        };
        if ids.is_empty() || (self.d.chrome_bin)().and_then(|b| super::own_chrome::app_of(Path::new(&b))).is_none() {
            return;
        }
        for id in ids {
            let me = self.clone();
            tokio::spawn(async move {
                let closed = me
                    .serial(&id, async {
                        if me.in_use(&id) > 0 || me.signing_in(&id) || !me.state.lock().old_bin.contains(&id) {
                            return false;
                        }
                        me.close_now(&id, "moving to the board's own copy of Chrome").await.unwrap_or(false)
                    })
                    .await;
                if closed {
                    me.state.lock().old_bin.remove(&id);
                    me.keep_alive(&id).await;
                }
            });
        }
    }

    /// A Chrome on this folder that already runs: used when its port checks out (`adopt`). A port that fails a check
    /// is never used or closed by the board.
    async fn adopt(self: &Arc<Self>, id: &str) -> bool {
        let dir = self.dir.join(id);
        let pf = cdp::read_port_file(&dir).await;
        let pf = match pf {
            Some(pf) if (self.d.matches)(pf.clone()).await => pf,
            _ => {
                self.state.lock().del_rt(id);
                return false;
            }
        };
        match (self.d.owner)(pf.port, dir).await {
            Err(e) => {
                let mut s = self.state.lock();
                s.del_rt(id);
                s.errors.insert(id.to_string(), format!("Its Chrome is running but the board can't use it: {e}."));
                false
            }
            Ok(owner) => {
                let mut s = self.state.lock();
                let started_at = s.rt(id).map(|r| r.started_at.clone()).unwrap_or_else(now_iso);
                let mode = if owner.headless { Mode::Hidden } else { Mode::Visible };
                if owner.own_copy {
                    s.old_bin.remove(id);
                } else {
                    s.old_bin.insert(id.to_string());
                }
                s.set_rt(id, Runtime { pid: Some(owner.pid), port: pf.port, path: pf.path, mode, started_at });
                true
            }
        }
    }

    /// The upkeep timer, every `TICK_MS`.
    pub fn start(self: &Arc<Self>) {
        let mut t = self.timer.lock();
        if t.is_some() {
            return;
        }
        let me = Arc::downgrade(self);
        *t = Some(tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_millis(TICK_MS));
            every.tick().await;
            loop {
                every.tick().await;
                let Some(me) = me.upgrade() else { return };
                me.tick().await;
            }
        }));
    }

    /// The board stops: board browsers are left running (detached), so no close can be cut short and no login is
    /// lost; the next daemon adopts them.
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(t) = self.timer.lock().take() {
            t.abort();
        }
    }

    // --- Start and close ----------------------------------------------------------------------------

    /// Running and checked, in any mode; started hidden otherwise. Its port (`ensure`).
    pub async fn ensure(self: &Arc<Self>, id: &str) -> Result<u16, BrowserError> {
        if self.get(id).is_none() {
            return Err(err(404, NO_SUCH));
        }
        // The user's plain window has the profile: wait for it (never a second Chrome on the folder).
        self.wait_plain(id, plain::PLAIN_TASK_WAIT).await?;
        self.serial(id, async {
            if self.signing_in(id) {
                return Err(err(409, format!("{SIGNING_IN} Wait a minute or two, then try the same step again; don't use another browser in its place.")));
            }
            let has = self.state.lock().rt(id).is_some();
            if has && self.adopt(id).await
                && let Some(rt) = self.state.lock().rt(id) {
                    return Ok(rt.port);
                }
            self.launch(id, Mode::Hidden, None, "for a task").await.map(|r| r.port)
        })
        .await
    }

    /// `why`: plain words for daemon.log ("for a task", "keep running", "for sign-in").
    async fn launch(self: &Arc<Self>, id: &str, mode: Mode, url: Option<String>, why: &str) -> Result<Runtime, BrowserError> {
        // Removed while this waited its turn: never start Chrome on a folder being deleted.
        if self.get(id).is_none() {
            return Err(err(404, "This browser was removed in the Browsers window."));
        }
        let Some(bin) = (self.d.chrome_bin)() else {
            return Err(err(409, format!("Google Chrome isn't installed on this {MACHINE}. Board browsers need it: install it from google.com/chrome.")));
        };
        let bin = (self.d.own_bin)(self.root.clone(), bin).await;
        let dir = self.folder(id)?;
        self.state.lock().busy.insert(id.to_string(), "starting");
        (self.on_change)();
        let r = self.launch_inner(id, mode, url, why, &bin, &dir).await;
        match &r {
            Ok(_) => {}
            Err(e) => {
                self.state.lock().errors.insert(id.to_string(), e.message.clone());
                self.note(id, &format!("could not start ({why}): {}", e.message));
            }
        }
        self.state.lock().busy.remove(id);
        self.save();
        r
    }

    async fn launch_inner(self: &Arc<Self>, id: &str, mode: Mode, url: Option<String>, why: &str, bin: &str, dir: &Path) -> Result<Runtime, BrowserError> {
        let _ = tokio::fs::create_dir_all(&self.dir).await;
        let _ = tokio::fs::create_dir_all(dir).await;
        set_mode(dir, 0o700);
        // Already running on this folder (outside the board, or not yet adopted): use it if it checks out.
        if self.adopt(id).await {
            self.state.lock().errors.remove(id);
            let rt = self.state.lock().rt(id).cloned().expect("adopted");
            self.note(id, &format!("already running outside the board: picked up ({}, {why})", if rt.mode == Mode::Visible { "window open" } else { "hidden" }));
            return Ok(rt);
        }
        if self.lock_holder(dir).is_some() {
            return Err(err(409, "This browser is already open outside the board. Quit that Chrome window, then try again."));
        }
        // A sign-in window that ended without the board (its Chrome refused to quit, then did).
        self.settle_marked(id, dir).await;
        // A port file left from an earlier start would point at a dead or someone else's port.
        let _ = tokio::fs::remove_file(dir.join(PORT_FILE)).await;
        let folder = dir.to_path_buf();
        if !tokio::task::spawn_blocking(move || super::no_apps::block(&folder)).await.unwrap_or(false) {
            self.note(id, "its settings couldn't be changed: a mail link may open the mail app");
        }
        let major = (self.d.chrome_major)().await;
        let argv = chrome_args(bin, &dir.to_string_lossy(), mode, major.as_deref(), url.as_deref());
        let pid = (self.d.spawn)(&argv).map_err(|e| err(502, format!("Chrome couldn't start: {e}")))?;
        self.state.lock().chromes.insert(pid);
        // Timeouts go by the real clock (now() is the board's, for idle times).
        let deadline = Instant::now() + Duration::from_millis(self.d.start_timeout_ms);
        let mut found = None;
        while Instant::now() < deadline {
            if let Some(pf) = cdp::read_port_file(dir).await
                && (self.d.matches)(pf.clone()).await {
                    found = Some(pf);
                    break;
                }
            if !(self.d.alive)(pid) {
                return Err(err(502, format!("Chrome closed right after it started. Try again; if it keeps happening, restart the {MACHINE}.")));
            }
            tokio::time::sleep(Duration::from_millis(self.d.poll_ms)).await;
        }
        let Some(pf) = found else { return Err(err(504, "Chrome didn't start in time. Try again in a minute.")) };
        let owner = (self.d.owner)(pf.port, dir.to_path_buf()).await;
        let bad = match &owner {
            Err(e) => Some(e.clone()),
            Ok(o) if o.pid != pid => Some("another program answered on its port".to_string()),
            Ok(_) => None,
        };
        if let Some(why_not) = bad {
            // Ours by the port file, but not safe to use: close it cleanly and refuse.
            let _ = (self.d.close)(pf).await;
            self.wait_gone(Some(pid), dir).await;
            return Err(err(502, format!("Chrome started but the board won't use it: {why_not}.")));
        }
        let rt = Runtime { pid: Some(pid), port: pf.port, path: pf.path, mode, started_at: now_iso() };
        {
            let mut s = self.state.lock();
            s.set_rt(id, rt.clone());
            s.idle_since.insert(id.to_string(), (self.d.now)());
            s.errors.remove(id);
            s.retry.remove(id);
        }
        let opening = url.as_deref().map(|u| format!(", opening {}", sign_in::site_of(u).unwrap_or_else(|| "a blank page".into()))).unwrap_or_default();
        self.note(id, &format!("started {} ({why}){opening}", if mode == Mode::Visible { "with a window" } else { "hidden" }));
        Ok(rt)
    }

    /// The pid in Chrome's SingletonLock ("host-pid") when that Chrome still runs: the folder is in use.
    fn lock_holder(&self, dir: &Path) -> Option<u32> {
        let target = std::fs::read_link(dir.join("SingletonLock")).ok()?;
        let text = target.to_string_lossy().to_string();
        let n = js::number(&json!(text.rsplit('-').next().unwrap_or("")));
        (n > 0.0 && n.fract() == 0.0 && (self.d.alive)(n as u32)).then_some(n as u32)
    }

    async fn wait_gone(&self, pid: Option<u32>, dir: &Path) -> bool {
        let deadline = Instant::now() + Duration::from_millis(self.d.close_timeout_ms);
        while Instant::now() < deadline {
            let gone = match pid {
                Some(p) => !(self.d.alive)(p),
                None => self.lock_holder(dir).is_none(),
            };
            if gone {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(self.d.poll_ms * 2)).await;
        }
        false
    }

    /// Closes it cleanly (Browser.close over its checked port) and waits until Chrome is gone. Never kills.
    pub async fn close(self: &Arc<Self>, id: &str, why: &str) -> Result<bool, BrowserError> {
        // The user's plain window: quit, and the browser goes back to the background (`plain_window.rs`).
        if self.close_plain(id) {
            return Ok(true);
        }
        self.serial(id, self.close_now(id, why)).await
    }

    /// The browser stopped: its last sign-in look is kept with its time, and the tick's notes go.
    fn stopped_now(s: &mut State, id: &str) {
        if let Some(at) = s.checked_at.remove(id)
            && let Some(c) = s.get_mut(id).and_then(|b| b.check.as_mut()) {
                c.at = at;
            }
        let prefix = format!("{id} ");
        s.out_ticks.retain(|k, _| !k.starts_with(&prefix));
        s.login_tab.retain(|k, _| !k.starts_with(&prefix));
        s.hand_wait.retain(|k, _| !k.starts_with(&prefix));
        s.calm.remove(id);
        s.task_tabs.remove(id);
    }

    async fn close_now(self: &Arc<Self>, id: &str, why: &str) -> Result<bool, BrowserError> {
        let dir = self.folder(id)?;
        let pf = cdp::read_port_file(&dir).await;
        let pf = match pf {
            Some(pf) if (self.d.matches)(pf.clone()).await => pf,
            _ => {
                if self.state.lock().rt(id).is_some() {
                    self.note(id, "already gone when the board went to close it");
                    {
                        let mut s = self.state.lock();
                        Self::stopped_now(&mut s, id);
                        s.del_rt(id);
                    }
                    self.save();
                }
                return Ok(true);
            }
        };
        let same = self.state.lock().rt(id).is_some_and(|r| r.port == pf.port && r.path == pf.path);
        if !same && !self.adopt(id).await {
            return Ok(false);
        }
        let pid = self.state.lock().rt(id).and_then(|r| r.pid);
        self.state.lock().busy.insert(id.to_string(), "closing");
        (self.on_change)();
        if (self.d.close)(pf).await.is_err() {
            {
                let mut s = self.state.lock();
                s.busy.remove(id);
                s.errors.insert(id.to_string(), "The board couldn't ask Chrome to close. It is left running; try again.".into());
            }
            (self.on_change)();
            return Ok(false);
        }
        let gone = self.wait_gone(pid, &dir).await;
        self.state.lock().busy.remove(id);
        if !gone {
            self.state.lock().errors.insert(id.to_string(), "Chrome is taking long to close. The board leaves it to finish and checks again.".into());
            self.note(id, &format!("asked to close ({why}) but still running after {}s", (self.d.close_timeout_ms as f64 / 1000.0).round()));
            (self.on_change)();
            return Ok(false);
        }
        self.note(id, &format!("closed ({why})"));
        {
            let mut s = self.state.lock();
            Self::stopped_now(&mut s, id);
            s.del_rt(id);
            s.errors.remove(id);
            s.empty_ticks.remove(id);
            if let Some(b) = s.get_mut(id)
                && b.last_site.is_some() {
                    b.signed_in = true;
                }
        }
        self.save();
        Ok(true)
    }

    // --- Runs ---------------------------------------------------------------------------------------

    /// A run (key: "slug/id", or a huddle helper's key) may use these browsers (`grant`): nothing starts and nothing
    /// is held yet. Its browser tools claim a browser with the secret returned here on their first call (`claim`).
    /// Browsers that don't exist are left out. Asking again for the same key keeps its secret.
    pub fn grant(&self, key: &str, ids: &[String], holder: Holder) -> String {
        // Only browsers on the list of the run's board (checked before the lock: the check reads the list).
        let ids: Vec<String> = ids.iter().filter(|id| self.on_board_list(&holder.slug, id).is_ok()).cloned().collect();
        let mut s = self.state.lock();
        let known: Vec<String> = ids.iter().filter(|id| s.get(id).is_some()).cloned().collect();
        let g = s.grants.entry(key.to_string()).or_insert_with(|| Grant { token: new_token(), ids: HashSet::new(), holder: holder.clone(), tabs: Vec::new() });
        g.ids.extend(known);
        g.holder = holder;
        g.token.clone()
    }

    pub(super) fn has_grant(&self, key: &str) -> bool {
        self.state.lock().grants.contains_key(key)
    }

    /// Who a run's secret was granted this browser for (`grant`); None: no such secret, or not this browser.
    pub fn granted(&self, token: &str, id: &str) -> Option<Holder> {
        let s = self.state.lock();
        s.grants.values().find(|g| !token.is_empty() && g.token == token && g.ids.contains(id)).map(|g| g.holder.clone())
    }

    /// Google Chrome is on this Mac (board browsers can start).
    pub fn chrome_installed(&self) -> bool {
        (self.d.chrome_bin)().is_some()
    }

    /// A run's browser tools are about to use the browser (`claim`): held for that run from now (or still held, its
    /// idle clock reset) and started if needed; its port. Only the secret `grant` gave that run works. The first call
    /// waits for the browser to start; a browser that was idle or stopped is started again, never refused.
    /// A one-at-a-time browser (`Sharing::Single`) is claimed only while the run has its turn in the device queue
    /// (`TurnCheck`); otherwise 409 with what to do.
    pub async fn claim(self: &Arc<Self>, token: &str, id: &str) -> Result<u16, BrowserError> {
        // A browser outside the list of the run's board is refused, whatever the run was granted.
        let holder = self.state.lock().grants.values().find(|g| !token.is_empty() && g.token == token).map(|g| g.holder.clone());
        if let Some(h) = &holder {
            self.on_board_list(&h.slug, id).map_err(|m| err(403, m))?;
        }
        // Checked before the hold, outside the lock (the device queue has its own).
        let single = {
            let s = self.state.lock();
            let g = s.grants.iter().find(|(_, g)| !token.is_empty() && g.token == token && g.ids.contains(id));
            match (g, s.get(id)) {
                (Some((key, g)), Some(b)) if b.sharing == Sharing::Single => Some((key.clone(), g.holder.clone(), b.name.clone())),
                _ => None,
            }
        };
        if let Some((key, holder, name)) = single {
            let check = self.turn.lock().clone();
            if check.is_some_and(|f| !f(&key, &holder, id)) {
                if holder.kind == "chat" {
                    return Err(err(409, format!("\"{name}\" is for one task at a time and is busy. Try again later or continue without it.")));
                }
                return Err(err(409, not_your_turn(&name, id, holder.kind == "huddle")));
            }
        }
        let fresh = {
            let mut s = self.state.lock();
            let Some(key) = s.grants.iter().find(|(_, g)| !token.is_empty() && g.token == token).map(|(k, g)| (k.clone(), g.ids.contains(id))) else {
                return Err(err(403, "Only the browser tools of a task that picked this browser can use it."));
            };
            let (key, allowed) = key;
            if !allowed {
                return Err(err(403, "This task didn't pick this browser."));
            }
            if s.get(id).is_none() {
                return Err(err(404, NO_SUCH));
            }
            let now = (self.d.now)();
            let fresh = s.leases.entry(id.to_string()).or_default().insert(key.clone(), now).is_none();
            // A run used its window's browser: the 15 minutes before hiding it start over, even between two ticks.
            s.calm.remove(id);
            if fresh && let Some(b) = s.get_mut(id) {
                b.last_used_at = Some(now_iso());
            }
            fresh.then_some(key)
        };
        if let Some(key) = &fresh {
            self.note(id, &format!("claimed by {key}"));
            self.save();
            self.queue_touched();
        }
        match self.ensure(id).await {
            // Chrome may have taken long enough to start that the chat stopped or lost its turn.
            Ok(_) if holder.as_ref().is_some_and(|h| matches!(h.kind, "chat" | "trip")) && !self.chat_still_holds(token, id) => {
                Err(err(403, "This quick chat no longer holds the browser."))
            }
            Ok(port) => Ok(port),
            Err(e) => {
                // It couldn't start: this run doesn't hold it (the card shouldn't name a task that can't use it).
                if let Some(key) = fresh {
                    self.let_go(id, &key);
                }
                Err(e)
            }
        }
    }

    /// Everyone who holds this browser under a lease that begins so lets go of it (a trip's lease has its run in it).
    pub fn drop_holds_of(self: &Arc<Self>, id: &str, lease: &str) {
        let keys: Vec<String> = self.state.lock().leases.get(id).map(|l| l.keys().filter(|k| k.starts_with(lease)).cloned().collect()).unwrap_or_default();
        for k in keys {
            self.let_go(id, &k);
        }
    }

    fn chat_still_holds(&self, token: &str, id: &str) -> bool {
        let s = self.state.lock();
        s.leases.get(id).is_some_and(|leases| {
            leases.keys().any(|key| s.grants.get(key).is_some_and(|g| g.token == token))
        })
    }

    /// A run let go of a one-at-a-time browser in the device queue (`release_devices`, or the user's "Free it"): its
    /// hold ends now, not after the idle time (its next browser call is refused until it takes it again).
    pub fn drop_hold(self: &Arc<Self>, id: &str, key: &str) {
        let held = self.state.lock().leases.get(id).is_some_and(|l| l.contains_key(key));
        if held {
            self.let_go(id, key);
        }
    }

    /// Drops one run's hold on one browser (`let_go`); the last one out opens a window asked for meanwhile.
    fn let_go(self: &Arc<Self>, id: &str, key: &str) {
        let open = {
            let mut s = self.state.lock();
            let now = (self.d.now)();
            Self::drop_lease(&mut s, id, key, now, self.stopped.load(Ordering::SeqCst))
        };
        self.after_drop(open.into_iter().collect(), true);
    }

    /// Under the lock: `key` stops holding `id`. Returns `Some(id)` when it was the last holder and a window waits.
    fn drop_lease(s: &mut State, id: &str, key: &str, now: f64, stopped: bool) -> Option<String> {
        let set = s.leases.get_mut(id)?;
        if set.remove(key).is_none() {
            return None;
        }
        if !set.is_empty() {
            // Only runs waiting in a sign-in pause still hold it: a window asked for meanwhile opens now.
            return (s.in_use_unpaused(id) == 0 && s.pending.contains_key(id) && !stopped).then(|| id.to_string());
        }
        s.leases.remove(id);
        s.idle_since.insert(id.to_string(), now);
        (s.pending.contains_key(id) && !stopped).then(|| id.to_string())
    }

    fn after_drop(self: &Arc<Self>, open: Vec<String>, changed: bool) {
        for id in open {
            let me = self.clone();
            tokio::spawn(async move {
                // Taken here, so a window cancelled meanwhile doesn't open.
                let Some(w) = me.state.lock().pending.remove(&id) else { return };
                let page = w.page.map(Value::String).unwrap_or(Value::Null);
                if let Err(e) = me.open_window_for(&id, &page, w.plain, w.by).await {
                    eprintln!("board browser {id}: open window: {}", e.message);
                    // Nobody waits for this answer: shown on the browser.
                    me.state.lock().errors.insert(id.clone(), e.message);
                    (me.on_change)();
                    me.pauses_touched(&id);
                }
            });
        }
        if changed {
            (self.on_change)();
            self.queue_touched();
        }
    }

    /// The run is done with its browsers (`release`): its claims and its secret end, idle ones may close later, a
    /// window asked for meanwhile opens.
    pub fn release(self: &Arc<Self>, key: &str) {
        let mut open = Vec::new();
        let mut changed = false;
        let ended: Option<Pause>;
        {
            let mut s = self.state.lock();
            s.grants.remove(key);
            ended = s.pauses.remove(key);
            if let Some(p) = &ended {
                Self::drop_pending_of(&mut s, p);
            }
            let now = (self.d.now)();
            let stopped = self.stopped.load(Ordering::SeqCst);
            let ids: Vec<String> = s.leases.iter().filter(|(_, l)| l.contains_key(key)).map(|(id, _)| id.clone()).collect();
            for id in ids {
                open.extend(Self::drop_lease(&mut s, &id, key, now, stopped));
                changed = true;
            }
        }
        self.after_drop(open, changed);
        if let Some(p) = ended {
            self.pause_changed(&p);
        }
    }

    /// Runs that made no browser call for `LEASE_IDLE_MS` let go (`expire_leases`, each upkeep tick); their next call
    /// claims it again.
    pub fn expire_leases(self: &Arc<Self>) {
        let mut open = Vec::new();
        let mut gone = Vec::new();
        {
            let mut s = self.state.lock();
            let now = (self.d.now)();
            let stopped = self.stopped.load(Ordering::SeqCst);
            let idle: Vec<(String, String)> = s
                .leases
                .iter()
                .flat_map(|(id, l)| l.iter().filter(|(_, at)| now - **at >= LEASE_IDLE_MS).map(move |(k, _)| (id.clone(), k.clone())))
                .filter(|(id, k)| !s.paused_on(k, id))
                .collect();
            for (id, key) in idle {
                open.extend(Self::drop_lease(&mut s, &id, &key, now, stopped));
                gone.push((id, key));
            }
        }
        for (id, key) in &gone {
            self.note(id, &format!("let go by {key} (no browser call for {} min)", (LEASE_IDLE_MS / 60_000.0).round()));
        }
        self.after_drop(open, !gone.is_empty());
    }

    // --- The user's actions -------------------------------------------------------------------------

    /// A new browser (`note` and `sharing` optional; sharing defaults to `default_sharing`). The first browser of an
    /// empty list becomes the default.
    pub async fn add(self: &Arc<Self>, name: &Value, note: Option<&Value>, sharing: Option<&Value>) -> Result<BoardBrowser, BrowserError> {
        let clean = clean_name(name)?;
        let note = note.map(clean_note).transpose()?.unwrap_or_default();
        let sharing = sharing.map(clean_sharing).transpose()?;
        let low = clean.to_lowercase();
        if self.state.lock().browsers.iter().any(|b| b.name.to_lowercase() == low) {
            return Err(err(409, format!("Another browser is already named \"{clean}\".")));
        }
        if (self.d.chrome_bin)().is_none() {
            return Err(err(409, "Board browsers need Google Chrome. Install it from google.com/chrome, then add one."));
        }
        let base = slug_for(&clean);
        let b = {
            let mut s = self.state.lock();
            let mut id = base.clone();
            let mut n = 2;
            while s.get(&id).is_some() || self.dir.join(&id).exists() {
                id = format!("{}-{n}", &base[..base.len().min(44)]);
                n += 1;
            }
            let _ = std::fs::create_dir_all(&self.dir);
            set_mode(&self.dir, 0o700);
            let folder = self.folder(&id)?;
            mkdir_private(&folder).map_err(|e| err(500, e.to_string()))?;
            let sharing = sharing.unwrap_or_else(|| default_sharing(&id, &clean));
            let default = !s.browsers.iter().any(|b| b.default);
            let b = BoardBrowser {
                id,
                name: clean,
                created_at: now_iso(),
                last_used_at: None,
                last_site: None,
                keep_running: false,
                signed_in: false,
                start_url: None,
                check: None,
                sites: None,
                hand: Map::new(),
                note,
                sharing,
                default,
                in_app: true,
            };
            s.browsers.push(b.clone());
            self.save_locked(&s);
            b
        };
        (self.on_change)();
        Ok(b)
    }

    /// Changes a browser's settings: every field is checked before any is saved. `default: true` moves the default to
    /// this browser in one step under the lock (the old one loses it in the same save); `false` is refused, since the
    /// list always has one default: make another browser the default instead.
    pub fn update(self: &Arc<Self>, id: &str, ch: &BrowserChange) -> Result<BoardBrowser, BrowserError> {
        let note = ch.note.map(clean_note).transpose()?;
        let sharing = ch.sharing.map(clean_sharing).transpose()?;
        let make_default = match ch.default {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(Value::Bool(false)) => return Err(err(400, "There is always one default browser: make another browser the default instead.")),
            Some(_) => return Err(err(400, "Default must be true.")),
        };
        if matches!(ch.in_app, Some(v) if !v.is_boolean()) {
            return Err(err(400, "Show it inside the app must be on or off."));
        }
        if matches!(ch.keep_running, Some(v) if !v.is_boolean()) {
            return Err(err(400, "Keep running must be on or off."));
        }
        let start_url = ch.start_url.map(clean_start_url).transpose()?;
        let (name, keep_running) = (ch.name, ch.keep_running);
        let (b, start) = {
            let mut s = self.state.lock();
            let Some(i) = s.browsers.iter().position(|b| b.id == id) else { return Err(err(404, NO_SUCH)) };
            if let Some(n) = name {
                let clean = clean_name(n)?;
                let low = clean.to_lowercase();
                if s.browsers.iter().enumerate().any(|(j, o)| j != i && o.name.to_lowercase() == low) {
                    return Err(err(409, format!("Another browser is already named \"{clean}\".")));
                }
                s.browsers[i].name = clean;
            }
            if let Some(u) = start_url {
                s.browsers[i].start_url = u;
            }
            if let Some(n) = note {
                s.browsers[i].note = n;
            }
            if let Some(sh) = sharing {
                s.browsers[i].sharing = sh;
            }
            if let Some(on) = ch.in_app.and_then(Value::as_bool) {
                s.browsers[i].in_app = on;
            }
            if make_default {
                for (j, b) in s.browsers.iter_mut().enumerate() {
                    b.default = j == i;
                }
            }
            let mut start = false;
            if let Some(k) = keep_running {
                let Value::Bool(k) = k else { return Err(err(400, "Keep running must be on or off.")) };
                s.browsers[i].keep_running = *k;
                // Off: it closes once idle like any other. On: start it now (in the background).
                s.idle_since.insert(id.to_string(), (self.d.now)());
                start = *k && s.rt(id).is_none();
            }
            self.save_locked(&s);
            (s.browsers[i].clone(), start)
        };
        (self.on_change)();
        if start {
            let me = self.clone();
            let id = id.to_string();
            tokio::spawn(async move { me.keep_alive(&id).await });
        }
        Ok(b)
    }

    /// Forgets a site the sign-in check only saw on screen (a login page the window happened to show, such as
    /// claude.ai): off its sites, and no longer the page its window opens on. Copied and hand sign-ins stay (their own
    /// records); nothing is signed out and no cookie is touched. With no site left to watch it reads "Not checked".
    pub fn forget_site(&self, id: &str, site: &str) -> Result<(), BrowserError> {
        {
            let mut s = self.state.lock();
            let Some(b) = s.get_mut(id) else { return Err(err(404, NO_SUCH)) };
            let mut sites = b.sites.clone().unwrap_or_default();
            if sites.shift_remove(site).is_none() {
                return Err(err(404, "This browser doesn't list that site."));
            }
            if b.last_site.as_ref().is_some_and(|(ls, _)| ls == site) {
                b.last_site = None;
            }
            let ordered = order_map(sites.clone());
            let out_site = ordered
                .iter()
                .find(|(k, v)| v.as_str() == Some("out") && sign_in::has_probe(k))
                .or_else(|| ordered.iter().find(|(_, v)| v.as_str() == Some("out")))
                .map(|(k, _)| k.clone());
            let at = now_iso();
            b.check = match (&out_site, ordered.keys().next()) {
                (Some(o), _) => Some(SignInCheck { state: "out".into(), site: Some(o.clone()), at }),
                (None, Some(first)) => Some(SignInCheck { state: "in".into(), site: Some(first.clone()), at }),
                (None, None) => None,
            };
            b.signed_in = b.check.as_ref().is_some_and(|c| c.state == "in");
            b.sites = if sites.is_empty() { None } else { Some(sites) };
            let key = format!("{id} {site}");
            s.out_ticks.remove(&key);
            s.login_tab.remove(&key);
            self.save_locked(&s);
        }
        self.note(id, &format!("sign-in: the user removed {site} from its sites"));
        (self.on_change)();
        Ok(())
    }

    /// Removes the browser and its data folder with its logins (`remove`). Refused while a run uses it; a running
    /// Chrome is closed cleanly first. Only the browser's own folder is ever deleted.
    pub async fn remove(self: &Arc<Self>, id: &str) -> Result<(), BrowserError> {
        if self.get(id).is_none() {
            return Err(err(404, NO_SUCH));
        }
        // Checked before Chrome is closed too, so the last browser is never closed for nothing.
        if self.state.lock().browsers.len() == 1 {
            return Err(err(409, LAST_ONE));
        }
        if self.in_use(id) > 0 {
            return Err(err(409, "A task is using this browser now. Remove it once the task is done."));
        }
        if self.signing_in(id) {
            return Err(err(409, "Its window is open. Close it first."));
        }
        let dir = self.folder(id)?;
        if !self.serial(id, self.close_now(id, "removed by the user")).await? {
            return Err(err(409, "Chrome is still closing. Try again in a minute."));
        }
        if self.in_use(id) > 0 {
            return Err(err(409, "A task started using this browser. Remove it once the task is done."));
        }
        if self.signing_in(id) {
            return Err(err(409, "Its window is open. Close it first."));
        }
        {
            let mut s = self.state.lock();
            if s.browsers.len() == 1 && s.browsers[0].id == id {
                return Err(err(409, LAST_ONE));
            }
            s.browsers.retain(|b| b.id != id);
            // The default went: the first shared browser left takes over (else the first).
            fix_default(&mut s.browsers);
            s.del_rt(id);
            s.pending.remove(id);
            s.errors.remove(id);
            self.save_locked(&s);
        }
        (self.on_change)();
        let Ok(st) = std::fs::symlink_metadata(&dir) else { return Ok(()) };
        if st.file_type().is_symlink() {
            let _ = std::fs::remove_file(&dir);
            return Ok(());
        }
        if !st.is_dir() {
            return Ok(());
        }
        // Moved out first (one quick rename), so it is gone from the list at once and never adopted again; the slow
        // delete of thousands of Chrome files runs in the background.
        let trash = self.root.join(REMOVED_DIR);
        let _ = std::fs::create_dir_all(&trash);
        set_mode(&trash, 0o700);
        let target = trash.join(format!("{id}-{}", (self.d.now)() as i64));
        std::fs::rename(&dir, &target).map_err(|e| err(500, e.to_string()))?;
        tokio::task::spawn_blocking(move || {
            if let Err(e) = std::fs::remove_dir_all(&target) {
                eprintln!("board browser: delete folder {}: {e}", target.display());
            }
        });
        Ok(())
    }

    /// Look around: the normal window, where tasks keep working (`open_window_as`).
    pub async fn open_window(self: &Arc<Self>, id: &str, url: &Value) -> Result<(bool, String), BrowserError> {
        self.open_window_as(id, url, false).await
    }

    /// A window on this Mac for the user:
    /// - `plain` (every Sign in): the window without AI (`plain_window.rs`: the same profile with no debugging port,
    ///   which sites like Google and Cloudflare's check refuse); tasks wait until it closes.
    /// - Otherwise (Look around) the normal window: the browser's Chrome with a window and its port (`Mode::Visible`),
    ///   so tasks can keep using it; its Google sign-in pages switch to the window without AI (`sign_in_switch.rs`). A
    ///   hidden browser is closed cleanly and started with a window. Closing the window puts it back to hidden (`tick`).
    ///
    /// While a task (not one waiting in a sign-in pause) uses the hidden browser, the window opens once that task is
    /// done (`pending`). A window that is already open stays as it is (the plain one; a normal one is shown).
    pub async fn open_window_as(self: &Arc<Self>, id: &str, url: &Value, plain: bool) -> Result<(bool, String), BrowserError> {
        self.open_window_for(id, url, plain, None).await
    }

    /// `open_window_as`; `by`: the paused run a sign-in window is for (its lease key).
    async fn open_window_for(self: &Arc<Self>, id: &str, url: &Value, plain: bool, by: Option<String>) -> Result<(bool, String), BrowserError> {
        let Some(b) = self.get(id) else { return Err(err(404, NO_SUCH)) };
        let page = match url {
            Value::Null => None,
            Value::String(s) if s.is_empty() => None,
            v => clean_start_url(v)?,
        };
        if (self.d.chrome_bin)().is_none() {
            return Err(err(409, format!("Google Chrome isn't installed on this {MACHINE}. Board browsers need it: install it from google.com/chrome.")));
        }
        if self.signing_in(id) {
            if self.state.lock().plain.get(id).is_some_and(|p| p.app.is_some()) {
                return Err(err(409, in_app::IN_APP_OPEN));
            }
            self.show_plain(id);
            return Ok((true, plain::plain_open_message()));
        }
        let wait = || {
            {
                let mut s = self.state.lock();
                // A queued sign-in stays queued when the user asks to look around meanwhile.
                if plain || !s.pending.get(id).is_some_and(|p| p.plain) {
                    s.pending.insert(id.to_string(), PendingWindow { plain, page: page.clone(), by: by.clone() });
                }
            }
            (self.on_change)();
            self.pauses_touched(id);
            Ok((false, format!("{} Its window opens on this {MACHINE} once the task is done.", plain::BUSY)))
        };
        {
            let s = self.state.lock();
            let visible = s.rt(id).map(|r| r.mode) == Some(Mode::Visible);
            // The window without AI shuts out every task, so it waits for them even when they joined a normal window.
            if (plain || !visible) && s.in_use_unpaused(id) > 0 {
                drop(s);
                return wait();
            }
        }
        let b = self.get(id).unwrap_or(b);
        let start = page.clone().or(b.start_url.clone()).or(b.last_site.as_ref().map(|(s, _)| format!("https://{s}/")));
        if plain {
            self.state.lock().pending.remove(id);
            return match self.open_plain(id, start, false).await {
                Ok(m) => {
                    self.state.lock().empty_ticks.remove(id);
                    Ok((true, m))
                }
                // A task started using it meanwhile.
                Err(e) if e.status == 409 && e.message == plain::BUSY => wait(),
                Err(e) => Err(e),
            };
        }
        enum Opened {
            Shown,
            Started(Runtime),
            Busy,
        }
        let r = self
            .serial(id, async {
                {
                    let mut s = self.state.lock();
                    if !s.pending.get(id).is_some_and(|p| p.plain) {
                        s.pending.remove(id);
                    }
                }
                if self.signing_in(id) {
                    return Ok(Opened::Shown);
                }
                if self.state.lock().rt(id).is_some() && !self.adopt(id).await {
                    self.state.lock().del_rt(id);
                }
                let rt = self.state.lock().rt(id).cloned();
                if let Some(rt) = &rt {
                    if rt.mode == Mode::Visible {
                        // The user is at the window again: the 15 minutes start over.
                        self.state.lock().calm.remove(id);
                        self.show_window(rt, page.as_deref()).await;
                        return Ok(Opened::Started(rt.clone()));
                    }
                    if self.state.lock().in_use_unpaused(id) > 0 {
                        return Ok(Opened::Busy);
                    }
                    if !self.close_now(id, "to open it again with a window").await? {
                        return Err(err(409, "Chrome is still closing. Try again in a minute."));
                    }
                }
                self.launch(id, Mode::Visible, start, "Look around, by the user").await.map(Opened::Started)
            })
            .await?;
        match r {
            Opened::Busy => wait(),
            Opened::Shown => Ok((true, plain::plain_open_message())),
            Opened::Started(rt) => {
                self.state.lock().empty_ticks.remove(id);
                if let Some(pid) = rt.pid {
                    (self.d.front)(pid);
                }
                self.guard_window(id, &rt);
                Ok((true, format!("The window is open on this {MACHINE}. Tasks keep working. To sign in to something, use Sign in to a site.")))
            }
        }
    }

    /// A visible browser already runs: open the page (or a blank tab when it has no window left) in it.
    async fn show_window(&self, rt: &Runtime, page: Option<&str>) {
        let pages = (self.d.pages)(rt.port).await;
        if page.is_none() && pages.is_some_and(|p| !p.is_empty()) {
            return;
        }
        let target = encode_uri_component(page.unwrap_or("about:blank"));
        let _ = cdp::http("PUT", rt.port, &format!("/json/new?{target}"), Duration::from_secs(3)).await;
    }

    // --- Upkeep -------------------------------------------------------------------------------------

    async fn keep_alive(self: &Arc<Self>, id: &str) {
        let Some(b) = self.get(id) else { return };
        if !b.keep_running || self.stopped.load(Ordering::SeqCst) || (self.d.chrome_bin)().is_none() || self.signing_in(id) {
            return;
        }
        let prev = self.state.lock().retry.get(id).copied();
        if let Some((at, _)) = prev
            && (self.d.now)() < at {
                return;
            }
        let r = self
            .serial(id, async {
                // The user's plain window opened meanwhile: it holds the profile folder.
                if self.signing_in(id) {
                    return Ok(());
                }
                let has = self.state.lock().rt(id).is_some();
                if has && self.adopt(id).await {
                    return Ok(());
                }
                self.launch(id, Mode::Hidden, b.start_url.clone(), "keep running").await.map(|_| ())
            })
            .await;
        if let Err(e) = r {
            let fails = prev.map_or(0, |(_, f)| f) + 1;
            let wait = (RETRY_BASE_MS * 2f64.powi(fails as i32 - 1)).min(30.0 * 60_000.0);
            self.state.lock().retry.insert(id.to_string(), ((self.d.now)() + wait, fails));
            eprintln!("board browser {id}: keep running {}", e.message);
        }
    }

    /// Every `TICK_MS` (`tick`): notices Chromes that died or were quit, restarts keep-running ones, closes hidden ones
    /// idle for `IDLE_MS`, puts away visible ones whose window was closed or that sat signed in and unused for
    /// `HIDE_AFTER_MS`, notes the last site and checks sign-in.
    pub async fn tick(self: &Arc<Self>) {
        if self.stopped.load(Ordering::SeqCst) || self.ticking.swap(true, Ordering::SeqCst) {
            return;
        }
        self.tick_now().await;
        self.ticking.store(false, Ordering::SeqCst);
    }

    async fn tick_now(self: &Arc<Self>) {
        self.expire_leases();
        self.pause_tick();
        // Strays left by runs, every `STRAYS_EVERY`. Only with the real Chrome (tests' stub and the contract tests'
        // `false` sit in no app folder).
        if ckanban_core::host::MAC && (self.d.chrome_bin)().and_then(|b| super::own_chrome::app_of(Path::new(&b))).is_some()
            && let Ok(pids) = tokio::task::spawn_blocking(super::own_chrome::close_strays).await
            && !pids.is_empty()
        {
            eprintln!("closed hidden Chrome left behind by a run (pids {pids:?}), so the Dock's Chrome icon opens the user's Chrome");
        }
        let mut changed = false;
        for id in self.ids() {
            if self.op_running(&id) || self.state.lock().busy.contains_key(&id) || self.signing_in(&id) {
                continue;
            }
            let Some(b) = self.get(&id) else { continue };
            let Some(rt) = self.state.lock().rt(&id).cloned() else {
                if b.keep_running {
                    self.keep_alive(&id).await;
                }
                continue;
            };
            if !(self.d.matches)(rt.port_file()).await {
                // A busy Mac can be slow to answer: only a dead process, or 3 checks in a row, counts as gone.
                let misses = self.state.lock().misses.get(&id).copied().unwrap_or(0) + 1;
                if rt.pid.is_some_and(|p| (self.d.alive)(p)) && misses < 3 {
                    self.state.lock().misses.insert(id.clone(), misses);
                    continue;
                }
                let dead = rt.pid.is_some_and(|p| !(self.d.alive)(p));
                self.note(&id, if dead { "stopped (quit on the Mac or crashed)" } else { "stopped answering on its port; the board counts it as stopped" });
                {
                    let mut s = self.state.lock();
                    s.misses.remove(&id);
                    Self::stopped_now(&mut s, &id);
                    s.del_rt(&id);
                    if let Some(x) = s.get_mut(&id)
                        && x.last_site.is_some() && dead {
                            x.signed_in = true;
                        }
                }
                changed = true;
                if b.keep_running {
                    self.keep_alive(&id).await;
                }
                continue;
            }
            self.state.lock().misses.remove(&id);
            // A normal window (picked up after a restart, say): its Google sign-in switch runs while it is open.
            if rt.mode == Mode::Visible {
                self.guard_window(&id, &rt);
            }
            let pages = (self.d.pages)(rt.port).await;
            let site = pages.as_ref().and_then(|p| p.iter().find_map(|x| sign_in::site_of(&x.url)));
            if let Some(site) = site {
                let mut s = self.state.lock();
                let now = (self.d.now)();
                if let Some(x) = s.get_mut(&id) {
                    let stale = match &x.last_site {
                        None => true,
                        Some((ls, at)) => *ls != site || ckanban_core::time::parse_date(at).is_some_and(|t| now - t > 10.0 * 60_000.0),
                    };
                    if stale {
                        x.last_site = Some((site, now_iso()));
                        changed = true;
                    }
                }
            }
            if let Some(p) = &pages
                && self.check_sign_in(&id, rt.port, p).await {
                    changed = true;
                }
            if self.in_use(&id) > 0 {
                let mut s = self.state.lock();
                s.empty_ticks.remove(&id);
                s.calm.remove(&id);
                continue;
            }
            if rt.mode == Mode::Hidden {
                let idle = (self.d.now)() - self.state.lock().idle_since.get(&id).copied().unwrap_or(0.0);
                if !b.keep_running && idle >= self.d.idle_ms {
                    let me = self.clone();
                    let id = id.clone();
                    let mins = (self.d.idle_ms / 60_000.0).round();
                    tokio::spawn(async move {
                        let id2 = id.clone();
                        me.serial(&id, async {
                            // A run, or the user for a sign-in in the app, may have started using it while this waited.
                            let hidden = me.state.lock().rt(&id2).is_some_and(|r| r.mode == Mode::Hidden);
                            if me.in_use(&id2) == 0 && !me.signing_in(&id2) && hidden {
                                let _ = me.close_now(&id2, &format!("idle for {mins} min")).await;
                            }
                        })
                        .await;
                    });
                }
                continue;
            }
            // Visible with no window left (on a Mac, Chrome keeps running after its last window closes): put it away.
            if pages.as_ref().is_some_and(|p| p.is_empty()) {
                let n = {
                    let mut s = self.state.lock();
                    let n = s.empty_ticks.get(&id).copied().unwrap_or(0) + 1;
                    s.empty_ticks.insert(id.clone(), n);
                    n
                };
                if n >= 2 {
                    self.state.lock().empty_ticks.remove(&id);
                    let me = self.clone();
                    let id = id.clone();
                    let keep = b.keep_running;
                    let start_url = b.start_url.clone();
                    tokio::spawn(async move {
                        let id2 = id.clone();
                        me.serial(&id, async {
                            let visible = me.state.lock().rt(&id2).is_some_and(|r| r.mode == Mode::Visible);
                            if me.in_use(&id2) > 0 || me.signing_in(&id2) || !visible {
                                return;
                            }
                            if !matches!(me.close_now(&id2, "its window was closed").await, Ok(true)) {
                                return;
                            }
                            if keep {
                                let _ = me.launch(&id2, Mode::Hidden, start_url, "keep running, after its window was closed").await;
                            }
                        })
                        .await;
                    });
                }
            } else {
                self.state.lock().empty_ticks.remove(&id);
                if let Some(p) = &pages {
                    self.hide_when_calm(&id, &b, rt.port, p).await;
                }
            }
        }
        if changed {
            self.save();
        }
    }

    /// A browser running with a window, its tabs open, no run holding it: once it has been signed in and its window
    /// unused for `HIDE_AFTER_MS` in a row, it is closed cleanly and, with keep running on, started again hidden on the
    /// same folder and address (the same login: no new linked device). "Unused" is: the same tabs on the same
    /// addresses as the last look, and no tab with focus (`FOCUS_PROBE`). A tab that doesn't answer the look (frozen)
    /// counts as unused. A logged-out site, a new tab or address, or a focused tab starts the time over.
    async fn hide_when_calm(self: &Arc<Self>, id: &str, b: &BoardBrowser, port: u16, pages: &[PageTarget]) {
        let sig = tab_sig(pages);
        let signed = signed_in_for_hiding(&self.state.lock(), id);
        let mut focused = false;
        if signed {
            for p in pages.iter().filter(|p| sign_in::site_of(&p.url).is_some()).take(PROBES_PER_TICK) {
                if (self.d.probe)(port, p.id.clone(), FOCUS_PROBE).await == Some(Value::Bool(true)) {
                    focused = true;
                    break;
                }
            }
        }
        let now = (self.d.now)();
        let since = {
            let mut s = self.state.lock();
            // Stopped, restarted or taken by a run while this looked.
            if s.rt(id).is_none_or(|r| r.port != port || r.mode != Mode::Visible) || s.in_use(id) > 0 {
                return;
            }
            match calm_since(s.calm.get(id), &sig, signed && !focused, now) {
                Some(c) => {
                    let since = c.1;
                    s.calm.insert(id.to_string(), c);
                    since
                }
                None => {
                    s.calm.remove(id);
                    return;
                }
            }
        };
        if now - since < HIDE_AFTER_MS {
            return;
        }
        self.state.lock().calm.remove(id);
        let mins = (HIDE_AFTER_MS / 60_000.0).round();
        let why = format!("put back to hidden: signed in and window unused for {mins} min");
        let me = self.clone();
        let id = id.to_string();
        let keep = b.keep_running;
        let start = b.start_url.clone().or(b.last_site.as_ref().map(|(s, _)| format!("https://{s}/")));
        tokio::spawn(async move {
            let id2 = id.clone();
            me.serial(&id, async {
                // A run or the user may have taken it while this waited.
                let visible = me.state.lock().rt(&id2).is_some_and(|r| r.mode == Mode::Visible);
                if me.in_use(&id2) > 0 || me.signing_in(&id2) || !visible {
                    return;
                }
                me.note(&id2, &why);
                if !matches!(me.close_now(&id2, &why).await, Ok(true)) {
                    return;
                }
                if keep {
                    let _ = me.launch(&id2, Mode::Hidden, start, "keep running, put back to hidden").await;
                }
            })
            .await;
        });
    }

    /// The sign-in check of one running browser (`checkSignIn`): each tab's address and title, and for sites that keep
    /// their address when logged out one small read-only look inside the page. Never navigates, reloads, clicks or
    /// types. Returns whether the saved state changed.
    async fn check_sign_in(self: &Arc<Self>, id: &str, port: u16, pages: &[PageTarget]) -> bool {
        let mut seen: Vec<(String, PageSignIn, String)> = Vec::new();
        let mut probes = 0;
        for p in pages {
            let Some(site) = sign_in::site_of(&p.url) else { continue };
            let v = match sign_in::classify_by_address(&p.url, &p.title) {
                None => continue,
                Some(ByAddress::Known(v)) => v,
                Some(ByAddress::Probe) => {
                    if probes >= PROBES_PER_TICK {
                        continue;
                    }
                    probes += 1;
                    let host = js::parse_url(&p.url).map(|u| js::hostname(&u)).unwrap_or_default();
                    let Some(expr) = sign_in::page_probe(&host) else { continue };
                    sign_in::probe_answer((self.d.probe)(port, p.id.clone(), expr).await.as_ref())
                }
            };
            if v == PageSignIn::Unknown {
                continue;
            }
            // One site in several tabs: a signed-in tab wins (the login tab may be an old one).
            match seen.iter_mut().find(|(s, _, _)| *s == site) {
                Some(e) if e.1 != PageSignIn::In => {
                    e.1 = v;
                    e.2 = p.id.clone();
                }
                Some(_) => {}
                None => seen.push((site, v, p.id.clone())),
            }
        }
        let mut notes: Vec<String> = Vec::new();
        let mut by_hand: Vec<String> = Vec::new();
        let mut alert: Option<(String, String, String)> = None;
        let mut back: Vec<String> = Vec::new();
        let changed = {
            let mut s = self.state.lock();
            // Stopped or restarted while this looked: what it saw is about a Chrome that is gone.
            if s.rt(id).map(|r| r.port) != Some(port) {
                return false;
            }
            let Some(b) = s.get(id).cloned() else { return false };
            let now = now_iso();
            let first = b.check.is_none();
            let mut sites = b.sites.clone().unwrap_or_default();
            let main_site = |site: &str| sign_in::has_probe(site) || b.start_url.as_deref().and_then(sign_in::site_of).as_deref() == Some(site);
            let mut changed = false;
            let mut any = false;
            let mut pending: HashSet<String> = HashSet::new();
            for (site, v, tab) in &seen {
                let watched = first || sites.contains_key(site) || main_site(site);
                if *v == PageSignIn::Out && !watched {
                    continue;
                }
                any = true;
                let key = format!("{id} {site}");
                let cur = sites.get(site).and_then(Value::as_str).map(str::to_string);
                if *v == PageSignIn::In {
                    s.out_ticks.remove(&key);
                    if cur.as_deref() != Some("in") {
                        if cur.as_deref() == Some("out") {
                            notes.push(format!("sign-in: signed in again on {site}"));
                        } else if b.check.as_ref().is_none_or(|c| c.state != "in") {
                            notes.push(format!("sign-in: signed in on {site}"));
                        }
                        sites.insert(site.clone(), json!("in"));
                        changed = true;
                    }
                    continue;
                }
                s.login_tab.insert(key.clone(), tab.clone());
                if cur.as_deref() == Some("out") {
                    continue;
                }
                if cur.as_deref() == Some("in") {
                    // Signed in before: the login page must stay OUT_TICKS looks (a page passing by isn't a logout).
                    let n = s.out_ticks.get(&key).copied().unwrap_or(0) + 1;
                    s.out_ticks.insert(key.clone(), n);
                    if n < OUT_TICKS {
                        pending.insert(site.clone());
                        continue;
                    }
                    s.out_ticks.remove(&key);
                    let main = main_site(site);
                    notes.push(format!("sign-in: was signed in, now needs sign-in on {site}{}", if main { "" } else { " (no alert: not the site this browser is for)" }));
                    if main {
                        alert = Some((b.id.clone(), b.name.clone(), site.clone()));
                    }
                } else {
                    notes.push(format!("sign-in: needs sign-in on {site}"));
                }
                sites.insert(site.clone(), json!("out"));
                changed = true;
            }
            let prefix = format!("{id} ");
            // Signed in by hand: in the open window (the user at the Mac, not a task), a tab that showed a site's
            // login page now shows that site signed in. Only the site's name and the time are kept.
            let mut hand = b.hand.clone();
            if s.rt(id).map(|r| r.mode) == Some(Mode::Visible) {
                for (site, v, tab) in &seen {
                    if *v == PageSignIn::Out {
                        s.hand_wait.insert(format!("{prefix}{}", sign_in::login_family(site)), tab.clone());
                    }
                }
                for (site, v, tab) in &seen {
                    if *v != PageSignIn::In {
                        continue;
                    }
                    let done: Vec<String> = s
                        .hand_wait
                        .iter()
                        .filter(|(k, t)| *t == tab && k.strip_prefix(&prefix).is_some_and(|f| sign_in::in_family(site, f)))
                        .map(|(k, _)| k.clone())
                        .collect();
                    for k in done {
                        s.hand_wait.remove(&k);
                        let fam = k[prefix.len()..].to_string();
                        notes.push(format!("sign-in: signed in by hand on {fam}"));
                        by_hand.push(fam.clone());
                        hand.shift_remove(&fam);
                        hand.insert(fam.clone(), json!(now));
                        // Its login page is behind it now: that page's site no longer reads as logged out.
                        for (k2, v2) in sites.iter_mut() {
                            if v2.as_str() == Some("out") && sign_in::same_login(k2, &fam) {
                                *v2 = json!("in");
                                s.out_ticks.remove(&format!("{prefix}{k2}"));
                            }
                        }
                        changed = true;
                    }
                }
                let skip = hand.len().saturating_sub(SITES_MAX);
                hand = hand.into_iter().skip(skip).collect();
            } else {
                s.hand_wait.retain(|k, _| !k.starts_with(&prefix));
            }
            // The alert ends only on proof: a site with a page check, or a sign-in by hand (also when a public page made
            // the site read "in" before). On any other site a page that isn't its login page may be public.
            let was_out = |site: &str| b.sites.as_ref().and_then(|m| m.get(site)).and_then(Value::as_str) == Some("out");
            back.extend(sites.iter().filter(|(k, v)| v.as_str() == Some("in") && (sign_in::has_probe(k) && was_out(k) || by_hand.iter().any(|f| sign_in::same_login(k, f)))).map(|(k, _)| k.clone()));
            // A site's login look that didn't come back this tick starts over.
            s.out_ticks.retain(|k, _| !(k.starts_with(&prefix) && !pending.contains(&k[prefix.len()..])));
            let seen_out = |site: &str| seen.iter().any(|(x, v, _)| x == site && *v == PageSignIn::Out);
            s.login_tab.retain(|k, _| {
                let Some(site) = k.strip_prefix(&prefix) else { return true };
                sites.get(site).and_then(Value::as_str) == Some("out") && seen_out(site)
            });
            if !any && !changed {
                false
            } else {
                s.checked_at.insert(id.to_string(), now.clone());
                // Kept small: the oldest sites dropped past SITES_MAX; the sites it is for are never dropped.
                let keys: Vec<String> = order_map(sites.clone()).keys().filter(|k| !main_site(k)).cloned().collect();
                let drop_n = keys.len().saturating_sub(SITES_MAX);
                for k in &keys[..drop_n] {
                    sites.shift_remove(k);
                }
                let ordered = order_map(sites.clone());
                let out_site = ordered
                    .iter()
                    .find(|(k, v)| v.as_str() == Some("out") && sign_in::has_probe(k))
                    .or_else(|| ordered.iter().find(|(_, v)| v.as_str() == Some("out")))
                    .map(|(k, _)| k.clone());
                let next = match &out_site {
                    Some(site) => SignInCheck { state: "out".into(), site: Some(site.clone()), at: now.clone() },
                    None => SignInCheck { state: "in".into(), site: ordered.keys().next().cloned(), at: now.clone() },
                };
                let bm = s.get_mut(id).expect("checked above");
                bm.sites = Some(sites);
                bm.hand = hand;
                if bm.check.as_ref().is_none_or(|c| c.state != next.state || c.site != next.site) {
                    bm.signed_in = next.state == "in";
                    bm.check = Some(next);
                    changed = true;
                }
                changed
            }
        };
        for n in notes {
            self.note(id, &n);
        }
        // Signed in by hand: a task's "signed out" mark on that site is over (login_health.rs).
        if !by_hand.is_empty()
            && let Ok(folder) = self.folder(id)
        {
            let _ = tokio::task::spawn_blocking(move || super::login_health::clear_marks(&folder, &by_hand)).await;
        }
        let f = self.on_signed_in.lock().clone().filter(|_| !back.is_empty());
        if let Some(f) = f {
            back.iter().for_each(|site| f(id, site));
        }
        if let Some((bid, name, site)) = alert {
            let f = self.on_logged_out.lock().clone();
            match f {
                Some(f) => f(&bid, &name, Some(&site)),
                None => (self.d.log)(&format!("[browsers] {name} ({bid}): logged-out alert not sent (the teammate isn't connected to the Rust board yet)")),
            }
        }
        changed
    }

    // --- The tabs a run works in (its ticket's web pages and live picture) -----------------------------------

    /// A run's browser tools say which tab they work in now (`report_tab`): only with the secret `grant` gave that
    /// run, for a browser it may use. Only the tab id is kept, in memory, until the run ends (`release`).
    pub fn report_tab(&self, token: &str, id: &str, target: &str) -> Result<(), BrowserError> {
        if !cdp::is_tab_id(target) {
            return Err(err(400, "Send the tab's id."));
        }
        let mut s = self.state.lock();
        let Some(g) = s.grants.values_mut().find(|g| !token.is_empty() && g.token == token) else {
            return Err(err(403, "Only the browser tools of a task that picked this browser can use it."));
        };
        if !g.ids.contains(id) {
            return Err(err(403, "This task didn't pick this browser."));
        }
        let tab = (id.to_string(), target.to_string());
        g.tabs.retain(|t| *t != tab);
        if g.tabs.len() >= TABS_MAX {
            g.tabs.remove(0);
        }
        g.tabs.push(tab);
        let tabs = s.task_tabs.entry(id.to_string()).or_default();
        // A Chrome running for days with many runs: a cap keeps this small (a forgotten tab only loses that guard).
        if tabs.len() >= 2000 {
            tabs.clear();
        }
        tabs.insert(target.to_string());
        Ok(())
    }

    /// The tabs a ticket's own runs worked in that are still open, the newest first, each with its browser's id. In a
    /// one-at-a-time browser only while the run holds it: after that the same tab may be another task's.
    pub async fn open_tabs(&self, slug: &str, ticket: &str) -> Vec<(String, PageTarget)> {
        let mut found: Vec<(String, u16, String)> = Vec::new();
        {
            let s = self.state.lock();
            for (key, g) in s.grants.iter().filter(|(_, g)| g.holder.kind == "task" && g.holder.slug == slug && g.holder.id == ticket) {
                for (id, target) in g.tabs.iter().rev() {
                    let held = s.leases.get(id).is_some_and(|l| l.contains_key(key));
                    let Some(b) = s.get(id).filter(|b| held || b.sharing != Sharing::Single) else { continue };
                    if let Some(rt) = s.rt(id) {
                        found.push((b.id.clone(), rt.port, target.clone()));
                    }
                }
            }
        }
        // One look per browser (a ticket has one or two).
        let mut pages: HashMap<u16, Vec<PageTarget>> = HashMap::new();
        for port in found.iter().map(|f| f.1).collect::<HashSet<_>>() {
            pages.insert(port, (self.d.pages)(port).await.unwrap_or_default());
        }
        found.into_iter().filter_map(|(id, port, target)| pages.get(&port)?.iter().find(|p| p.id == target).map(|p| (id, p.clone()))).collect()
    }

    /// Where a running browser listens: its port and path (the user's own browser on a ticket connects there).
    pub(super) fn address(&self, id: &str) -> Option<(u16, String)> {
        self.state.lock().rt(id).map(|r| (r.port, r.path.clone()))
    }

    /// Keeps a hold on a browser from running out; false when it is gone.
    pub(super) fn touch_hold(&self, id: &str, key: &str) -> bool {
        let now = (self.d.now)();
        match self.state.lock().leases.get_mut(id).and_then(|l| l.get_mut(key)) {
            Some(at) => {
                *at = now;
                true
            }
            None => false,
        }
    }

    /// The ticket's live picture (`live_tab`): the tab the ticket's own run works in now, in a running board browser,
    /// with a JPEG of it in the asked size (in memory only, never saved). None when that run has no such tab now (no run, no
    /// browser call yet, the browser stopped or the tab closed). A huddle helper's tab is not the ticket's run's.
    /// The state lock is never held across the browser calls.
    pub async fn live_tab(&self, slug: &str, ticket: &str, size: ShotSize) -> Result<Option<LiveTab>, BrowserError> {
        let found = {
            let s = self.state.lock();
            let tab = s.grants.iter().filter(|(_, g)| g.holder.kind == "task" && g.holder.slug == slug && g.holder.id == ticket).find_map(|(k, g)| g.tabs.last().cloned().map(|t| (k.clone(), t)));
            tab.and_then(|(key, (id, target))| {
                // Only while the run still holds the browser: after its hold ends (idle, or it let go of a one-at-a-time
                // browser) the next run may work in that same tab, which isn't this ticket's.
                if !s.leases.get(&id).is_some_and(|l| l.contains_key(&key)) {
                    return None;
                }
                let b = s.get(&id)?;
                let rt = s.rt(&id).filter(|_| !s.busy.contains_key(&id))?;
                Some((id, b.name.clone(), rt.port, target))
            })
        };
        let Some((id, name, port, target)) = found else { return Ok(None) };
        let Some(page) = (self.d.pages)(port).await.and_then(|p| p.into_iter().find(|x| x.id == target)) else { return Ok(None) };
        let jpeg = (self.d.shot)(port, target, size).await.map_err(|_| err(504, "The browser didn't send a picture of the tab in time. Trying again…"))?;
        Ok(Some(LiveTab { id, name, url: page.url, title: page.title, jpeg }))
    }

    // --- Sign-in screen (the Browsers window, from a phone too) -----------------------------------------

    /// The tab the sign-in screen shows: the one seen on a login page, only while it runs and needs sign-in.
    async fn screen_tab(&self, id: &str) -> Result<(u16, String), BrowserError> {
        let (port, tab) = {
            let s = self.state.lock();
            let Some(b) = s.get(id) else { return Err(err(404, NO_SUCH)) };
            let rt = s.rt(id);
            if rt.is_none() || s.busy.contains_key(id) {
                return Err(err(409, "This browser isn't running now."));
            }
            let Some(c) = b.check.as_ref().filter(|c| c.state == "out") else { return Err(err(409, "This browser doesn't need sign-in now.")) };
            let tab = c.site.as_ref().and_then(|site| s.login_tab.get(&format!("{id} {site}")).cloned());
            (rt.unwrap().port, tab)
        };
        let pages = (self.d.pages)(port).await;
        match tab {
            Some(t) if pages.is_some_and(|p| p.iter().any(|x| x.id == t)) => Ok((port, t)),
            _ => Err(err(409, "The login page was closed. Wait a few seconds for the next check.")),
        }
    }

    /// A JPEG of the login tab, in memory only (never saved), and its site.
    pub async fn screen(&self, id: &str) -> Result<(Vec<u8>, Option<String>), BrowserError> {
        use base64::Engine;
        let (port, tab) = self.screen_tab(id).await?;
        let shot = cdp::page_call(port, &tab, &[("Page.captureScreenshot", json!({ "format": "jpeg", "quality": 70 }))], Duration::from_secs(5)).await;
        let data = shot.ok().and_then(|r| r.into_iter().next()).and_then(|v| v.get("data").and_then(Value::as_str).map(str::to_string));
        let Some(data) = data else { return Err(err(504, "The browser didn't send a picture of the page in time. Trying again…")) };
        let jpeg = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).unwrap_or_default();
        Ok((jpeg, self.get(id).and_then(|b| b.check).and_then(|c| c.site)))
    }

    /// A tap or typing on the sign-in screen, passed to the login tab (`input`): a click at a share of the picture's
    /// width and height, text typed at the cursor, or one of a few keys. Nothing else.
    pub async fn input(&self, id: &str, ev: &Value) -> Result<(), BrowserError> {
        let get = |k: &str| ev.get(k).filter(|_| ev.is_object());
        let share = |v: Option<&Value>| v.and_then(Value::as_f64).filter(|_| v.is_some_and(Value::is_number)).is_some_and(|x| x.is_finite() && (0.0..=1.0).contains(&x));
        let ty = get("type").and_then(Value::as_str);
        let keys = |k: &str| -> Option<(&'static str, u32, Option<&'static str>)> {
            match k {
                "Enter" => Some(("Enter", 13, Some("\r"))),
                "Backspace" => Some(("Backspace", 8, None)),
                "Tab" => Some(("Tab", 9, None)),
                _ => None,
            }
        };
        if ty == Some("click") && !(share(get("x")) && share(get("y"))) {
            return Err(err(400, "A tap needs x and y between 0 and 1."));
        }
        if ty == Some("text") {
            let ok = get("text").and_then(Value::as_str).is_some_and(|t| !t.is_empty() && crate::prompts::js::len16(t) <= 200);
            if !ok {
                return Err(err(400, "Type up to 200 characters."));
            }
        }
        if ty == Some("key") && get("key").and_then(Value::as_str).and_then(keys).is_none() {
            return Err(err(400, "That key isn't one the sign-in screen sends."));
        }
        if !matches!(ty, Some("click" | "text" | "key")) {
            return Err(err(400, "Send a tap, text or a key."));
        }
        let (port, tab) = self.screen_tab(id).await?;
        // A hidden or background tab may hold input until it counts as focused; only for this one connection.
        let focus = ("Emulation.setFocusEmulationEnabled", json!({ "enabled": true }));
        let late = || err(504, "The browser didn't take that in time. Try again.");
        match ty {
            Some("click") => {
                let m = cdp::page_call(port, &tab, &[("Page.getLayoutMetrics", json!({}))], Duration::from_secs(3)).await.map_err(|_| late())?;
                let vp = m.first().and_then(|m| m.get("cssVisualViewport")).ok_or_else(late)?;
                let w = vp.get("clientWidth").and_then(Value::as_f64).unwrap_or(0.0);
                let h = vp.get("clientHeight").and_then(Value::as_f64).unwrap_or(0.0);
                let x = js_round(get("x").and_then(Value::as_f64).unwrap_or(0.0) * w);
                let y = js_round(get("y").and_then(Value::as_f64).unwrap_or(0.0) * h);
                let at = |t: &str| json!({ "type": t, "x": x, "y": y, "button": "left", "clickCount": 1 });
                cdp::page_call(
                    port,
                    &tab,
                    &[
                        focus,
                        ("Input.dispatchMouseEvent", json!({ "type": "mouseMoved", "x": x, "y": y })),
                        ("Input.dispatchMouseEvent", at("mousePressed")),
                        ("Input.dispatchMouseEvent", at("mouseReleased")),
                    ],
                    INPUT_TIMEOUT,
                )
                .await
                .map_err(|_| late())?;
            }
            Some("text") => {
                cdp::page_call(port, &tab, &[focus, ("Input.insertText", json!({ "text": get("text") }))], INPUT_TIMEOUT).await.map_err(|_| late())?;
            }
            _ => {
                let key = get("key").and_then(Value::as_str).unwrap_or_default();
                let (code, vk, text) = keys(key).expect("checked above");
                let base = |t: &str, with_text: bool| {
                    let mut m = Map::new();
                    m.insert("type".into(), json!(t));
                    m.insert("key".into(), json!(key));
                    m.insert("code".into(), json!(code));
                    m.insert("windowsVirtualKeyCode".into(), json!(vk));
                    m.insert("nativeVirtualKeyCode".into(), json!(vk));
                    if with_text
                        && let Some(t) = text {
                            m.insert("text".into(), json!(t));
                        }
                    Value::Object(m)
                };
                cdp::page_call(
                    port,
                    &tab,
                    &[focus, ("Input.dispatchKeyEvent", base("keyDown", true)), ("Input.dispatchKeyEvent", base("keyUp", false))],
                    INPUT_TIMEOUT,
                )
                .await
                .map_err(|_| late())?;
            }
        }
        Ok(())
    }

    /// For tests: close every running board browser cleanly.
    pub async fn close_all(self: &Arc<Self>) {
        let ids: Vec<String> = self.state.lock().running.iter().map(|(k, _)| k.clone()).collect();
        futures_util::future::join_all(ids.iter().map(|id| self.close(id, "the board quit"))).await;
    }
}

/// `Math.round`.
/// The tabs of a window and their addresses, in order: a change means someone used it (`tab_sig`). Titles are left
/// out (WhatsApp puts its unread count there).
fn tab_sig(pages: &[PageTarget]) -> String {
    pages.iter().map(|p| format!("{} {}", p.id, p.url)).collect::<Vec<_>>().join("\n")
}

/// Signed in enough to hide its window: some site signed in, none logged out, and no login page on its way to
/// counting as logged out.
/// A site signed in to by hand that the sign-in check now finds logged out: its login page's site, or the site
/// itself, reads "out".
fn hand_logged_out(b: &BoardBrowser, site: &str) -> bool {
    b.sites.as_ref().is_some_and(|m| m.iter().any(|(k, v)| v.as_str() == Some("out") && sign_in::in_family(&sign_in::login_family(k), site)))
}

/// The line a browser tool adds when it opens a site this browser isn't signed in to and another of the run's
/// browsers is (`signed`: the `--signed-in` argument, `{own, others: [{name, server, sites}]}`). None otherwise.
pub fn signed_in_elsewhere(url: &str, signed: &Value) -> Option<String> {
    let host = url::Url::parse(url).ok()?.host_str()?.trim_start_matches("www.").to_lowercase();
    let has = |v: &Value| v.as_array().into_iter().flatten().filter_map(Value::as_str).any(|s| sign_in::in_family(&host, &s.to_lowercase()));
    if has(&signed["own"]) {
        return None;
    }
    let other = signed["others"].as_array()?.iter().find(|o| has(&o["sites"]))?;
    let (name, server) = (other["name"].as_str()?, other["server"].as_str()?);
    Some(format!("Note: this browser isn't signed in to {host}, and the board browser \"{name}\" is. Use the tools on MCP server `{server}` for this site, and close this tab if you opened it only for that."))
}

/// `signed_in_sites` on a browser and its copied sites (no file read).
fn signed_in_sites_of<'a>(b: &BoardBrowser, copied: impl Iterator<Item = &'a String>) -> Vec<String> {
    // The sign-in check marks any visited page that isn't a login page "in"; only a site it really checks (a probe
    // site, or the site the browser starts on) counts as signed in.
    let start = b.start_url.as_deref().and_then(sign_in::site_of);
    let checked = b
        .sites
        .iter()
        .flatten()
        .filter(|(k, v)| v.as_str() == Some("in") && (sign_in::has_probe(k) || start.as_deref() == Some(k.as_str())))
        .map(|(k, _)| sign_in::login_family(k));
    let mut out: Vec<String> = Vec::new();
    for site in b.hand.keys().rev().cloned().chain(checked).chain(copied.cloned()) {
        if !out.contains(&site) && !hand_logged_out(b, &site) {
            out.push(site);
        }
    }
    out
}

fn signed_in_for_hiding(s: &State, id: &str) -> bool {
    let prefix = format!("{id} ");
    if s.out_ticks.keys().any(|k| k.starts_with(&prefix)) {
        return false;
    }
    let Some(b) = s.get(id) else { return false };
    match &b.sites {
        Some(m) if !m.is_empty() => {
            m.values().any(|v| v.as_str() == Some("in")) && !m.values().any(|v| v.as_str() == Some("out"))
        }
        _ => b.check.as_ref().is_some_and(|c| c.state == "in"),
    }
}

/// The next (tabs, since) for a window (`calm_since`): None while it isn't calm (signed out or in use); the same
/// start time while its tabs stay the same; a new start when they changed.
fn calm_since(prev: Option<&(String, f64)>, sig: &str, calm: bool, now: f64) -> Option<(String, f64)> {
    if !calm {
        return None;
    }
    match prev {
        Some((p, since)) if p == sig => Some((p.clone(), *since)),
        _ => Some((sig.to_string(), now)),
    }
}

fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// `encodeURIComponent` (a lone surrogate, which throws in JavaScript, can't happen in Rust text).
fn encode_uri_component(s: &str) -> String {
    const KEEP: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(s, KEEP).to_string()
}

fn set_mode(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
}

/// `mkdir(dir, {mode: 0o700})`: fails when it exists.
fn mkdir_private(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().mode(0o700).create(p)?;
    set_mode(p, 0o700);
    Ok(())
}

/// `board-browsers.json` as Bun reads it.
fn load(file: &Path) -> State {
    let mut s = State::default();
    let raw = match read_json(file) {
        Ok(Some(v)) => v,
        Ok(None) => return s,
        Err(e) => {
            eprintln!("board browsers: unreadable state {e}");
            return s;
        }
    };
    let str_of = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_string);
    if let Some(list) = raw.get("browsers").and_then(Value::as_array) {
        for b in list {
            let Some(id) = b.get("id").and_then(Value::as_str).filter(|i| valid_browser_id(i)) else { continue };
            let name = match b.get("name").and_then(Value::as_str) {
                Some(n) if !trim(n).is_empty() => slice16(n, NAME_MAX).to_string(),
                _ => name_from_id(id),
            };
            let created_at = match b.get("createdAt") {
                None | Some(Value::Null) => now_iso(),
                Some(v) => js::string(v),
            };
            let last_site = b.get("lastSite").filter(|l| super::devices::truthy(l)).and_then(|l| {
                let site = l.get("site")?.as_str()?.to_string();
                let at = match l.get("at") {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => js::string(v),
                };
                Some((site, at))
            });
            let check = b.get("check").filter(|c| super::devices::truthy(c)).and_then(|c| {
                let state = c.get("state")?.as_str().filter(|x| *x == "in" || *x == "out")?.to_string();
                let at = c.get("at")?.as_str()?.to_string();
                Some(SignInCheck { state, site: str_of(c.get("site")), at })
            });
            let sites = b.get("sites").filter(|x| super::devices::truthy(x) && x.is_object()).map(|x| {
                let all: Vec<(String, Value)> = order_map(x.as_object().cloned().unwrap_or_default())
                    .into_iter()
                    .filter(|(_, v)| v.as_str() == Some("in") || v.as_str() == Some("out"))
                    .collect();
                let skip = all.len().saturating_sub(SITES_MAX);
                all.into_iter().skip(skip).collect::<Map<String, Value>>()
            });
            let hand: Map<String, Value> = b.get("handSignIns").and_then(Value::as_object).map(|x| {
                let all: Vec<(String, Value)> = x.iter().filter(|(k, v)| !k.is_empty() && k.len() <= 253 && v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect();
                let skip = all.len().saturating_sub(SITES_MAX);
                all.into_iter().skip(skip).collect()
            }).unwrap_or_default();
            let sharing = b.get("sharing").and_then(Sharing::parse).unwrap_or_else(|| default_sharing(id, &name));
            s.browsers.push(BoardBrowser {
                id: id.to_string(),
                name,
                created_at,
                last_used_at: str_of(b.get("lastUsedAt")),
                last_site,
                keep_running: b.get("keepRunning") == Some(&Value::Bool(true)),
                signed_in: b.get("signedIn") == Some(&Value::Bool(true)),
                start_url: str_of(b.get("startUrl")),
                check,
                sites,
                hand,
                note: b.get("note").and_then(Value::as_str).map(|n| slice16(n, super::chromes::NOTE_MAX).to_string()).unwrap_or_default(),
                sharing,
                default: b.get("default") == Some(&Value::Bool(true)),
                in_app: b.get("inApp") != Some(&Value::Bool(false)),
            });
        }
    }
    s.own_chrome = raw.get("ownChrome") == Some(&Value::Bool(true));
    s.setup = raw.get("setup").and_then(Value::as_u64).unwrap_or(0);
    if let Some(run) = raw.get("running").and_then(Value::as_object) {
        for (id, r) in order_map(run.clone()) {
            if s.get(&id).is_none() {
                continue;
            }
            let int = |v: Option<&Value>| v.and_then(Value::as_f64).filter(|x| x.fract() == 0.0 && v.is_some_and(Value::is_number));
            let Some(port) = int(r.get("port")) else { continue };
            let Some(path) = r.get("path").and_then(Value::as_str) else { continue };
            if !(0.0..=65535.0).contains(&port) {
                continue;
            }
            s.running.push((
                id,
                Runtime {
                    pid: int(r.get("pid")).filter(|p| *p >= 0.0 && *p <= u32::MAX as f64).map(|p| p as u32),
                    port: port as u16,
                    path: path.to_string(),
                    mode: if r.get("mode").and_then(Value::as_str) == Some("visible") { Mode::Visible } else { Mode::Hidden },
                    started_at: match r.get("startedAt") {
                        None | Some(Value::Null) => now_iso(),
                        Some(v) => js::string(v),
                    },
                },
            ));
            s.chromes.extend(s.running.last().and_then(|(_, r)| r.pid));
        }
    }
    s
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Deps with no Chrome at all: nothing answers, nothing starts.
    fn fake(started: Arc<Mutex<Vec<Vec<String>>>>) -> BrowserDeps {
        BrowserDeps {
            chrome_bin: Arc::new(|| Some("/stub/chrome".into())),
            own_bin: Arc::new(|_, bin| Box::pin(async move { bin })),
            spawn: Arc::new(move |argv| {
                started.lock().push(argv.to_vec());
                Ok(4_000_000)
            }),
            owner: Arc::new(|_, _| Box::pin(async { Err("nothing listens on its port".into()) })),
            alive: Arc::new(|_| false),
            matches: Arc::new(|_| Box::pin(async { false })),
            close: Arc::new(|_| Box::pin(async { Ok(()) })),
            pages: Arc::new(|_| Box::pin(async { None })),
            probe: Arc::new(|_, _, _| Box::pin(async { None })),
            shot: Arc::new(|_, _, _| Box::pin(async { Err("no Chrome".to_string()) })),
            log: Arc::new(|_| {}),
            chrome_major: Arc::new(|| Box::pin(async { None })),
            windows: Arc::new(|_| Box::pin(async { None })),
            folder_used: Arc::new(|_| Box::pin(async { false })),
            quit: Arc::new(|_| true),
            front: Arc::new(|_| {}),
            google_in: Arc::new(|_, _| Box::pin(async { None })),
            now: Arc::new(ckanban_core::time::now_ms),
            idle_ms: IDLE_MS,
            start_timeout_ms: 2000,
            close_timeout_ms: 500,
            poll_ms: 10,
        }
    }

    fn holder(id: &str) -> Holder {
        Holder { kind: "task", slug: "b".into(), id: id.into() }
    }

    /// A board with one browser whose Chrome already runs (adopted on its port file, nothing spawned), and a clock
    /// the test moves.
    async fn running_board(d: &Path, clock: Arc<Mutex<f64>>, started: Arc<Mutex<Vec<Vec<String>>>>) -> Arc<BoardBrowsers> {
        let bb = BoardBrowsers::new(d, Arc::new(|| {}), running_deps(d, clock, started));
        bb.init().await;
        bb
    }

    /// The deps and files of `running_board`, for a board built elsewhere (`Browsers::with_deps`).
    pub(crate) fn running_deps(d: &Path, clock: Arc<Mutex<f64>>, started: Arc<Mutex<Vec<Vec<String>>>>) -> BrowserDeps {
        let dir = d.join("browsers/biz-whatsapp");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(PORT_FILE), "53111\n/devtools/browser/0b5e5a6c-1111-2222-3333-444455556666\n").unwrap();
        std::fs::write(d.join("board-browsers.json"), r#"{"browsers":[{"id":"biz-whatsapp","name":"Biz WhatsApp","createdAt":"2026-11-01T10:00:00.000Z","lastUsedAt":null,"lastSite":null,"keepRunning":false,"signedIn":true,"startUrl":null,"check":null}],"running":{}}"#).unwrap();
        let mut deps = fake(started);
        // Asked to close, it is gone.
        let closed = Arc::new(AtomicBool::new(false));
        let (c1, c2, c3) = (closed.clone(), closed.clone(), closed);
        deps.matches = Arc::new(move |pf| {
            let up = !c1.load(Ordering::SeqCst);
            Box::pin(async move { up && pf.port == 53111 })
        });
        deps.close = Arc::new(move |_| {
            c2.store(true, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        });
        deps.owner = Arc::new(|_, _| Box::pin(async { Ok(PortOwner { pid: 777, headless: true, own_copy: true }) }));
        deps.alive = Arc::new(move |pid| pid == 777 && !c3.load(Ordering::SeqCst));
        deps.now = Arc::new(move || *clock.lock());
        deps
    }

    #[tokio::test]
    async fn a_tickets_open_pages_are_its_own_runs_tabs_newest_first() {
        let d = tempfile::tempdir().unwrap();
        let mut deps = running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        deps.pages = Arc::new(|_| {
            let page = |id: &str| PageTarget { id: id.into(), title: id.into(), url: format!("http://localhost/{id}") };
            let p = vec![page("ONE"), page("TWO"), page("OTHER"), page("HELPER")];
            Box::pin(async move { Some(p) })
        });
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let id = "biz-whatsapp";
        let run = bb.grant("b/t1", &[id.to_string()], holder("t1"));
        let other = bb.grant("b/t2", &[id.to_string()], holder("t2"));
        let helper = bb.grant("huddle:b/h1/qa", &[id.to_string()], Holder { kind: "huddle", slug: "b".into(), id: "t1".into() });
        for (token, tab) in [(&run, "ONE"), (&run, "CLOSED"), (&run, "TWO"), (&run, "ONE"), (&other, "OTHER"), (&helper, "HELPER")] {
            bb.report_tab(token, id, tab).unwrap();
        }
        let mine = || async { bb.open_tabs("b", "t1").await.into_iter().map(|(_, p)| p.id).collect::<Vec<_>>() };
        bb.claim(&run, id).await.ok();
        bb.state.lock().leases.entry(id.into()).or_default().insert("b/t1".into(), 1.0);
        assert_eq!(mine().await, ["ONE", "TWO"]);
        // One at a time and let go: that tab may be the next task's by now.
        bb.state.lock().get_mut(id).unwrap().sharing = Sharing::Single;
        bb.state.lock().leases.clear();
        assert_eq!(mine().await, Vec::<String>::new());
        bb.state.lock().get_mut(id).unwrap().sharing = Sharing::Shared;
        assert_eq!(mine().await, ["ONE", "TWO"]);
        // Many tabs: only the last ones are remembered.
        for i in 0..50 {
            bb.report_tab(&run, id, &format!("T{i}")).unwrap();
        }
        assert_eq!(bb.state.lock().grants["b/t1"].tabs.len(), TABS_MAX);
    }

    #[tokio::test]
    async fn only_a_runs_own_secret_reports_a_tab() {
        let d = tempfile::tempdir().unwrap();
        let deps = running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let id = "biz-whatsapp";
        let token = bb.grant("b/t1", &[id.to_string()], holder("t1"));
        // Only the run's secret, for a browser it picked, with a real tab id.
        assert_eq!(bb.report_tab("", id, "TAB-RUN").unwrap_err().status, 403);
        assert_eq!(bb.report_tab("nope", id, "TAB-RUN").unwrap_err().status, 403);
        assert_eq!(bb.report_tab(&token, "other", "TAB-RUN").unwrap_err().status, 403);
        assert_eq!(bb.report_tab(&token, id, "../x").unwrap_err().status, 400);
        bb.report_tab(&token, id, "TAB-RUN").unwrap();
        // The run ends, and its secret with it.
        bb.release("b/t1");
        assert_eq!(bb.report_tab(&token, id, "TAB-RUN").unwrap_err().status, 403);
    }

    #[tokio::test]
    async fn the_live_picture_shows_only_the_tickets_own_runs_reported_tab() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let mut deps = running_deps(d.path(), clock, Arc::new(Mutex::new(Vec::new())));
        let page = |id: &str, url: &str| PageTarget { id: id.into(), title: "Q4".into(), url: url.into() };
        let pages = vec![page("TAB-RUN", "https://notion.so/q4"), page("TAB-OTHER", "https://mail.example.com/")];
        deps.pages = Arc::new(move |_| {
            let p = pages.clone();
            Box::pin(async move { Some(p) })
        });
        let shots = Arc::new(Mutex::new(Vec::new()));
        let s2 = shots.clone();
        deps.shot = Arc::new(move |port, target, size| {
            s2.lock().push((port, target.clone(), size));
            Box::pin(async move { Ok(format!("jpeg of {target}").into_bytes()) })
        });
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let id = "biz-whatsapp";
        let token = bb.grant("b/t1", &[id.to_string()], holder("t1"));
        let helper = bb.grant("huddle:b/h1/qa", &[id.to_string()], Holder { kind: "huddle", slug: "b".into(), id: "t1".into() });
        // Nothing reported yet: no picture, and nothing was taken.
        assert_eq!(bb.live_tab("b", "t1", ShotSize::Small).await.unwrap(), None);
        // Only the run's secret, for a browser it picked, with a real tab id.
        assert_eq!(bb.report_tab("", id, "TAB-RUN").unwrap_err().status, 403);
        assert_eq!(bb.report_tab("nope", id, "TAB-RUN").unwrap_err().status, 403);
        assert_eq!(bb.report_tab(&token, "other", "TAB-RUN").unwrap_err().status, 403);
        assert_eq!(bb.report_tab(&token, id, "../x").unwrap_err().status, 400);
        // A huddle helper's tab is not the ticket's run's.
        bb.report_tab(&helper, id, "TAB-OTHER").unwrap();
        assert_eq!(bb.live_tab("b", "t1", ShotSize::Small).await.unwrap(), None);
        bb.report_tab(&token, id, "TAB-RUN").unwrap();
        // Not held yet (no browser call since the grant): no picture.
        assert_eq!(bb.live_tab("b", "t1", ShotSize::Small).await.unwrap(), None);
        bb.claim(&token, id).await.unwrap();
        let live = bb.live_tab("b", "t1", ShotSize::Small).await.unwrap().unwrap();
        assert_eq!((live.id.as_str(), live.name.as_str(), live.url.as_str()), (id, "Biz WhatsApp", "https://notion.so/q4"));
        assert_eq!(live.jpeg, b"jpeg of TAB-RUN");
        assert_eq!(*shots.lock(), vec![(53111, "TAB-RUN".to_string(), ShotSize::Small)]);
        // Another ticket, or another board, sees nothing.
        assert_eq!(bb.live_tab("b", "t2", ShotSize::Small).await.unwrap(), None);
        assert_eq!(bb.live_tab("c", "t1", ShotSize::Small).await.unwrap(), None);
        // A tab that closed has no picture.
        bb.report_tab(&token, id, "TAB-GONE").unwrap();
        assert_eq!(bb.live_tab("b", "t1", ShotSize::Small).await.unwrap(), None);
        // The run's hold ends (idle, or it let go of the browser): no picture, though the tab is still there.
        bb.report_tab(&token, id, "TAB-RUN").unwrap();
        bb.drop_hold(id, "b/t1");
        assert_eq!(bb.live_tab("b", "t1", ShotSize::Small).await.unwrap(), None);
        // Its next browser call holds it again.
        bb.claim(&token, id).await.unwrap();
        assert!(bb.live_tab("b", "t1", ShotSize::Big).await.unwrap().is_some());
        // The run ends: its tab is forgotten.
        bb.release("b/t1");
        assert_eq!(bb.live_tab("b", "t1", ShotSize::Small).await.unwrap(), None);
        assert_eq!(shots.lock().len(), 2);
        assert_eq!(shots.lock()[1].2, ShotSize::Big);
    }

    /// The real picture call against a real Chrome (hidden, a background tab): `cargo test -- --ignored live_shot`.
    #[tokio::test]
    #[ignore]
    async fn live_shot_of_a_background_tab_in_real_chrome() {
        let Some(bin) = find_chrome() else { return };
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().to_string_lossy().to_string();
        let argv = chrome_args(&bin, &dir, Mode::Hidden, None, Some("data:text/html,<h1 style='font-size:120px'>first</h1>"));
        let mut child = std::process::Command::new(&argv[0]).args(&argv[1..]).spawn().unwrap();
        let mut port = None;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if let Some(pf) = cdp::read_port_file(d.path()).await {
                port = Some(pf.port);
                break;
            }
        }
        let port = port.unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let pages = cdp::list_pages(port, Duration::from_secs(2)).await.unwrap();
        let first = pages.iter().find(|p| p.url.starts_with("data:")).unwrap().id.clone();
        // Open a second tab in front of it: the first one is now in the background.
        let _ = cdp::http("PUT", port, "/json/new?about:blank", Duration::from_secs(2)).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let jpeg = cdp::page_shot(port, &first, ShotSize::Small, LIVE_TIMEOUT).await.unwrap();
        let _ = child.kill();
        assert_eq!(&jpeg[..2], &[0xff, 0xd8], "a JPEG");
        assert!(jpeg.len() > 1500, "not blank: {} bytes", jpeg.len());
        // The window's own width: the JPEG's frame header holds the size.
        let sof = jpeg.windows(2).position(|w| w == [0xff, 0xc0]).unwrap();
        let w = u16::from_be_bytes([jpeg[sof + 7], jpeg[sof + 8]]);
        assert_eq!(w, 1280);
    }

    #[tokio::test]
    async fn a_run_holds_a_browser_only_from_its_first_call_until_it_ends() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = running_board(d.path(), clock.clone(), started.clone()).await;
        let id = "biz-whatsapp";
        let token = bb.grant("b/t1", &[id.to_string()], holder("t1"));
        // Granted but never used: not held, so a sign-in wouldn't wait.
        assert_eq!(bb.in_use(id), 0);
        assert_eq!(bb.view().0[0]["holders"], json!([]));
        // Outside callers and other runs' secrets can't hold it.
        assert_eq!(bb.claim("", id).await.unwrap_err().status, 403);
        assert_eq!(bb.claim("not-the-secret", id).await.unwrap_err().status, 403);
        let other = bb.grant("b/t2", &[], holder("t2"));
        assert_eq!(bb.claim(&other, id).await.unwrap_err().status, 403);
        // The first browser call holds it and names the run.
        assert_eq!(bb.claim(&token, id).await.unwrap(), 53111);
        assert_eq!(bb.in_use(id), 1);
        assert_eq!(bb.view().0[0]["holders"], json!([{ "kind": "task", "slug": "b", "id": "t1" }]));
        // Asking again keeps the same secret.
        assert_eq!(bb.grant("b/t1", &[id.to_string()], holder("t1")), token);
        // The run ends: it lets go, and its secret stops working.
        bb.release("b/t1");
        assert_eq!(bb.in_use(id), 0);
        assert_eq!(bb.claim(&token, id).await.unwrap_err().status, 403);
        assert_eq!(bb.in_use(id), 0);
    }

    #[tokio::test]
    async fn a_one_at_a_time_browser_is_claimed_only_in_its_turn() {
        use crate::browsers::devices::{Devices, TakeResult};
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let bb = running_board(d.path(), clock, Arc::new(Mutex::new(Vec::new()))).await;
        let id = "biz-whatsapp";
        assert_eq!(bb.get(id).unwrap().sharing, Sharing::Single, "WhatsApp reads as one at a time");
        let devices = Arc::new(Devices::new(d.path(), Arc::new(|_: &[String]| {})));
        let dv = devices.clone();
        bb.set_turn_check(Arc::new(move |_: &str, h: &Holder, id: &str| dv.holds(&h.slug, &h.id, id)));
        let (t1, t2) = (bb.grant("b/t1", &[id.to_string()], holder("t1")), bb.grant("b/t2", &[id.to_string()], holder("t2")));
        // Not taken: refused, with what to do.
        let e = bb.claim(&t1, id).await.unwrap_err();
        assert_eq!(e.status, 409);
        assert!(e.message.contains("take_devices tool ([\"biz-whatsapp\"])") && e.message.contains("one task at a time"), "{}", e.message);
        assert_eq!(bb.in_use(id), 0);
        // t1 takes its turn: its tools work. t2 waits in line and is refused meanwhile.
        assert!(matches!(devices.take("b", "t1", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        assert_eq!(bb.claim(&t1, id).await.unwrap(), 53111);
        assert!(matches!(devices.take("b", "t2", &json!([id]), 0.0).await.unwrap(), TakeResult::Waiting { place: 1, .. }));
        assert_eq!(bb.claim(&t2, id).await.unwrap_err().status, 409);
        assert_eq!(bb.in_use(id), 1);
        // t1 lets go (release_devices): its hold ends at once and its next call is refused; t2 gets the turn.
        devices.release("b", "t1", Some(&json!([id]))).unwrap();
        bb.drop_hold(id, "b/t1");
        assert_eq!(bb.in_use(id), 0);
        assert_eq!(bb.claim(&t1, id).await.unwrap_err().status, 409);
        assert!(devices.holds("b", "t2", id));
        assert_eq!(bb.claim(&t2, id).await.unwrap(), 53111);
        // A huddle helper of a task uses that task's turn (taking it when free is `Browsers`' check, tested there).
        let h = bb.grant("huddle:b/h1/qa", &[id.to_string()], Holder { kind: "huddle", slug: "b".into(), id: "t1".into() });
        assert!(bb.claim(&h, id).await.unwrap_err().message.contains("teammate in a huddle can't wait in line"));
        let h2 = bb.grant("huddle:b/h2/qa", &[id.to_string()], Holder { kind: "huddle", slug: "b".into(), id: "t2".into() });
        assert_eq!(bb.claim(&h2, id).await.unwrap(), 53111);
        // A shared browser needs no turn.
        bb.update(id, &BrowserChange { sharing: Some(&json!("shared")), ..Default::default() }).unwrap();
        assert_eq!(bb.claim(&t1, id).await.unwrap(), 53111);
    }

    #[tokio::test]
    async fn runs_wait_for_the_one_time_setup_after_a_start() {
        let d = tempfile::tempdir().unwrap();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        // Before init: not ready (a run would wait, here at most 50 ms).
        let t = Instant::now();
        bb.wait_ready(Duration::from_millis(50)).await;
        assert!(t.elapsed() >= Duration::from_millis(50));
        let me = bb.clone();
        let waiter = tokio::spawn(async move { me.wait_ready(Duration::from_secs(30)).await; me.default_id() });
        bb.init().await;
        // Once init ran the setup, the waiting run reads the default it made.
        assert_eq!(waiter.await.unwrap().as_deref(), Some("everyday"));
        assert!(bb.get("everyday").is_some());
    }

    #[tokio::test]
    async fn an_idle_run_lets_go_and_its_next_call_holds_it_again() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = running_board(d.path(), clock.clone(), started.clone()).await;
        let id = "biz-whatsapp";
        let token = bb.grant("huddle:b/h1/qa", &[id.to_string()], Holder { kind: "huddle", slug: "b".into(), id: "t1".into() });
        bb.claim(&token, id).await.unwrap();
        // A call within the idle time keeps the hold.
        *clock.lock() += LEASE_IDLE_MS - 1.0;
        bb.claim(&token, id).await.unwrap();
        *clock.lock() += LEASE_IDLE_MS - 1.0;
        bb.expire_leases();
        assert_eq!(bb.in_use(id), 1);
        assert_eq!(bb.view().0[0]["holders"][0]["kind"], "huddle");
        // No call for the idle time: it lets go.
        *clock.lock() += 2.0;
        bb.expire_leases();
        assert_eq!(bb.in_use(id), 0);
        // Its next call holds it again: the hold ran out, the right to use it didn't. Nothing new was started.
        assert_eq!(bb.claim(&token, id).await.unwrap(), 53111);
        assert_eq!(bb.in_use(id), 1);
        assert!(started.lock().is_empty());
        bb.release("huddle:b/h1/qa");
        assert_eq!(bb.in_use(id), 0);
    }

    #[tokio::test]
    async fn open_window_waits_for_the_holder_then_opens() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = running_board(d.path(), clock.clone(), started.clone()).await;
        let id = "biz-whatsapp";
        let token = bb.grant("b/t1", &[id.to_string()], holder("t1"));
        // Granted, never called: the window doesn't wait (it goes ahead, and starts Chrome with a window).
        bb.claim(&token, id).await.unwrap();
        let (opened, msg) = bb.open_window(id, &Value::Null).await.unwrap();
        assert!(!opened, "{msg}");
        assert!(bb.view().0[0]["windowPending"].as_bool().unwrap());
        assert!(started.lock().is_empty(), "nothing taken from the run mid-task");
        // The run goes idle: the window it waited for opens (with a window, not hidden).
        *clock.lock() += LEASE_IDLE_MS;
        bb.expire_leases();
        for _ in 0..300 {
            if !started.lock().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let argv = started.lock().first().cloned().expect("the window was opened once the run let go");
        assert!(!argv.iter().any(|a| a.starts_with("--headless")));
    }

    #[tokio::test]
    async fn looking_around_opens_the_normal_window_and_signing_in_the_one_without_ai_whatever_the_site() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(started.clone()));
        bb.init().await;
        let id = bb.add(&json!("Work"), None, None).await.unwrap().id;
        // Look around: the normal window, with the port (the stub dies: 502).
        for page in [Value::Null, json!("example.com/login"), json!("accounts.google.com")] {
            let n = started.lock().len();
            assert_eq!(bb.open_window(&id, &page).await.unwrap_err().status, 502);
            let argv = started.lock()[n].clone();
            assert!(argv.contains(&"--remote-debugging-port=0".to_string()), "{argv:?}");
            assert!(!argv.iter().any(|a| a.starts_with("--headless")));
        }
        assert_eq!(started.lock()[1].last().unwrap(), "https://example.com/login");
        // Sign in: the window without AI (no port).
        for page in [json!("accounts.google.com"), json!("notion.so/login"), json!("buildkite.com"), Value::Null] {
            let n = started.lock().len();
            assert!(bb.open_window_as(&id, &page, true).await.unwrap().0);
            let argv = started.lock()[n].clone();
            assert!(!argv.iter().any(|a| a.starts_with("--remote-debugging") || a.starts_with("--headless")), "{argv:?}");
            for _ in 0..300 {
                if !bb.signing_in(&id) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }

    #[tokio::test]
    async fn a_sign_in_window_asked_for_during_a_task_opens_without_ai_once_it_is_done() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = running_board(d.path(), clock.clone(), started.clone()).await;
        let id = "biz-whatsapp";
        let token = bb.grant("b/t1", &[id.to_string()], holder("t1"));
        bb.claim(&token, id).await.unwrap();
        let (opened, _) = bb.open_window_as(id, &json!("accounts.google.com/signin"), true).await.unwrap();
        assert!(!opened);
        bb.release("b/t1");
        for _ in 0..300 {
            if !started.lock().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let argv = started.lock().first().cloned().expect("opened once the task let go");
        assert!(!argv.iter().any(|a| a.starts_with("--remote-debugging")), "{argv:?}");
        assert_eq!(argv.last().unwrap(), "https://accounts.google.com/signin");
    }

    #[test]
    fn opening_a_site_only_another_browser_is_signed_in_to_names_that_browser() {
        let signed = json!({ "own": ["github.com"], "others": [{ "name": "Work", "server": "browser-work", "sites": ["notion.so", "github.com"] }] });
        let hint = signed_in_elsewhere("https://www.notion.so/team", &signed).expect("named");
        assert!(hint.contains("isn't signed in to notion.so") && hint.contains("\"Work\" is") && hint.contains("MCP server `browser-work`"), "{hint}");
        assert!(signed_in_elsewhere("https://app.notion.so/", &signed).is_some(), "a subdomain is the same site");
        assert_eq!(signed_in_elsewhere("https://github.com/x", &signed), None, "this browser is signed in there too");
        assert_eq!(signed_in_elsewhere("https://example.com/", &signed), None);
        assert_eq!(signed_in_elsewhere("about:blank", &signed), None);
        assert_eq!(signed_in_elsewhere("https://notion.so.evil.com/", &signed), None);
    }

    #[test]
    fn signed_in_sites_join_hand_checked_and_copied_without_logged_out_ones() {
        let mut hand = Map::new();
        hand.insert("google.com".into(), json!("2026-12-01T00:00:00.000Z"));
        hand.insert("notion.so".into(), json!("2026-12-02T00:00:00.000Z"));
        let mut sites = Map::new();
        sites.insert("web.whatsapp.com".into(), json!("in"));
        sites.insert("accounts.google.com".into(), json!("in"));
        sites.insert("mail.notion.so".into(), json!("out"));
        sites.insert("maps.apple.com".into(), json!("in"));
        sites.insert("app.example.com".into(), json!("in"));
        let b = BoardBrowser {
            id: "w".into(),
            name: "W".into(),
            created_at: String::new(),
            last_used_at: None,
            last_site: None,
            keep_running: false,
            signed_in: true,
            start_url: Some("https://app.example.com/home".into()),
            check: None,
            sites: Some(sites),
            hand,
            note: String::new(),
            sharing: Sharing::Shared,
            default: true,
            in_app: true,
        };
        let copied = ["github.com".to_string(), "google.com".to_string(), "x.com".to_string()];
        // notion.so is left out: its sign-in check sees it logged out now. maps.apple.com was only visited (not a site
        // the check watches); app.example.com is the browser's start site.
        assert_eq!(signed_in_sites_of(&b, copied.iter()), ["google.com", "web.whatsapp.com", "app.example.com", "github.com", "x.com"]);
    }

    #[test]
    fn names_slugs_and_addresses_like_bun() {
        assert_eq!(slug_for("  Work: WhatsApp!"), "work-whatsapp");
        assert_eq!(slug_for("Café Ünïcode"), "cafe-u-ni-code");
        assert_eq!(slug_for("!!!"), "browser");
        assert_eq!(name_from_id("fatt-interior-whatsapp"), "Fatt Interior WhatsApp");
        assert_eq!(clean_start_url(&json!("web.whatsapp.com")).unwrap(), Some("https://web.whatsapp.com/".into()));
        assert_eq!(clean_start_url(&json!("example.com/login")).unwrap(), Some("https://example.com/login".into()));
        assert_eq!(clean_start_url(&json!("ftp://example.com")).unwrap_err().status, 400);
        assert_eq!(clean_start_url(&json!(null)).unwrap(), None);
        assert!(clean_start_url(&json!("not a url at all://")).is_err());
        assert!(has_data_dir("chrome --user-data-dir=/a/b --x", "/a/b"));
        assert!(!has_data_dir("chrome --user-data-dir=/a/bc", "/a/b"));
        assert_eq!(parse_listeners("p12\nn127.0.0.1:9222\nn*:80\n", 9222), (vec![12], vec!["127.0.0.1:9222".to_string()]));
        assert!(loopback("[::1]:9222"));
        assert!(!loopback("*:9222"));
        let a = chrome_args("/c", "/d", Mode::Hidden, None, None);
        assert_eq!(a.last().unwrap(), "about:blank");
        assert!(a.contains(&"--headless=new".to_string()));
        assert!(a.contains(&"--use-mock-keychain".to_string()));
        // No slowing down of covered or minimised windows, with a window and hidden alike.
        for mode in [Mode::Visible, Mode::Hidden] {
            let a = chrome_args("/c", "/d", mode, None, Some("https://web.whatsapp.com/"));
            for f in NO_SLOWDOWN {
                assert!(a.contains(&f.to_string()), "{mode:?} lacks {f}");
            }
            assert_eq!(a.contains(&"--headless=new".to_string()), mode == Mode::Hidden);
        }
        assert_eq!(encode_uri_component("https://a.b/c?d=e f"), "https%3A%2F%2Fa.b%2Fc%3Fd%3De%20f");
    }

    fn browsers_file(d: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(d.join("board-browsers.json")).unwrap()).unwrap()
    }

    fn defaults(bb: &BoardBrowsers) -> Vec<String> {
        bb.state.lock().browsers.iter().filter(|b| b.default).map(|b| b.id.clone()).collect()
    }

    /// The one-time setup of a list saved before defaults: WhatsApp browsers single, the rest shared, the first
    /// non-WhatsApp browser the default; no Chrome pick anywhere, so the opt-in stays off. A second start changes nothing.
    #[tokio::test]
    async fn setup_keeps_every_browser_and_picks_a_non_whatsapp_default() {
        let d = tempfile::tempdir().unwrap();
        for id in ["biz-whatsapp", "work-google", "shop"] {
            std::fs::create_dir_all(d.path().join("browsers").join(id)).unwrap();
        }
        let old = json!({"browsers": [
            {"id": "biz-whatsapp", "name": "Biz", "createdAt": "2026-11-01T10:00:00.000Z", "lastUsedAt": null, "lastSite": null, "keepRunning": false, "signedIn": true, "startUrl": null, "check": null},
            {"id": "work-google", "name": "Work Google", "createdAt": "2026-11-01T10:00:00.000Z", "lastUsedAt": null, "lastSite": null, "keepRunning": false, "signedIn": false, "startUrl": null, "check": null},
            {"id": "shop", "name": "Shop WhatsApp", "createdAt": "2026-11-01T10:00:00.000Z", "lastUsedAt": null, "lastSite": null, "keepRunning": false, "signedIn": false, "startUrl": null, "check": null},
        ], "running": {}});
        std::fs::write(d.path().join("board-browsers.json"), serde_json::to_string_pretty(&old).unwrap()).unwrap();
        // A board that picks a board browser only: not the user's own Chrome.
        let board = d.path().join("profiles/b");
        std::fs::create_dir_all(&board).unwrap();
        std::fs::write(board.join("profile.json"), r#"{"slug":"b","browsers":[{"kind":"board","id":"work-google"}]}"#).unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(started.clone()));
        bb.init().await;
        let f = browsers_file(d.path());
        let ids: Vec<&str> = f["browsers"].as_array().unwrap().iter().map(|b| b["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["biz-whatsapp", "work-google", "shop"], "no browser lost, none added");
        let sharing: Vec<&str> = f["browsers"].as_array().unwrap().iter().map(|b| b["sharing"].as_str().unwrap()).collect();
        assert_eq!(sharing, ["single", "shared", "single"], "WhatsApp by id or by name");
        assert_eq!(defaults(&bb), ["work-google"]);
        assert_eq!((f["ownChrome"].clone(), f["setup"].clone()), (json!(false), json!(1)));
        assert_eq!(f["browsers"][0]["note"], "");
        assert_eq!(std::fs::read_to_string(board.join("profile.json")).unwrap(), r#"{"slug":"b","browsers":[{"kind":"board","id":"work-google"}]}"#);
        let text = std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap();
        // Done once: a second start, even with a Chrome pick now, leaves the file alone.
        std::fs::write(board.join("profile.json"), r#"{"slug":"b","chrome":"dev-1"}"#).unwrap();
        let again = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(started.clone()));
        again.init().await;
        assert_eq!(std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap(), text);
        assert!(started.lock().is_empty(), "setup never starts Chrome");
    }

    /// Only WhatsApp browsers (or none, a new install): an empty "Everyday" browser is made the default, folder and
    /// all, without starting Chrome. A Chrome pick somewhere turns the opt-in on and stays as it was.
    #[tokio::test]
    async fn setup_makes_everyday_and_allows_own_chrome_when_picked() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("browsers/personal-whatsapp")).unwrap();
        let sched = d.path().join("profiles/b/schedules");
        std::fs::create_dir_all(&sched).unwrap();
        let pick = r#"{"id":"aaaaaaaa","browsers":[{"kind":"chrome","id":"8e20160c"}]}"#;
        std::fs::write(sched.join("aaaaaaaa.json"), pick).unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(started.clone()));
        bb.init().await;
        let ids = bb.ids();
        assert_eq!(ids, ["personal-whatsapp", "everyday"]);
        let e = bb.get("everyday").unwrap();
        assert_eq!((e.name.as_str(), e.sharing, e.default, e.signed_in), ("Everyday", Sharing::Shared, true, false));
        assert_eq!(bb.get("personal-whatsapp").unwrap().sharing, Sharing::Single);
        assert!(d.path().join("browsers/everyday").is_dir());
        assert!(started.lock().is_empty());
        assert!(bb.own_chrome());
        assert_eq!(std::fs::read_to_string(sched.join("aaaaaaaa.json")).unwrap(), pick);
        // A new install: Everyday alone, opt-in off.
        let fresh = tempfile::tempdir().unwrap();
        let nb = BoardBrowsers::new(fresh.path(), Arc::new(|| {}), fake(started.clone()));
        nb.init().await;
        assert_eq!(nb.ids(), ["everyday"]);
        assert_eq!(nb.default_id().as_deref(), Some("everyday"));
        assert!(!nb.own_chrome());
    }

    /// Make default moves it in one save; removing the default hands it on; the last browser can't be removed.
    #[tokio::test]
    async fn the_default_moves_and_is_never_lost() {
        let d = tempfile::tempdir().unwrap();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        bb.init().await;
        let wa = bb.add(&json!("Shop WhatsApp"), Some(&json!("  customer   chats ")), None).await.unwrap();
        assert_eq!((wa.sharing, wa.default, wa.note.as_str()), (Sharing::Single, false, "customer chats"));
        let work = bb.add(&json!("Work"), None, Some(&json!("single"))).await.unwrap();
        assert_eq!(work.sharing, Sharing::Single);
        assert_eq!(bb.add(&json!("X"), None, Some(&json!("both"))).await.unwrap_err().status, 400);
        let set = |v: Value| BrowserChange { default: Some(Box::leak(Box::new(v))), ..Default::default() };
        bb.update("work", &set(json!(true))).unwrap();
        assert_eq!(defaults(&bb), ["work"]);
        let f = browsers_file(d.path());
        assert_eq!(f["browsers"].as_array().unwrap().iter().filter(|b| b["default"] == json!(true)).count(), 1);
        assert_eq!(bb.update("work", &set(json!(false))).unwrap_err().status, 400);
        // A bad field anywhere changes nothing.
        let bad = BrowserChange { name: Some(&json!("Renamed")), sharing: Some(&json!("nope")), ..Default::default() };
        assert_eq!(bb.update("work", &bad).unwrap_err().status, 400);
        assert_eq!(bb.get("work").unwrap().name, "Work");
        let ok = BrowserChange { note: Some(&json!(null)), sharing: Some(&json!("shared")), ..Default::default() };
        assert_eq!(bb.update("shop-whatsapp", &ok).unwrap().sharing, Sharing::Shared);
        // Removing the default: the first shared browser left takes over.
        bb.remove("work").await.unwrap();
        assert_eq!(defaults(&bb), ["everyday"]);
        bb.remove("everyday").await.unwrap();
        assert_eq!(defaults(&bb), ["shop-whatsapp"]);
        assert_eq!(bb.remove("shop-whatsapp").await.unwrap_err().status, 409);
        assert_eq!(bb.ids(), ["shop-whatsapp"]);
        bb.set_own_chrome(&json!(true)).unwrap();
        assert_eq!(browsers_file(d.path())["ownChrome"], json!(true));
        assert_eq!(bb.set_own_chrome(&json!("yes")).unwrap_err().status, 400);
    }

    #[tokio::test]
    async fn add_open_close_remove_without_chrome() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(started.clone()));
        bb.init().await;
        let b = bb.add(&json!("  Work   WhatsApp "), None, None).await.unwrap();
        assert_eq!(b.id, "work-whatsapp");
        assert_eq!(bb.add(&json!("work whatsapp"), None, None).await.unwrap_err().status, 409);
        assert_eq!(bb.add(&json!("   "), None, None).await.unwrap_err().status, 400);
        assert_eq!(bb.add(&json!("Work: WhatsApp!"), None, None).await.unwrap().id, "work-whatsapp-2");
        bb.remove("work-whatsapp-2").await.unwrap();
        let file: Value = serde_json::from_str(&std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap()).unwrap();
        assert_eq!(file["running"], json!({}));
        // The plain window opens; the stub "Chrome" is gone at once, so the browser is started again as usual, which
        // fails (502), and the error shows on the browser.
        assert!(bb.open_window_as("work-whatsapp", &json!("example.com/login"), true).await.unwrap().0);
        assert_eq!(started.lock()[0].last().unwrap(), "https://example.com/login");
        for _ in 0..300 {
            if !bb.signing_in("work-whatsapp") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(started.lock()[1].contains(&"--headless=new".to_string()));
        let e = BrowserError { status: 502, message: bb.view().0.iter().find(|v| v["id"] == "work-whatsapp").unwrap()["error"].as_str().unwrap().to_string() };
        let (views, chrome) = bb.view();
        assert_eq!(chrome, json!({ "installed": true, "message": null }));
        let v = views.iter().find(|v| v["id"] == "work-whatsapp").unwrap();
        assert_eq!(v["state"], "stopped");
        assert_eq!(v["error"], json!(e.message));
        assert_eq!(bb.screen("work-whatsapp").await.unwrap_err().status, 409);
        assert_eq!(bb.input("work-whatsapp", &json!({"type":"click","x":2,"y":0})).await.unwrap_err().status, 400);
        assert_eq!(bb.input("work-whatsapp", &json!({"type":"text","text":"hi"})).await.unwrap_err().status, 409);
        assert!(bb.close("work-whatsapp", "test").await.unwrap());
        // A run that may use it but hasn't called it holds nothing; a claim whose Chrome can't start doesn't hold it.
        let token = bb.grant("b/t1", &["work-whatsapp".to_string(), "gone".to_string()], holder("t1"));
        assert_eq!(bb.in_use("work-whatsapp"), 0);
        assert_eq!(bb.claim(&token, "work-whatsapp").await.unwrap_err().status, 502);
        assert_eq!(bb.in_use("work-whatsapp"), 0);
        assert_eq!(bb.claim(&token, "gone").await.unwrap_err().status, 403);
        bb.release("b/t1");
        bb.remove("work-whatsapp").await.unwrap();
        assert!(!d.path().join("browsers/work-whatsapp").exists());
        assert_eq!(bb.remove("work-whatsapp").await.unwrap_err().status, 404);
    }

    #[tokio::test]
    async fn init_adopts_folders_and_forgets_missing_ones() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("browsers/biz-whatsapp/Default")).unwrap();
        std::fs::write(d.path().join("browsers/biz-whatsapp/Default/Cookies"), "x").unwrap();
        std::fs::write(
            d.path().join("board-browsers.json"),
            r#"{"browsers":[{"id":"gone","name":"Gone"}],"running":{"gone":{"pid":1,"port":9,"path":"/devtools/browser/abcdefgh","mode":"hidden","startedAt":"x"}}}"#,
        )
        .unwrap();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        bb.init().await;
        let b = bb.get("biz-whatsapp").unwrap();
        assert_eq!(b.name, "Biz WhatsApp");
        assert!(b.signed_in);
        assert_eq!(b.start_url.as_deref(), Some("https://web.whatsapp.com/"));
        assert!(bb.get("gone").is_none());
        let file: Value = serde_json::from_str(&std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap()).unwrap();
        assert_eq!(file["running"], json!({}));
    }

    /// The switch to the Rust board: a Chrome Bun started (detached) is still running; Rust picks it up from Bun's
    /// `board-browsers.json` and the Chrome's port file, and writes `running` back in Bun's format for a switch back.
    #[tokio::test]
    async fn adopts_the_chromes_bun_left_running() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("browsers/biz-whatsapp");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(PORT_FILE), "53111\n/devtools/browser/0b5e5a6c-1111-2222-3333-444455556666\n").unwrap();
        let bun = r#"{
  "browsers": [
    {
      "id": "biz-whatsapp",
      "name": "Biz WhatsApp",
      "createdAt": "2026-11-01T10:00:00.000Z",
      "lastUsedAt": null,
      "lastSite": null,
      "keepRunning": true,
      "signedIn": true,
      "startUrl": "https://web.whatsapp.com/",
      "check": null,
      "note": "Customer chats",
      "sharing": "single",
      "default": true
    }
  ],
  "running": {
    "biz-whatsapp": {
      "pid": 777,
      "port": 53111,
      "path": "/devtools/browser/0b5e5a6c-1111-2222-3333-444455556666",
      "mode": "hidden",
      "startedAt": "2026-11-17T01:00:00.000Z"
    }
  },
  "ownChrome": false,
  "setup": 1
}"#;
        std::fs::write(d.path().join("board-browsers.json"), bun).unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let mut deps = fake(started.clone());
        deps.matches = Arc::new(|pf| Box::pin(async move { pf.port == 53111 }));
        deps.owner = Arc::new(|_, _| Box::pin(async { Ok(PortOwner { pid: 777, headless: true, own_copy: true }) }));
        deps.alive = Arc::new(|pid| pid == 777);
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let (views, _) = bb.view();
        assert_eq!(views[0]["state"], "hidden");
        // Keep running and already running: nothing new starts.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(started.lock().is_empty());
        assert_eq!(bb.ensure("biz-whatsapp").await.unwrap(), 53111);
        // Unchanged state is left as Bun wrote it, byte for byte.
        assert_eq!(std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap(), bun);
        bb.save();
        assert_eq!(std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap(), bun);
    }

    #[tokio::test]
    async fn sign_in_check_follows_sites() {
        let d = tempfile::tempdir().unwrap();
        let mut deps = fake(Arc::new(Mutex::new(Vec::new())));
        let alerts = Arc::new(Mutex::new(Vec::<String>::new()));
        let look = Arc::new(Mutex::new("out"));
        let l = look.clone();
        deps.probe = Arc::new(move |_, _, _| {
            let v = json!(*l.lock());
            Box::pin(async move { Some(v) })
        });
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.add(&json!("Biz WhatsApp"), None, None).await.unwrap();
        let a = alerts.clone();
        bb.set_on_logged_out(Arc::new(move |_, _, site| a.lock().push(site.unwrap_or("").into())));
        let back = Arc::new(Mutex::new(Vec::<String>::new()));
        let k = back.clone();
        bb.set_on_signed_in(Arc::new(move |id, site| k.lock().push(format!("{id} {site}"))));
        bb.state.lock().set_rt("biz-whatsapp", Runtime { pid: Some(1), port: 9, path: "/devtools/browser/abcdefgh".into(), mode: Mode::Hidden, started_at: "x".into() });
        let page = |url: &str| PageTarget { id: "T1".into(), title: String::new(), url: url.into() };
        // First look: signed in.
        assert!(bb.check_sign_in("biz-whatsapp", 9, &[page("https://mail.example.com/inbox")]).await);
        assert_eq!(bb.get("biz-whatsapp").unwrap().check.unwrap().state, "in");
        // WhatsApp's page check says logged out; never seen in before: needs sign-in at once, no alert.
        assert!(bb.check_sign_in("biz-whatsapp", 9, &[page("https://web.whatsapp.com/")]).await);
        let c = bb.get("biz-whatsapp").unwrap().check.unwrap();
        assert_eq!((c.state.as_str(), c.site.as_deref()), ("out", Some("web.whatsapp.com")));
        assert!(alerts.lock().is_empty());
        let (views, _) = bb.view();
        assert_eq!(views[0]["signIn"], "Needs sign-in");
        // Logged in again: told once, and only for the site that was logged out.
        assert!(back.lock().is_empty());
        *look.lock() = "in";
        for _ in 0..2 {
            bb.check_sign_in("biz-whatsapp", 9, &[page("https://web.whatsapp.com/"), page("https://news.example.com/")]).await;
        }
        assert_eq!(*back.lock(), ["biz-whatsapp web.whatsapp.com"]);
        // A port that changed meanwhile: nothing is kept.
        assert!(!bb.check_sign_in("biz-whatsapp", 10, &[page("https://web.whatsapp.com/")]).await);
    }

    #[tokio::test]
    async fn a_public_page_doesnt_end_the_logged_out_alert_but_a_sign_in_by_hand_does() {
        let d = tempfile::tempdir().unwrap();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        bb.add(&json!("Shop"), None, None).await.unwrap();
        let (out, back) = (Arc::new(Mutex::new(0)), Arc::new(Mutex::new(Vec::<String>::new())));
        let (o, k) = (out.clone(), back.clone());
        bb.set_on_logged_out(Arc::new(move |_, _, _| *o.lock() += 1));
        bb.set_on_signed_in(Arc::new(move |_, site| k.lock().push(site.into())));
        let mode = |mode| {
            let mut s = bb.state.lock();
            s.set_rt("shop", Runtime { pid: Some(1), port: 9, path: "/devtools/browser/abcdefgh".into(), mode, started_at: "x".into() });
            s.get_mut("shop").unwrap().start_url = Some("https://shop.example.com/admin".into());
        };
        mode(Mode::Hidden);
        let page = |url: &str| [PageTarget { id: "T1".into(), title: String::new(), url: url.into() }];
        bb.check_sign_in("shop", 9, &page("https://shop.example.com/admin")).await;
        for _ in 0..OUT_TICKS {
            bb.check_sign_in("shop", 9, &page("https://shop.example.com/login")).await;
        }
        assert_eq!(*out.lock(), 1);
        // Still logged out: the tab only shows the site's public front page.
        bb.check_sign_in("shop", 9, &page("https://shop.example.com/")).await;
        assert!(back.lock().is_empty(), "ended while still logged out");
        // The user signs in, in the open window.
        mode(Mode::Visible);
        bb.check_sign_in("shop", 9, &page("https://shop.example.com/login")).await;
        bb.check_sign_in("shop", 9, &page("https://shop.example.com/admin")).await;
        assert_eq!(*back.lock(), ["shop.example.com"]);
    }

    #[tokio::test]
    async fn forgetting_a_site_seen_on_screen_drops_it_and_its_sign_in_need() {
        let d = tempfile::tempdir().unwrap();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        bb.add(&json!("Work"), None, None).await.unwrap();
        {
            let mut s = bb.state.lock();
            let b = s.get_mut("work").unwrap();
            b.sites = Some(json!({ "claude.ai": "out", "github.com": "in" }).as_object().unwrap().clone());
            b.check = Some(SignInCheck { state: "out".into(), site: Some("claude.ai".into()), at: "x".into() });
            b.last_site = Some(("claude.ai".into(), "x".into()));
            b.hand.insert("google.com".into(), json!("x"));
        }
        assert_eq!(bb.forget_site("work", "nope.example").unwrap_err().status, 404);
        assert_eq!(bb.forget_site("gone", "claude.ai").unwrap_err().status, 404);
        bb.forget_site("work", "claude.ai").unwrap();
        let b = bb.get("work").unwrap();
        assert_eq!(b.sites.as_ref().unwrap().keys().collect::<Vec<_>>(), ["github.com"]);
        assert_eq!(b.check.as_ref().unwrap().state, "in", "no site left that needs sign-in");
        assert!(b.signed_in);
        assert!(b.last_site.is_none(), "its window no longer opens on the forgotten site");
        assert_eq!(b.hand.keys().collect::<Vec<_>>(), ["google.com"], "hand sign-ins stay");
        // The last site gone: nothing watched, "Not checked".
        bb.forget_site("work", "github.com").unwrap();
        let b = bb.get("work").unwrap();
        assert!(b.sites.is_none() && b.check.is_none());
        assert_eq!(bb.view().0[0]["signIn"], "Not checked");
    }

    #[tokio::test]
    async fn a_login_tab_that_turns_signed_in_in_the_window_is_a_hand_sign_in() {
        let d = tempfile::tempdir().unwrap();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        bb.add(&json!("Shop Google"), None, None).await.unwrap();
        let rt = |mode| Runtime { pid: Some(1), port: 9, path: "/devtools/browser/abcdefgh".into(), mode, started_at: "x".into() };
        let page = |id: &str, url: &str| PageTarget { id: id.into(), title: String::new(), url: url.into() };
        let login = "https://accounts.google.com/v3/signin/identifier?continue=x";
        // A task's hidden window passing a Google login page and then Google: not the user, nothing recorded.
        bb.state.lock().set_rt("shop-google", rt(Mode::Hidden));
        bb.check_sign_in("shop-google", 9, &[page("T1", login)]).await;
        bb.check_sign_in("shop-google", 9, &[page("T1", "https://business.google.com/locations")]).await;
        assert!(bb.get("shop-google").unwrap().hand.is_empty());
        // A task had found Google signed out (sign-in pause): the hand sign-in below clears that mark.
        let folder = bb.folder("shop-google").unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        super::super::login_health::mark_signed_out(&folder, "accounts.google.com", "2026-12-13T00:00:00.000Z");
        // The open window: Google's login page in T1, a site visited in T2, then T1 shows Google Business signed in.
        bb.state.lock().set_rt("shop-google", rt(Mode::Visible));
        bb.check_sign_in("shop-google", 9, &[page("T1", login), page("T2", "https://news.example.com/")]).await;
        assert!(bb.get("shop-google").unwrap().hand.is_empty());
        assert!(bb.check_sign_in("shop-google", 9, &[page("T1", "https://business.google.com/locations"), page("T2", "https://news.example.com/")]).await);
        let b = bb.get("shop-google").unwrap();
        assert_eq!(b.hand.keys().collect::<Vec<_>>(), ["google.com"], "only the site whose login page turned signed in");
        assert!(super::super::login_health::read_marks(&folder).is_empty(), "the hand sign-in cleared the task's mark");
        assert_eq!(b.sites.as_ref().unwrap().get("accounts.google.com"), Some(&json!("in")), "its login page no longer reads logged out");
        assert_eq!(b.check.as_ref().unwrap().state, "in");
        let v = &bb.view().0[0];
        assert_eq!(v["signedInByHand"][0]["site"], "google.com");
        assert_eq!(v["signedInByHand"][0]["loggedOut"], false);
        assert!(v.get("handSignIns").is_none());
        // Saved by name and time only, and read back.
        bb.save();
        let raw = std::fs::read_to_string(d.path().join("board-browsers.json")).unwrap();
        let saved: Value = serde_json::from_str(&raw).unwrap();
        assert!(saved["browsers"][0]["handSignIns"]["google.com"].is_string(), "{raw}");
        let again = BoardBrowsers::new(d.path(), Arc::new(|| {}), fake(Arc::new(Mutex::new(Vec::new()))));
        again.init().await;
        assert_eq!(again.get("shop-google").unwrap().hand.keys().collect::<Vec<_>>(), ["google.com"]);
        // Logged out later: the login page stays two looks, then the hand sign-in reads logged out.
        for _ in 0..OUT_TICKS {
            bb.check_sign_in("shop-google", 9, &[page("T3", login)]).await;
        }
        assert_eq!(bb.view().0[0]["signedInByHand"][0]["loggedOut"], true);
    }

    /// What a test's Chrome with a window shows: its tab, the sign-in look's answer and whether the tab has focus.
    struct Window {
        url: Mutex<String>,
        sign_in: Mutex<&'static str>,
        focused: AtomicBool,
    }

    /// A board with "Biz WhatsApp" already running with a window (picked up after a restart), and a clock the test
    /// moves. Closing it works; a new start is recorded (and fails, as no Chrome answers).
    async fn window_board(d: &Path, clock: Arc<Mutex<f64>>, started: Arc<Mutex<Vec<Vec<String>>>>, keep: bool) -> (Arc<BoardBrowsers>, Arc<Window>) {
        let dir = d.join("browsers/biz-whatsapp");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(PORT_FILE), "53111\n/devtools/browser/0b5e5a6c-1111-2222-3333-444455556666\n").unwrap();
        std::fs::write(
            d.join("board-browsers.json"),
            format!(r#"{{"browsers":[{{"id":"biz-whatsapp","name":"Biz WhatsApp","createdAt":"2026-11-01T10:00:00.000Z","lastUsedAt":null,"lastSite":null,"keepRunning":{keep},"signedIn":true,"startUrl":"https://web.whatsapp.com/","check":null}}],"running":{{}}}}"#),
        )
        .unwrap();
        let w = Arc::new(Window { url: Mutex::new("https://web.whatsapp.com/".into()), sign_in: Mutex::new("in"), focused: AtomicBool::new(false) });
        let mut deps = fake(started);
        let closed = Arc::new(AtomicBool::new(false));
        let (c1, c2, c3) = (closed.clone(), closed.clone(), closed);
        deps.matches = Arc::new(move |pf| {
            let up = !c1.load(Ordering::SeqCst);
            Box::pin(async move { up && pf.port == 53111 })
        });
        deps.close = Arc::new(move |_| {
            c2.store(true, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        });
        deps.owner = Arc::new(|_, _| Box::pin(async { Ok(PortOwner { pid: 777, headless: false, own_copy: true }) }));
        deps.alive = Arc::new(move |pid| pid == 777 && !c3.load(Ordering::SeqCst));
        let w1 = w.clone();
        deps.pages = Arc::new(move |_| {
            let url = w1.url.lock().clone();
            Box::pin(async move { Some(vec![PageTarget { id: "T1".into(), title: "WhatsApp".into(), url }]) })
        });
        let w2 = w.clone();
        deps.probe = Arc::new(move |_, _, expr| {
            let v = if expr == FOCUS_PROBE { json!(w2.focused.load(Ordering::SeqCst)) } else { json!(*w2.sign_in.lock()) };
            Box::pin(async move { Some(v) })
        });
        deps.now = Arc::new(move || *clock.lock());
        let bb = BoardBrowsers::new(d, Arc::new(|| {}), deps);
        bb.init().await;
        assert_eq!(bb.view().0[0]["state"], "visible");
        (bb, w)
    }

    /// Lets spawned closes and starts finish.
    async fn settle(bb: &Arc<BoardBrowsers>) {
        tokio::time::sleep(Duration::from_millis(30)).await;
        for _ in 0..300 {
            if !bb.op_running("biz-whatsapp") {
                tokio::time::sleep(Duration::from_millis(20)).await;
                if !bb.op_running("biz-whatsapp") {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn a_signed_in_window_left_alone_goes_back_to_hidden() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let (bb, _w) = window_board(d.path(), clock.clone(), started.clone(), true).await;
        bb.tick().await;
        assert_eq!(bb.get("biz-whatsapp").unwrap().check.unwrap().state, "in");
        // Just short of 15 minutes: still open.
        *clock.lock() += HIDE_AFTER_MS - 1.0;
        bb.tick().await;
        settle(&bb).await;
        assert_eq!(bb.view().0[0]["state"], "visible");
        assert!(started.lock().is_empty());
        // 15 minutes signed in and unused: closed cleanly, started again hidden on the same address and folder.
        *clock.lock() += 1.0;
        bb.tick().await;
        settle(&bb).await;
        let argv = started.lock().first().cloned().expect("started again hidden");
        assert!(argv.contains(&"--headless=new".to_string()));
        assert_eq!(argv.last().unwrap(), "https://web.whatsapp.com/");
        assert!(argv.iter().any(|a| a.starts_with("--user-data-dir=") && a.ends_with("browsers/biz-whatsapp")));
        assert_eq!(started.lock().len(), 1);
    }

    #[tokio::test]
    async fn without_keep_running_it_is_only_closed() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let (bb, _w) = window_board(d.path(), clock.clone(), started.clone(), false).await;
        bb.tick().await;
        *clock.lock() += HIDE_AFTER_MS;
        bb.tick().await;
        settle(&bb).await;
        assert_eq!(bb.view().0[0]["state"], "stopped");
        assert!(started.lock().is_empty());
    }

    #[tokio::test]
    async fn a_window_in_use_logged_out_or_held_stays_open() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let (bb, w) = window_board(d.path(), clock.clone(), started.clone(), true).await;
        let step = |n: f64| {
            let c = clock.clone();
            move || *c.lock() += n
        };
        let ten = step(10.0 * 60_000.0);
        // Still signing in (logged out): never hidden, however long.
        *w.sign_in.lock() = "out";
        for _ in 0..3 {
            bb.tick().await;
            ten();
        }
        // Signed in, then the window has focus: the time starts over.
        *w.sign_in.lock() = "in";
        bb.tick().await;
        ten();
        w.focused.store(true, Ordering::SeqCst);
        bb.tick().await;
        w.focused.store(false, Ordering::SeqCst);
        ten();
        bb.tick().await;
        // A new address in the tab (the user moved around): starts over again.
        ten();
        *w.url.lock() = "https://web.whatsapp.com/#chat".into();
        bb.tick().await;
        ten();
        bb.tick().await;
        // A run holds it: never hidden under the run, and its hold starts the time over.
        let token = bb.grant("b/t1", &["biz-whatsapp".to_string()], holder("t1"));
        // The run keeps calling it every few minutes, so its hold doesn't run out.
        for _ in 0..4 {
            bb.claim(&token, "biz-whatsapp").await.unwrap();
            step(4.0 * 60_000.0)();
            bb.tick().await;
        }
        settle(&bb).await;
        assert_eq!(bb.view().0[0]["state"], "visible");
        assert!(started.lock().is_empty());
        bb.release("b/t1");
        bb.tick().await;
        ten();
        bb.tick().await;
        settle(&bb).await;
        assert_eq!(bb.view().0[0]["state"], "visible");
        // Then left alone for the full 15 minutes: hidden.
        step(5.0 * 60_000.0)();
        bb.tick().await;
        settle(&bb).await;
        assert!(started.lock().first().is_some_and(|a| a.contains(&"--headless=new".to_string())));
    }

    #[test]
    fn calm_time_starts_over_on_change() {
        assert_eq!(calm_since(None, "a", true, 5.0), Some(("a".into(), 5.0)));
        assert_eq!(calm_since(Some(&("a".into(), 5.0)), "a", true, 9.0), Some(("a".into(), 5.0)));
        assert_eq!(calm_since(Some(&("a".into(), 5.0)), "b", true, 9.0), Some(("b".into(), 9.0)));
        assert_eq!(calm_since(Some(&("a".into(), 5.0)), "a", false, 9.0), None);
    }
}

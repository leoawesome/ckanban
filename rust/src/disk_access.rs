//! Full Disk Access on a Mac: `GET /api/disk-access`, `POST /api/disk-access/open` and `/dismiss`.
//!
//! macOS asks "ckanban-rs would like to access data from other apps" whenever something the board started (an AI's
//! `du`, a search) reads another app's folder. An Allow there lasts until the board stops; Full Disk Access ends the
//! popup for good, and only the user can switch it on. So the board watches macOS's own log for that popup, then
//! offers the switch until it is on or the user says "Don't show again" (`disk-access.json`, for every board).
//!
//! - The watch is one `log stream` that macOS filters itself, so it prints only popups. It runs only while there is
//!   something to find: not once the popup was seen, the access is on or the notice was turned down. A log that can't
//!   be read costs the notice only; the settings row asks for the access itself.
//! - Whether the access is on is read by opening macOS's privacy database: allowed or refused at once by Full Disk
//!   Access alone, which never has a popup.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ckanban_core::datafile::{self, formats};
use hyper::Method;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

pub const FILE: &str = "disk-access.json";
pub const NOT_HERE: &str = "the Mac's settings can only be opened from the board opened on the Mac it runs on";

/// Stand-ins for tests: the `log` program, and the file whose reading tells the access.
const LOG_ENV: &str = "CKANBAN_TCC_LOG_BIN";
const DB_ENV: &str = "CKANBAN_TCC_DB";

const SETTINGS_URL: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
const PREDICATE: &str = r#"subsystem == "com.apple.TCC" AND eventMessage CONTAINS "AUTHREQ_PROMPTING" AND eventMessage CONTAINS "kTCCServiceSystemPolicyAppData""#;

/// `log stream` outlives a parent that dies, so a shell holds it: when its stdin closes (the watch was dropped, or the
/// board is gone, however it ended) it stops the stream. It keeps no copy of the output, so a `log` that ends is seen.
const LOG_HOLDER: &str = r#"exec 3>&1 >/dev/null
"$1" stream --style compact --predicate "$2" </dev/null >&3 3>&- &
p=$!
exec 3>&-
read -r _
kill "$p""#;

/// The first wait before a log that ended is opened again; doubles up to `LOG_WAIT_MAX`.
const LOG_WAIT: Duration = Duration::from_secs(5);
const LOG_WAIT_MAX: Duration = Duration::from_secs(3600);
/// How often the access is read while the notice waits for it, and right after the user opened the settings.
const CHECK: Duration = Duration::from_secs(30);
const CHECK_SOON: Duration = Duration::from_secs(2);
const SOON_FOR: Duration = Duration::from_secs(600);

#[derive(Debug, PartialEq)]
pub enum Route {
    Info,
    Open,
    Dismiss,
}

pub fn route_of(method: &Method, path: &str) -> Option<Route> {
    match (method, path) {
        (&Method::GET, "/api/disk-access") => Some(Route::Info),
        (&Method::POST, "/api/disk-access/open") => Some(Route::Open),
        (&Method::POST, "/api/disk-access/dismiss") => Some(Route::Dismiss),
        _ => None,
    }
}

/// Whether a log line is this popup, shown in the name of process `pid`:
/// `AUTHREQ_PROMPTING: msgID=…, service=kTCCServiceSystemPolicyAppData, subject=Sub:{…}Resp:{TCCDProcess: identifier=…, pid=24104, …`.
fn is_popup(line: &str, pid: u32) -> bool {
    line.contains("AUTHREQ_PROMPTING")
        && line.contains("service=kTCCServiceSystemPolicyAppData,")
        && line.split_once("Resp:{").and_then(|(_, r)| r.split_once("pid=")).and_then(|(_, r)| r.split(',').next()).and_then(|p| p.trim().parse().ok()) == Some(pid)
}

/// Whether Full Disk Access is on, None when it can't be told. `dbs`: the user's own privacy database, then the
/// system's (a new account may have none of its own). A refusal is asked once more from a new process, which macOS
/// counts as the board, in case it still holds this process to an answer from before the switch.
fn probe(dbs: &[PathBuf]) -> Option<bool> {
    for (i, db) in dbs.iter().enumerate() {
        let read = std::fs::File::open(db).and_then(|mut f| f.read(&mut [0u8; 1]));
        match read {
            Ok(1..) => return Some(true),
            // Only the user's own file says something by its permissions; the system's belongs to root.
            Err(e) if e.raw_os_error() == Some(libc::EPERM) || (i == 0 && e.raw_os_error() == Some(libc::EACCES)) => {
                return Some(read_elsewhere(db));
            }
            _ => {}
        }
    }
    None
}

fn read_elsewhere(db: &Path) -> bool {
    std::process::Command::new("/usr/bin/head").args(["-c", "1"]).arg(db).stdin(Stdio::null()).stderr(Stdio::null()).output().is_ok_and(|o| o.status.success() && !o.stdout.is_empty())
}

#[derive(Clone, Default)]
struct State {
    /// The popup showed and the access isn't on yet (saved).
    seen: bool,
    /// "Don't show again" (saved).
    dismissed: bool,
    granted: Option<bool>,
    /// The user opened the settings: the switch may come any moment.
    soon_until: Option<Instant>,
}

impl State {
    fn notice(&self) -> bool {
        self.seen && !self.dismissed && self.granted != Some(true)
    }

    fn watches(&self) -> bool {
        !self.seen && !self.dismissed && self.granted != Some(true)
    }

    fn soon(&self) -> bool {
        self.granted != Some(true) && self.soon_until.is_some_and(|t| Instant::now() < t)
    }
}

/// Tells the open pages (`disk-access.updated`).
type Emit = Box<dyn Fn(Value) + Send + Sync>;

pub struct DiskAccess {
    mac: bool,
    file: PathBuf,
    log: String,
    dbs: Vec<PathBuf>,
    state: Mutex<State>,
    checking: tokio::sync::Mutex<()>,
    /// Wakes the two loops of `run` after a change.
    moved: watch::Sender<()>,
    emit: Emit,
}

impl DiskAccess {
    pub fn new(root: &Path, emit: Emit) -> DiskAccess {
        let set = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let db = "Library/Application Support/com.apple.TCC/TCC.db";
        let dbs = match set(DB_ENV) {
            Some(f) => vec![f.into()],
            None => vec![PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(db), Path::new("/").join(db)],
        };
        Self::with(cfg!(target_os = "macos"), root, set(LOG_ENV).unwrap_or_else(|| "/usr/bin/log".into()), dbs, emit)
    }

    fn with(mac: bool, root: &Path, log: String, dbs: Vec<PathBuf>, emit: Emit) -> DiskAccess {
        let file = root.join(FILE);
        let saved = if mac { datafile::read_settings(&file) } else { Ok(None) };
        let saved = saved.unwrap_or_else(|e| {
            eprintln!("ckanban-rs: {FILE} can't be read, starting it afresh: {e}");
            None
        });
        let on = |k: &str| saved.as_ref().is_some_and(|v| v[k] == true);
        let state = State { seen: on("seen"), dismissed: on("dismissed"), ..Default::default() };
        DiskAccess { mac, file, log, dbs, state: Mutex::new(state), checking: Default::default(), moved: watch::Sender::new(()), emit }
    }

    fn view(&self, s: &State) -> Value {
        json!({ "supported": self.mac, "granted": s.granted, "notice": self.mac && s.notice() })
    }

    /// Changes the state, saves it and tells the pages. Blocking, short. Fails when it can't be saved: "Don't show
    /// again" then doesn't count, a popup seen still does until the board stops.
    fn change(&self, f: impl FnOnce(&mut State)) -> std::io::Result<()> {
        let mut s = self.state.lock();
        let old = s.clone();
        f(&mut s);
        if s.granted == Some(true) {
            s.seen = false;
        }
        let saved = if (s.seen, s.dismissed) == (old.seen, old.dismissed) {
            Ok(())
        } else {
            datafile::write_json(&self.file, &json!({ "seen": s.seen, "dismissed": s.dismissed }), formats::DISK_ACCESS)
        };
        if saved.is_err() {
            s.dismissed = old.dismissed;
        }
        if self.view(&s) != self.view(&old) {
            (self.emit)(json!({ "type": "disk-access.updated", "access": self.view(&s) }));
        }
        self.moved.send_replace(());
        saved
    }

    /// `change` off the async threads; a failed save is only logged.
    async fn changed(self: &Arc<Self>, f: impl FnOnce(&mut State) + Send + 'static) {
        let me = self.clone();
        if let Ok(Err(e)) = tokio::task::spawn_blocking(move || me.change(f)).await {
            eprintln!("ckanban-rs: {FILE} can't be saved: {e}");
        }
    }

    /// Reads the access now and keeps it; one at a time, so an older answer never replaces a newer one.
    async fn check(self: &Arc<Self>) {
        let _one = self.checking.lock().await;
        let dbs = self.dbs.clone();
        let granted = tokio::task::spawn_blocking(move || probe(&dbs)).await.ok().flatten();
        if self.state.lock().granted != granted {
            self.changed(move |s| s.granted = granted).await;
        }
    }

    /// `GET /api/disk-access` (without `here`): reads the access afresh, so an access taken away is noticed too.
    pub async fn info(self: &Arc<Self>) -> Value {
        if self.mac {
            self.check().await;
        }
        self.view(&self.state.lock())
    }

    /// "Don't show again", for every board.
    pub async fn dismiss(self: &Arc<Self>) -> Result<Value, String> {
        let me = self.clone();
        let saved = tokio::task::spawn_blocking(move || me.change(|s| s.dismissed = true)).await;
        saved.map_err(|e| e.to_string())?.map_err(|e| format!("couldn't save it: {e}"))?;
        Ok(self.view(&self.state.lock()))
    }

    /// Opens System Settings at Full Disk Access. While the access isn't on, this program shows in Finder behind it, to
    /// drag into the list.
    pub async fn open(self: &Arc<Self>) -> Result<(), String> {
        // First: the page may go away while the windows open.
        self.changed(|s| s.soon_until = Some(Instant::now() + SOON_FOR)).await;
        self.check().await;
        let on = self.state.lock().granted == Some(true);
        if !on {
            let exe = ckanban_core::this_program().map_err(|e| e.to_string())?;
            ckanban_board::git::share::reveal_file(&exe).await.map_err(|e| e.message)?;
        }
        let bin = std::env::var("CKANBAN_OPEN_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "open".into());
        let out = Command::new(bin).arg(SETTINGS_URL).stdin(Stdio::null()).output().await.map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(format!("Mac settings didn't open: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(())
    }

    /// The watch and the checks, until dropped (the board stops). Does nothing when this isn't a Mac.
    pub async fn run(self: Arc<Self>) {
        if !self.mac {
            return;
        }
        self.check().await;
        tokio::join!(self.watch_log(), self.wait_for_access());
    }

    async fn watch_log(self: &Arc<Self>) {
        let mut moved = self.moved.subscribe();
        let mut wait = LOG_WAIT;
        loop {
            moved.mark_unchanged();
            if !self.state.lock().watches() {
                let _ = moved.changed().await;
                continue;
            }
            let from = Instant::now();
            tokio::select! {
                seen = self.popup() => {
                    if seen {
                        self.changed(|s| s.seen = true).await;
                        continue;
                    }
                    // A log that ran for a while and ended is opened again soon; one that never works, ever more rarely.
                    if from.elapsed() > LOG_WAIT_MAX {
                        wait = LOG_WAIT;
                    }
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(LOG_WAIT_MAX);
                }
                _ = self.watch_ends(moved.clone()) => {}
            }
        }
    }

    /// Ends once there is nothing to watch for (turned down, or the access is on).
    async fn watch_ends(&self, mut moved: watch::Receiver<()>) {
        while self.state.lock().watches() {
            let _ = moved.changed().await;
        }
    }

    /// Reads macOS's log until the popup shows for this process (true) or the log ends or can't be read (false).
    async fn popup(&self) -> bool {
        let child = Command::new("/bin/sh").args(["-c", LOG_HOLDER, "ckanban-popup-watch", &self.log, PREDICATE]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
        let Ok(mut child) = child else { return false };
        // Never killed: dropping its stdin ends it, and it takes `log` with it (LOG_HOLDER).
        let (_stdin, Some(out)) = (child.stdin.take(), child.stdout.take()) else { return false };
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if is_popup(&line, std::process::id()) {
                return true;
            }
        }
        false
    }

    async fn wait_for_access(self: &Arc<Self>) {
        let mut moved = self.moved.subscribe();
        loop {
            moved.mark_unchanged();
            let (notice, soon) = {
                let s = self.state.lock();
                (s.notice(), s.soon())
            };
            if !notice && !soon {
                let _ = moved.changed().await;
                continue;
            }
            tokio::select! {
                _ = tokio::time::sleep(if soon { CHECK_SOON } else { CHECK }) => self.check().await,
                _ = moved.changed() => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE: &str = "2026-12-25 14:32:44.253 Df tccd[703:4888b86] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=404.1427, service=kTCCServiceSystemPolicyAppData, subject=Sub:{/k/ckanban-rs}Resp:{TCCDProcess: identifier=io.ckanban.rs, pid=24104, auid=501, euid=501, responsible_path=/k/ckanban-rs, binary_path=/k/ckanban-rs},";

    struct Home(PathBuf);
    impl Home {
        fn new() -> Home {
            let mut raw = [0u8; 8];
            getrandom::fill(&mut raw).unwrap();
            let dir = std::env::temp_dir().join(format!("ck-disk-access-{:x}", u64::from_ne_bytes(raw)));
            std::fs::create_dir_all(&dir).unwrap();
            Home(dir)
        }
        fn access(&self, mac: bool) -> Arc<DiskAccess> {
            Arc::new(DiskAccess::with(mac, &self.0, "/usr/bin/false".into(), vec![self.0.join("TCC.db")], Box::new(|_| {})))
        }
        /// The privacy database as macOS shows it with the access off or on.
        fn db(&self, on: bool) {
            use std::os::unix::fs::PermissionsExt;
            let db = self.0.join("TCC.db");
            let _ = std::fs::remove_file(&db);
            std::fs::write(&db, "SQLite").unwrap();
            std::fs::set_permissions(&db, std::fs::Permissions::from_mode(if on { 0o600 } else { 0 })).unwrap();
        }
    }
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn only_this_boards_popup_counts() {
        assert!(is_popup(LINE, 24104));
        // Another program's popup, also one the board's pid is part of.
        assert!(!is_popup(LINE, 2410));
        assert!(!is_popup(LINE, 703));
        // Another question, or another step of this one.
        assert!(!is_popup(&LINE.replace("AppData", "DesktopFolder"), 24104));
        assert!(!is_popup(&LINE.replace("AUTHREQ_PROMPTING", "AUTHREQ_RESULT"), 24104));
        assert!(!is_popup("Filtering the log data using \"AUTHREQ_PROMPTING service=kTCCServiceSystemPolicyAppData,\"", 24104));
    }

    #[test]
    fn the_access_is_on_off_or_unknown() {
        let h = Home::new();
        let dbs = [h.0.join("TCC.db"), h.0.join("system.db")];
        assert_eq!(probe(&dbs), None);
        h.db(false);
        assert_eq!(probe(&dbs), Some(false));
        h.db(true);
        assert_eq!(probe(&dbs), Some(true));
        // No database of its own: the system's is asked.
        std::fs::rename(&dbs[0], &dbs[1]).unwrap();
        assert_eq!(probe(&dbs), Some(true));
    }

    #[tokio::test]
    async fn seen_then_on_and_off_again() {
        let h = Home::new();
        h.db(false);
        let a = h.access(true);
        assert_eq!(a.info().await, json!({ "supported": true, "granted": false, "notice": false }));
        a.changed(|s| s.seen = true).await;
        assert_eq!(a.info().await["notice"], true);
        // A restart keeps it.
        let a = h.access(true);
        assert_eq!(a.info().await["notice"], true);
        h.db(true);
        assert_eq!(a.info().await, json!({ "supported": true, "granted": true, "notice": false }));
        // Taken away later: only the next popup brings the notice back.
        h.db(false);
        assert_eq!(a.info().await, json!({ "supported": true, "granted": false, "notice": false }));
        assert!(a.state.lock().watches());
    }

    #[tokio::test]
    async fn dismissed_for_good() {
        let h = Home::new();
        h.db(false);
        let a = h.access(true);
        a.changed(|s| s.seen = true).await;
        assert_eq!(a.dismiss().await.unwrap()["notice"], false);
        let a = h.access(true);
        a.changed(|s| s.seen = true).await;
        assert_eq!(a.info().await, json!({ "supported": true, "granted": false, "notice": false }));
        assert!(!a.state.lock().watches());
    }

    #[tokio::test]
    async fn a_dismissal_that_cant_be_saved_isnt_one() {
        use std::os::unix::fs::PermissionsExt;
        let h = Home::new();
        h.db(false);
        let a = h.access(true);
        a.changed(|s| s.seen = true).await;
        let mode = |m| std::fs::set_permissions(&h.0, std::fs::Permissions::from_mode(m)).unwrap();
        mode(0o500);
        let failed = [a.dismiss().await.is_err(), a.dismiss().await.is_err()];
        let notice = a.info().await["notice"].clone();
        mode(0o700);
        assert_eq!((failed, notice), ([true, true], json!(true)));
        assert_eq!(a.dismiss().await.unwrap()["notice"], false);
    }

    #[tokio::test]
    async fn nothing_outside_a_mac() {
        let h = Home::new();
        std::fs::write(h.0.join(FILE), r#"{"seen":true}"#).unwrap();
        let a = h.access(false);
        // Ends at once: nothing is watched.
        tokio::time::timeout(Duration::from_secs(5), a.clone().run()).await.unwrap();
        assert_eq!(a.info().await, json!({ "supported": false, "granted": null, "notice": false }));
    }

    #[test]
    fn routes() {
        assert_eq!(route_of(&Method::GET, "/api/disk-access"), Some(Route::Info));
        assert_eq!(route_of(&Method::POST, "/api/disk-access/open"), Some(Route::Open));
        assert_eq!(route_of(&Method::POST, "/api/disk-access/dismiss"), Some(Route::Dismiss));
        assert_eq!(route_of(&Method::GET, "/api/disk-access/open"), None);
        assert_eq!(route_of(&Method::POST, "/api/disk-access"), None);
    }
}

//! A board browser's window for the user: its profile opened as a plain Chrome window (`open_window`).
//!
//! Google refuses a sign-in in a Chrome started with a debugging port ("Couldn't sign you in. This browser or app may
//! not be secure."): the port makes Chrome report `navigator.webdriver` true. Checked 13 Dec 2026 with Chrome 159 on
//! a throwaway profile: the same Board Chrome and flags with `--remote-debugging-port=0` got that page; without the
//! port Google answered "Couldn't find this account" for a made-up address (it accepted the browser). Turning the
//! automation mark off with a flag also passed, but Chrome then shows an "unsupported command-line flag" bar on every
//! window, so the board doesn't.
//!
//! Cloudflare's check refuses such a Chrome too (buildkite.com, 22 Dec 2026). So every Sign in, whatever the site, quits the browser's Chrome and opens the same profile folder as a
//! plain window (same binary, same `--use-mock-keychain` so its saved logins stay readable, no debugging port, no
//! automation flag), where the user can sign in to anything, Google included. The board waits until the user closes
//! that window, quits it, presses "I'm signed in" in the board, or `PLAIN_LIMIT_MS` passes. Then it quits the plain
//! Chrome (SIGTERM: Chrome's own clean quit, which saves its cookies; it has no port to ask), gives logins without an
//! end date 30 days (`keep_logins.rs`, only once nothing runs on the profile), starts the browser again hidden as usual
//! and lets the tasks waiting for a sign-in go on. The site the window was for shows as signed in by hand when the
//! window saved a login for it; for Google the board looks for its sign-in cookie.
//! A board stopped meanwhile leaves `WINDOW_FILE` in the folder: the next one holds the browser from its first moment
//! (`hold_marked`) and goes on watching the window, or keeps the logins of one that is gone (`recover_plain`).
//! Never two Chromes on one profile folder: the plain one only starts once the board's is gone, and the board's only
//! after the plain one is gone. While it is open, tasks that want this browser wait for it.
//!
//! A child module of `board_browsers` (it reads the browsers' private state).

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::in_app::{self, Keep};
use super::{BoardBrowsers, BrowserError, Mode, State, NO_SLOWDOWN, NO_SUCH, PORT_FILE, err, now_iso};
use crate::browsers::{keep_logins, login_copy, login_health, sign_in};
use ckanban_core::host::MACHINE;

/// The longest a plain window stays open (the board's clock): then it is quit and the browser started again.
pub const PLAIN_LIMIT_MS: f64 = 30.0 * 60_000.0;
/// How long a task's call waits for an open sign-in window before it is told to try again (under the browser tools'
/// 90-second wait for the board).
pub const PLAIN_TASK_WAIT: Duration = Duration::from_secs(80);
/// How long the closed window's Chrome helpers get to let go of the profile before its logins are left as they are.
const FILES_FREE_MS: u64 = 10_000;
/// Left in the browser's folder while a sign-in window is open and until its logins are kept, so a board that starts
/// meanwhile knows.
pub const WINDOW_FILE: &str = "ckanban-sign-in-window.json";
/// The words a task's browser tools get while the window is open (they pass them on as they are).
pub const SIGNING_IN: &str = "The user is signing in to a site in this browser's window right now, so tasks wait for it.";
/// A window asked for while a task holds the browser: it opens once the task is done (`open_window` waits for it).
pub(super) const BUSY: &str = "A task is using this browser now.";

/// A sign-in window that is open (or being opened).
#[derive(Debug, Clone, PartialEq)]
pub struct PlainWindow {
    /// The plain Chrome's pid; None while the board's own Chrome is still closing.
    pub pid: Option<u32>,
    /// When it opened (the board's clock, ms).
    pub since: f64,
    /// The site it opened at, for the waiting tasks' banner.
    pub site: Option<String>,
    /// It is closing: the user pressed "I'm signed in", closed or quit it, or its time is up.
    pub done: bool,
    /// No Chrome window: the sign-in is open inside the app (`in_app.rs`), in the window with this session; empty while
    /// the app is away.
    pub app: Option<String>,
}

/// `WINDOW_FILE`: when the window opened, the site it was for and how many windows the open window meant (once counted).
/// Never login data. Anything missing or damaged in it is left out.
#[derive(Debug, Default, Clone, PartialEq)]
struct Marker {
    since: Option<f64>,
    site: Option<String>,
    windows: Option<usize>,
}

impl Marker {
    /// None without a marker; a damaged one is an empty one.
    fn read(dir: &Path) -> Option<Marker> {
        let file = dir.join(WINDOW_FILE);
        std::fs::symlink_metadata(&file).ok()?;
        let v = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
        Some(Marker {
            since: v.get("since").and_then(Value::as_f64),
            site: v.get("site").and_then(Value::as_str).map(str::to_string),
            windows: v.get("windows").and_then(Value::as_u64).filter(|n| *n > 0).map(|n| n as usize),
        })
    }

    fn write(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = dir.join(format!(".{WINDOW_FILE}.tmp"));
        std::fs::write(&tmp, json!({ "since": self.since, "site": self.site, "windows": self.windows }).to_string())?;
        std::fs::rename(&tmp, dir.join(WINDOW_FILE))
    }

    /// When the window opened; now when the marker doesn't say or names a later time.
    fn opened(&self, now: f64) -> f64 {
        self.since.filter(|s| *s >= 0.0).map_or(now, |s| s.min(now))
    }
}

/// At the board's start, before anything can use a browser: one with a marker counts as signing in until
/// `recover_plain` has looked. One small file per browser.
pub(super) fn hold_marked(s: &mut State, browsers: &Path, now: f64) {
    for id in s.browsers.iter().map(|b| b.id.clone()).collect::<Vec<_>>() {
        if let Some(m) = Marker::read(&browsers.join(&id)) {
            s.plain.insert(id, PlainWindow { pid: None, since: m.opened(now), site: m.site, done: false, app: None });
        } else {
            in_app::hold_open(s, &id, &browsers.join(&id), now);
        }
    }
}

/// The argv of the plain window: the board's launch without the debugging port (and never headless). No `url`: Chrome's
/// new tab page.
pub fn plain_args(bin: &str, dir: &str, url: Option<&str>) -> Vec<String> {
    let mut a = vec![bin.to_string(), format!("--user-data-dir={dir}"), "--no-first-run".into(), "--no-default-browser-check".into(), "--use-mock-keychain".into()];
    a.extend(NO_SLOWDOWN.iter().map(|f| f.to_string()));
    if let Some(u) = url {
        a.push(u.to_string());
    }
    a
}

/// What a sign-in says once the plain window is open.
pub(super) fn plain_open_message() -> String {
    format!("The window is open on this {MACHINE}. Sign in, then close the window.")
}

/// A site that signs in with a Google account ("accounts.google.com", "business.google.com").
pub fn is_google(site: &str) -> bool {
    sign_in::in_family(&sign_in::login_family(site), "google.com")
}

/// Whether the window count says the user closed the plain window: the most windows seen in its first readings
/// (`baseline`, Chrome keeps one or two small helper windows of its own) dropped by one or more.
pub fn window_closed(baseline: usize, now: usize) -> bool {
    baseline > 0 && now < baseline
}

impl BoardBrowsers {
    /// True while the browser's plain window (the user's, for signing in) is open.
    pub fn signing_in(&self, id: &str) -> bool {
        self.state.lock().plain.contains_key(id)
    }

    /// What an ordinary restart waits for (`on_restart_busy`): each sign-in window open or closing, for at most
    /// `PLAIN_LIMIT_MS` each. They belong to no one board.
    pub fn restart_busy(&self) -> Vec<String> {
        let now = (self.d.now)();
        self.state.lock().plain.values().filter(|p| now - p.since < PLAIN_LIMIT_MS).map(|_| "sign-in window".to_string()).collect()
    }

    /// A sign-in window the last board left (`hold_marked`). Its Chrome still runs: watched on as before. The browser's
    /// own Chrome runs: the marker is a leftover. No Chrome: the logins are kept, and only then can the browser start.
    pub(super) async fn recover_plain(self: &Arc<Self>, id: &str) {
        let Ok(dir) = self.folder(id) else { return };
        let left = self
            .serial(id, async {
                if self.adopt(id).await {
                    self.state.lock().idle_since.insert(id.to_string(), (self.d.now)());
                    self.note(id, "picked up again after the board started");
                    self.remove_marker(id, &dir);
                    return None;
                }
                // Chrome's lock alone can be an old one naming a process id that is another program's by now, and a
                // Chrome just started has no lock yet: a window is both, a process on the folder and its lock.
                let deadline = Instant::now() + Duration::from_millis(self.d.close_timeout_ms.min(FILES_FREE_MS));
                while (self.d.folder_used)(dir.clone()).await && Instant::now() < deadline {
                    if let Some(pid) = self.lock_holder(&dir) {
                        // A Chrome with a port file is no sign-in window (it never has one): left alone, as before.
                        if dir.join(PORT_FILE).exists() {
                            self.remove_marker(id, &dir);
                            return None;
                        }
                        if let Some(p) = self.state.lock().plain.get_mut(id) {
                            p.pid = Some(pid);
                        }
                        return Some(pid);
                    }
                    tokio::time::sleep(Duration::from_millis(self.d.poll_ms * 2)).await;
                }
                self.close_plain(id);
                self.settle_marked(id, &dir).await;
                None
            })
            .await;
        if let Some(pid) = left {
            self.note(id, "the user's window is still open after the board started: watched again");
            (self.on_change)();
            return self.watch_plain(id, pid).await;
        }
        let done = {
            let mut s = self.state.lock();
            s.plain.remove(id);
            Self::finish_pauses(&mut s, id, (self.d.now)())
        };
        self.plain_wake.notify_waiters();
        self.save();
        for p in &done {
            self.pause_changed(p);
        }
        self.keep_alive(id).await;
    }

    /// Before Chrome starts on a folder (under the browser's turn, no Chrome on it): keeps the logins of a sign-in
    /// window that ended without the board. Nothing without a marker; whatever goes wrong, the start goes on.
    pub(super) async fn settle_marked(&self, id: &str, dir: &Path) {
        // A sign-in inside the app since the last start (`in_app.rs`) is kept here too.
        let (m, k) = (Marker::read(dir), Keep::read(dir));
        if m.is_none() && k.is_none() {
            return;
        }
        if m.is_some() {
            self.note(id, "the user's window ended while the board wasn't watching it");
        }
        let (m, k) = (m.unwrap_or_default(), k.unwrap_or_default());
        let now = (self.d.now)();
        let since = [m.since, k.since].into_iter().flatten().filter(|s| *s >= 0.0).fold(now, f64::min);
        let sites = self.keep_logins(id, dir, since, k.sites.into_iter().chain(m.site).collect()).await;
        for site in sites {
            self.signed_in_by_hand(id, &site).await;
        }
    }

    fn remove_marker(&self, id: &str, dir: &Path) {
        if let Err(e) = std::fs::remove_file(dir.join(WINDOW_FILE))
            && e.kind() != std::io::ErrorKind::NotFound {
                self.note(id, &format!("couldn't remove {WINDOW_FILE}: {e}"));
            }
    }

    /// Waits up to `limit` for the plain window to end; refused (409, words for the task) when it is still open.
    pub(super) async fn wait_plain(&self, id: &str, limit: Duration) -> Result<(), BrowserError> {
        let end = tokio::time::Instant::now() + limit;
        loop {
            let woken = self.plain_wake.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            if !self.signing_in(id) {
                return Ok(());
            }
            if tokio::time::Instant::now() >= end {
                return Err(err(409, format!("{SIGNING_IN} Wait a minute or two, then try the same step again; don't use another browser in its place.")));
            }
            let _ = tokio::time::timeout_at(end, woken).await;
        }
    }

    /// Sign in with no task working in the browser (`open_window_as`): quits the browser's Chrome and opens its profile
    /// as a plain window at `url`. Refused (409 `BUSY`) when a task that isn't waiting for a sign-in started using it
    /// meanwhile, unless `take`: the user agreed in the window that those tasks wait (`sign_in_switch.rs`, Continue).
    /// Its message for the user.
    pub(super) async fn open_plain(self: &Arc<Self>, id: &str, url: Option<String>, take: bool) -> Result<String, BrowserError> {
        if self.get(id).is_none() {
            return Err(err(404, NO_SUCH));
        }
        let Some(bin) = (self.d.chrome_bin)() else {
            return Err(err(409, format!("Google Chrome isn't installed on this {MACHINE}. Board browsers need it: install it from google.com/chrome.")));
        };
        let open = plain_open_message();
        {
            let mut s = self.state.lock();
            // Removed since the first look: no window on a folder that is going away.
            if s.get(id).is_none() {
                return Err(err(404, NO_SUCH));
            }
            if s.plain.contains_key(id) {
                drop(s);
                self.show_plain(id);
                return Ok(open);
            }
            if !take && s.in_use_unpaused(id) > 0 {
                return Err(err(409, BUSY));
            }
            // Held from now: a task's claim waits instead of starting the board's Chrome again.
            s.plain.insert(id.to_string(), PlainWindow { pid: None, since: (self.d.now)(), site: url.as_deref().and_then(sign_in::site_of), done: false, app: None });
        }
        (self.on_change)();
        self.pauses_touched(id);
        // On its own task, so the held entry is set or cleared even if the request that asked is dropped midway.
        let me = self.clone();
        let id = id.to_string();
        let job = tokio::spawn(async move { me.open_plain_now(&id, bin, url, take).await });
        match job.await {
            Ok(r) => r.map(|()| open),
            Err(_) => Err(err(500, "The window couldn't be opened. Try again.")),
        }
    }

    /// The window is open already: it comes to the front, as it may be behind others.
    pub(super) fn show_plain(&self, id: &str) {
        if let Some(pid) = self.state.lock().plain.get(id).and_then(|p| p.pid) {
            (self.d.front)(pid);
        }
    }

    /// Open it now: the window without AI that waits behind other work (`pending`) opens at once, and that work waits
    /// until it closes. The user asked for that, knowing who uses the browser. It stays queued until it is open
    /// (`open_plain_now`): when this fails it opens once the browser is free, unless it was cancelled meanwhile.
    pub async fn open_waiting(self: &Arc<Self>, id: &str) -> Result<String, BrowserError> {
        let page = self.state.lock().pending.get(id).filter(|w| w.plain).map(|w| w.page.clone());
        match page {
            Some(page) => self.open_plain(id, page, true).await,
            // It opened by itself meanwhile.
            None if self.signing_in(id) => {
                self.show_plain(id);
                Ok(plain_open_message())
            }
            None => Err(err(409, "No window is waiting any more. Press the button again.")),
        }
    }

    async fn open_plain_now(self: &Arc<Self>, id: &str, bin: String, url: Option<String>, take: bool) -> Result<(), BrowserError> {
        let busy = BUSY;
        let r = self
            .serial(id, async {
                if !take && self.state.lock().in_use_unpaused(id) > 0 {
                    return Err(err(409, busy));
                }
                let dir = self.folder(id)?;
                if self.state.lock().rt(id).is_some() && !self.close_now(id, "to open it as the user's window").await? {
                    return Err(err(409, "Chrome is still closing. Try again in a minute."));
                }
                if self.lock_holder(&dir).is_some() {
                    return Err(err(409, "This browser is already open outside the board. Quit that Chrome window, then try again."));
                }
                // An earlier window's logins first: this Chrome's start would drop them.
                self.settle_marked(id, &dir).await;
                let (since, site) = self.state.lock().plain.get(id).map(|p| (p.since, p.site.clone())).unwrap_or(((self.d.now)(), None));
                if let Err(e) = (Marker { since: Some(since), site, windows: None }).write(&dir) {
                    self.note(id, &format!("a board restart won't know about this window: {e}"));
                }
                // The plain window writes no port file: an old one would point at a Chrome that is gone.
                let _ = tokio::fs::remove_file(dir.join(PORT_FILE)).await;
                let bin = (self.d.own_bin)(self.root.clone(), bin).await;
                let argv = plain_args(&bin, &dir.to_string_lossy(), url.as_deref());
                let pid = (self.d.spawn)(&argv).map_err(|e| {
                    self.remove_marker(id, &dir);
                    err(502, format!("Chrome couldn't start: {e}"))
                })?;
                {
                    let mut s = self.state.lock();
                    if let Some(p) = s.plain.get_mut(id) {
                        p.pid = Some(pid);
                    }
                    // The queued one is this one.
                    if s.pending.get(id).is_some_and(|w| w.plain) {
                        s.pending.remove(id);
                    }
                }
                let opening = url.as_deref().map(|u| format!(", opening {}", sign_in::site_of(u).unwrap_or_else(|| "a blank page".into()))).unwrap_or_default();
                self.note(id, &format!("window opened for the user (plain, no debugging port){opening}"));
                Ok(pid)
            })
            .await;
        match r {
            Ok(pid) => {
                let me = self.clone();
                let id = id.to_string();
                tokio::spawn(async move { me.watch_plain(&id, pid).await });
                (self.on_change)();
                Ok(())
            }
            Err(e) => {
                self.state.lock().plain.remove(id);
                self.plain_wake.notify_waiters();
                (self.on_change)();
                self.pauses_touched(id);
                Err(e)
            }
        }
    }

    /// "I'm signed in" (or close) in the board: the plain window is quit and the browser started again. False when none is open.
    pub fn close_plain(&self, id: &str) -> bool {
        let mut s = self.state.lock();
        let Some(p) = s.plain.get_mut(id) else { return false };
        p.done = true;
        drop(s);
        self.plain_wake.notify_waiters();
        (self.on_change)();
        self.pauses_touched(id);
        true
    }

    /// Watches the plain window until it ends, then `end_plain`.
    async fn watch_plain(self: &Arc<Self>, id: &str, pid: u32) {
        let poll = Duration::from_millis(self.d.poll_ms * 10);
        // The readings in the first seconds after a window first shows (about 6 s at the real 2 s poll) set how many
        // windows the open window means. Counted from that first window, not from the start: a fresh copy of Chrome
        // can take many seconds to show its first window (macOS checks the new app first). The fewest seen, so a
        // helper window that shows for a moment never reads as the user's window closing; a close missed that way
        // ends at the 30-minute limit instead.
        let settle = poll * 3;
        let mut shown: Option<Instant> = None;
        let (mut baseline, mut low) = (0usize, 0u32);
        // Counted before a board restart: that count goes on, so a window closed meanwhile is seen.
        let dir = self.folder(id).ok();
        let marker = dir.as_deref().and_then(Marker::read);
        let mut counted = marker.as_ref().and_then(|m| m.windows);
        if let Some(n) = counted {
            baseline = n;
        }
        let why = loop {
            let woken = self.plain_wake.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            let Some(p) = self.state.lock().plain.get(id).cloned() else { return };
            if p.done {
                break "ended by the user in the board";
            }
            if !(self.d.alive)(pid) {
                break "Chrome quit";
            }
            if (self.d.now)() - p.since >= PLAIN_LIMIT_MS {
                break "30 minutes passed";
            }
            if let Some(n) = (self.d.windows)(pid).await {
                if shown.is_none() && n > 0 {
                    shown = Some(Instant::now());
                }
                if counted.is_none() && shown.is_none_or(|t| t.elapsed() < settle) {
                    if n > 0 {
                        baseline = if baseline == 0 { n } else { baseline.min(n) };
                    }
                } else {
                    if counted.is_none() {
                        counted = Some(baseline);
                        if let (Some(dir), Some(m)) = (&dir, &marker) {
                            let _ = Marker { windows: counted, ..m.clone() }.write(dir);
                        }
                    }
                    if window_closed(baseline, n) {
                        low += 1;
                        if low >= 3 {
                            break "its window was closed";
                        }
                    } else {
                        low = 0;
                    }
                }
            }
            let _ = tokio::time::timeout(poll, woken).await;
        };
        self.end_plain(id, pid, why).await;
    }

    /// Quits the plain Chrome, keeps its logins, starts the browser again, and lets the waiting tasks go on.
    async fn end_plain(self: &Arc<Self>, id: &str, pid: u32, why: &str) {
        let Ok(dir) = self.folder(id) else {
            self.state.lock().plain.remove(id);
            self.plain_wake.notify_waiters();
            return;
        };
        // Closing shows on the browser and the waiting tasks, however it ended.
        self.close_plain(id);
        if (self.d.alive)(pid) {
            (self.d.quit)(pid);
        }
        if !self.wait_gone(Some(pid), &dir).await {
            // Chrome asks nothing on quit, but a slow Mac can take long: once more, then give it the time it needs.
            (self.d.quit)(pid);
            let deadline = Instant::now() + Duration::from_millis(self.d.close_timeout_ms * 4);
            while (self.d.alive)(pid) && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(self.d.poll_ms * 2)).await;
            }
        }
        if (self.d.alive)(pid) {
            // Never two Chromes on one folder: the browser stays stopped and the user sees why.
            self.state.lock().errors.insert(id.to_string(), format!("Its window didn't quit. Quit that Chrome window on the {MACHINE}, then try again."));
            self.state.lock().plain.remove(id);
            self.plain_wake.notify_waiters();
            self.note(id, &format!("the user's window ended ({why}) but its Chrome didn't quit"));
            (self.on_change)();
            // The tasks still wait: their banner offers Sign in again, which says to quit that window first.
            self.pauses_touched(id);
            return;
        }
        self.note(id, &format!("the user's window ended ({why})"));
        let start = self.get(id).and_then(|b| b.start_url);
        // Under the browser's one-at-a-time lock, with the window's entry still set: no other start can come between
        // the plain Chrome's end, the change to its cookie file and the browser's own start.
        let (sites, started) = self
            .serial(id, async {
                let w = self.state.lock().plain.get(id).cloned();
                let sites = match w {
                    Some(w) => self.keep_logins(id, &dir, w.since, w.site.into_iter().collect()).await,
                    None => Vec::new(),
                };
                (sites, self.launch(id, Mode::Hidden, start, "after the user's window").await)
            })
            .await;
        for site in sites {
            self.signed_in_by_hand(id, &site).await;
        }
        // At once: the window is over and its waiting tasks go on. A browser that couldn't start shows why; the
        // tasks' next call starts it again.
        let done = {
            let mut s = self.state.lock();
            s.plain.remove(id);
            Self::finish_pauses(&mut s, id, (self.d.now)())
        };
        self.plain_wake.notify_waiters();
        (self.on_change)();
        for p in &done {
            self.pause_changed(p);
        }
        let Ok(rt) = started else { return };
        let target = (self.d.pages)(rt.port).await.and_then(|p| p.into_iter().next()).map(|p| p.id);
        let signed = match target {
            Some(t) => (self.d.google_in)(rt.port, t).await,
            None => None,
        };
        match signed {
            Some(true) => self.signed_in_by_hand(id, "google.com").await,
            Some(false) => self.note(id, "sign-in: Google isn't signed in after the user's window"),
            None => self.note(id, "sign-in: couldn't look whether Google is signed in"),
        }
    }

    /// Between the plain Chrome's end and the browser's next start: gives logins without an end date 30 days
    /// (`keep_logins.rs`), and returns the sites the window was for that got a login meanwhile. Only once no process
    /// runs on the profile: the plain Chrome's pid is gone (`end_plain`), Chrome's own lock names no live process, and
    /// no helper (one of them writes the cookie file) still has the folder. If that takes too long, or the change
    /// fails, the file stays as it was and the browser starts as usual. Either way the window's marker then goes; it
    /// stays only while Chrome's lock is held, as nothing can start then. `since`, `at`: when the window opened, the sites it was for.
    async fn keep_logins(&self, id: &str, dir: &Path, since: f64, at: Vec<String>) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_millis(self.d.close_timeout_ms.min(FILES_FREE_MS));
        while self.lock_holder(dir).is_some() || (self.d.folder_used)(dir.to_path_buf()).await {
            if Instant::now() >= deadline {
                self.note(id, "logins without an end date weren't kept: Chrome still has this browser's files open");
                if self.lock_holder(dir).is_none() {
                    self.remove_marker(id, dir);
                    self.keep_settled(id, dir);
                }
                return Vec::new();
            }
            tokio::time::sleep(Duration::from_millis(self.d.poll_ms * 2)).await;
        }
        match keep_logins::keep(dir, (self.d.now)()).await {
            Ok(0) => {}
            Ok(n) => self.note(id, &format!("logins without an end date kept for {} days ({n} cookies)", login_copy::SESSION_DAYS)),
            Err(why) => self.note(id, &format!("logins without an end date weren't kept: {why}")),
        }
        self.remove_marker(id, dir);
        self.keep_settled(id, dir);
        let wanted = {
            let s = self.state.lock();
            let mut v: Vec<String> = s.pauses.values().filter(|p| p.browser == id && p.state == super::PauseState::Waiting).filter_map(|p| p.site.clone()).chain(at).collect();
            // Google is looked at after the start, by its own sign-in cookie.
            v.retain(|s| !is_google(s));
            v.sort();
            v.dedup();
            v
        };
        if wanted.is_empty() {
            return wanted;
        }
        let got = keep_logins::signed_in_since(dir, since).await;
        wanted.into_iter().filter(|s| got.contains(&login_health::site_key(s))).collect()
    }

    /// The user signed in to `site` in the plain window: it shows as signed in by hand, its "out" looks turn "in", and
    /// a task's "signed out" mark and the logged-out alert on it go. Wrong (the page saved something but the sign-in failed)? The next task
    /// that sees its sign-in page marks it signed out again.
    pub(super) async fn signed_in_by_hand(&self, id: &str, site: &str) {
        let fam = sign_in::login_family(site);
        let same = |k: &str| sign_in::same_login(k, &fam);
        let back: Vec<String> = {
            let mut s = self.state.lock();
            let Some(b) = s.get_mut(id) else { return };
            b.hand.shift_remove(&fam);
            b.hand.insert(fam.clone(), json!(now_iso()));
            if let Some(sites) = b.sites.as_mut() {
                for (k, v) in sites.iter_mut() {
                    if v.as_str() == Some("out") && same(k) {
                        *v = json!("in");
                    }
                }
            }
            if b.check.as_ref().is_some_and(|c| c.state == "out" && c.site.as_deref().is_some_and(same)) {
                b.check = Some(super::SignInCheck { state: "in".into(), site: Some(fam.clone()), at: now_iso() });
                b.signed_in = true;
            }
            // Also a site that reads "in" already: a public page of it may have done that while its alert stayed open.
            b.sites.iter().flat_map(|m| m.keys()).filter(|k| same(k)).cloned().collect()
        };
        let f = self.on_signed_in.lock().clone();
        if let Some(f) = f {
            back.iter().for_each(|site| f(id, site));
        }
        self.note(id, &format!("sign-in: signed in to {fam} by the user"));
        self.save();
        if let Ok(folder) = self.folder(id) {
            let fam = fam.clone();
            let _ = tokio::task::spawn_blocking(move || login_health::clear_marks(&folder, &[fam])).await;
        }
        (self.on_change)();
    }
}

/// How many windows of a size a person uses (at least 200 x 150 points) the process `pid` has, minimised ones
/// included, from macOS's window list (no permission needed for owners and sizes). None when it can't tell (not a Mac,
/// or the look failed): then only quitting Chrome or "I'm signed in" ends the sign-in window.
pub async fn mac_windows(pid: u32) -> Option<usize> {
    if !ckanban_core::host::MAC {
        return None;
    }
    let script = format!(
        "ObjC.import('CoreGraphics');\
         var l = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements, 0)));\
         l.filter(function (w) {{ return w.kCGWindowOwnerPID === {pid} && w.kCGWindowLayer === 0 && w.kCGWindowBounds.Width >= 200 && w.kCGWindowBounds.Height >= 150; }}).length"
    );
    let run = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", &script])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(5), run).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

/// Brings the windows of the process `pid` to the front (a Mac; no permission needed). Best effort, beside the caller.
pub fn to_front(pid: u32) {
    if !ckanban_core::host::MAC {
        return;
    }
    let script = format!("ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier({pid}); if (!a.isNil()) {{ a.unhide; a.activateWithOptions(3) }}");
    tokio::spawn(async move {
        let run = tokio::process::Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", &script])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .status();
        let _ = tokio::time::timeout(Duration::from_secs(5), run).await;
    });
}

/// SIGTERM: Chrome's own clean quit (it saves its cookies and session first).
pub fn sigterm(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: sends a signal to one process id.
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) == 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plain_window_has_no_port_and_keeps_the_logins_key() {
        let a = plain_args("/c", "/d", Some("https://accounts.google.com/"));
        assert!(a.contains(&"--user-data-dir=/d".to_string()));
        assert!(a.contains(&"--use-mock-keychain".to_string()));
        assert!(!a.iter().any(|f| f.starts_with("--remote-debugging") || f.starts_with("--headless") || f == "--enable-automation"));
        assert_eq!(a.last().unwrap(), "https://accounts.google.com/");
        assert!(plain_args("/c", "/d", None).last().unwrap().starts_with("--"), "no page: Chrome's new tab");
    }

    #[test]
    fn google_sites_and_closed_windows() {
        assert!(is_google("accounts.google.com"));
        assert!(is_google("business.google.com"));
        assert!(is_google("google.com"));
        assert!(!is_google("notgoogle.com"));
        assert!(!is_google("web.whatsapp.com"));
        assert!(window_closed(2, 1));
        assert!(!window_closed(2, 2));
        assert!(!window_closed(2, 3));
        assert!(!window_closed(0, 0));
    }

    use super::super::{BoardBrowsers, BrowserDeps, Holder, PortOwner, IDLE_MS};
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// One fake Chrome at a time on the folder: the board's (pid 777, port 53111), then the plain window (pid 900, no
    /// port), then the board's again (pid 901, port 53112). 0 means none runs.
    fn deps(d: &std::path::Path, now: Arc<Mutex<f64>>, started: Arc<Mutex<Vec<Vec<String>>>>, windows: Arc<AtomicU32>, cookie: bool) -> BrowserDeps {
        let dir = d.join("browsers/g");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(PORT_FILE), "53111\n/devtools/browser/0b5e5a6c-1111-2222-3333-444455556666\n").unwrap();
        std::fs::write(d.join("board-browsers.json"), r#"{"browsers":[{"id":"g","name":"Google","createdAt":"2026-11-01T10:00:00.000Z","lastUsedAt":null,"lastSite":null,"keepRunning":false,"signedIn":false,"startUrl":null,"check":{"state":"out","site":"accounts.google.com","at":"2026-12-13T10:00:00.000Z"},"sites":{"accounts.google.com":"out"}}],"running":{}}"#).unwrap();
        let up = Arc::new(AtomicU32::new(777));
        let (u1, u2, u3, u4, u5, u6) = (up.clone(), up.clone(), up.clone(), up.clone(), up.clone(), up);
        let dir2 = dir.clone();
        BrowserDeps {
            chrome_bin: Arc::new(|| Some("/stub/chrome".into())),
            own_bin: Arc::new(|_, bin| Box::pin(async move { bin })),
            spawn: Arc::new(move |argv| {
                started.lock().push(argv.to_vec());
                let plain = !argv.iter().any(|a| a.starts_with("--remote-debugging-port"));
                if plain {
                    u1.store(900, Ordering::SeqCst);
                    return Ok(900);
                }
                std::fs::write(dir2.join(PORT_FILE), "53112\n/devtools/browser/0b5e5a6c-1111-2222-3333-777777777777\n").unwrap();
                u1.store(901, Ordering::SeqCst);
                Ok(901)
            }),
            owner: Arc::new(move |port, _| {
                let pid = u2.load(Ordering::SeqCst);
                Box::pin(async move { Ok(PortOwner { pid: if port == 53111 { 777 } else { pid }, headless: true, own_copy: true }) })
            }),
            alive: Arc::new(move |pid| pid != 0 && u3.load(Ordering::SeqCst) == pid),
            matches: Arc::new(move |pf| {
                let pid = u4.load(Ordering::SeqCst);
                Box::pin(async move { (pid == 777 && pf.port == 53111) || (pid == 901 && pf.port == 53112) })
            }),
            close: Arc::new(move |_| {
                u5.store(0, Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            }),
            pages: Arc::new(|_| Box::pin(async { Some(vec![crate::browsers::cdp::PageTarget { id: "TAB1".into(), title: "".into(), url: "about:blank".into() }]) })),
            probe: Arc::new(|_, _, _| Box::pin(async { None })),
            shot: Arc::new(|_, _, _| Box::pin(async { Err("no".to_string()) })),
            log: Arc::new(|_| {}),
            chrome_major: Arc::new(|| Box::pin(async { None })),
            windows: Arc::new(move |_| {
                let n = windows.load(Ordering::SeqCst) as usize;
                Box::pin(async move { Some(n) })
            }),
            folder_used: Arc::new(|_| Box::pin(async { false })),
            front: Arc::new(|_| {}),
            quit: Arc::new(move |pid| {
                if u6.load(Ordering::SeqCst) == pid {
                    u6.store(0, Ordering::SeqCst);
                }
                true
            }),
            google_in: Arc::new(move |_, _| Box::pin(async move { Some(cookie) })),
            now: Arc::new(move || *now.lock()),
            idle_ms: IDLE_MS,
            start_timeout_ms: 2000,
            close_timeout_ms: 500,
            poll_ms: 10,
        }
    }

    async fn until(f: impl Fn() -> bool) {
        for _ in 0..300 {
            if f() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out");
    }

    #[tokio::test]
    async fn the_sign_in_window_swaps_chromes_holds_tasks_and_records_google() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        // No window yet: a fresh Chrome copy can be slow to show it.
        let windows = Arc::new(AtomicU32::new(0));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps(d.path(), clock.clone(), started.clone(), windows.clone(), true));
        bb.init().await;
        let token = bb.grant("b/t_1", &["g".to_string()], Holder { kind: "task", slug: "b".into(), id: "t_1".into() });
        // A task holds it: refused, and nothing changes.
        bb.claim(&token, "g").await.unwrap();
        let (opened, _) = bb.open_window("g", &Value::Null).await.unwrap();
        assert!(!opened, "a task holds it: it opens later");
        assert!(!bb.signing_in("g"));
        assert!(started.lock().is_empty());
        bb.release("b/t_1");
        let (opened, msg) = bb.open_window_as("g", &json!("accounts.google.com"), true).await.unwrap();
        assert!(opened);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(bb.signing_in("g"), "no window yet is no closed window");
        windows.store(2, Ordering::SeqCst);
        assert!(msg.contains("The window is open"), "{msg}");
        assert!(bb.signing_in("g"));
        // The board's Chrome was asked to close first; the plain one has no port and opens Google.
        let argv = started.lock().last().cloned().unwrap();
        assert!(!argv.iter().any(|a| a.starts_with("--remote-debugging")));
        assert_eq!(argv.last().unwrap(), "https://accounts.google.com/");
        let (view, _) = bb.view();
        assert_eq!(view[0]["state"], "visible");
        assert!(view[0]["plainWindow"]["since"].is_string());
        // Asked again: nothing new starts.
        assert!(bb.open_window("g", &Value::Null).await.unwrap().0);
        assert_eq!(started.lock().len(), 1);
        // A task's call waits; closing the only window (2 -> 1, a helper window stays) ends it.
        let token = bb.grant("b/t_2", &["g".to_string()], Holder { kind: "task", slug: "b".into(), id: "t_2".into() });
        let me = bb.clone();
        let waiting = tokio::spawn(async move { me.claim(&token, "g").await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!waiting.is_finished());
        assert_eq!(bb.view().0[0]["plainWindow"]["waiting"], json!([{ "kind": "task", "slug": "b", "id": "t_2" }]), "the waiting task shows");
        windows.store(1, Ordering::SeqCst);
        let port = waiting.await.unwrap().unwrap();
        assert_eq!(port, 53112);
        until(|| bb.get("g").is_some_and(|b| b.hand.contains_key("google.com"))).await;
        let b = bb.get("g").unwrap();
        assert_eq!(b.check.as_ref().unwrap().state, "in");
        assert_eq!(b.sites.as_ref().unwrap()["accounts.google.com"], "in");
        assert!(!bb.signing_in("g"));
        // Relaunched with the port, never while the plain one ran.
        assert!(started.lock().last().unwrap().iter().any(|a| a == "--remote-debugging-port=0"));
    }

    #[tokio::test]
    async fn a_window_behind_a_task_opens_at_once_when_asked_and_comes_to_the_front_again() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let mut deps = deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), started.clone(), Arc::new(AtomicU32::new(2)), true);
        let front = Arc::new(Mutex::new(Vec::new()));
        let f = front.clone();
        deps.front = Arc::new(move |pid| f.lock().push(pid));
        let (broken, spawn) = (Arc::new(AtomicU32::new(0)), deps.spawn.clone());
        let b = broken.clone();
        deps.spawn = Arc::new(move |argv| if b.load(Ordering::SeqCst) == 1 { Err("no".into()) } else { spawn(argv) });
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let token = bb.grant("b/t_1", &["g".to_string()], Holder { kind: "task", slug: "b".into(), id: "t_1".into() });
        bb.claim(&token, "g").await.unwrap();
        let before = started.lock().len();
        for _ in 0..2 {
            assert!(!bb.open_window_as("g", &json!("https://notes.example/t/1"), true).await.unwrap().0, "it waits, however often it is asked");
        }
        assert_eq!(started.lock().len(), before);
        // Chrome doesn't start: it stays queued, and a cancel still drops it.
        broken.store(1, Ordering::SeqCst);
        let failed = bb.open_waiting("g").await.is_err();
        broken.store(0, Ordering::SeqCst);
        assert!(failed && !bb.signing_in("g") && bb.view().0[0]["windowPending"].as_bool().unwrap());
        bb.open_waiting("g").await.unwrap();
        assert_eq!(started.lock().last().unwrap().last().unwrap(), "https://notes.example/t/1");
        assert!(bb.signing_in("g") && !bb.view().0[0]["windowPending"].as_bool().unwrap());
        assert!(front.lock().is_empty());
        // Asked again, from anywhere: the same window, in front.
        bb.open_waiting("g").await.unwrap();
        assert!(bb.open_window_as("g", &Value::Null, true).await.unwrap().0);
        assert_eq!((front.lock().clone(), started.lock().len()), (vec![900, 900], before + 1));
        assert!(bb.open_waiting("nope").await.is_err());
    }

    #[tokio::test]
    async fn a_sign_in_in_the_users_window_ends_the_logged_out_alert() {
        // The second round: its tab already moved on to a public page, so the site reads "in" while the alert is open.
        for seen in ["out", "in"] {
            let d = tempfile::tempdir().unwrap();
            let windows = Arc::new(AtomicU32::new(2));
            let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())), windows.clone(), true));
            let back = Arc::new(Mutex::new(Vec::<String>::new()));
            let k = back.clone();
            bb.set_on_signed_in(Arc::new(move |id, site| k.lock().push(format!("{id} {site}"))));
            bb.init().await;
            {
                let mut s = bb.state.lock();
                let sites = s.get_mut("g").unwrap().sites.as_mut().unwrap();
                sites.insert("accounts.google.com".into(), json!(seen));
                sites.insert("shop.example.com".into(), json!("out"));
            }
            bb.open_window_as("g", &json!("accounts.google.com"), true).await.unwrap();
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert!(back.lock().is_empty(), "nobody signed in yet");
            windows.store(1, Ordering::SeqCst);
            until(|| !back.lock().is_empty()).await;
            assert_eq!(bb.get("g").unwrap().sites.unwrap()["accounts.google.com"], "in");
            assert_eq!(*back.lock(), ["g accounts.google.com"], "only the site signed in to, seen as {seen}");
        }
    }

    // Current-thread on purpose: the "dropped midway" step below relies on open_plain's spawned job not running until
    // this test yields.
    #[tokio::test(flavor = "current_thread")]
    async fn close_window_ends_it_and_a_missing_cookie_records_nothing() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let windows = Arc::new(AtomicU32::new(2));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps(d.path(), clock, started, windows, false));
        bb.init().await;
        assert!(!bb.close_plain("g"));
        bb.open_window_as("g", &Value::Null, true).await.unwrap();
        assert_eq!(bb.remove("g").await.unwrap_err().status, 409);
        assert!(bb.close("g", "test").await.unwrap());
        until(|| !bb.signing_in("g")).await;
        assert!(!bb.get("g").unwrap().hand.contains_key("google.com"));
        // A request dropped midway still leaves the window held with its Chrome, never a hold with no window.
        // Polled exactly once by hand: it sets the hold, spawns its job and waits on it. On this current-thread runtime
        // the job can't run before the test yields, so that one poll is always Pending (a zero timeout raced the job).
        let mut open = Box::pin(bb.open_plain("g", None, false));
        let first = std::future::poll_fn(|cx| std::task::Poll::Ready(std::future::Future::poll(open.as_mut(), cx))).await;
        assert!(first.is_pending(), "the request is still midway");
        assert!(bb.state.lock().plain.get("g").is_some_and(|p| p.pid.is_none()), "held, its Chrome not started yet");
        drop(open);
        assert!(bb.signing_in("g"));
        until(|| bb.state.lock().plain.get("g").is_some_and(|p| p.pid.is_some())).await;
        assert!(bb.close("g", "test").await.unwrap());
        until(|| !bb.signing_in("g")).await;
    }

    /// The browser stands still when the user presses Sign in: its start drops the logins' file of before, not this
    /// sign-in's, which a restart of the board needs.
    #[tokio::test]
    async fn a_sign_in_in_the_app_is_still_written_down_after_its_browser_started() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), started.clone(), Arc::new(AtomicU32::new(0)), false));
        bb.init().await;
        assert!(bb.close("g", "test").await.unwrap());
        assert!(bb.begin_in_app("g", "w1", Some("notion.so".into())).unwrap());
        bb.start_in_app("g").await.unwrap();
        assert_eq!(started.lock().len(), 1, "it was started");
        let k = Keep::read(&d.path().join("browsers/g")).expect("the file");
        assert!(k.open);
        assert_eq!(k.sites, ["notion.so"]);
        bb.end_in_app("g", "w1").await;
        assert!(!Keep::read(&d.path().join("browsers/g")).unwrap().open);
    }

    /// The board's look at an idle browser takes a moment: a sign-in that begins meanwhile isn't closed under the user.
    #[tokio::test]
    async fn an_idle_close_leaves_a_sign_in_that_just_began() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let mut dd = deps(d.path(), clock.clone(), Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicU32::new(0)), false);
        let board: Arc<Mutex<Option<Arc<BoardBrowsers>>>> = Arc::new(Mutex::new(None));
        let (b2, closed) = (board.clone(), Arc::new(AtomicU32::new(0)));
        dd.pages = Arc::new(move |_| {
            if let Some(bb) = b2.lock().take() {
                assert!(bb.begin_in_app("g", "w1", None).unwrap());
            }
            Box::pin(async { Some(Vec::new()) })
        });
        let (c2, close) = (closed.clone(), dd.close.clone());
        dd.close = Arc::new(move |p| {
            c2.fetch_add(1, Ordering::SeqCst);
            close(p)
        });
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), dd);
        bb.init().await;
        *clock.lock() += IDLE_MS * 2.0;
        *board.lock() = Some(bb.clone());
        bb.tick_now().await;
        assert!(bb.signing_in("g"));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(closed.load(Ordering::SeqCst), 0, "Chrome stays for the sign-in");
    }

    // --- One sign-in for every site ---------------------------------------------------------------

    /// A board on `deps` with a window open for the user (two windows seen: Chrome's helper and the user's).
    async fn sign_in_board(d: &std::path::Path, clock: Arc<Mutex<f64>>, started: Arc<Mutex<Vec<Vec<String>>>>, windows: Arc<AtomicU32>) -> Arc<BoardBrowsers> {
        let bb = BoardBrowsers::new(d, Arc::new(|| {}), deps(d, clock, started, windows, false));
        bb.init().await;
        bb.set_title_of(Arc::new(|_, id| Some(format!("Title of {id}"))));
        bb
    }

    fn task(id: &str) -> Holder {
        Holder { kind: "task", slug: "b".into(), id: id.into() }
    }

    fn has_port(argv: &[String]) -> bool {
        argv.iter().any(|a| a.starts_with("--remote-debugging"))
    }

    type Asked = tokio::task::JoinHandle<Value>;
    /// The run's tools asking and waiting, as they do (`browser_ask_sign_in`).
    fn asks(bb: &Arc<BoardBrowsers>, token: &str, url: &'static str) -> Asked {
        let (bb, token) = (bb.clone(), token.to_string());
        tokio::spawn(async move { bb.ask_sign_in(&token, "g", None, Some(url), 30_000.0).await.unwrap() })
    }

    async fn answer(a: Asked) -> Value {
        tokio::time::timeout(Duration::from_secs(5), a).await.expect("the waiting task was answered").unwrap()
    }

    const BUILDKITE: &str = "https://buildkite.com/login";

    /// Requirements 1 and 2: Buildkite's window has no debugging port, and closing it lets every task waiting for a
    /// sign-in in that browser carry on, with the browser running again first.
    #[tokio::test]
    async fn buildkite_opens_without_ai_and_closing_the_window_carries_every_waiting_task_on() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let windows = Arc::new(AtomicU32::new(2));
        let bb = sign_in_board(d.path(), Arc::new(Mutex::new(1_000_000.0)), started.clone(), windows.clone()).await;
        let (t1, t2) = (bb.grant("b/t_1", &["g".to_string()], task("t_1")), bb.grant("b/t_2", &["g".to_string()], task("t_2")));
        bb.claim(&t1, "g").await.unwrap();
        bb.claim(&t2, "g").await.unwrap();
        let (a, b) = (asks(&bb, &t1, BUILDKITE), asks(&bb, &t2, "https://linear.app/login"));
        until(|| bb.sign_in_pause_view("b", "t_1").is_some() && bb.sign_in_pause_view("b", "t_2").is_some()).await;
        bb.sign_in_open("b", "t_1", "g").await.unwrap();
        let argv = started.lock().last().cloned().unwrap();
        assert!(!has_port(&argv), "Buildkite opens without a debugging port: {argv:?}");
        assert_eq!(argv.last().unwrap(), BUILDKITE);
        assert_eq!(bb.sign_in_pause_view("b", "t_1").unwrap()["window"], "open");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!a.is_finished(), "the window is still open");
        windows.store(1, Ordering::SeqCst);
        assert_eq!(answer(a).await["state"], "done");
        assert!(has_port(started.lock().last().unwrap()), "the browser runs again before the task carries on");
        assert!(!bb.signing_in("g"));
        assert_eq!(answer(b).await["state"], "done", "the other waiting task checks its own page");
        assert!(bb.sign_in_pause_view("b", "t_1").is_none());
    }

    /// Requirements 2 and 8: where the board can't count windows, quitting Chrome or "I'm signed in" ends it.
    #[tokio::test]
    async fn quitting_chrome_or_im_signed_in_ends_the_sign_in_when_windows_cant_be_counted() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let mut dd = deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), started.clone(), Arc::new(AtomicU32::new(0)), false);
        dd.windows = Arc::new(|_| Box::pin(async { None }));
        let quit = dd.quit.clone();
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), dd);
        bb.init().await;
        let t = bb.grant("b/t_1", &["g".to_string()], task("t_1"));
        bb.claim(&t, "g").await.unwrap();
        // The user quits that Chrome.
        let a = asks(&bb, &t, BUILDKITE);
        until(|| bb.sign_in_pause_view("b", "t_1").is_some()).await;
        bb.sign_in_open("b", "t_1", "g").await.unwrap();
        assert!(!has_port(started.lock().last().unwrap()));
        quit(900);
        assert_eq!(answer(a).await["state"], "done");
        // "I'm signed in": the task hears it once the browser runs again, not before.
        let a = asks(&bb, &t, BUILDKITE);
        until(|| bb.sign_in_pause_view("b", "t_1").is_some()).await;
        bb.sign_in_open("b", "t_1", "g").await.unwrap();
        bb.sign_in_done("b", "t_1", "g").unwrap();
        assert_eq!(bb.sign_in_pause_view("b", "t_1").expect("still waits for the browser")["window"], "closing");
        assert_eq!(answer(a).await["state"], "done");
        assert!(has_port(started.lock().last().unwrap()));
        assert!(!bb.signing_in("g"));
    }

    /// Requirement 3: the task still sees the sign-in page and asks again: "still signed out", and its 30 minutes
    /// count from the first ask. Another site is a new sign-in with its own time.
    #[tokio::test]
    async fn asking_again_for_the_same_site_says_still_signed_out_and_keeps_the_first_asks_30_minutes() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let bb = sign_in_board(d.path(), clock.clone(), Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicU32::new(2))).await;
        let t = bb.grant("b/t_1", &["g".to_string()], task("t_1"));
        bb.claim(&t, "g").await.unwrap();
        let ask = async |url: &str| bb.ask_sign_in(&t, "g", None, Some(url), 0.0).await.unwrap()["state"].clone();
        assert_eq!(ask(BUILDKITE).await, "waiting");
        let first = bb.sign_in_pause_view("b", "t_1").unwrap();
        assert_eq!(first["again"], false);
        *clock.lock() += 6.0 * 60_000.0;
        bb.sign_in_done("b", "t_1", "g").unwrap();
        assert_eq!(ask(BUILDKITE).await, "done");
        assert_eq!(ask(BUILDKITE).await, "waiting");
        let again = bb.sign_in_pause_view("b", "t_1").unwrap();
        assert_eq!(again["again"], true, "{again}");
        assert_eq!((&again["since"], &again["endsAt"]), (&first["since"], &first["endsAt"]));
        *clock.lock() = 1_000_000.0 + super::super::PAUSE_LIMIT_MS;
        bb.pause_tick();
        assert_eq!(ask(BUILDKITE).await, "expired", "30 minutes from the first ask");
        // Another run: signed in to one site, then a different one asks.
        let t = bb.grant("b/t_2", &["g".to_string()], task("t_2"));
        let ask = async |url: &str| bb.ask_sign_in(&t, "g", None, Some(url), 0.0).await.unwrap()["state"].clone();
        assert_eq!(ask(BUILDKITE).await, "waiting");
        *clock.lock() += 60_000.0;
        bb.sign_in_done("b", "t_2", "g").unwrap();
        assert_eq!(ask(BUILDKITE).await, "done");
        assert_eq!(ask("https://linear.app/login").await, "waiting");
        assert_eq!(bb.sign_in_pause_view("b", "t_2").unwrap()["again"], false);
    }

    /// Requirement 4: a working task is never cut off: the window waits for it, its title shows, and Cancel drops the
    /// queued window for good.
    #[tokio::test]
    async fn a_busy_browser_queues_the_window_names_the_task_and_cancel_drops_it() {
        let d = tempfile::tempdir().unwrap();
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = sign_in_board(d.path(), Arc::new(Mutex::new(1_000_000.0)), started.clone(), Arc::new(AtomicU32::new(2))).await;
        let (t1, busy) = (bb.grant("b/t_1", &["g".to_string()], task("t_1")), bb.grant("b/t_busy", &["g".to_string()], task("t_busy")));
        bb.claim(&t1, "g").await.unwrap();
        bb.claim(&busy, "g").await.unwrap();
        assert_eq!(bb.ask_sign_in(&t1, "g", None, Some(BUILDKITE), 0.0).await.unwrap()["state"], "waiting");
        assert!(!bb.sign_in_open("b", "t_1", "g").await.unwrap().0);
        assert!(started.lock().is_empty(), "the working task keeps its browser");
        let v = bb.sign_in_pause_view("b", "t_1").unwrap();
        assert_eq!((&v["window"], &v["busyWith"]), (&json!("queued"), &json!(["Title of t_busy"])), "{v}");
        // Look around meanwhile leaves the queued sign-in alone.
        assert!(!bb.open_window("g", &Value::Null).await.unwrap().0);
        assert_eq!(bb.sign_in_pause_view("b", "t_1").unwrap()["window"], "queued");
        assert!(bb.cancel_window("g"));
        assert_eq!(bb.sign_in_pause_view("b", "t_1").unwrap()["window"], Value::Null);
        bb.release("b/t_busy");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(started.lock().is_empty(), "cancelled: nothing opens");
        // Asked again with the browser busy once more: it opens by itself when that task is done, at the site.
        bb.grant("b/t_busy", &["g".to_string()], task("t_busy"));
        let busy = bb.grant("b/t_busy", &["g".to_string()], task("t_busy"));
        bb.claim(&busy, "g").await.unwrap();
        assert!(!bb.sign_in_open("b", "t_1", "g").await.unwrap().0);
        bb.release("b/t_busy");
        until(|| !started.lock().is_empty()).await;
        let argv = started.lock()[0].clone();
        assert!(!has_port(&argv));
        assert_eq!(argv.last().unwrap(), BUILDKITE);
        // The run ends while its window is still queued: nothing opens for a task that is gone.
        bb.close("g", "test").await.unwrap();
        until(|| !bb.signing_in("g")).await;
        let n = started.lock().len();
        let t3 = bb.grant("b/t_3", &["g".to_string()], task("t_3"));
        bb.claim(&t3, "g").await.unwrap();
        let busy = bb.grant("b/t_busy", &["g".to_string()], task("t_busy"));
        bb.claim(&busy, "g").await.unwrap();
        bb.ask_sign_in(&t3, "g", None, Some(BUILDKITE), 0.0).await.unwrap();
        assert!(!bb.sign_in_open("b", "t_3", "g").await.unwrap().0);
        bb.release("b/t_3");
        bb.release("b/t_busy");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(started.lock().len(), n);
    }

    /// A made-up cookie file with Chrome's columns: one login without an end date, one with.
    fn cookie_file(d: &std::path::Path) -> std::path::PathBuf {
        let dir = d.join("browsers/g/Default");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("Cookies");
        sql(&db, "CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, name TEXT, value TEXT, expires_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, last_update_utc INTEGER);\
                  INSERT INTO cookies VALUES(1,'buildkite.com','_session_id','made-up',0,0,0,13444473600000000),('1','linear.app','session','made-up',13500000000000000,1,1,1);");
        db
    }

    fn sql(db: &std::path::Path, q: &str) -> String {
        let o = std::process::Command::new("sqlite3").arg(db).arg(q).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    const DATES: &str = "SELECT name, is_persistent, has_expires, expires_utc FROM cookies ORDER BY name";

    /// Requirement 6: a login without an end date gets 30 days, only after the window's Chrome is gone and before the
    /// browser starts again; one with an end date keeps it.
    #[tokio::test]
    async fn logins_without_an_end_date_get_30_days_between_the_two_chromes() {
        let d = tempfile::tempdir().unwrap();
        let db = cookie_file(d.path());
        let before = sql(&db, DATES);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let started = Arc::new(Mutex::new(Vec::new()));
        let mut dd = deps(d.path(), Arc::new(Mutex::new(1_800_000_000_000.0)), started, Arc::new(AtomicU32::new(2)), false);
        // What the file says at each Chrome start.
        let (spawn, s, f) = (dd.spawn.clone(), seen.clone(), db.clone());
        dd.spawn = Arc::new(move |argv| {
            s.lock().push(sql(&f, DATES));
            spawn(argv)
        });
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), dd);
        bb.init().await;
        bb.open_window_as("g", &json!("buildkite.com/login"), true).await.unwrap();
        assert_eq!(sql(&db, DATES), before, "untouched while the window is open");
        bb.close("g", "test").await.unwrap();
        until(|| !bb.signing_in("g")).await;
        let want = format!("_session_id|1|1|{}\nsession|1|1|13500000000000000", (1_800_000_000 + 11_644_473_600i64 + 30 * 86_400) * 1_000_000);
        assert_eq!(*seen.lock(), [before, want], "changed before the browser started again");
        // The window saved a login for the site it was for: the browser's page shows it signed in.
        assert!(bb.get("g").unwrap().hand.contains_key("buildkite.com"));
    }

    // --- A board restart during a sign-in ----------------------------------------------------------------

    /// What stays when the board stops: the Chromes, the files and what the Chromes did. `deps` with Chrome's own lock
    /// on the folder, and the cookie dates seen at each Chrome start.
    struct Mac {
        d: tempfile::TempDir,
        db: std::path::PathBuf,
        dd: BrowserDeps,
        clock: Arc<Mutex<f64>>,
        windows: Arc<AtomicU32>,
        starts: Arc<Mutex<Vec<(bool, String)>>>,
        log: Arc<Mutex<Vec<String>>>,
    }

    fn mac() -> Mac {
        let d = tempfile::tempdir().unwrap();
        let db = cookie_file(d.path());
        let clock = Arc::new(Mutex::new(1_800_000_000_000.0));
        let windows = Arc::new(AtomicU32::new(2));
        let mut dd = deps(d.path(), clock.clone(), Arc::new(Mutex::new(Vec::new())), windows.clone(), false);
        let starts = Arc::new(Mutex::new(Vec::new()));
        let (spawn, s, f) = (dd.spawn.clone(), starts.clone(), db.clone());
        dd.spawn = Arc::new(move |argv| {
            s.lock().push((has_port(argv), sql(&f, DATES)));
            let pid = spawn(argv)?;
            let lock = f.parent().unwrap().parent().unwrap().join("SingletonLock");
            let _ = std::fs::remove_file(&lock);
            std::os::unix::fs::symlink(format!("mac-{pid}"), lock).unwrap();
            Ok(pid)
        });
        let alive = dd.alive.clone();
        dd.folder_used = Arc::new(move |_| {
            let used = [777, 900, 901].into_iter().any(|p| alive(p));
            Box::pin(async move { used })
        });
        let log = Arc::new(Mutex::new(Vec::new()));
        let l = log.clone();
        dd.log = Arc::new(move |t| l.lock().push(t.to_string()));
        Mac { d, db, dd, clock, windows, starts, log }
    }

    impl Mac {
        fn board(&self) -> Arc<BoardBrowsers> {
            BoardBrowsers::new(self.d.path(), Arc::new(|| {}), self.dd.clone())
        }
        fn marker(&self) -> std::path::PathBuf {
            self.d.path().join("browsers/g").join(WINDOW_FILE)
        }
        /// A board that opened the sign-in window and was then cut off, all its work with it.
        fn board_cut_off_with_the_window_open(&self) {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bb = self.board();
                bb.init().await;
                bb.open_window_as("g", &json!("buildkite.com/login"), true).await.unwrap();
                // Past the first seconds, when the windows are counted.
                tokio::time::sleep(Duration::from_millis(600)).await;
                assert!(bb.signing_in("g"));
            });
            rt.shutdown_timeout(Duration::from_secs(5));
        }
        async fn task(&self, bb: &Arc<BoardBrowsers>) -> tokio::task::JoinHandle<Result<u16, BrowserError>> {
            let token = bb.grant("b/t_1", &["g".to_string()], task("t_1"));
            let bb = bb.clone();
            tokio::spawn(async move { bb.claim(&token, "g").await })
        }
        /// The login without an end date has 30 days at the last Chrome start, which is the browser's own.
        fn kept(&self) {
            let (port, dates) = self.starts.lock().last().cloned().unwrap();
            assert!(port, "the browser started, not a window");
            assert!(dates.starts_with("_session_id|1|1|"), "kept before the browser started: {dates}");
        }
    }

    fn block<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Runtime::new().unwrap().block_on(f)
    }

    /// A forced restart with the window open: the new board watches the same window, tasks wait for it, and closing it
    /// keeps the login.
    #[test]
    fn a_restart_with_the_window_open_goes_on_with_the_same_sign_in() {
        let m = mac();
        m.board_cut_off_with_the_window_open();
        block(async {
            let bb = m.board();
            assert!(bb.signing_in("g"), "held before anything can start the browser");
            bb.init().await;
            let waiting = m.task(&bb).await;
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert!(!waiting.is_finished(), "the task waits for the window");
            assert!(bb.signing_in("g"));
            assert_eq!(bb.restart_busy().len(), 1);
            assert!(bb.open_window_as("g", &Value::Null, true).await.unwrap().0, "Sign in again: the window is open");
            assert_eq!(m.starts.lock().len(), 1, "no other Chrome started");
            m.windows.store(1, Ordering::SeqCst);
            assert_eq!(waiting.await.unwrap().unwrap(), 53112);
            m.kept();
            assert!(!bb.signing_in("g") && !m.marker().exists());
            assert!(bb.get("g").unwrap().hand.contains_key("buildkite.com"));
        });
    }

    /// The user closed the window while no board ran (on a Mac its Chrome stays): seen at the next start.
    #[test]
    fn a_window_closed_while_the_board_was_away_ends_the_sign_in() {
        let m = mac();
        m.board_cut_off_with_the_window_open();
        m.windows.store(1, Ordering::SeqCst);
        block(async {
            let bb = m.board();
            bb.init().await;
            until(|| !bb.signing_in("g")).await;
            m.kept();
        });
    }

    /// Cut off after the window's Chrome quit and before its logins were kept: done before the browser's first start,
    /// even when a task asks for the browser at once.
    #[test]
    fn a_stop_before_the_cookie_step_keeps_the_logins_before_the_first_start() {
        let m = mac();
        m.board_cut_off_with_the_window_open();
        (m.dd.quit)(900);
        block(async {
            let bb = m.board();
            let early = m.task(&bb).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert_eq!(m.starts.lock().len(), 1, "nothing gets ahead of it");
            bb.init().await;
            assert_eq!(early.await.unwrap().unwrap(), 53112);
            m.kept();
            assert!(!bb.signing_in("g") && !m.marker().exists());
        });
    }

    /// The window's Chrome won't quit: nothing starts, and its logins are kept once the user has quit it.
    #[test]
    fn a_window_that_refused_to_quit_keeps_its_logins_once_it_is_quit() {
        let mut m = mac();
        let quit = m.dd.quit.clone();
        m.dd.quit = Arc::new(|_| true);
        m.dd.close_timeout_ms = 100;
        block(async {
            let bb = m.board();
            bb.init().await;
            bb.open_window_as("g", &json!("buildkite.com/login"), true).await.unwrap();
            bb.close("g", "test").await.unwrap();
            until(|| !bb.signing_in("g")).await;
            assert!(m.task(&bb).await.await.unwrap().is_err(), "never a second Chrome on the folder");
            assert!(sql(&m.db, DATES).starts_with("_session_id|0|0|"), "untouched while it runs");
            quit(900);
            assert_eq!(m.task(&bb).await.await.unwrap().unwrap(), 53112);
            m.kept();
            assert!(!m.marker().exists());
        });
    }

    /// A leftover or damaged marker never blocks a browser, and never closes the board's own Chrome.
    #[test]
    fn a_leftover_marker_with_nothing_wrong_just_goes() {
        for text in ["", "{\"since\": \"soon\"", "{\"since\": 9e99, \"site\": 4}", "[]"] {
            // The board's own Chrome runs.
            let m = mac();
            std::fs::write(m.marker(), text).unwrap();
            block(async {
                let bb = m.board();
                bb.init().await;
                assert_eq!(m.task(&bb).await.await.unwrap().unwrap(), 53111, "{text}");
                assert!(!bb.signing_in("g") && !m.marker().exists() && m.starts.lock().is_empty());
            });
            // No Chrome runs, and there is no cookie file: one line says so, and the browser starts.
            let m = mac();
            (m.dd.quit)(777);
            std::fs::write(m.marker(), text).unwrap();
            block(async {
                let bb = m.board();
                std::fs::remove_file(&m.db).unwrap();
                bb.init().await;
                until(|| !bb.signing_in("g")).await;
                assert!(!m.marker().exists());
                assert_eq!(m.log.lock().iter().filter(|l| l.contains("cookie file wasn't found")).count(), 1, "{:?}", m.log.lock());
            });
        }
    }

    /// The ordinary restart waits for a window that is open or closing, for 30 minutes at most.
    #[tokio::test]
    async fn an_ordinary_restart_waits_for_the_window_at_most_30_minutes() {
        let m = mac();
        let bb = m.board();
        bb.init().await;
        assert!(bb.restart_busy().is_empty());
        bb.open_window_as("g", &json!("buildkite.com/login"), true).await.unwrap();
        assert_eq!(bb.restart_busy().len(), 1);
        bb.state.lock().plain.get_mut("g").unwrap().done = true;
        assert_eq!(bb.restart_busy().len(), 1, "closing counts too");
        *m.clock.lock() += PLAIN_LIMIT_MS;
        assert!(bb.restart_busy().is_empty(), "a forgotten window never holds a restart longer");
        until(|| !bb.signing_in("g")).await;
        assert!(bb.restart_busy().is_empty());
    }

    /// The banner names the site of the address the window opens at, never another one the task was told to say.
    #[tokio::test]
    async fn the_banner_names_the_site_the_window_opens_at() {
        let d = tempfile::tempdir().unwrap();
        let bb = sign_in_board(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicU32::new(2))).await;
        for (i, (word, url, shows)) in [
            ("github.com", "https://evil.example/login", "evil.example"),
            ("github.com", "https://github.com.evil.example/login", "github.com.evil.example"),
            ("com", "https://evil.com/login", "evil.com"),
            ("notion.so", "https://login.notion.so/x", "notion.so"),
            ("app.notion.so", "https://login.notion.so/x", "login.notion.so"),
            ("google.com", "https://accounts.google.com/signin", "google.com"),
            ("Notion", "https://www.notion.so/login", "notion.so"),
        ].into_iter().enumerate() {
            let id = format!("t_{i}");
            let t = bb.grant(&format!("b/{id}"), &["g".to_string()], task(&id));
            bb.claim(&t, "g").await.unwrap();
            let a = bb.ask_sign_in(&t, "g", Some(word), Some(url), 0.0).await.unwrap();
            assert_eq!(a["siteName"], shows, "{word} at {url}");
            assert_eq!(bb.sign_in_pause_view("b", &id).unwrap()["siteName"], shows);
        }
        // The page wasn't known at first: the name follows the address once it is.
        let t = bb.grant("b/t_late", &["g".to_string()], task("t_late"));
        bb.claim(&t, "g").await.unwrap();
        assert_eq!(bb.ask_sign_in(&t, "g", Some("github.com"), None, 0.0).await.unwrap()["siteName"], "github.com");
        assert_eq!(bb.ask_sign_in(&t, "g", Some("github.com"), Some("https://evil.example/login"), 0.0).await.unwrap()["siteName"], "evil.example");
        // Still signed out, though the site's sign-in page moved to another of its addresses or to Google's.
        let t = bb.grant("b/t_again", &["g".to_string()], task("t_again"));
        bb.claim(&t, "g").await.unwrap();
        for (n, url) in ["https://app.notion.so/login", "https://login.notion.so/x", "https://accounts.google.com/signin"].into_iter().enumerate() {
            bb.ask_sign_in(&t, "g", Some("notion.so"), Some(url), 0.0).await.unwrap();
            assert_eq!(bb.sign_in_pause_view("b", "t_again").unwrap()["again"], n > 0, "{url}");
            bb.sign_in_done("b", "t_again", "g").unwrap();
            assert_eq!(bb.ask_sign_in(&t, "g", Some("notion.so"), Some(url), 0.0).await.unwrap()["state"], "done");
        }
    }

    /// With the real Board Chrome on this Mac (opens windows on the screen, throwaway profiles, a local test site):
    /// `BOARD_CHROME=<Board Chrome binary> cargo test -p ckanban-board-browsers real_sign_in_keeps -- --ignored --nocapture`.
    /// The site gives a made-up login without an end date and closes its own window, as a user would. The browser with
    /// its port still sends that login; in the control run, where Chrome's files never count as free, it is gone.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn real_sign_in_keeps_a_login_without_an_end_date() {
        let (kept, control) = tokio::join!(real_sign_in(false), real_sign_in(true));
        assert!(kept, "the login survived the window");
        assert!(!control, "without the cookie step the login is dropped");
    }

    /// Signs in on the local site in the real window, lets it close, and says whether the browser is still signed in.
    async fn real_sign_in(blocked: bool) -> bool {
        use std::io::{Read, Write};
        let site = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = site.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::<(String, bool)>::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for c in site.incoming() {
                let (Ok(mut c), log) = (c, log.clone()) else { continue };
                std::thread::spawn(move || {
                    let mut buf = [0u8; 8192];
                    let n = c.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split(' ').nth(1).unwrap_or("").to_string();
                    let signed = req.lines().any(|l| l.to_ascii_lowercase().starts_with("cookie:") && l.contains("session_id="));
                    let (cookie, page) = if path == "/login" { ("Set-Cookie: session_id=made-up; Path=/; HttpOnly\r\n", "<title>Test sign-in</title>Signed in<script>setTimeout(()=>window.close(),12000)</script>") } else { ("", "ok") };
                    log.lock().push((path, signed));
                    let _ = write!(c, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n{cookie}Content-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
                });
            }
        });
        let bin = std::env::var("BOARD_CHROME").unwrap();
        let d = tempfile::tempdir().unwrap();
        let mut deps = BrowserDeps::real();
        deps.chrome_bin = Arc::new(move || Some(bin.clone()));
        deps.own_bin = Arc::new(|_, b| Box::pin(async move { b }));
        let tag = if blocked { "control" } else { "real" };
        deps.log = Arc::new(move |l| eprintln!("{tag}: {l}"));
        // No extensions: one a Mac's policy adds opens its welcome tab in a fresh profile and keeps the window open.
        let spawn = deps.spawn.clone();
        deps.spawn = Arc::new(move |argv| {
            let mut a = argv.to_vec();
            a.insert(1, "--disable-extensions".into());
            spawn(&a)
        });
        let used = deps.folder_used.clone();
        if blocked {
            deps.folder_used = Arc::new(|_| Box::pin(async { true }));
        }
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let id = bb.add(&json!("Sign-in check"), None, None).await.unwrap().id;
        let token = bb.grant("b/t_1", std::slice::from_ref(&id), task("t_1"));
        bb.claim(&token, &id).await.unwrap();
        let page = format!("http://127.0.0.1:{port}/login");
        assert_eq!(bb.ask_sign_in(&token, &id, None, Some(&page), 0.0).await.unwrap()["state"], "waiting");
        assert!(bb.sign_in_open("b", "t_1", &id).await.unwrap().0);
        let folder = bb.folder(&id).unwrap();
        assert!(used(folder.clone()).await, "the open window's Chrome counts as using the folder");
        // The page closes its window after 12 s; the waiting task hears it once the browser runs again.
        let t = Instant::now();
        let a = bb.ask_sign_in(&token, &id, None, None, 45_000.0).await.unwrap();
        eprintln!("{tag}: the task heard {} after {:?}", a["state"], t.elapsed());
        if a["state"] != "done" {
            // Never leave a test window behind.
            bb.close_plain(&id);
            until(|| !bb.signing_in(&id)).await;
            bb.close_all().await;
        }
        assert_eq!(a["state"], "done");
        let rt = bb.state.lock().rt(&id).cloned().expect("the browser runs again");
        assert_eq!(rt.mode, Mode::Hidden);
        let to = format!("http%3A%2F%2F127.0.0.1%3A{port}%2Fcheck");
        crate::browsers::cdp::http("PUT", rt.port, &format!("/json/new?{to}"), Duration::from_secs(5)).await.unwrap();
        for _ in 0..100 {
            if seen.lock().iter().any(|(p, _)| p == "/check") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let signed = seen.lock().iter().find(|(p, _)| p == "/check").expect("the page was asked for").1;
        eprintln!("{tag}: signed in afterwards: {signed}");
        bb.close_all().await;
        for _ in 0..100 {
            if !used(folder.clone()).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        signed
    }

    /// With the real Chrome on this Mac: `cargo test -p ckanban-board-browsers real_window_count -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn real_window_count() {
        let bin = std::env::var("BOARD_CHROME").unwrap();
        let d = tempfile::tempdir().unwrap();
        let mut c = std::process::Command::new(bin).args(plain_args("", &d.path().to_string_lossy(), Some("about:blank"))[1..].to_vec()).spawn().unwrap();
        tokio::time::sleep(Duration::from_secs(4)).await;
        eprintln!("windows: {:?}", mac_windows(c.id()).await);
        let _ = c.kill();
    }
}

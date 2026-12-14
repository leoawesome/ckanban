//! A board browser's window for the user: its profile opened as a plain Chrome window (`open_window`).
//!
//! Google refuses a sign-in in a Chrome started with a debugging port ("Couldn't sign you in. This browser or app may
//! not be secure."): the port makes Chrome report `navigator.webdriver` true. Checked 13 Dec 2026 with Chrome 159 on
//! a throwaway profile: the same Board Chrome and flags with `--remote-debugging-port=0` got that page; without the
//! port Google answered "Couldn't find this account" for a made-up address (it accepted the browser). Turning the
//! automation mark off with a flag also passed, but Chrome then shows an "unsupported command-line flag" bar on every
//! window, so the board doesn't.
//!
//! So Open window, when no task holds the browser, quits the browser's Chrome and opens the same profile folder as a
//! plain window (same binary, same `--use-mock-keychain` so its saved logins stay readable, no debugging port, no
//! automation flag), where the user can sign in to anything, Google included. The board waits until the user closes
//! that window, quits it, presses Close window in the board, or `PLAIN_LIMIT_MS` passes. Then it quits the plain
//! Chrome (SIGTERM: Chrome's own clean quit, which saves its cookies; it has no port to ask), starts the browser again
//! hidden as usual and looks whether Google's sign-in cookie is there (`google.com` then shows as signed in by hand).
//! Never two Chromes on one profile folder: the plain one only starts once the board's is gone, and the board's only
//! after the plain one is gone. While it is open, tasks that want this browser wait for it.
//!
//! A child module of `board_browsers` (it reads the browsers' private state).

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;

use super::{BoardBrowsers, BrowserError, Mode, NO_SLOWDOWN, NO_SUCH, PORT_FILE, err, now_iso};
use crate::browsers::sign_in;
use ckanban_core::host::MACHINE;

/// The longest a plain window stays open (the board's clock): then it is quit and the browser started again.
pub const PLAIN_LIMIT_MS: f64 = 30.0 * 60_000.0;
/// How long a task's call waits for an open sign-in window before it is told to try again (under the browser tools'
/// 90-second wait for the board).
pub const PLAIN_TASK_WAIT: Duration = Duration::from_secs(80);
/// The words a task's browser tools get while the window is open (they pass them on as they are).
pub const SIGNING_IN: &str = "The user is signing in to a site in this browser's window right now, so tasks wait for it.";
/// Open window while a task holds the browser: it opens once the task is done (`open_window` waits for it).
pub(super) const BUSY: &str = "A task is using this browser now.";

/// A sign-in window that is open (or being opened).
#[derive(Debug, Clone, PartialEq)]
pub struct PlainWindow {
    /// The plain Chrome's pid; None while the board's own Chrome is still closing.
    pub pid: Option<u32>,
    /// When it opened (the board's clock, ms).
    pub since: f64,
    /// The user pressed Done.
    pub done: bool,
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

/// What Open window says once the plain window is open.
pub(super) fn plain_open_message() -> String {
    format!("The window is open on this {MACHINE}. Sign in to the sites this browser needs, then close the window: tasks that want this browser wait until you do.")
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

    /// Open window with no task holding the browser (`open_window`): quits the browser's Chrome and opens its profile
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
                return Ok(open);
            }
            if !take && s.in_use_unpaused(id) > 0 {
                return Err(err(409, BUSY));
            }
            // Held from now: a task's claim waits instead of starting the board's Chrome again.
            s.plain.insert(id.to_string(), PlainWindow { pid: None, since: (self.d.now)(), done: false });
        }
        (self.on_change)();
        // On its own task, so the held entry is set or cleared even if the request that asked is dropped midway.
        let me = self.clone();
        let id = id.to_string();
        let job = tokio::spawn(async move { me.open_plain_now(&id, bin, url, take).await });
        match job.await {
            Ok(r) => r.map(|()| open),
            Err(_) => Err(err(500, "The window couldn't be opened. Try again.")),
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
                // The plain window writes no port file: an old one would point at a Chrome that is gone.
                let _ = tokio::fs::remove_file(dir.join(PORT_FILE)).await;
                let bin = (self.d.own_bin)(self.root.clone(), bin).await;
                let argv = plain_args(&bin, &dir.to_string_lossy(), url.as_deref());
                let pid = (self.d.spawn)(&argv).map_err(|e| err(502, format!("Chrome couldn't start: {e}")))?;
                if let Some(p) = self.state.lock().plain.get_mut(id) {
                    p.pid = Some(pid);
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
                Err(e)
            }
        }
    }

    /// Close window in the board: the plain window is quit and the browser started again. False when none is open.
    pub fn close_plain(&self, id: &str) -> bool {
        let mut s = self.state.lock();
        let Some(p) = s.plain.get_mut(id) else { return false };
        p.done = true;
        drop(s);
        self.plain_wake.notify_waiters();
        true
    }

    /// Watches the plain window until it ends, then quits it, starts the browser again and records Google's sign-in.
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
        let why = loop {
            let woken = self.plain_wake.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            let Some(p) = self.state.lock().plain.get(id).cloned() else { return };
            if p.done {
                break "Close window pressed in the board";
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
                if shown.is_none_or(|t| t.elapsed() < settle) {
                    if n > 0 {
                        baseline = if baseline == 0 { n } else { baseline.min(n) };
                    }
                } else if window_closed(baseline, n) {
                    low += 1;
                    if low >= 3 {
                        break "its window was closed";
                    }
                } else {
                    low = 0;
                }
            }
            let _ = tokio::time::timeout(poll, woken).await;
        };
        self.end_plain(id, pid, why).await;
    }

    async fn end_plain(self: &Arc<Self>, id: &str, pid: u32, why: &str) {
        let Ok(dir) = self.folder(id) else {
            self.state.lock().plain.remove(id);
            self.plain_wake.notify_waiters();
            return;
        };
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
            return;
        }
        self.note(id, &format!("the user's window ended ({why})"));
        let start = self.get(id).and_then(|b| b.start_url);
        let started = self.serial(id, async { self.launch(id, Mode::Hidden, start, "after the user's window").await }).await;
        self.state.lock().plain.remove(id);
        self.plain_wake.notify_waiters();
        (self.on_change)();
        let Ok(rt) = started else { return };
        let target = (self.d.pages)(rt.port).await.and_then(|p| p.into_iter().next()).map(|p| p.id);
        let signed = match target {
            Some(t) => (self.d.google_in)(rt.port, t).await,
            None => None,
        };
        self.google_signed_in(id, signed);
    }

    /// Records what the look at Google's cookie found: signed in shows `google.com` as signed in by hand.
    fn google_signed_in(&self, id: &str, signed: Option<bool>) {
        match signed {
            Some(true) => {
                {
                    let mut s = self.state.lock();
                    let Some(b) = s.get_mut(id) else { return };
                    b.hand.shift_remove("google.com");
                    b.hand.insert("google.com".into(), json!(now_iso()));
                    if let Some(sites) = b.sites.as_mut() {
                        for (k, v) in sites.iter_mut() {
                            if v.as_str() == Some("out") && is_google(k) {
                                *v = json!("in");
                            }
                        }
                    }
                    if b.check.as_ref().is_some_and(|c| c.state == "out" && c.site.as_deref().is_some_and(is_google)) {
                        b.check = Some(super::SignInCheck { state: "in".into(), site: Some("google.com".into()), at: now_iso() });
                        b.signed_in = true;
                    }
                }
                self.note(id, "sign-in: signed in to Google in the user's window");
                self.save();
                (self.on_change)();
            }
            Some(false) => self.note(id, "sign-in: Google isn't signed in after the user's window"),
            None => self.note(id, "sign-in: couldn't look whether Google is signed in"),
        }
    }
}

/// How many windows of a size a person uses (at least 200 x 150 points) the process `pid` has, minimised ones
/// included, from macOS's window list (no permission needed for owners and sizes). None when it can't tell (not a Mac,
/// or the look failed): then only quitting Chrome or Done ends the sign-in window.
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
    use serde_json::Value;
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
            shot: Arc::new(|_, _| Box::pin(async { Err("no".to_string()) })),
            log: Arc::new(|_| {}),
            chrome_major: Arc::new(|| Box::pin(async { None })),
            windows: Arc::new(move |_| {
                let n = windows.load(Ordering::SeqCst) as usize;
                Box::pin(async move { Some(n) })
            }),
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
        let (opened, msg) = bb.open_window("g", &json!("accounts.google.com")).await.unwrap();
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

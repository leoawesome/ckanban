//! Sign in inside the app: the user signs in to a site in a hidden tab of the browser's own running Chrome, shown in the
//! board's window (`web_tab`), in place of a plain Chrome window on this Mac (`plain_window.rs`, which stays: the
//! browser's `in_app` setting picks one, and Google always needs that window).
//!
//! It counts as a sign-in window like the plain one, with the same entry (`PlainWindow`, `app` set): tasks that want the
//! browser wait, an ordinary restart waits, 30 minutes at most, and every task waiting for a sign-in goes on when it
//! ends. Chrome isn't restarted for it.
//! - A task that works in the browser is never cut off: the sign-in begins once it is done (`begin_in_app`).
//! - Another window took over, or the board restarted: the sign-in is an orphan (`app` is empty) and waits `LOST` for the
//!   app to come back; then it ends as if the user had closed it.
//! - Logins without an end date are dropped by Chrome's next start. Whenever something was typed into a sign-in in the
//!   app, `KEEP_FILE` in the browser's folder says so, and `settle_marked` keeps them before that start, as it does after
//!   a plain window. It holds a time and names of sites, never login data.
//!
//! A child module of `board_browsers` (it reads the browsers' private state).

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::time::Instant;

use super::{BoardBrowsers, BrowserError, Holder, Mode, NO_SUCH, PLAIN_LIMIT_MS, PauseState, PlainWindow, State, err};
use crate::browsers::sign_in;

/// Left in the browser's folder until the next start of its Chrome kept the logins.
pub const KEEP_FILE: &str = "ckanban-keep-logins.json";
/// How long a sign-in waits for an app that went away.
const LOST: Duration = Duration::from_secs(120);
const SITES_MAX: usize = 20;
const ALREADY: &str = "The sign-in window of this browser is open. Close it first.";
pub(super) const IN_APP_OPEN: &str = "A sign-in is open inside the app for this browser. Close it first.";

/// One file at a time: several pages of one browser may note a sign-in at once.
static FILE: Mutex<()> = Mutex::new(());

/// `KEEP_FILE`. Anything missing or damaged in it is left out.
#[derive(Debug, Default, Clone, PartialEq)]
pub(super) struct Keep {
    /// The first sign-in since Chrome started.
    pub since: Option<f64>,
    /// Sites being signed in to, not looked at yet.
    pub sites: Vec<String>,
    /// A sign-in was open: a board that starts now holds the browser for it.
    pub open: bool,
}

impl Keep {
    /// None without a file; a damaged one is an empty one.
    pub fn read(dir: &Path) -> Option<Keep> {
        let file = dir.join(KEEP_FILE);
        std::fs::symlink_metadata(&file).ok()?;
        let v = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
        let sites = v["sites"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|s| s.len() <= 253).take(SITES_MAX).map(str::to_string).collect();
        Some(Keep { since: v["since"].as_f64(), sites, open: v["open"] == json!(true) })
    }

    fn write(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = dir.join(format!(".{KEEP_FILE}.tmp"));
        std::fs::write(&tmp, json!({ "since": self.since, "sites": self.sites, "open": self.open }).to_string())?;
        std::fs::rename(&tmp, dir.join(KEEP_FILE))
    }
}

/// At the board's start: a browser whose sign-in in the app was cut off is held for it.
pub(super) fn hold_open(s: &mut State, id: &str, dir: &Path, now: f64) {
    if let Some(k) = Keep::read(dir).filter(|k| k.open) {
        s.plain.insert(id.to_string(), PlainWindow { pid: None, since: now, site: k.sites.first().cloned(), done: false, app: Some(String::new()) });
    }
}

/// Why a sign-in inside the app must end.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(in crate::browsers) enum Over {
    /// "I'm signed in", or closed in the board.
    Done,
    Late,
    /// It isn't this window's any more.
    Gone,
}

impl BoardBrowsers {
    fn change_keep(&self, id: &str, change: impl FnOnce(&mut Keep)) {
        let Ok(dir) = self.folder(id) else { return };
        let _one = FILE.lock();
        let mut k = Keep::read(&dir).unwrap_or_default();
        let was = k.clone();
        change(&mut k);
        if k != was && let Err(e) = k.write(&dir) {
            self.note(id, &format!("a sign-in without an end date may not be kept: {e}"));
        }
    }

    /// The user signs in to `sites` in the app: the next start of this browser's Chrome keeps their logins. Blocking (a
    /// small file).
    pub(in crate::browsers) fn keep_for(&self, id: &str, sites: &[String], open: bool) {
        let now = (self.d.now)();
        self.change_keep(id, |k| {
            k.since = Some(k.since.map_or(now, |s| s.min(now)));
            k.open |= open;
            for s in sites {
                if !k.sites.contains(s) && k.sites.len() < SITES_MAX {
                    k.sites.push(s.clone());
                }
            }
        });
    }

    /// The logins were settled before a start of Chrome: the file goes. Not while a sign-in in the app is open (the start
    /// may be for it): a restart of the board and the next start still need it.
    pub(super) fn keep_settled(&self, id: &str, dir: &Path) {
        let _one = FILE.lock();
        // Under the lock: a sign-in that begins now is in `plain` before it writes the file.
        let open = self.state.lock().plain.get(id).is_some_and(|p| p.app.is_some());
        if !open {
            let _ = std::fs::remove_file(dir.join(KEEP_FILE));
        }
    }

    /// `keep_for`'s sites were looked at. The file stays: only a start of Chrome drops the logins.
    pub(in crate::browsers) fn kept_for(&self, id: &str, sites: &[String], open: bool) {
        self.change_keep(id, |k| {
            k.sites.retain(|s| !sites.contains(s));
            k.open &= !open;
        });
    }

    /// The browser is the user's for a sign-in inside the app, for the window `session`: tasks wait from now. False while
    /// a task works in it (one that waits for a sign-in doesn't, nor do the user's own pages): ask again.
    pub(in crate::browsers) fn begin_in_app(self: &Arc<Self>, id: &str, session: &str, site: Option<String>) -> Result<bool, BrowserError> {
        {
            let mut s = self.state.lock();
            if s.get(id).is_none() {
                return Err(err(404, NO_SUCH));
            }
            match s.plain.get(id) {
                Some(p) if p.app.is_none() => return Err(err(409, ALREADY)),
                // Closing: it is over in a moment.
                Some(p) if p.done => return Ok(false),
                Some(_) => {}
                None if Self::first_at_work(&s, id).is_some() => return Ok(false),
                None => {}
            }
            if s.pending.get(id).is_some_and(|w| w.plain) {
                s.pending.remove(id);
            }
            s.plain.insert(id.to_string(), PlainWindow { pid: None, since: (self.d.now)(), site: site.clone(), done: false, app: Some(session.to_string()) });
        }
        self.keep_for(id, &site.into_iter().collect::<Vec<_>>(), true);
        self.note(id, "sign-in: open inside the app");
        (self.on_change)();
        self.pauses_touched(id);
        Ok(true)
    }

    /// A task at work in the browser.
    pub(in crate::browsers) fn at_work(&self, id: &str) -> Option<Holder> {
        Self::first_at_work(&self.state.lock(), id)
    }

    fn first_at_work(s: &State, id: &str) -> Option<Holder> {
        let mut keys: Vec<&String> = s.leases.get(id)?.keys().filter(|k| !s.paused_on(k, id)).collect();
        keys.sort();
        keys.into_iter().filter_map(|k| s.grants.get(k)).map(|g| g.holder.clone()).find(|h| h.kind != "web")
    }

    /// The browser's own Chrome for a sign-in inside the app, started if it doesn't run: where it listens. Tasks can't
    /// start it meanwhile, they wait for the sign-in.
    pub(in crate::browsers) async fn start_in_app(self: &Arc<Self>, id: &str) -> Result<(u16, String), BrowserError> {
        self.serial(id, async {
            let has = self.state.lock().rt(id).is_some();
            if !(has && self.adopt(id).await) {
                self.launch(id, Mode::Hidden, None, "for a sign-in inside the app").await?;
            }
            Ok(())
        })
        .await?;
        self.address(id).ok_or_else(|| err(502, "The browser didn't start."))
    }

    /// Why the sign-in of this window must end; None while it goes on.
    pub(in crate::browsers) fn in_app_over(&self, id: &str, session: &str) -> Option<Over> {
        let now = (self.d.now)();
        match self.state.lock().plain.get(id).filter(|p| p.app.as_deref() == Some(session)) {
            None => Some(Over::Gone),
            Some(p) if p.done => Some(Over::Done),
            Some(p) if now - p.since >= PLAIN_LIMIT_MS => Some(Over::Late),
            Some(_) => None,
        }
    }

    /// The sites tasks wait for a sign-in to in this browser.
    pub(in crate::browsers) fn paused_sites(&self, id: &str) -> Vec<String> {
        self.state.lock().pauses.values().filter(|p| p.browser == id && p.state == PauseState::Waiting).filter_map(|p| p.site.clone()).collect()
    }

    /// The window went away for another one that takes over: the sign-in waits for it.
    pub(in crate::browsers) fn leave_in_app(self: &Arc<Self>, id: &str, session: &str) {
        let left = {
            let mut s = self.state.lock();
            s.plain.get_mut(id).filter(|p| p.app.as_deref() == Some(session)).map(|p| p.app = Some(String::new())).is_some()
        };
        if left {
            self.wait_for_app(id);
        }
    }

    /// An orphan ends by itself unless the app comes back.
    fn wait_for_app(self: &Arc<Self>, id: &str) {
        let (me, id, until) = (self.clone(), id.to_string(), Instant::now() + super::super::web_tab::lost_limit(LOST));
        tokio::spawn(async move {
            loop {
                let woken = me.plain_wake.notified();
                tokio::pin!(woken);
                woken.as_mut().enable();
                let Some(done) = me.state.lock().plain.get(&id).filter(|p| p.app.as_deref() == Some("")).map(|p| p.done) else { return };
                if done || Instant::now() >= until {
                    me.note(&id, if done { "sign-in: ended by the user in the board" } else { "sign-in: the app didn't come back, so it ended" });
                    return me.end_in_app(&id, "").await;
                }
                let _ = tokio::time::timeout_at(until, woken).await;
            }
        });
    }

    /// At the board's start, for a browser `hold_open` holds: its Chrome still runs, the page in the app is gone.
    pub(super) async fn recover_in_app(self: &Arc<Self>, id: &str) {
        let live = self.serial(id, self.adopt(id)).await;
        if live {
            self.state.lock().idle_since.insert(id.to_string(), (self.d.now)());
            self.note(id, "picked up again after the board started, with a sign-in open inside the app");
        }
        (self.on_change)();
        self.wait_for_app(id);
    }

    /// The sign-in is over: tasks may use the browser again, and every task waiting for a sign-in goes on. Nothing when
    /// it isn't this window's any more.
    pub(in crate::browsers) async fn end_in_app(self: &Arc<Self>, id: &str, session: &str) {
        let (me, id2) = (self.clone(), id.to_string());
        if self.in_app_over(id, session) == Some(Over::Gone) {
            return;
        }
        let _ = tokio::task::spawn_blocking(move || me.kept_for(&id2, &[], true)).await;
        let done = {
            let mut s = self.state.lock();
            if s.plain.get(id).is_none_or(|p| p.app.as_deref() != Some(session)) {
                return;
            }
            s.plain.remove(id);
            let now = (self.d.now)();
            s.idle_since.insert(id.to_string(), now);
            Self::finish_pauses(&mut s, id, now)
        };
        self.note(id, "sign-in: closed inside the app");
        self.plain_wake.notify_waiters();
        (self.on_change)();
        for p in &done {
            self.pause_changed(p);
        }
        self.keep_alive(id).await;
    }

    /// Chrome window, pressed in a sign-in in the app: that one is over, and the waiting tasks go on waiting, for the
    /// window (`app_to_window`, right after).
    pub(in crate::browsers) async fn app_off(self: &Arc<Self>, id: &str, session: &str) {
        {
            let mut s = self.state.lock();
            if s.plain.get(id).is_some_and(|p| p.app.as_deref() == Some(session)) {
                s.plain.remove(id);
            }
        }
        let (me, id) = (self.clone(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || me.kept_for(&id, &[], true)).await;
    }

    /// The page the user has in the app opens in the window without AI (`plain_window.rs`). `sign`: it was a sign-in.
    pub(in crate::browsers) async fn app_to_window(self: &Arc<Self>, id: &str, sign: bool, url: &str) -> Result<(bool, String), BrowserError> {
        // Queued behind a task, it goes with the run it is for, as a window asked for on that run's ticket does.
        let waits = |p: &&super::Pause| sign && p.browser == id && p.state == PauseState::Waiting;
        let by = self.state.lock().pauses.values().find(waits).map(|p| p.key.clone());
        let r = self.open_window_for(id, &json!(url), true, by).await;
        self.plain_wake.notify_waiters();
        self.pauses_touched(id);
        r
    }

    /// The user's own page: the sign-in switch of an open window leaves it alone (`task_tab`).
    pub(in crate::browsers) fn own_tab(&self, id: &str, target: &str) {
        self.state.lock().task_tabs.entry(id.to_string()).or_default().insert(target.to_string());
    }

    /// `site` was signed in to inside the app, as its new login cookie says.
    pub(in crate::browsers) async fn signed_in_app(&self, id: &str, site: &str) {
        if !sign_in::in_family(&sign_in::login_family(site), "google.com") {
            self.signed_in_by_hand(id, site).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_holds_names_only_and_a_damaged_one_is_an_empty_one() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(Keep::read(d.path()), None);
        let k = Keep { since: Some(5.0), sites: vec!["notion.so".into()], open: true };
        k.write(d.path()).unwrap();
        assert_eq!(Keep::read(d.path()), Some(k));
        for bad in ["", "[]", r#"{"since":"x","sites":[4],"open":1}"#] {
            std::fs::write(d.path().join(KEEP_FILE), bad).unwrap();
            assert_eq!(Keep::read(d.path()), Some(Keep::default()), "{bad}");
        }
    }
}

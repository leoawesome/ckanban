//! Sign-in pause: a run's tab in a board browser reached a sign-in page it can't pass, so the run asks the user and
//! waits (`browser_ask_sign_in` in the run's browser tools, `POST /api/board-browsers/:id/sign-in-pause`). The ticket
//! shows a banner and a chat card ("Sign in to <site>", with Sign in) and its card a chip.
//!
//! - The run's tools wait in calls of at most `PAUSE_WAIT_MS` each and call again, so no AI's tool time limit cuts a
//!   call off; each call keeps the run's hold on the browser (a paused run never lets go for being idle).
//! - "Sign in" opens the window without AI (`plain_window.rs`) at the sign-in page, whatever the site, even while the
//!   paused run holds the browser. A run that is working in it is never cut off: the window is queued, the banner names
//!   that run's task, and Cancel (`cancel_window`) drops it.
//! - Closing that window, quitting it or "I'm signed in" ends the sign-in: once the browser runs again, every run
//!   paused on it goes on (`finish_pauses`), reloads its own page and checks it.
//! - A run that still sees the site's sign-in page asks again: the banner says it is still signed out (`Pause::again`),
//!   and the 30 minutes go on counting from its first ask.
//! - After `PAUSE_NOTIFY_MS` the user is told once (the board's notify path: phone, the Mac). After
//!   `PAUSE_LIMIT_MS` the pause ends and the run is told to stop as needing the user; a run still holding it
//!   `PAUSE_GRACE_MS` later is stopped by the board (`PauseHooks::expired`), so a pause always ends.
//! - Only the site's name and the browser are logged, never the page's address or contents.
//!
//! A child module of `board_browsers` (it reads the browsers' private state).

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

use super::{BoardBrowsers, BrowserError, Holder, err};
use crate::browsers::sign_in;

/// How long the user waits before a reminder goes out.
pub const PAUSE_NOTIFY_MS: f64 = 2.0 * 60_000.0;
/// How long a run waits for the user in all.
pub const PAUSE_LIMIT_MS: f64 = 30.0 * 60_000.0;
/// After the limit, how long the run has to end by itself before the board stops it.
pub const PAUSE_GRACE_MS: f64 = 3.0 * 60_000.0;
/// One wait call's longest wait (the run calls again): as long as `take_devices` waits in line.
pub const PAUSE_WAIT_MS: f64 = 4.0 * 60_000.0;
/// A run asking for the same site again within this long after it was told to go on never got in: the same sign-in goes
/// on (`Pause::again`). Later than that it worked signed in for a while, so it is a new one.
const AGAIN_MS: f64 = 10.0 * 60_000.0;
/// The longest sign-in page address kept (longer ones are left out; the window opens at the site instead).
const URL_MAX: usize = 4000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PauseState {
    /// Waiting for the user.
    Waiting,
    /// The user finished signing in: the run's next call hears it.
    Done,
    /// Nobody came within `PAUSE_LIMIT_MS`: the run's next call is told to stop.
    Expired,
}

impl PauseState {
    pub fn word(self) -> &'static str {
        match self {
            PauseState::Waiting => "waiting",
            PauseState::Done => "done",
            PauseState::Expired => "expired",
        }
    }
}

/// One run's sign-in pause.
#[derive(Debug, Clone)]
pub struct Pause {
    /// The run's lease key ("slug/id", or a huddle helper's key).
    pub key: String,
    /// The task it works for (a huddle helper's: its host ticket).
    pub holder: Holder,
    pub browser: String,
    pub browser_name: String,
    /// The site the user is asked to sign in to ("notion.so"), when known: never another one than `url`'s (`shown_site`).
    pub site: Option<String>,
    /// The site the run named, only to know the same sign-in when it asks again.
    pub named: Option<String>,
    /// The sign-in page, where "Sign in" opens. Kept in memory only, never logged.
    pub url: Option<String>,
    /// When it started (the board's clock, ms); kept when the run asks again for the same site.
    pub since: f64,
    /// When the run asked this time: the reminder counts from here.
    pub asked: f64,
    /// It asked before, went on, and still sees the sign-in page.
    pub again: bool,
    /// When the user finished (state `Done`).
    pub done_at: f64,
    pub state: PauseState,
    /// The 2-minute reminder went out.
    pub notified: bool,
    /// The run's tools read the done or expired answer. The pause stays until the run ends (or the grace time
    /// passes), so a call waiting alongside hears the same answer and a run told to stop can't start a fresh 30 minutes.
    pub answered: bool,
    /// The board stopped its run already (`PauseHooks::expired` goes once).
    pub stopped: bool,
}

impl Pause {
    /// How the site reads to the user: "Notion"-like names stay as the site has them ("notion.so"), WhatsApp by name.
    pub fn site_name(&self) -> String {
        sign_in::site_name(self.site.as_deref())
    }
}

/// Told with the pause: it started, ended or changed (the ticket's card and page update).
pub type PauseHook = Arc<dyn Fn(&Pause) + Send + Sync>;

/// What the board does with sign-in pauses (`set_pause_hooks`); each optional.
#[derive(Clone, Default)]
pub struct PauseHooks {
    /// It started, ended or changed: the ticket's card and page update.
    pub changed: Option<PauseHook>,
    /// It has waited `PAUSE_NOTIFY_MS`: tell the user.
    pub waiting: Option<PauseHook>,
    /// The run didn't end by itself `PAUSE_GRACE_MS` after the limit: stop it as needing the user.
    pub expired: Option<PauseHook>,
}

/// A sign-in page address from the run's tools: http(s) only and not too long; anything else is left out.
fn clean_url(v: Option<&str>) -> Option<String> {
    let v = v?.trim();
    if v.is_empty() || v.len() > URL_MAX {
        return None;
    }
    let mut u = super::js::parse_url(v)?;
    // The query and fragment can hold sign-in secrets (OAuth state, magic-link tokens): never kept.
    u.set_query(None);
    u.set_fragment(None);
    (u.scheme() == "http" || u.scheme() == "https").then(|| u.to_string())
}

/// A site name from the run's tools ("notion.so", or an address): its host without "www.", at most 100 characters.
fn clean_site(v: Option<&str>) -> Option<String> {
    let v = v?.trim();
    if v.is_empty() {
        return None;
    }
    let full = if super::js::has_scheme(v) { v.to_string() } else { format!("https://{v}") };
    sign_in::site_of(&full).filter(|s| s.len() <= 100)
}

/// The site the user is shown for a sign-in at `url`: the run's own word for it (`named`) only when the address is that
/// site or one of its subdomains ("notion.so" at login.notion.so), else the address's. A page can trick a run into
/// naming another site, and the window opens at the address.
fn shown_site(named: Option<&str>, url: Option<&str>) -> Option<String> {
    use super::super::login_health::site_key;
    let Some(at) = url.and_then(sign_in::site_of) else { return named.map(str::to_string) };
    // The same registrable name too, so "com" or "co.uk" never stands for a site.
    Some(named.filter(|n| sign_in::in_family(&at, n) && site_key(&at) == site_key(n)).map_or(at.clone(), str::to_string))
}

impl BoardBrowsers {
    /// The board's answers to pauses (the ticket's card, the reminder, the stop at the end).
    pub fn set_pause_hooks(&self, hooks: PauseHooks) {
        *self.pause_hooks.lock() = hooks;
    }

    /// The hooks set so far (to add one and keep the others).
    pub fn pause_hooks(&self) -> PauseHooks {
        self.pause_hooks.lock().clone()
    }

    /// A run's tab hit a sign-in page and the run paused to ask the user (browser id, site). Other code hooks in here:
    /// today it writes the browser's log line; the signed-out sites list marks the site signed out here.
    pub fn sign_in_pause_started(&self, id: &str, site: Option<&str>) {
        self.note(id, &format!("sign-in: a task paused to ask the user to sign in to {}", sign_in::site_name(site)));
        // The task confirms the site is signed out: marked for the browser's page (login_health.rs), off the async
        // threads when there are some.
        if let (Some(site), Ok(folder)) = (site, self.folder(id)) {
            let (site, at) = (site.to_string(), ckanban_core::time::iso(ckanban_core::time::now_ms()));
            let mark = move || super::super::login_health::mark_signed_out(&folder, &site, &at);
            match tokio::runtime::Handle::try_current() {
                Ok(h) => drop(h.spawn_blocking(mark)),
                Err(_) => mark(),
            }
        }
    }

    pub(super) fn pause_changed(&self, p: &Pause) {
        self.pause_wake.notify_waiters();
        let f = self.pause_hooks.lock().changed.clone();
        if let Some(f) = f {
            f(p);
        }
    }

    /// The run's tools ask the user to sign in, and wait (`browser_ask_sign_in`): starts the pause (or goes on with the
    /// run's pause already open) and waits until the user is done, the pause runs out, or `wait_ms` (at most
    /// `PAUSE_WAIT_MS`) passes. `{state: waiting|done|expired, site, siteName, browser, waitedMs, url}`. After a done
    /// answer the next ask starts a new pause (for the same site it goes on from the first ask); the 30-minute limit is the run's: once expired, every later ask is
    /// answered "expired", and an ask after the run was told stops it (`PauseHooks::expired`). Only the secret
    /// `grant` gave a run that picked the browser works.
    pub async fn ask_sign_in(self: &Arc<Self>, token: &str, id: &str, site: Option<&str>, url: Option<&str>, wait_ms: f64) -> Result<Value, BrowserError> {
        let url = clean_url(url);
        let named = clean_site(site);
        let site = shown_site(named.as_deref(), url.as_deref());
        let started = {
            let mut s = self.state.lock();
            let Some((key, g)) = s.grants.iter().find(|(_, g)| !token.is_empty() && g.token == token).map(|(k, g)| (k.clone(), g.clone())) else {
                return Err(err(403, "Only the browser tools of a task that picked this browser can ask for a sign-in."));
            };
            if g.holder.kind == "chat" {
                return Err(err(403, "Quick chats have no sign-in banner. Ask the user to sign in from Browsers, Sign in to a site."));
            }
            if !g.ids.contains(id) {
                return Err(err(403, "This task didn't pick this browser."));
            }
            let Some(name) = s.get(id).map(|b| b.name.clone()) else { return Err(err(404, super::NO_SUCH)) };
            let now = (self.d.now)();
            // Each call keeps the run's hold (a run waiting here makes no other browser call).
            if let Some(at) = s.leases.get_mut(id).and_then(|l| l.get_mut(&key)) {
                *at = now;
            }
            let old = s.pauses.get(&key).map(|p| (p.browser == id, p.state, p.answered));
            if let Some((_, PauseState::Expired, answered)) = old {
                // The run's 30 minutes are over, on any browser: told again, and stopped if it was told before.
                (key, None, answered)
            } else if old.is_some_and(|(b, st, _)| b && st == PauseState::Waiting) {
                let p = s.pauses.get_mut(&key).expect("checked");
                // A later ask may know the page better: its address and site change together.
                if p.url.is_none() && url.is_some() {
                    p.url = url.clone();
                    p.site = site.clone();
                } else if p.site.is_none() {
                    p.site = site.clone();
                }
                (key, None, false)
            } else if old.is_some_and(|(b, st, answered)| b && st == PauseState::Done && !answered) {
                // Done, not read yet: answered below without waiting.
                (key, None, false)
            } else {
                let key_of = |s: &Option<String>| s.as_deref().map(super::super::login_health::site_key);
                let before = s.pauses.get(&key).filter(|p| p.browser == id && p.state == PauseState::Done && now - p.done_at < AGAIN_MS && (key_of(&p.site) == key_of(&site) || (named.is_some() && key_of(&p.named) == key_of(&named)))).map(|p| p.since);
                let p = Pause {
                    key: key.clone(),
                    holder: g.holder.clone(),
                    browser: id.to_string(),
                    browser_name: name,
                    site: site.clone(),
                    named: named.clone(),
                    url: url.clone(),
                    since: before.unwrap_or(now),
                    asked: now,
                    again: before.is_some(),
                    done_at: 0.0,
                    state: PauseState::Waiting,
                    notified: false,
                    answered: false,
                    stopped: false,
                };
                s.pauses.insert(key.clone(), p.clone());
                (key, Some(p), false)
            }
        };
        let (key, started, told) = started;
        if told {
            let p = self.state.lock().pauses.get_mut(&key).filter(|p| !p.stopped).map(|p| {
                p.stopped = true;
                p.clone()
            });
            if let Some(p) = p {
                self.note(&p.browser, "sign-in: the task asked again after being told to stop; the board stops it");
                let f = self.pause_hooks.lock().expired.clone();
                if let Some(f) = f {
                    f(&p);
                }
            }
        }
        if let Some(p) = started {
            self.sign_in_pause_started(id, p.site.as_deref());
            self.pause_changed(&p);
            // The last working run stopped here: a window queued behind it opens now.
            let open = {
                let s = self.state.lock();
                s.in_use_unpaused(id) == 0 && s.pending.contains_key(id)
            };
            self.after_drop(open.then(|| id.to_string()).into_iter().collect(), true);
        }
        let wait = Duration::from_millis(wait_ms.clamp(0.0, PAUSE_WAIT_MS) as u64);
        let end = tokio::time::Instant::now() + wait;
        loop {
            let woken = self.pause_wake.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            let p = self.state.lock().pauses.get(&key).filter(|p| p.browser == id || p.state == PauseState::Expired).cloned();
            let Some(p) = p else {
                // Gone (the run ended meanwhile).
                return Ok(json!({ "state": "expired", "site": site, "siteName": sign_in::site_name(site.as_deref()), "browser": self.get(id).map(|b| b.name).unwrap_or_default(), "waitedMs": 0, "url": url }));
            };
            let now = (self.d.now)();
            let state = if p.state == PauseState::Waiting && now - p.since >= PAUSE_LIMIT_MS { PauseState::Expired } else { p.state };
            if state != PauseState::Waiting || tokio::time::Instant::now() >= end {
                if state != PauseState::Waiting {
                    // Kept (marked read) until the run ends: see `Pause::answered`.
                    let first = {
                        let mut s = self.state.lock();
                        s.pauses.get_mut(&key).filter(|q| !q.answered).map(|q| {
                            q.state = state;
                            q.answered = true;
                            q.clone()
                        })
                    };
                    if let Some(g) = first {
                        let note = if state == PauseState::Done { "sign-in: the user is done, the task carries on" } else { "sign-in: nobody signed in within 30 minutes, the task stops" };
                        self.note(&g.browser, note);
                        self.pause_changed(&g);
                    }
                }
                return Ok(json!({
                    "state": state.word(),
                    "site": p.site,
                    "siteName": p.site_name(),
                    "browser": p.browser_name,
                    "waitedMs": (now - p.since).max(0.0).round(),
                    "url": p.url,
                }));
            }
            let _ = tokio::time::timeout_at(end, woken).await;
        }
    }

    /// The ticket's open pause, if any (a huddle helper's shows on its host ticket).
    fn pause_for(&self, slug: &str, ticket: &str, id: Option<&str>) -> Option<Pause> {
        let s = self.state.lock();
        let mut v: Vec<&Pause> = s.pauses.values().filter(|p| p.state == PauseState::Waiting && p.holder.slug == slug && p.holder.id == ticket && id.is_none_or(|i| p.browser == i)).collect();
        v.sort_by(|a, b| a.since.total_cmp(&b.since));
        v.first().map(|p| (*p).clone())
    }

    /// Whether the ticket still waits on a sign-in (in this browser, or in any with None): the sign-in alert is sent
    /// and kept only while it does.
    pub fn sign_in_waits(&self, slug: &str, ticket: &str, id: Option<&str>) -> bool {
        self.pause_for(slug, ticket, id).is_some()
    }

    /// The ticket view's `signInPause`: `{browser, browserName, site, siteName, url, since, endsAt, again, window,
    /// windowSite, busyWith}`, None without one. `window`: null (none asked for), `queued` (it opens once the tasks in
    /// `busyWith`, by title, are done with the browser), `open` or `closing` (the browser starts again, then the run
    /// goes on). `windowSite`: the site that window opened at. `inApp`: Sign in opens inside the app for this browser;
    /// `windowInApp`: the open window is there, not a Chrome window.
    pub fn sign_in_pause_view(&self, slug: &str, ticket: &str) -> Option<Value> {
        let p = self.pause_for(slug, ticket, None)?;
        let (window, at, app, in_app) = {
            let s = self.state.lock();
            let app = s.plain.get(&p.browser).is_some_and(|w| w.app.is_some());
            let in_app = s.get(&p.browser).is_none_or(|b| b.in_app);
            let (window, at) = match s.plain.get(&p.browser) {
                Some(w) => (Some(if w.done { "closing" } else { "open" }), w.site.clone()),
                None => (s.pending.get(&p.browser).filter(|w| w.plain).map(|_| "queued"), None),
            };
            (window, at, app, in_app)
        };
        // Titles are read from the few holders' tickets, outside the lock.
        let busy = if window == Some("queued") { self.holder_titles(&p.browser, true) } else { Vec::new() };
        let iso = |ms: f64| ckanban_core::time::iso(ms.max(0.0));
        Some(json!({
            "browser": p.browser,
            "browserName": p.browser_name,
            "site": p.site,
            "siteName": p.site_name(),
            "url": p.url,
            "since": iso(p.since),
            "endsAt": iso(p.since + PAUSE_LIMIT_MS),
            "again": p.again,
            "window": window,
            "windowSite": at.map(|s| sign_in::site_name(Some(&s))),
            "busyWith": busy,
            "inApp": in_app,
            "windowInApp": app,
        }))
    }

    /// The runs waiting for a sign-in in this browser.
    fn waiting_pauses(&self, id: &str) -> Vec<Pause> {
        self.state.lock().pauses.values().filter(|p| p.browser == id && p.state == PauseState::Waiting).cloned().collect()
    }

    /// The browser's window was queued, opened, is closing or was dropped: its waiting tasks' banners show it.
    pub(super) fn pauses_touched(&self, id: &str) {
        for p in self.waiting_pauses(id) {
            self.pause_changed(&p);
        }
    }

    /// Who uses a browser changed: banners that name the task a queued sign-in waits for.
    pub(super) fn queue_touched(&self) {
        let ids: Vec<String> = self.state.lock().pending.iter().filter(|(_, w)| w.plain).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.pauses_touched(&id);
        }
    }

    /// Under the lock: the sign-in is over for every run paused on this browser; each hears it on its next call.
    pub(super) fn finish_pauses(s: &mut super::State, id: &str, now: f64) -> Vec<Pause> {
        s.pauses
            .values_mut()
            .filter(|p| p.browser == id && p.state == PauseState::Waiting)
            .map(|p| {
                p.state = PauseState::Done;
                p.done_at = now;
                p.clone()
            })
            .collect()
    }

    /// Under the lock: `p` ended (its run ended or its time ran out): a sign-in window still queued for it goes, unless
    /// another run waits for a sign-in in that browser too.
    pub(super) fn drop_pending_of(s: &mut super::State, p: &Pause) {
        let mine = s.pending.get(&p.browser).is_some_and(|w| w.by.as_deref() == Some(p.key.as_str()));
        let others = s.pauses.values().any(|q| q.key != p.key && q.browser == p.browser && q.state == PauseState::Waiting);
        if mine && !others {
            s.pending.remove(&p.browser);
        }
    }

    /// Cancel: drops the window queued behind a working task. False when none is queued.
    pub fn cancel_window(&self, id: &str) -> bool {
        if self.state.lock().pending.remove(id).is_none() {
            return false;
        }
        self.note(id, "the queued window was cancelled by the user");
        (self.on_change)();
        self.pauses_touched(id);
        true
    }

    /// "I'm signed in" on a task: `signed_in` for its browser. 404 once the task no longer waits.
    pub fn sign_in_done(&self, slug: &str, ticket: &str, id: &str) -> Result<(), BrowserError> {
        if self.pause_for(slug, ticket, Some(id)).is_none() {
            return Err(err(404, "This task isn't waiting for a sign-in any more."));
        }
        self.signed_in(id)
    }

    /// "I'm signed in": the sign-in window is quit and every run paused on the browser goes on once it runs again
    /// (`end_plain`). With no sign-in window open (signed in by picture, or while looking around) they go on at once.
    pub fn signed_in(&self, id: &str) -> Result<(), BrowserError> {
        if self.close_plain(id) {
            self.note(id, "sign-in: the user says they are signed in");
            return Ok(());
        }
        let done = {
            let mut s = self.state.lock();
            let done = Self::finish_pauses(&mut s, id, (self.d.now)());
            if !done.is_empty() && s.pending.get(id).is_some_and(|w| w.plain) {
                s.pending.remove(id);
            }
            done
        };
        if done.is_empty() {
            return Err(err(404, "No task is waiting for a sign-in in this browser."));
        }
        self.note(id, "sign-in: the user says they are signed in");
        (self.on_change)();
        for p in &done {
            self.pause_changed(p);
        }
        Ok(())
    }

    /// "Sign in": the window without AI at the sign-in page (the site's home page when the page isn't known).
    pub async fn sign_in_open(self: &Arc<Self>, slug: &str, ticket: &str, id: &str) -> Result<(bool, String), BrowserError> {
        let Some(p) = self.pause_for(slug, ticket, Some(id)) else { return Err(err(404, "This task isn't waiting for a sign-in any more.")) };
        let page = p.url.clone().or(p.site.as_ref().map(|s| format!("https://{s}/")));
        self.open_window_for(id, &page.map(Value::String).unwrap_or(Value::Null), true, Some(p.key)).await
    }

    /// Each upkeep tick: the 2-minute reminder, the 30-minute end, and the stop of a run that didn't end by itself.
    pub(super) fn pause_tick(&self) {
        let now = (self.d.now)();
        let (mut remind, mut ended, mut stop) = (Vec::new(), Vec::new(), Vec::new());
        {
            let mut s = self.state.lock();
            for p in s.pauses.values_mut() {
                let age = now - p.since;
                if p.state == PauseState::Waiting && !p.notified && now - p.asked >= PAUSE_NOTIFY_MS && age < PAUSE_LIMIT_MS {
                    p.notified = true;
                    remind.push(p.clone());
                }
                if p.state == PauseState::Waiting && age >= PAUSE_LIMIT_MS {
                    p.state = PauseState::Expired;
                    ended.push(p.clone());
                }
            }
            for p in &ended {
                Self::drop_pending_of(&mut s, p);
            }
            let late: Vec<String> = s.pauses.iter().filter(|(_, p)| p.state != PauseState::Waiting && now - p.since >= PAUSE_LIMIT_MS + PAUSE_GRACE_MS).map(|(k, _)| k.clone()).collect();
            for k in late {
                if let Some(p) = s.pauses.remove(&k) {
                    stop.push(p);
                }
            }
        }
        let hooks = self.pause_hooks.lock().clone();
        for p in &remind {
            self.note(&p.browser, &format!("sign-in: a task has waited {} min for the user to sign in to {}", (PAUSE_NOTIFY_MS / 60_000.0).round(), p.site_name()));
            if let Some(f) = &hooks.waiting {
                f(p);
            }
        }
        for p in &ended {
            self.note(&p.browser, &format!("sign-in: nobody signed in to {} within {} min; the task is told to stop", p.site_name(), (PAUSE_LIMIT_MS / 60_000.0).round()));
            self.pause_changed(p);
        }
        for p in &stop {
            // A run still holding an expired pause is stopped (told or not: it was told to end); a "Done" just goes.
            if p.state == PauseState::Expired && !p.stopped {
                self.note(&p.browser, "sign-in: the paused task didn't stop by itself; the board stops it");
                if let Some(f) = &hooks.expired {
                    f(p);
                }
            }
            self.pause_changed(p);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::running_deps;
    use super::super::LEASE_IDLE_MS;
    use super::*;
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const ID: &str = "biz-whatsapp";

    async fn board(d: &std::path::Path, clock: Arc<Mutex<f64>>, started: Arc<Mutex<Vec<Vec<String>>>>) -> Arc<BoardBrowsers> {
        let mut deps = running_deps(d, clock, started);
        // A window the stand-in Chrome opens stays open.
        let alive = deps.alive.clone();
        deps.alive = Arc::new(move |pid| pid == 4_000_000 || alive(pid));
        let bb = BoardBrowsers::new(d, Arc::new(|| {}), deps);
        bb.init().await;
        bb
    }

    fn task(id: &str) -> Holder {
        Holder { kind: "task", slug: "b".into(), id: id.into() }
    }

    async fn ask(bb: &Arc<BoardBrowsers>, token: &str) -> Value {
        bb.ask_sign_in(token, ID, None, Some("https://www.notion.so/login"), 0.0).await.unwrap()
    }

    /// A pause always ends: the reminder goes out once at 2 minutes, the run is told to stop at 30, and a run that
    /// never comes back is stopped by the board 3 minutes later. A paused run keeps its hold but not the window shut.
    #[tokio::test]
    async fn a_pause_reminds_once_ends_at_30_minutes_and_a_silent_run_is_stopped() {
        let d = tempfile::tempdir().unwrap();
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let bb = board(d.path(), clock.clone(), started.clone()).await;
        let (reminded, stopped, changed) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (r, s, c) = (reminded.clone(), stopped.clone(), changed.clone());
        bb.set_pause_hooks(PauseHooks {
            changed: Some(Arc::new(move |_| {
                c.fetch_add(1, Ordering::SeqCst);
            })),
            waiting: Some(Arc::new(move |_| {
                r.fetch_add(1, Ordering::SeqCst);
            })),
            expired: Some(Arc::new(move |p: &Pause| {
                assert_eq!((p.holder.slug.as_str(), p.holder.id.as_str()), ("b", "t1"));
                s.fetch_add(1, Ordering::SeqCst);
            })),
        });
        let token = bb.grant("b/t1", &[ID.to_string()], task("t1"));
        bb.claim(&token, ID).await.unwrap();
        assert_eq!(bb.ask_sign_in("nope", ID, None, None, 0.0).await.unwrap_err().status, 403);
        let a = ask(&bb, &token).await;
        assert_eq!((a["state"].as_str(), a["site"].as_str(), a["browser"].as_str()), (Some("waiting"), Some("notion.so"), Some("Biz WhatsApp")));
        assert_eq!(changed.load(Ordering::SeqCst), 1);
        let v = bb.sign_in_pause_view("b", "t1").unwrap();
        assert_eq!(v["url"], "https://www.notion.so/login");
        assert!(bb.sign_in_pause_view("b", "t2").is_none());

        // Sign in doesn't wait for the paused run: its hidden Chrome closes and one starts with a window at the
        // sign-in page.
        assert!(started.lock().is_empty());
        let _ = bb.sign_in_open("b", "t1", ID).await;
        assert!(!bb.view().0[0]["windowPending"].as_bool().unwrap(), "not left waiting for the paused run");
        let argv = started.lock().last().cloned().expect("a Chrome start with a window");
        assert!(!argv.iter().any(|x| x.starts_with("--headless")));
        assert_eq!(argv.last().map(String::as_str), Some("https://www.notion.so/login"));

        // 2 minutes: one reminder. Idle for longer than a hold lasts: the paused run keeps it.
        *clock.lock() += PAUSE_NOTIFY_MS;
        bb.pause_tick();
        bb.pause_tick();
        assert_eq!(reminded.load(Ordering::SeqCst), 1);
        *clock.lock() += LEASE_IDLE_MS;
        bb.expire_leases();
        assert_eq!(bb.in_use(ID), 1);

        // 30 minutes: it runs out; the banner goes and the run's next call is told to stop.
        *clock.lock() = 1_000_000.0 + PAUSE_LIMIT_MS;
        bb.pause_tick();
        assert!(bb.sign_in_pause_view("b", "t1").is_none());
        assert_eq!(ask(&bb, &token).await["state"], "expired");
        assert_eq!(stopped.load(Ordering::SeqCst), 0, "it came back for the answer");

        // The 30 minutes are the run's: asking again never starts a fresh pause; the run is stopped.
        assert_eq!(ask(&bb, &token).await["state"], "expired");
        assert_eq!(stopped.load(Ordering::SeqCst), 1, "asked again after being told");
        assert!(bb.sign_in_pause_view("b", "t1").is_none());

        // A run that never comes back: stopped by the board after the grace time, once.
        let t2 = bb.grant("b/t2", &[ID.to_string()], task("t1"));
        assert_eq!(ask(&bb, &t2).await["state"], "waiting");
        *clock.lock() += PAUSE_LIMIT_MS;
        bb.pause_tick();
        *clock.lock() += PAUSE_GRACE_MS;
        bb.pause_tick();
        bb.pause_tick();
        assert_eq!(stopped.load(Ordering::SeqCst), 2);
        assert!(!bb.state.lock().pauses.contains_key("b/t2"));
    }

    /// Two calls waiting at once (a retried call) both hear "I'm signed in".
    #[tokio::test]
    async fn two_waiting_calls_both_hear_done() {
        let d = tempfile::tempdir().unwrap();
        let bb = board(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new()))).await;
        let token = bb.grant("b/t1", &[ID.to_string()], task("t1"));
        assert_eq!(ask(&bb, &token).await["state"], "waiting");
        let call = |b: Arc<BoardBrowsers>, t: String| tokio::spawn(async move { b.ask_sign_in(&t, ID, None, None, PAUSE_WAIT_MS).await.unwrap() });
        let (a, b) = (call(bb.clone(), token.clone()), call(bb.clone(), token.clone()));
        tokio::time::sleep(Duration::from_millis(50)).await;
        bb.sign_in_done("b", "t1", ID).unwrap();
        for w in [a, b] {
            let v = tokio::time::timeout(Duration::from_secs(5), w).await.expect("answered").unwrap();
            assert_eq!(v["state"], "done");
        }
    }

    /// "I'm signed in" answers the waiting call at once; the run's end clears its pause.
    #[tokio::test]
    async fn done_wakes_the_waiting_call_and_the_runs_end_clears_the_pause() {
        let d = tempfile::tempdir().unwrap();
        let bb = board(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new()))).await;
        let token = bb.grant("b/t1", &[ID.to_string()], task("t1"));
        assert_eq!(bb.sign_in_done("b", "t1", ID).unwrap_err().status, 404);
        let folder = bb.folder(ID).unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(ask(&bb, &token).await["state"], "waiting");
        // The pause marks the site signed out for the browser's page (written off the async threads).
        for _ in 0..100 {
            if !super::super::super::login_health::read_marks(&folder).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(super::super::super::login_health::read_marks(&folder).keys().collect::<Vec<_>>(), ["notion.so"]);
        let (b2, t2) = (bb.clone(), token.clone());
        let waiting = tokio::spawn(async move { b2.ask_sign_in(&t2, ID, None, None, PAUSE_WAIT_MS).await.unwrap() });
        tokio::time::sleep(Duration::from_millis(50)).await;
        bb.sign_in_done("b", "t1", ID).unwrap();
        let a = tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("answered at once").unwrap();
        assert_eq!((a["state"].as_str(), a["url"].as_str()), (Some("done"), Some("https://www.notion.so/login")));
        assert!(bb.sign_in_pause_view("b", "t1").is_none());
        assert_eq!(ask(&bb, &token).await["state"], "waiting");
        bb.release("b/t1");
        assert!(bb.sign_in_pause_view("b", "t1").is_none());
        assert_eq!(bb.ask_sign_in(&token, ID, None, None, 0.0).await.unwrap_err().status, 403);
    }

    #[test]
    fn only_web_addresses_and_site_names_are_kept() {
        assert_eq!(clean_url(Some("javascript:alert(1)")), None);
        assert_eq!(clean_url(Some("https://a.com/login")).as_deref(), Some("https://a.com/login"));
        assert_eq!(clean_url(Some("https://a.com/login?token=SECRET#x")).as_deref(), Some("https://a.com/login"));
        assert_eq!(clean_site(Some("www.Notion.so")).as_deref(), Some("notion.so"));
        assert_eq!(clean_site(Some("https://x.com/i/flow/login")).as_deref(), Some("x.com"));
        assert_eq!(clean_site(Some("")), None);
    }
}

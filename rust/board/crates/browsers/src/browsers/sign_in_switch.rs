//! Google sign-in switch: while a board browser's normal window is open (`Mode::Visible`, the debugging port on, AI
//! connected), Google's sign-in pages in the tabs and popups the USER opened are answered with the board's own page,
//! and the window is reopened without AI (`plain_window.rs`) right at that sign-in address. Google refuses a sign-in in
//! a Chrome with a debugging port ("This browser or app may not be secure"), so this saves the user the refusal.
//!
//! How (checked live 14 Dec 2026, Chrome 159, a throwaway profile):
//! - One WebSocket to the browser (`Cdp`), `Target.setDiscoverTargets` for every tab's address and opener, and
//!   `Fetch.enable` on the browser itself for documents on `accounts.google.com` only. Browser-wide on purpose: a
//!   tab's own Fetch misses the first page of a new tab or popup (Chrome starts that request before the tab runs), and
//!   "Sign in with Google" popups open straight on Google. Every other address (Gmail, Drive, google.com search) never
//!   reaches the board; `accounts.google.com` documents that aren't sign-in pages, and every request of a task's tab,
//!   are let through at once unchanged (`Fetch.continueRequest`). A main-frame request's `frameId` is its tab's id.
//! - Sign-in addresses (`is_sign_in_path`): seen live, signed out: `/` -> `/ServiceLogin` -> `/v3/signin/identifier`;
//!   Gmail -> `/ServiceLogin?service=mail...` -> `/v3/signin/identifier`; `/signin` -> `/v3/signin/identifier`;
//!   `/AddSession` -> `/ServiceLogin` -> `/v3/signin/identifier` (also in a popup). OAuth pages (`/o/oauth2/...`,
//!   `/signin/oauth/...`) pass; a signed-out one goes on to `/v3/signin/identifier`, caught there.
//! - Google's refusal (`/v3/signin/rejected`) comes without a page load (the sign-in page changes its own address), so
//!   it is caught from the tab's address (`Target.targetInfoChanged`): the tab is sent to the board's page.
//! - Task tabs are never touched: a tab a run's tools said they work in (`report_tab`), or one opened from such a tab
//!   (its opener), is let through. A brand new tab with no opener waits up to `NEW_TAB_WAIT` for its run's word, since
//!   a run's tools open a tab and say so right after.
//!
//! The page: with tasks using or waiting for the browser it names them and asks (Continue / Go back); with none it
//! switches at once. Its buttons go to `https://accounts.google.com/__ckanban/<one-time id>/go`, which the same catch
//! answers (an id only this page knows). A child module of `board_browsers` (it reads the browsers' private state).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::cdp::Cdp;
use super::{BoardBrowsers, Mode, Runtime, new_token};
use crate::browsers::sign_in;

/// Sites known to refuse a sign-in in a browser an AI controls: their "Sign in" opens the window without AI at once.
/// Matched with their sign-in family (`sign_in::login_family`), so "accounts.google.com" counts for "google.com" and
/// "auth.openai.com" for "openai.com". OpenAI's Cloudflare check challenges a browser an AI controls. Only routing
/// reads this list: the request catch below stays on Google's sign-in host (`SIGN_IN_HOST`).
pub const REFUSES_AI: &[&str] = &["google.com", "openai.com", "chatgpt.com"];

/// The host whose sign-in pages the switch catches.
const SIGN_IN_HOST: &str = "accounts.google.com";
/// The board's own addresses on that host (never a real Google page).
const OWN_PREFIX: &str = "/__ckanban/";
/// Where the window without AI opens after Google's refusal page (its own address is no use).
const FRESH_SIGN_IN: &str = "https://accounts.google.com/ServiceLogin";
/// How long a new tab with no opener waits for a run to say it is its tab.
const NEW_TAB_WAIT: Duration = Duration::from_secs(3);
/// The most open one-time ids kept per window (older ones are dropped).
const CATCHES_MAX: usize = 50;
const CALL: Duration = Duration::from_secs(5);

/// A site that refuses sign-in under AI control (`REFUSES_AI`).
pub fn refuses_ai(site: &str) -> bool {
    let fam = sign_in::login_family(site);
    REFUSES_AI.iter().any(|f| sign_in::in_family(&fam, f))
}

/// An address on a site that refuses sign-in under AI control.
pub fn url_refuses_ai(url: &str) -> bool {
    sign_in::site_of(url).is_some_and(|s| refuses_ai(&s))
}

/// Google's sign-in pages (signed out, adding an account, choosing an account, the refusal).
pub fn is_sign_in_path(path: &str) -> bool {
    const EXACT: [&str; 8] = ["/ServiceLogin", "/ServiceLoginAuth", "/AddSession", "/AccountChooser", "/InteractiveLogin", "/signin", "/v3/signin", "/Login"];
    const PREFIX: [&str; 6] = ["/v3/signin/", "/signin/v2/", "/signin/identifier", "/signin/challenge", "/signin/rejected", "/ServiceLogin/"];
    let p = if path.len() > 1 { path.trim_end_matches('/') } else { path };
    EXACT.contains(&p) || PREFIX.iter().any(|x| path.starts_with(x))
}

/// Google's "Couldn't sign you in. This browser or app may not be secure." page.
pub fn is_refusal_path(path: &str) -> bool {
    path.starts_with("/v3/signin/rejected") || path.starts_with("/signin/rejected")
}

/// What a request on the sign-in host is.
#[derive(Debug, Clone, PartialEq)]
pub enum Caught {
    /// A Google sign-in page.
    SignIn,
    /// Google's refusal page.
    Refused,
    /// The board's own address: a one-time id and what to do ("go": switch; "show": the page).
    Own(String, String),
}

/// `url` as the switch sees it; None for anything it lets through (other hosts, other Google pages).
pub fn catch_of(url: &str) -> Option<Caught> {
    let u = url::Url::parse(url).ok()?;
    if u.scheme() != "https" || u.host_str() != Some(SIGN_IN_HOST) {
        return None;
    }
    let path = u.path();
    if let Some(rest) = path.strip_prefix(OWN_PREFIX) {
        let (id, what) = rest.split_once('/')?;
        return Some(Caught::Own(id.to_string(), what.to_string()));
    }
    // Google's silent bounce (`passive`): it shows no page and goes straight back when signed in; when signed out it
    // goes on to `/v3/signin/identifier` (seen live), which is caught there.
    if path.starts_with("/ServiceLogin") && u.query_pairs().any(|(k, _)| k == "passive") {
        return None;
    }
    if is_refusal_path(path) {
        return Some(Caught::Refused);
    }
    is_sign_in_path(path).then_some(Caught::SignIn)
}

/// A tab the switch knows (from `Target.*` events).
#[derive(Debug, Clone)]
pub struct Tab {
    pub opener: Option<String>,
    /// When the switch first saw it.
    pub seen: Instant,
}

/// Whether `tab` belongs to a task: one of `task_tabs`, or opened (through its openers) from one.
pub fn task_tab(tab: &str, tabs: &HashMap<String, Tab>, task_tabs: &std::collections::HashSet<String>) -> bool {
    let mut at = Some(tab.to_string());
    for _ in 0..16 {
        let Some(t) = at else { return false };
        if task_tabs.contains(&t) {
            return true;
        }
        at = tabs.get(&t).and_then(|x| x.opener.clone());
    }
    false
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

const PAGE_STYLE: &str = ":root{--bg:#f6f5f1;--text:#1f1e1b;--muted:#65625c;--border:#e2dfd6;--surface:#fff;--accent:#c96442;--on-accent:#fff;--info-soft:#e1eafb}\
@media (prefers-color-scheme:dark){:root{--bg:#1a1917;--text:#ecebe6;--muted:#9c998f;--border:#3a3834;--surface:#242320;--accent:#e0805e;--on-accent:#1a1917;--info-soft:#1f2a3d}}\
*{box-sizing:border-box}body{margin:0;min-height:100vh;font:15px/1.45 -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--text);display:flex;align-items:center;justify-content:center}\
.page{padding:40px 24px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;max-width:520px}\
h1{font-size:22px;margin:0}p{margin:0;max-width:420px;color:var(--muted)}.small{font-size:13px}\
.wait{background:var(--info-soft);border-radius:8px;padding:8px 12px;font-size:14px}\
.btn{min-height:44px;padding:10px 20px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:inherit;cursor:pointer}\
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}\
.acts{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}\
.spin{width:28px;height:28px;border:3px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:s 1s linear infinite}@keyframes s{to{transform:rotate(360deg)}}";

/// The page in the window when tasks use or wait for the browser: what happens, who waits, Continue and Go back.
pub fn ask_page(browser: &str, tasks: &[String], go: &str) -> String {
    let n = tasks.len();
    let who = format!("{n} {} will wait until you close the window: {}", if n == 1 { "task" } else { "tasks" }, tasks.iter().map(|t| esc(t)).collect::<Vec<_>>().join(", "));
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title} · ckanban</title><style>{PAGE_STYLE}</style></head><body>\
<main class=\"page\" id=\"ask\"><h1>Google sign-in needs this window reopened without AI</h1>\
<p>Google won't sign in while an AI can control this browser. This window reopens without AI, right on Google's sign-in page. It takes about 5 seconds.</p>\
<span class=\"wait\">{who}</span>\
<div class=\"acts\"><button class=\"btn primary\" id=\"go\">Continue</button><button class=\"btn\" id=\"back\">Go back</button></div>\
<p class=\"small\">Close the window without AI when you're done: the AI gets the browser back with your sign-in.</p></main>\
<main class=\"page\" id=\"wait\" hidden><div class=\"spin\"></div><p>Reopening for Google sign-in…</p></main>\
<script>document.getElementById('go').onclick=function(){{document.getElementById('ask').hidden=true;document.getElementById('wait').hidden=false;location.replace({go})}};\
document.getElementById('back').onclick=function(){{if(history.length>1)history.back();else window.close()}};</script></body></html>",
        title = esc(browser),
        go = serde_json::to_string(go).unwrap_or_else(|_| "\"about:blank\"".into()).replace('<', "\\u003c"),
    )
}

/// The page while the window reopens without AI.
pub fn reopening_page(browser: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{} · ckanban</title><style>{PAGE_STYLE}</style></head><body>\
<main class=\"page\"><div class=\"spin\"></div><p>Reopening for Google sign-in…</p>\
<p class=\"small\">Close the window without AI when you're done: the AI gets the browser back with your sign-in.</p></main></body></html>",
        esc(browser)
    )
}

/// One window's switch state: its tabs and the open one-time ids (id -> the sign-in address to reopen at).
#[derive(Default)]
struct Guard {
    tabs: HashMap<String, Tab>,
    catches: Vec<(String, String)>,
    /// Tabs already sent to the board's page after Google's refusal (so one refusal sends once).
    refused: HashMap<String, String>,
}

impl BoardBrowsers {
    /// Starts the Google sign-in switch for a browser's normal window, unless one already runs on that Chrome. It ends
    /// by itself when the window closes, goes hidden or turns into the window without AI.
    pub(super) fn guard_window(self: &Arc<Self>, id: &str, rt: &Runtime) {
        if rt.mode != Mode::Visible {
            return;
        }
        let key = (rt.port, rt.path.clone());
        {
            let mut s = self.state.lock();
            if s.guards.get(id) == Some(&key) {
                return;
            }
            s.guards.insert(id.to_string(), key.clone());
        }
        let me = self.clone();
        let (id, rt) = (id.to_string(), rt.clone());
        tokio::spawn(async move {
            if let Err(e) = me.run_guard(&id, &rt).await {
                me.note(&id, &format!("sign-in switch: stopped ({e})"));
            }
            let mut s = me.state.lock();
            if s.guards.get(&id) == Some(&key) {
                s.guards.remove(&id);
            }
        });
    }

    /// The same normal window is still open, and not being turned into the window without AI.
    fn still_visible(&self, id: &str, rt: &Runtime) -> bool {
        let s = self.state.lock();
        !s.plain.contains_key(id) && s.rt(id).is_some_and(|r| r.port == rt.port && r.path == rt.path && r.mode == Mode::Visible)
    }

    async fn run_guard(self: &Arc<Self>, id: &str, rt: &Runtime) -> Result<(), String> {
        let (cdp, mut events) = Cdp::connect(rt.port, &rt.path).await.map_err(|e| e.0)?;
        let r = async {
            cdp.send("Target.setDiscoverTargets", json!({ "discover": true }), None, CALL).await?;
            let pattern = json!([{ "urlPattern": format!("https://{SIGN_IN_HOST}/*"), "resourceType": "Document", "requestStage": "Request" }]);
            cdp.send("Fetch.enable", json!({ "patterns": pattern }), None, CALL).await?;
            Ok::<(), super::cdp::CdpError>(())
        }
        .await;
        if let Err(e) = r {
            cdp.close();
            return Err(e.0);
        }
        let guard = Arc::new(Mutex::new(Guard::default()));
        loop {
            let ev = tokio::time::timeout(Duration::from_secs(5), events.recv()).await;
            if !self.still_visible(id, rt) {
                break;
            }
            let (method, params, _session) = match ev {
                Err(_) => continue,
                Ok(None) => break,
                Ok(Some(e)) => e,
            };
            match method.as_str() {
                "Target.targetCreated" | "Target.targetInfoChanged" => {
                    let t = &params["targetInfo"];
                    if t["type"].as_str() != Some("page") {
                        continue;
                    }
                    let tid = t["targetId"].as_str().unwrap_or("").to_string();
                    let url = t["url"].as_str().unwrap_or("").to_string();
                    let opener = t["openerId"].as_str().filter(|o| !o.is_empty()).map(str::to_string);
                    let refused = url::Url::parse(&url).is_ok_and(|u| u.host_str() == Some(SIGN_IN_HOST) && is_refusal_path(u.path()));
                    let send = {
                        let mut g = guard.lock();
                        let seen = g.tabs.get(&tid).map_or_else(Instant::now, |x| x.seen);
                        g.tabs.insert(tid.clone(), Tab { opener, seen });
                        let fresh = refused && g.refused.get(&tid) != Some(&url);
                        if refused {
                            g.refused.insert(tid.clone(), url.clone());
                        }
                        fresh && !task_tab(&tid, &g.tabs, &self.task_tabs_of(id))
                    };
                    if send {
                        let (me, cdp, guard, id, tid) = (self.clone(), cdp.clone(), guard.clone(), id.to_string(), tid.clone());
                        tokio::spawn(async move { me.after_refusal(&id, &cdp, &guard, &tid).await });
                    }
                }
                "Target.targetDestroyed" => {
                    if let Some(t) = params["targetId"].as_str() {
                        let mut g = guard.lock();
                        g.tabs.remove(t);
                        g.refused.remove(t);
                    }
                }
                "Fetch.requestPaused" => {
                    // Each on its own task: a request never waits for another (a new tab's wait included).
                    let (me, cdp, guard, id) = (self.clone(), cdp.clone(), guard.clone(), id.to_string());
                    let rt = rt.clone();
                    tokio::spawn(async move { me.on_paused(&id, &rt, &cdp, &guard, &params).await });
                }
                _ => {}
            }
        }
        cdp.close();
        Ok(())
    }

    fn task_tabs_of(&self, id: &str) -> std::collections::HashSet<String> {
        self.state.lock().task_tabs.get(id).cloned().unwrap_or_default()
    }

    /// The tasks using or waiting for the browser, by title (a ticket whose title can't be read by its id).
    fn waiting_titles(&self, id: &str) -> Vec<String> {
        let holders: Vec<super::Holder> = {
            let s = self.state.lock();
            let mut keys: Vec<&String> = s.leases.get(id).map(|l| l.keys().collect()).unwrap_or_default();
            keys.sort();
            keys.into_iter().filter_map(|k| s.grants.get(k)).map(|g| g.holder.clone()).collect()
        };
        let title_of = self.title_of.lock().clone();
        holders.iter().map(|h| {
            if h.kind == "chat" {
                "a quick chat".to_string()
            } else {
                title_of.as_ref().and_then(|f| f(&h.slug, &h.id)).unwrap_or_else(|| h.id.clone())
            }
        }).collect()
    }

    /// Whether the request's tab is a task's: known, or a new tab with no opener whose run says so within `NEW_TAB_WAIT`.
    async fn is_task_tab(&self, id: &str, guard: &Mutex<Guard>, tab: &str) -> bool {
        loop {
            let (task, wait) = {
                let g = guard.lock();
                let task = task_tab(tab, &g.tabs, &self.task_tabs_of(id));
                let wait = g.tabs.get(tab).is_some_and(|t| t.opener.is_none() && t.seen.elapsed() < NEW_TAB_WAIT);
                (task, wait)
            };
            if task || !wait {
                return task;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn on_paused(self: &Arc<Self>, id: &str, rt: &Runtime, cdp: &Arc<Cdp>, guard: &Arc<Mutex<Guard>>, p: &Value) {
        let rid = p["requestId"].as_str().unwrap_or("").to_string();
        let url = p["request"]["url"].as_str().unwrap_or("");
        let frame = p["frameId"].as_str().unwrap_or("");
        let pass = || async { let _ = cdp.send("Fetch.continueRequest", json!({ "requestId": rid }), None, CALL).await; };
        let caught = catch_of(url);
        // Only a tab's own page (its main frame has the tab's id), never a frame inside a page.
        let mut main = guard.lock().tabs.contains_key(frame);
        if !main && caught.is_some() && super::cdp::is_tab_id(frame) {
            // A popup whose first page came before its tab's event: ask Chrome.
            if let Ok(r) = cdp.send("Target.getTargetInfo", json!({ "targetId": frame }), None, CALL).await
                && r["targetInfo"]["type"].as_str() == Some("page")
            {
                let opener = r["targetInfo"]["openerId"].as_str().filter(|o| !o.is_empty()).map(str::to_string);
                guard.lock().tabs.entry(frame.to_string()).or_insert(Tab { opener, seen: Instant::now() });
                main = true;
            }
        }
        let Some(caught) = caught.filter(|_| main) else { return pass().await };
        if self.is_task_tab(id, guard, frame).await {
            return pass().await;
        }
        let browser = self.get(id).map(|b| b.name).unwrap_or_else(|| id.to_string());
        let target = match caught {
            Caught::Own(token, what) => {
                let at = {
                    let mut g = guard.lock();
                    let i = g.catches.iter().position(|(t, _)| *t == token);
                    i.map(|i| g.catches.remove(i).1)
                };
                let Some(at) = at else { return pass().await };
                if what == "go" {
                    self.fulfill(cdp, &rid, &reopening_page(&browser)).await;
                    // The user pressed Continue: tasks holding the browser wait for the window without AI.
                    self.switch_to_plain(id, at, true);
                    return;
                }
                at
            }
            Caught::Refused => FRESH_SIGN_IN.to_string(),
            Caught::SignIn => url.to_string(),
        };
        let tasks = self.waiting_titles(id);
        if tasks.is_empty() {
            self.fulfill(cdp, &rid, &reopening_page(&browser)).await;
            // Only while this very window is still open; a task that started meanwhile keeps it (no `take`).
            if self.still_visible(id, rt) {
                self.switch_to_plain(id, target, false);
            }
            return;
        }
        let token = new_token();
        {
            let mut g = guard.lock();
            if g.catches.len() >= CATCHES_MAX {
                g.catches.remove(0);
            }
            g.catches.push((token.clone(), target));
        }
        self.note(id, &format!("sign-in switch: asked in the window ({} {} wait)", tasks.len(), if tasks.len() == 1 { "task would" } else { "tasks would" }));
        let go = format!("https://{SIGN_IN_HOST}{OWN_PREFIX}{token}/go");
        self.fulfill(cdp, &rid, &ask_page(&browser, &tasks, &go)).await;
    }

    /// Google showed its refusal in a user's tab (no page load to catch): send that tab to the board's page.
    async fn after_refusal(self: &Arc<Self>, id: &str, cdp: &Arc<Cdp>, guard: &Arc<Mutex<Guard>>, tab: &str) {
        let token = new_token();
        {
            let mut g = guard.lock();
            if g.catches.len() >= CATCHES_MAX {
                g.catches.remove(0);
            }
            g.catches.push((token.clone(), FRESH_SIGN_IN.to_string()));
        }
        self.note(id, "sign-in switch: Google refused the sign-in in the window; showing the board's page");
        let show = format!("https://{SIGN_IN_HOST}{OWN_PREFIX}{token}/show");
        let Ok(r) = cdp.send("Target.attachToTarget", json!({ "targetId": tab, "flatten": true }), None, CALL).await else { return };
        let Some(session) = r["sessionId"].as_str() else { return };
        let _ = cdp.send("Page.navigate", json!({ "url": show }), Some(session), CALL).await;
        let _ = cdp.send("Target.detachFromTarget", json!({ "sessionId": session }), None, CALL).await;
    }

    async fn fulfill(&self, cdp: &Cdp, rid: &str, html: &str) {
        use base64::Engine;
        let body = base64::engine::general_purpose::STANDARD.encode(html.as_bytes());
        let headers = json!([{ "name": "Content-Type", "value": "text/html; charset=utf-8" }, { "name": "Cache-Control", "value": "no-store" }]);
        let r = cdp.send("Fetch.fulfillRequest", json!({ "requestId": rid, "responseCode": 200, "responseHeaders": headers, "body": body }), None, CALL).await;
        if r.is_err() {
            let _ = cdp.send("Fetch.continueRequest", json!({ "requestId": rid }), None, CALL).await;
        }
    }

    /// Reopens the window without AI at `url` (`open_plain`, which quits this Chrome first and only then starts the
    /// plain one). Tasks holding the browser wait for it: the user agreed in the window (or none holds it).
    fn switch_to_plain(self: &Arc<Self>, id: &str, url: String, take: bool) {
        let site = sign_in::site_of(&url).unwrap_or_default();
        self.note(id, &format!("sign-in switch: reopening the window without AI for {site}"));
        let (me, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            if let Err(e) = me.open_plain(&id, Some(url), take).await {
                me.note(&id, &format!("sign-in switch: couldn't reopen without AI: {}", e.message));
                // Shown on the browser in the board (the tab stays on the board's page).
                me.state.lock().errors.insert(id.clone(), format!("The window couldn't reopen without AI for Google sign-in: {}", e.message));
                (me.on_change)();
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn refusing_sites_are_google_and_its_family() {
        assert!(refuses_ai("google.com"));
        assert!(refuses_ai("accounts.google.com"));
        assert!(refuses_ai("mail.google.com"));
        assert!(!refuses_ai("notion.so"));
        assert!(!refuses_ai("notgoogle.com"));
        assert!(url_refuses_ai("https://accounts.google.com/v3/signin/identifier?x=1"));
        assert!(!url_refuses_ai("https://example.com/login"));
    }

    #[test]
    fn openai_and_chatgpt_refuse_ai_but_are_never_caught() {
        for s in ["openai.com", "auth.openai.com", "platform.openai.com", "chatgpt.com", "www.chatgpt.com"] {
            assert!(refuses_ai(s), "{s}");
        }
        for s in ["notopenai.com", "openai.com.evil.example", "chatgpt.co", "x.com", "github.com"] {
            assert!(!refuses_ai(s), "{s}");
        }
        assert!(url_refuses_ai("https://auth.openai.com/log-in"));
        assert!(url_refuses_ai("https://platform.openai.com/login"));
        assert!(url_refuses_ai("https://chatgpt.com/auth/login"));
        // The request catch stays on Google's sign-in pages only.
        assert_eq!(catch_of("https://auth.openai.com/log-in"), None);
        assert_eq!(catch_of("https://chatgpt.com/auth/login"), None);
        assert_eq!(catch_of("https://accounts.google.com/signin"), Some(Caught::SignIn));
    }

    #[test]
    fn only_google_sign_in_pages_are_caught() {
        for u in [
            "https://accounts.google.com/ServiceLogin?service=mail&continue=https://mail.google.com/mail/u/0/",
            "https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn",
            "https://accounts.google.com/signin",
            "https://accounts.google.com/AddSession",
            "https://accounts.google.com/AccountChooser",
            "https://accounts.google.com/signin/v2/identifier",
        ] {
            assert_eq!(catch_of(u), Some(Caught::SignIn), "{u}");
        }
        assert_eq!(catch_of("https://accounts.google.com/v3/signin/rejected?dsh=x"), Some(Caught::Refused));
        // Google's silent bounce passes; where it leads when signed out is caught.
        assert_eq!(catch_of("https://accounts.google.com/ServiceLogin?passive=1209600&continue=https://www.youtube.com/"), None);
        assert_eq!(catch_of("https://accounts.google.com/ServiceLogin?passive=true&continue=https://accounts.google.com/"), None);
        for u in [
            "https://mail.google.com/mail/",
            "https://www.google.com/search?q=hi",
            "https://drive.google.com/",
            "https://accounts.google.com/",
            "https://accounts.google.com/_/bscframe",
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
            "https://accounts.google.com/signin/oauth/error?authError=x",
            "https://accounts.google.com/signinx",
            "http://accounts.google.com/ServiceLogin",
            "https://accounts.google.com.evil.example/ServiceLogin",
            "https://example.com/ServiceLogin",
        ] {
            assert_eq!(catch_of(u), None, "{u}");
        }
        assert_eq!(catch_of("https://accounts.google.com/__ckanban/abc/go"), Some(Caught::Own("abc".into(), "go".into())));
        assert_eq!(catch_of("https://accounts.google.com/__ckanban/abc"), None);
    }

    #[test]
    fn tabs_opened_from_a_tasks_tab_are_the_tasks() {
        let now = Instant::now();
        let tab = |opener: Option<&str>| Tab { opener: opener.map(str::to_string), seen: now };
        let tabs: HashMap<String, Tab> = [("T1".to_string(), tab(None)), ("P1".into(), tab(Some("T1"))), ("P2".into(), tab(Some("P1"))), ("U1".into(), tab(None)), ("UP".into(), tab(Some("U1")))].into();
        let task: HashSet<String> = ["T1".to_string()].into();
        assert!(task_tab("T1", &tabs, &task));
        assert!(task_tab("P2", &tabs, &task));
        assert!(!task_tab("U1", &tabs, &task));
        assert!(!task_tab("UP", &tabs, &task));
        assert!(!task_tab("unknown", &tabs, &task));
    }

    #[test]
    fn the_page_names_the_tasks_in_plain_words_and_escapes_them() {
        let p = ask_page("Fatt <WA>", &["Reply to Tan".into(), "<b>x</b>".into()], "https://accounts.google.com/__ckanban/t/go");
        assert!(p.contains("Google sign-in needs this window reopened without AI"));
        assert!(p.contains("2 tasks will wait until you close the window: Reply to Tan, &lt;b&gt;x&lt;/b&gt;"));
        assert!(p.contains("Fatt &lt;WA&gt; · ckanban"));
        assert!(p.contains("Continue") && p.contains("Go back"));
        assert!(p.contains("\"https://accounts.google.com/__ckanban/t/go\""));
        let one = ask_page("B", &["One".into()], "x");
        assert!(one.contains("1 task will wait"));
        for page in [p, reopening_page("B")] {
            let low = page.to_lowercase();
            assert!(!low.contains("debugging") && !low.contains("cdp") && !low.contains(" port"), "plain words only");
        }
    }

    /// With the real Board Chrome on this Mac (opens windows on the screen, a throwaway profile):
    /// `BOARD_CHROME=<Board Chrome binary> cargo test -p ckanban-board-browsers real_sign_in_switch -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn real_sign_in_switch() {
        use super::super::{BrowserDeps, Holder};
        let bin = std::env::var("BOARD_CHROME").unwrap();
        let d = tempfile::tempdir().unwrap();
        let mut deps = BrowserDeps::real();
        deps.chrome_bin = Arc::new(move || Some(bin.clone()));
        deps.own_bin = Arc::new(|_, b| Box::pin(async move { b }));
        deps.log = Arc::new(|l| eprintln!("{l}"));
        let bb = BoardBrowsers::new(d.path(), Arc::new(|| {}), deps);
        bb.init().await;
        let id = bb.add(&json!("Switch check"), None, None).await.unwrap().id;
        bb.set_title_of(Arc::new(|_, t| Some(format!("Task {t}"))));
        let wait_for = |what: &'static str, f: Box<dyn Fn() -> bool>| async move {
            for _ in 0..300 {
                if f() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("timed out: {what}");
        };
        // The normal window (port on), with its switch running.
        let (opened, msg) = bb.open_window(&id, &json!("example.com")).await.unwrap();
        assert!(opened, "{msg}");
        let rt = bb.state.lock().rt(&id).cloned().unwrap();
        assert_eq!(rt.mode, Mode::Visible);
        let b2 = bb.clone();
        let i2 = id.clone();
        wait_for("the switch", Box::new(move || b2.state.lock().guards.contains_key(&i2))).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let (cdp, _ev) = Cdp::connect(rt.port, &rt.path).await.unwrap();
        let t = Duration::from_secs(10);
        let page_text = |tab: String| {
            let cdp = cdp.clone();
            async move {
                let s = cdp.send("Target.attachToTarget", json!({ "targetId": tab, "flatten": true }), None, t).await.unwrap();
                let sid = s["sessionId"].as_str().unwrap().to_string();
                let v = cdp.send("Runtime.evaluate", json!({ "expression": "location.href + ' | ' + document.title + ' | ' + document.body.innerText.slice(0, 300)", "returnByValue": true }), Some(&sid), t).await.unwrap();
                (v["result"]["value"].as_str().unwrap_or("").to_string(), sid)
            }
        };
        // A task holds the browser; its own tab goes to Google sign-in and loads Google's page.
        let token = bb.grant("b/t_task", std::slice::from_ref(&id), Holder { kind: "task", slug: "b".into(), id: "t_task".into() });
        bb.claim(&token, &id).await.unwrap();
        let task_tab = cdp.send("Target.createTarget", json!({ "url": "about:blank", "background": true }), None, t).await.unwrap()["targetId"].as_str().unwrap().to_string();
        bb.report_tab(&token, &id, &task_tab).unwrap();
        let (_, sid) = page_text(task_tab.clone()).await;
        cdp.send("Page.navigate", json!({ "url": "https://accounts.google.com/AddSession" }), Some(&sid), t).await.unwrap();
        tokio::time::sleep(Duration::from_secs(5)).await;
        let (text, _) = page_text(task_tab.clone()).await;
        eprintln!("task tab: {text}");
        assert!(text.contains("accounts.google.com/v3/signin") && !text.contains("ckanban"), "{text}");
        // Fallback: that tab stops being a task's (as if the user took it over), and Google refuses a made-up address
        // there without a page load: the board's page shows instead.
        bb.state.lock().task_tabs.clear();
        let (_, sid) = page_text(task_tab.clone()).await;
        tokio::time::sleep(Duration::from_secs(3)).await;
        let f = cdp.send("Runtime.evaluate", json!({ "expression": "(()=>{const i=document.querySelector('#identifierId'); if(!i) return false; i.focus(); i.click(); return document.activeElement===i})()", "returnByValue": true }), Some(&sid), t).await.unwrap();
        eprintln!("focused: {}", f["result"]["value"]);
        cdp.send("Input.insertText", json!({ "text": "ckanban.probe.x7q2@gmail.com" }), Some(&sid), t).await.unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        cdp.send("Target.activateTarget", json!({ "targetId": task_tab }), None, t).await.unwrap();
        let v = cdp.send("Runtime.evaluate", json!({ "expression": "(()=>{const v=document.querySelector('#identifierId').value; const b=[...document.querySelectorAll('button')].find(b=>/next/i.test(b.textContent)); b&&b.click(); return v+' '+!!b})()", "returnByValue": true }), Some(&sid), t).await.unwrap();
        eprintln!("typed: {}", v["result"]["value"]);
        tokio::time::sleep(Duration::from_secs(10)).await;
        let (text, _) = page_text(task_tab.clone()).await;
        eprintln!("after the refusal: {}", &text[..text.len().min(200)]);
        assert!(text.contains("/__ckanban/") && text.contains("Google sign-in needs this window reopened without AI"), "{text}");
        // A user's tab: google.com search loads as usual.
        let user_tab = cdp.send("Target.createTarget", json!({ "url": "https://www.google.com/search?q=ckanban", "background": false }), None, t).await.unwrap()["targetId"].as_str().unwrap().to_string();
        tokio::time::sleep(Duration::from_secs(5)).await;
        let (text, sid) = page_text(user_tab.clone()).await;
        eprintln!("user tab, search: {}", &text[..text.len().min(120)]);
        // (Google may answer with its "unusual traffic" check: still its own page, untouched.)
        assert!(text.starts_with("https://www.google.com/"), "{text}");
        // ... and Google sign-in shows the board's page naming the waiting task.
        cdp.send("Page.navigate", json!({ "url": "https://accounts.google.com/AddSession" }), Some(&sid), t).await.unwrap();
        tokio::time::sleep(Duration::from_secs(5)).await;
        let (text, sid) = page_text(user_tab.clone()).await;
        eprintln!("user tab, sign-in: {text}");
        assert!(text.contains("Google sign-in needs this window reopened without AI") && text.contains("1 task will wait until you close the window: Task t_task"), "{text}");
        // Go back: the search page again, the window as it was.
        cdp.send("Runtime.evaluate", json!({ "expression": "document.getElementById('back').click()" }), Some(&sid), t).await.unwrap();
        tokio::time::sleep(Duration::from_secs(3)).await;
        let (text, sid) = page_text(user_tab.clone()).await;
        assert!(text.starts_with("https://www.google.com/"), "{text}");
        assert!(!bb.signing_in(&id));
        // Again, then Continue: the window reopens without AI at the sign-in address; the task waits.
        cdp.send("Page.navigate", json!({ "url": "https://accounts.google.com/AddSession" }), Some(&sid), t).await.unwrap();
        tokio::time::sleep(Duration::from_secs(4)).await;
        let (_, sid) = page_text(user_tab.clone()).await;
        let _ = cdp.send("Runtime.evaluate", json!({ "expression": "document.getElementById('go').click()" }), Some(&sid), t).await;
        let b2 = bb.clone();
        let i2 = id.clone();
        wait_for("the window without AI", Box::new(move || b2.state.lock().plain.get(&i2).is_some_and(|p| p.pid.is_some()))).await;
        let v = bb.view().0.into_iter().find(|v| v["id"] == json!(id)).unwrap();
        eprintln!("plainWindow: {}", v["plainWindow"]);
        assert_eq!(v["plainWindow"]["waiting"][0]["id"], "t_task");
        assert!(bb.state.lock().rt(&id).is_none(), "the Chrome with the port is gone");
        tokio::time::sleep(Duration::from_secs(3)).await;
        // Done: given back to AI (hidden again).
        bb.release("b/t_task");
        assert!(bb.close_plain(&id));
        let b2 = bb.clone();
        let i2 = id.clone();
        wait_for("given back", Box::new(move || !b2.signing_in(&i2))).await;
        assert_eq!(bb.state.lock().rt(&id).map(|r| r.mode), Some(Mode::Hidden));
        // No task: Google sign-in in the normal window switches at once.
        bb.open_window(&id, &Value::Null).await.unwrap();
        let rt = bb.state.lock().rt(&id).cloned().unwrap();
        assert_eq!(rt.mode, Mode::Visible);
        tokio::time::sleep(Duration::from_secs(2)).await;
        let (cdp, _ev) = Cdp::connect(rt.port, &rt.path).await.unwrap();
        cdp.send("Target.createTarget", json!({ "url": "https://accounts.google.com/signin" }), None, t).await.unwrap();
        let b2 = bb.clone();
        let i2 = id.clone();
        wait_for("switched at once", Box::new(move || b2.state.lock().plain.get(&i2).is_some_and(|p| p.pid.is_some()))).await;
        assert!(bb.close_plain(&id));
        let b2 = bb.clone();
        let i2 = id.clone();
        wait_for("given back again", Box::new(move || !b2.signing_in(&i2))).await;
        bb.close_all().await;
    }
}

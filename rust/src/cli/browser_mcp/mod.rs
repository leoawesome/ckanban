//! `ckanban browser-mcp --id <id> --name <name> --dir <data folder> --out <folder>` (src/browser/browser-mcp.ts): a
//! stdio MCP server that drives one board browser over its local debugging port. Each run gets one per browser it may
//! use, named browser-<id>, so its tools are mcp__browser-<id>__browser_*. Same tools, texts and files as Bun's: the
//! tool list (tools.json) and the page scripts (page-lib.js, snapshot.js) are Bun's own, written out by
//! `bun -e` from browser-mcp.ts; click-point.js (does the mouse reach its element?) is newer. Only 127.0.0.1 is dialled (ckanban_board::browsers::cdp).
//!
//! With `--claim <secret>` (a board run's tools) the browser is held for the run only from its first browser call:
//! each call tells the board (`POST /api/board-browsers/<id>/claim`, at most once a minute), which starts it if needed.
//!
//! Tabs: several runs may share one browser (one Chrome, one tool server per run), so on a shared browser a run works
//! only in tabs it opened itself (`own`): `select` refuses the others and the list marks them not usable, and a run
//! never closes a tab it didn't open. A one-at-a-time browser (`--single`, or the board's claim answer) is used by one
//! task at a time: there the holder may select any web tab (like WhatsApp Web's own tab), and every call asks the
//! board again, so a run that let go of its turn is refused at once.
//!
//! Hidden tabs: a run works in background tabs, where Chrome draws no frames, so long lists stop loading. While the run
//! works in one, it is drawn (draw.rs). A tab can also have another size and a dark or light look (look.rs), and what
//! its page logs can be read (page_log.rs).
//!
//! Last pages: with `--pages <dir>` (once per place: the ticket's, and its schedule's) the run's end saves the
//! addresses of the tabs it opened, cleaned, before closing them (`ckanban_board::browsers::last_pages`), so the next
//! run is told where it was.

mod draw;
mod frame;
mod look;
mod page_log;

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ckanban_board::browsers::cdp::{Cdp, CdpError, PortFile, is_helper, port_matches, read_port_file};
use ckanban_board::browsers::last_pages;
use ckanban_board::runs::js::{self as bjs, len16, number, stringify, to_string, truthy};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const RESULT_MAX: usize = 20_000;
const LOAD_WAIT: Duration = Duration::from_secs(30);
const PAGE_LIB: &str = include_str!("page-lib.js");
const SNAPSHOT_JS: &str = include_str!("snapshot.js");
const CLICK_JS: &str = include_str!("click-point.js");
const TOOLS_JSON: &str = include_str!("tools.json");
const USAGE: &str = "usage: ckanban browser-mcp --id <id> --dir <data folder> [--name <name>] [--out <folder>]";
/// How often a working run tells the board it still uses the browser (well inside the board's 5 idle minutes).
const TOUCH_EVERY: Duration = Duration::from_secs(60);
/// One `browser_ask_sign_in` call's longest wait (the board's `PAUSE_WAIT_MS`); `CKANBAN_SIGN_IN_WAIT_MS` sets it
/// shorter (tests).
const SIGN_IN_WAIT_MS: u64 = 240_000;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

async fn sleep(n: u64) {
    tokio::time::sleep(ms(n)).await;
}

/// `JSON.stringify(v)`.
fn q(v: &Value) -> String {
    stringify(v)
}

/// A missing or null argument as JS `?? null`.
fn or_null(a: &Value, k: &str) -> Value {
    a.get(k).cloned().unwrap_or(Value::Null)
}

/// `${x}` of an argument: "undefined" when missing.
fn show(v: Option<&Value>) -> String {
    v.map(to_string).unwrap_or_else(|| "undefined".into())
}

/// `String(a[k] ?? "")`.
fn str_or_empty(a: &Value, k: &str) -> String {
    match a.get(k) {
        None | Some(Value::Null) => String::new(),
        Some(v) => to_string(v),
    }
}

/// `JSON.stringify(v, null, 1)`: the compact text re-indented, one space per level.
fn pretty1(v: &Value) -> String {
    let compact = stringify(v);
    let mut out = String::new();
    let mut depth = 0usize;
    let mut in_str = false;
    let mut esc = false;
    let chars: Vec<char> = compact.chars().collect();
    let mut i = 0;
    let nl = |out: &mut String, d: usize| {
        out.push('\n');
        out.push_str(&" ".repeat(d));
    };
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            out.push(c);
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match c {
            '"' => {
                in_str = true;
                out.push(c);
            }
            '{' | '[' => {
                let close = if c == '{' { '}' } else { ']' };
                if chars.get(i + 1) == Some(&close) {
                    out.push(c);
                    out.push(close);
                    i += 2;
                    continue;
                }
                out.push(c);
                depth += 1;
                nl(&mut out, depth);
            }
            '}' | ']' => {
                depth -= 1;
                nl(&mut out, depth);
                out.push(c);
            }
            ',' => {
                out.push(',');
                nl(&mut out, depth);
            }
            ':' => out.push_str(": "),
            _ => out.push(c),
        }
        i += 1;
    }
    out
}

/// The first `n` UTF-16 units of `s`.
fn head16(s: &str, n: usize) -> &str {
    bjs::head16(s, n)
}

fn first_line(s: &str) -> String {
    s.split('\n').next().unwrap_or("").to_string()
}

/// A key press as CDP wants it (`keyEvent`).
#[derive(Debug, PartialEq)]
pub struct Key {
    modifiers: u32,
    key: String,
    code: u32,
    text: Option<String>,
}

fn known_key(name: &str) -> Option<(u32, &'static str, Option<&'static str>)> {
    Some(match name {
        "Enter" => (13, "Enter", Some("\r")),
        "Tab" => (9, "Tab", None),
        "Escape" => (27, "Escape", None),
        "Backspace" => (8, "Backspace", None),
        "Delete" => (46, "Delete", None),
        "Space" => (32, " ", Some(" ")),
        "ArrowUp" => (38, "ArrowUp", None),
        "ArrowDown" => (40, "ArrowDown", None),
        "ArrowLeft" => (37, "ArrowLeft", None),
        "ArrowRight" => (39, "ArrowRight", None),
        "PageUp" => (33, "PageUp", None),
        "PageDown" => (34, "PageDown", None),
        "Home" => (36, "Home", None),
        "End" => (35, "End", None),
        _ => return None,
    })
}

fn modifier(name: &str) -> Option<u32> {
    Some(match name {
        "Alt" => 1,
        "Control" | "Ctrl" => 2,
        "Meta" | "Cmd" | "Command" => 4,
        "Shift" => 8,
        _ => return None,
    })
}

/// "Meta+A", "Enter", "a": the CDP key events for it.
pub fn key_event(spec: &str) -> Result<Key, String> {
    let parts: Vec<&str> = spec.split('+').map(bjs::trim).filter(|p| !p.is_empty()).collect();
    let Some((last, mods)) = parts.split_last() else { return Err("give a key, like Enter or Meta+A".into()) };
    let mut modifiers = 0;
    for m in mods {
        modifiers |= modifier(m).ok_or_else(|| format!("unknown modifier {m} (use Alt, Control, Meta or Shift)"))?;
    }
    if let Some((code, key, text)) = known_key(last) {
        return Ok(Key { modifiers, key: key.into(), code, text: text.map(String::from) });
    }
    if len16(last) == 1 {
        let ch = if modifiers & 8 != 0 { last.to_uppercase() } else { last.to_string() };
        let code = ch.to_uppercase().encode_utf16().next().unwrap_or(0) as u32;
        let text = if modifiers & !8 != 0 { None } else { Some(ch.clone()) };
        return Ok(Key { modifiers, key: ch, code, text });
    }
    Err(format!("unknown key {last}"))
}

/// `siteOk`: http and https pages (a bare name gets https://), and about:blank.
fn site_ok(url: &str) -> Result<String, String> {
    let s = bjs::trim(url);
    if s == "about:blank" {
        return Ok(s.into());
    }
    let full = if ckanban_board::browsers::js::has_scheme(s) { s.to_string() } else { format!("https://{s}") };
    let u = url::Url::parse(&full).map_err(|_| format!("not a web address: {url}"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("only http and https pages can be opened".into());
    }
    Ok(u.to_string())
}

/// `path.join` of node: the parts joined, then `.` and `..` folded.
fn join_norm(base: &str, parts: &[&str]) -> PathBuf {
    let mut p = PathBuf::from(base);
    for x in parts {
        p.push(x);
    }
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

struct State {
    cdp: Option<Arc<Cdp>>,
    own: HashSet<String>,
    numbers: Numbers,
    /// (targetId, sessionId) of the tab this run works in.
    current: Option<(String, String)>,
    /// What is kept for each tab this run worked in, by targetId: gone when the run closes it.
    tabs: HashMap<String, Tab>,
    /// The drawing of the run's hidden tab, while it goes on (draw.rs).
    draw: Option<draw::Drawing>,
}

/// Each tab's number for this run: its place in this list of targetIds, given when the run first sees the tab. The
/// browser's own order changes while others work, and a closed tab's number never means another tab. It grows by one id
/// per tab seen, for one run.
#[derive(Default)]
struct Numbers(Vec<String>);

impl Numbers {
    fn of(&mut self, target: &str) -> usize {
        self.0.iter().position(|t| t == target).unwrap_or_else(|| {
            self.0.push(target.to_string());
            self.0.len() - 1
        })
    }
}

/// An open tab, as the browser lists it, with its number.
struct Open {
    number: usize,
    target: String,
    title: String,
    url: String,
}

#[derive(Default)]
struct Tab {
    /// The open session with it. One at a time: a second one's size would stay when the first one's is cleared.
    session: Option<String>,
    look: look::Look,
    /// The session only draw.rs uses, and what keeps its pictures one at a time.
    drawer: draw::Drawer,
    log: page_log::PageLog,
}

pub struct BrowserMcp {
    id: String,
    name: String,
    dir: PathBuf,
    out: PathBuf,
    port: u16,
    /// The run's secret for holding the browser (`--claim`); None: the old way (the browser is held for the whole run).
    claim: Option<String>,
    /// One task at a time (`--single`, updated by each claim answer): any tab may be used, the turn checked on every call.
    single: std::sync::atomic::AtomicBool,
    quick_chat: bool,
    /// A visit from the Chat page (`--trip`): a quick chat that waits for its turn and asks for a sign-in.
    trip: bool,
    /// The run's other browsers and the sites each is signed in to (`--signed-in`), for a hint when one opens.
    signed_in: Value,
    /// When this run last told the board it is using the browser.
    claimed_at: Mutex<Option<Instant>>,
    state: Arc<Mutex<State>>,
    /// Where the run's end saves its own tabs' addresses (`--pages`, repeatable); empty: nothing is saved.
    pages: Vec<PathBuf>,
    notes: Arc<Mutex<Vec<String>>>,
    /// Serialises connecting, so overlapping calls share one connection.
    connecting: tokio::sync::Mutex<()>,
}

type R<T> = Result<T, String>;

fn cdp_err(e: CdpError) -> String {
    e.0
}

/// The longest one `browser_wait_for` waits, in seconds (`time` and `timeout`).
const WAIT_MAX: f64 = 120.0;

/// How long `browser_wait_for` with only `time` waits, and what it answers: a cut wait says so.
fn wait_time(asked: f64) -> (f64, String) {
    let asked = if asked.is_nan() { 0.0 } else { asked.max(0.0) };
    let secs = asked.min(WAIT_MAX);
    let n = |x: f64| to_string(&json!(x));
    let said = if asked > secs { format!("Waited {}s of the {}s you asked for. Call again for the rest.", n(secs), n(asked)) } else { format!("Waited {}s.", n(secs)) };
    (secs, said)
}

/// `browser_evaluate` ran out of its 30 seconds.
const SCRIPT_TOO_LONG: &str = "The script ran longer than 30 seconds, or the page is stuck. It may still be running: look at the page before you repeat a click. To wait, use browser_wait_for.";

/// A script's failure as `browser_evaluate` answers it. Only `Cdp::send`'s time-out gets other words; a closed browser
/// and the script's own error keep theirs.
fn script_err(e: String) -> String {
    if e == "the browser didn't answer Runtime.evaluate in time" { SCRIPT_TOO_LONG.into() } else { e }
}

/// Words from the page, safe to put between quotes in an answer: one line, no control, hidden, direction or private
/// characters, no double quotes, at most `max` letters.
fn page_words(s: &str, max: usize) -> String {
    let hidden = |c: char| {
        c.is_whitespace()
            || c.is_control()
            || matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e000}'..='\u{f8ff}' | '\u{e0000}'..='\u{e007f}' | '\u{f0000}'..)
    };
    let quote = |c: char| if matches!(c, '"' | '\u{201c}'..='\u{201f}') { '\'' } else { c };
    let line = s.split(hidden).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let mut out: String = line.chars().take(max).map(quote).collect();
    if line.chars().count() > max {
        out.truncate(out.trim_end().len());
        out.push('…');
    }
    out
}

/// What `browser_click` answers for click-point.js's result: "Clicked." only when the element got the click. What got
/// it instead is named with the page's own words, always in quotes.
fn click_said(p: &Value) -> String {
    match missed(p) {
        None => "Clicked.".into(),
        Some(what) => format!("The click did not reach this element: {what} got it, so it probably did nothing. Look at the page before you click again."),
    }
}

/// A click on a frame that may have stayed outside the page in it.
const MAYBE_NOT_IN_FRAME: &str = "This may not have reached the page inside the frame. Clicks there work at size desktop.";

/// The same for `browser_hover`.
fn hover_said(p: &Value) -> String {
    match missed(p) {
        None => "The mouse is over it.".into(),
        Some(what) => format!("The mouse did not reach this element: {what} is on top of it there and got the mouse. Look at the page before you go on."),
    }
}

/// What gets the mouse at the element's middle instead of the element; None: the element does.
fn missed(p: &Value) -> Option<String> {
    if !truthy(p.get("miss")) {
        return None;
    }
    Some(match p.get("got").filter(|g| g.is_object()) {
        None => "nothing on the page".to_string(),
        Some(g) => {
            let word = |k: &str, max| page_words(g.get(k).and_then(Value::as_str).unwrap_or(""), max);
            let (tag, id, cls, words) = (word("tag", 40), word("id", 40), word("cls", 40), word("text", 40));
            let mark = if !id.is_empty() {
                format!("#{id}")
            } else if !cls.is_empty() {
                format!(".{}", cls.replace(' ', "."))
            } else {
                String::new()
            };
            let words = if words.is_empty() { String::new() } else { format!(" with the text \"{words}\"") };
            format!("\"{tag}{mark}\"{words}")
        }
    })
}

impl BrowserMcp {
    fn st(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("state")
    }

    fn not_running(&self) -> String {
        format!("The board browser \"{}\" isn't running and couldn't be started. Tell the user it isn't available right now; don't use another browser in its place.", self.name)
    }

    /// Tells the board this run is using the browser (`hold`): the first call holds it for this run (and starts it,
    /// waiting for that), later ones keep the hold from running out while the run works. Sent at most once a
    /// `TOUCH_EVERY` unless `force`. Quick chats always require a fresh answer, even on shared browsers.
    async fn hold(&self, force: bool) -> R<()> {
        let unavailable = || if self.quick_chat { Err("The board could not confirm this chat's browser access.".into()) } else { Ok(()) };
        let Some(token) = &self.claim else { return unavailable() };
        if !force && !self.quick_chat && !self.is_single() && self.claimed_at.lock().expect("claimed").is_some_and(|t| t.elapsed() < TOUCH_EVERY) {
            return Ok(());
        }
        let Ok(c) = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(if self.trip { 300 } else { 90 })).build() else { return unavailable() };
        let id = super::http::enc(&self.id);
        let r = c
            .post(format!("http://localhost:{}/api/board-browsers/{id}/claim", self.port))
            .header("content-type", "application/json")
            .body(stringify(&json!({ "token": token })))
            .send()
            .await;
        let Ok(r) = r else { return unavailable() };
        if r.status().is_success() {
            *self.claimed_at.lock().expect("claimed") = Some(Instant::now());
            if let Some(single) = r.text().await.ok().and_then(|t| bjs::parse(&t)).and_then(|v| v.get("single").and_then(Value::as_bool)) {
                self.single.store(single, std::sync::atomic::Ordering::SeqCst);
            }
            return Ok(());
        }
        let text = r.text().await.unwrap_or_default();
        let why = bjs::parse(&text).and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string)).unwrap_or(text);
        if turn_refused(&why) {
            // Not this run's turn on a one-at-a-time browser: the board's words say what to do.
            return Err(why);
        }
        Err(format!("The board browser \"{}\" isn't available to this task right now: {why} Tell the user; don't use another browser in its place.", self.name))
    }

    /// Asks the daemon to start the browser when it isn't running.
    async fn ensure(&self) {
        let Ok(c) = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(45)).build() else { return };
        let id = super::http::enc(&self.id);
        // With the run's secret: the board starts it again only for a run granted this browser.
        let body = json!({ "token": self.claim.clone().unwrap_or_default() });
        let _ = c.post(format!("http://localhost:{}/api/board-browsers/{id}/ensure", self.port)).header("content-type", "application/json").body(stringify(&body)).send().await;
    }

    async fn ready_port(&self) -> Option<PortFile> {
        let pf = read_port_file(&self.dir).await?;
        port_matches(&pf, ms(2000)).await.then_some(pf)
    }

    async fn connect(&self) -> R<Arc<Cdp>> {
        let _g = self.connecting.lock().await;
        {
            let mut st = self.st();
            if let Some(c) = &st.cdp
                && !c.closed()
            {
                return Ok(c.clone());
            }
            st.cdp = None;
            st.current = None;
            st.tabs.values_mut().for_each(|t| {
                t.session = None;
                t.drawer = Default::default();
                t.log.gone();
            });
        }
        let pf = match self.ready_port().await {
            Some(pf) => pf,
            None => {
                // Not running (it crashed, or was closed): the daemon starts it again, then the new port is read.
                if self.claim.is_some() {
                    self.hold(true).await?;
                } else {
                    self.ensure().await;
                }
                self.ready_port().await.ok_or_else(|| self.not_running())?
            }
        };
        let (cdp, mut events) = Cdp::connect(pf.port, &pf.path).await.map_err(|_| self.not_running())?;
        let (c2, state, notes) = (Arc::downgrade(&cdp), self.state.clone(), self.notes.clone());
        tokio::spawn(async move {
            while let Some((method, params, session)) = events.recv().await {
                if method == "Page.javascriptDialogOpening"
                    && let Some(sid) = session.clone()
                {
                    // An alert or confirm would freeze the page: dismiss it (never confirm), and say so in the next answer.
                    let kind = params.get("type");
                    let accept = matches!(kind.and_then(Value::as_str), Some("alert" | "beforeunload"));
                    if let Some(c) = c2.upgrade() {
                        tokio::spawn(async move {
                            let _ = c.send("Page.handleJavaScriptDialog", json!({ "accept": accept }), Some(&sid), ms(30_000)).await;
                        });
                    }
                    let msg = match params.get("message") {
                        None | Some(Value::Null) => String::new(),
                        Some(v) => to_string(v),
                    };
                    notes.lock().expect("notes").push(format!(
                        "The page showed a {} dialog (\"{}\"); it was {}.",
                        show(kind),
                        head16(&msg, 200),
                        if accept { "closed" } else { "dismissed (cancelled)" }
                    ));
                }
                if method == "Page.frameNavigated" && params.pointer("/frame/parentId").is_none() {
                    let st = state.lock().expect("state");
                    st.tabs.values().filter(|t| session.is_some() && t.session == session).for_each(|t| t.drawer.page_changed());
                }
                if method == "Target.detachedFromTarget" {
                    let mut st = state.lock().expect("state");
                    let gone = params.get("sessionId").and_then(Value::as_str);
                    if st.current.as_ref().is_some_and(|c| gone == Some(c.1.as_str())) {
                        st.current = None;
                    }
                    st.tabs.values_mut().filter(|t| gone.is_some() && t.session.as_deref() == gone).for_each(|t| {
                        t.session = None;
                        t.log.gone();
                    });
                }
                page_log::heard(&state, c2.upgrade(), &method, &params, session.as_deref());
            }
        });
        self.st().cdp = Some(cdp.clone());
        Ok(cdp)
    }

    async fn send(&self, method: &str, params: Value, session: Option<&str>) -> R<Value> {
        let cdp = self.connect().await?;
        cdp.send(method, params, session, ms(30_000)).await.map_err(cdp_err)
    }

    async fn attach(&self, target: &str) -> R<(String, String)> {
        let open = self.st().tabs.get(target).and_then(|t| t.session.clone());
        if let Some(sid) = open {
            let cur = (target.to_string(), sid);
            self.st().current = Some(cur.clone());
            self.report_tab(target);
            return Ok(cur);
        }
        let r = self.send("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None).await?;
        let sid = r.get("sessionId").map(to_string).unwrap_or_else(|| "undefined".into());
        // Known before its events come: where the tab goes decides whether it is listened to.
        self.st().tabs.entry(target.to_string()).or_default().session = Some(sid.clone());
        let _ = self.send("Page.enable", json!({}), Some(&sid)).await;
        let cur = (target.to_string(), sid);
        self.st().current = Some(cur.clone());
        self.restore_look(&cur).await;
        self.settle_log(&cur).await;
        self.report_tab(target);
        Ok(cur)
    }

    /// Tells the board the tab this run works in now, for its ticket's web pages and live picture (only the tab's id, with
    /// the run's secret). On a shared browser only a tab of the
    /// run's own; on a one-at-a-time browser the run has its turn, so the tab it selected. Sent in the background: a
    /// board that can't be reached changes nothing for the run.
    fn report_tab(&self, target: &str) {
        let Some(token) = self.claim.clone() else { return };
        if !self.is_single() && !self.st().own.contains(target) {
            return;
        }
        let (port, id, target) = (self.port, super::http::enc(&self.id), target.to_string());
        tokio::spawn(async move {
            let Ok(c) = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build() else { return };
            let _ = c
                .post(format!("http://localhost:{port}/api/board-browsers/{id}/tab"))
                .header("content-type", "application/json")
                .body(stringify(&json!({ "token": token, "target": target })))
                .send()
                .await;
        });
    }

    async fn new_tab(&self, url: &str) -> R<(String, String)> {
        let cdp = self.connect().await?;
        let url = site_ok(url)?;
        // A page on this Mac is opened from an empty tab, so its log has it from the start.
        let here = page_log::is_here(&url);
        let r = cdp.send("Target.createTarget", json!({ "url": if here { "about:blank" } else { &url }, "background": true }), None, ms(30_000)).await.map_err(cdp_err)?;
        let target = r.get("targetId").map(to_string).unwrap_or_else(|| "undefined".into());
        self.st().own.insert(target.clone());
        let tab = self.attach(&target).await?;
        if here {
            self.skip_in_back(&tab).await;
            // A page that doesn't load shows Chrome's own page about it, as in a tab opened with the address.
            let _ = self.go(&tab, &url).await;
        }
        Ok(tab)
    }

    fn is_single(&self) -> bool {
        self.single.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The tab this run works in: the selected one, else a new tab of its own. On a shared browser only a tab this run
    /// opened counts (another run's tab is never used, even if it was selected before the browser became shared).
    async fn page(&self) -> R<(String, String)> {
        let cdp = self.connect().await?;
        let cur = {
            let mut st = self.st();
            if !self.is_single() && st.current.as_ref().is_some_and(|c| !st.own.contains(&c.0)) {
                st.current = None;
            }
            st.current.clone()
        };
        if let Some(c) = cur {
            if cdp.send("Target.getTargetInfo", json!({ "targetId": c.0 }), None, ms(30_000)).await.is_ok() {
                return Ok(c);
            }
            let mut st = self.st();
            st.own.remove(&c.0);
            st.current = None;
        }
        self.new_tab("about:blank").await
    }

    /// The page script's value (None: undefined). `timeout`: how long to wait for the page.
    async fn evaluate(&self, expression: &str, sid: &str, timeout: Duration) -> R<Option<Value>> {
        let cdp = self.connect().await?;
        let p = json!({ "expression": expression, "returnByValue": true, "awaitPromise": true, "userGesture": true });
        let r = cdp.send("Runtime.evaluate", p, Some(sid), timeout).await.map_err(cdp_err)?;
        if let Some(ex) = r.get("exceptionDetails").filter(|v| truthy(Some(v))) {
            let d = ex.get("exception").and_then(|e| e.get("description")).filter(|v| !v.is_null()).or_else(|| ex.get("text").filter(|v| !v.is_null()));
            let text = d.map(to_string).unwrap_or_else(|| "the page script failed".into());
            return Err(first_line(&text));
        }
        Ok(r.get("result").and_then(|x| x.get("value")).cloned())
    }

    async fn eval30(&self, expression: &str, sid: &str) -> R<Option<Value>> {
        self.evaluate(expression, sid, ms(30_000)).await
    }

    fn left(end: Instant) -> Duration {
        let rest = end.saturating_duration_since(Instant::now()).as_millis() as u64;
        ms(rest.clamp(500, 5000))
    }

    async fn wait_ready(&self, sid: &str) -> bool {
        let end = Instant::now() + LOAD_WAIT;
        sleep(150).await;
        while Instant::now() < end {
            if let Ok(Some(Value::String(s))) = self.evaluate("document.readyState", sid, Self::left(end)).await
                && s == "complete"
            {
                return true;
            }
            sleep(250).await;
        }
        false
    }

    async fn where_(&self, sid: &str) -> String {
        match self.evaluate("({ t: document.title, u: location.href })", sid, ms(5000)).await {
            Ok(v) => {
                let v = v.unwrap_or(Value::Null);
                let t = v.get("t").filter(|x| truthy(Some(x))).map(to_string).unwrap_or_else(|| "(no title)".into());
                format!("Page: {t}\nAddress: {}", show(v.get("u")))
            }
            Err(_) => "(The page is busy and didn't answer yet.)".into(),
        }
    }

    /// The page's address and title, or None when it doesn't answer.
    async fn page_info(&self, sid: &str) -> Option<(String, String)> {
        let v = self.evaluate("({ t: document.title, u: location.href })", sid, ms(5000)).await.ok()??;
        Some((v.get("u").and_then(Value::as_str)?.to_string(), v.get("t").and_then(Value::as_str).unwrap_or("").to_string()))
    }

    /// After opening a page: a line when the board's sign-in check (`sign_in.rs`) reads it as a login page.
    async fn sign_in_hint(&self, sid: &str) -> String {
        let Some((url, title)) = self.page_info(sid).await else { return String::new() };
        if ckanban_board::browsers::sign_in::classify_by_address(&url, &title) != Some(ckanban_board::browsers::sign_in::ByAddress::Known(ckanban_board::browsers::sign_in::PageSignIn::Out)) {
            return String::new();
        }
        let site = ckanban_board::browsers::sign_in::site_name(ckanban_board::browsers::sign_in::site_of(&url).as_deref());
        if self.claim.is_some() && (!self.quick_chat || self.trip) {
            format!("\n(This is a sign-in page for {site}. If the task can't go on without signing in, call browser_ask_sign_in and wait for the user; don't sign in yourself.)")
        } else {
            format!("\n(This is a sign-in page for {site}. Don't sign in yourself: if the task can't go on without it, say so in your reply.)")
        }
    }

    /// The run's tab in a live browser: (targetId, sessionId) when it still exists, without opening a new one.
    async fn live_tab(&self) -> Option<(String, String)> {
        let cdp = self.connect().await.ok()?;
        let cur = self.st().current.clone()?;
        cdp.send("Target.getTargetInfo", json!({ "targetId": cur.0 }), None, ms(5000)).await.ok()?;
        Some(cur)
    }

    /// `browser_ask_sign_in`: asks the user to sign in (the board shows the task's banner) and waits for one call's
    /// time. Done: the page is reloaded (or opened again in a new tab when the browser restarted with its window) and
    /// the run carries on. Ran out (30 minutes): the run is told to stop as needing the user.
    async fn ask_sign_in(&self, a: &Value) -> R<String> {
        let Some(token) = &self.claim else {
            return Err(format!("This browser can't pause to ask for a sign-in here. Don't sign in yourself: say in your reply which site needs a sign-in in the board browser \"{}\".", self.name));
        };
        let tab = self.live_tab().await;
        // The user gets a normal page in the window, and nothing draws it meanwhile.
        self.stop_drawing();
        let normal = match &tab {
            // The user is asked even when this fails.
            Some(t) if self.look_of(&t.0) != look::Look::default() && self.set_look(t, look::Look::default()).await.is_ok() => " Your tab is back to its normal size and look.",
            _ => "",
        };
        if let Some(t) = &tab {
            self.stop_asked_log(t).await;
        }
        let url = match &tab {
            Some(t) => self.page_info(&t.1).await.map(|(u, _)| u),
            None => None,
        };
        let site = a.get("site").and_then(Value::as_str).map(str::to_string);
        let wait = std::env::var("CKANBAN_SIGN_IN_WAIT_MS").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(SIGN_IN_WAIT_MS).min(SIGN_IN_WAIT_MS);
        let unreachable = || format!("The board didn't answer, so the user couldn't be asked. Don't sign in yourself: stop and say in your reply which site needs a sign-in in the board browser \"{}\".", self.name);
        let c = reqwest::Client::builder().no_proxy().timeout(ms(wait + 60_000)).build().map_err(|_| unreachable())?;
        let id = super::http::enc(&self.id);
        let r = c
            .post(format!("http://localhost:{}/api/board-browsers/{id}/sign-in-pause", self.port))
            .header("content-type", "application/json")
            .body(stringify(&json!({ "token": token, "site": site, "url": url, "waitMs": wait })))
            .send()
            .await
            .map_err(|_| unreachable())?;
        let ok = r.status().is_success();
        let body = r.text().await.ok().and_then(|t| bjs::parse(&t)).unwrap_or(Value::Null);
        if !ok {
            let why = body.get("error").and_then(Value::as_str).unwrap_or("the board refused");
            return Err(format!("The user couldn't be asked: {why} Don't sign in yourself: say in your reply which site needs a sign-in in the board browser \"{}\".", self.name));
        }
        let site_name = body.get("siteName").and_then(Value::as_str).unwrap_or("the site").to_string();
        let browser = body.get("browser").and_then(Value::as_str).unwrap_or(&self.name).to_string();
        let mins = (body.get("waitedMs").and_then(Value::as_f64).unwrap_or(0.0) / 60_000.0).floor() as u64;
        match body.get("state").and_then(Value::as_str) {
            Some("waiting") => Ok(format!(
                "Still waiting for the user to sign in to {site_name} in the board browser \"{browser}\" ({mins} min so far). The task's page shows them a Sign in button. Call browser_ask_sign_in again now to keep waiting; don't use this browser or do other work meanwhile.{normal}"
            )),
            Some("done") => {
                // The window may have restarted Chrome: connect again and find the tab, else open the page anew.
                let _ = self.hold(true).await;
                let back = body.get("url").and_then(Value::as_str).map(str::to_string);
                let (what, sid) = match self.live_tab().await {
                    Some(t) => {
                        // Told again for the ticket's web pages and live picture (a new tab is told when it attaches).
                        self.report_tab(&t.0);
                        let _ = self.send("Page.reload", json!({}), Some(&t.1)).await;
                        ("Reloaded your page.", Some(t.1))
                    }
                    None => match back.as_deref().map(site_ok) {
                        Some(Ok(u)) => match self.new_tab(&u).await {
                            Ok(t) => ("Your tab had closed, so the sign-in page's address was opened again in a new tab of your own.", Some(t.1)),
                            Err(_) => ("Your tab had closed and it couldn't be opened again: open the page again.", None),
                        },
                        _ => ("Your tab had closed: open the page again.", None),
                    },
                };
                let place = match &sid {
                    Some(sid) => {
                        self.wait_ready(sid).await;
                        format!("\n{}{}", self.where_(sid).await, self.sign_in_hint(sid).await)
                    }
                    None => String::new(),
                };
                Ok(format!("The user finished signing in to {site_name}. {what}{normal}{place}\nCarry on with the task. If the page still asks for a sign-in, call browser_ask_sign_in again."))
            }
            _ if self.trip => Ok(format!(
                "Nobody signed in to {site_name} in the board browser \"{browser}\" within 30 minutes. Stop now and don't try other ways in: end with a report that says this visit needs a sign-in to {site_name} in the board browser \"{browser}\"."
            )),
            _ => Ok(format!(
                "Nobody signed in to {site_name} in the board browser \"{browser}\" within 30 minutes. Stop now and don't try other ways in: end your run as blocked (needs the user), saying in plain words that the task needs a sign-in to {site_name} in the board browser \"{browser}\" (Browsers, Sign in to a site) and should be run again after that."
            )),
        }
    }

    /// The open tabs, by number.
    async fn tabs(&self) -> R<Vec<Open>> {
        let r = self.send("Target.getTargets", json!({}), None).await?;
        let list = r.get("targetInfos").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut st = self.st();
        let mut open: Vec<Open> = list
            .iter()
            // Not the tab that fetches a saved password for the user's own page.
            .filter(|t| t.get("type").and_then(Value::as_str) == Some("page") && !is_helper(&show(t.get("url"))))
            .map(|t| {
                let target = show(t.get("targetId"));
                Open { number: st.numbers.of(&target), target, title: t.get("title").map(to_string).unwrap_or_default(), url: show(t.get("url")) }
            })
            .collect();
        open.sort_by_key(|t| t.number);
        Ok(open)
    }

    /// Where to click an element, and whether the click reaches it (click-point.js).
    async fn point(&self, a: &Value, sid: &str) -> R<Value> {
        let js = format!("(() => {{{PAGE_LIB}\nconst el = ckEl({}, {});\n{CLICK_JS}}})()", q(&or_null(a, "ref")), q(&or_null(a, "selector")));
        Ok(self.eval30(&js, sid).await?.unwrap_or(Value::Null))
    }

    async fn key(&self, spec: &str, sid: &str) -> R<()> {
        let cdp = self.connect().await?;
        let k = key_event(spec)?;
        let mut down = Map::new();
        down.insert("type".into(), json!(if k.text.is_some() { "keyDown" } else { "rawKeyDown" }));
        let mut base = Map::new();
        base.insert("modifiers".into(), json!(k.modifiers));
        base.insert("key".into(), json!(k.key));
        base.insert("windowsVirtualKeyCode".into(), json!(k.code));
        base.insert("nativeVirtualKeyCode".into(), json!(k.code));
        down.extend(base.clone());
        if let Some(t) = &k.text {
            down.insert("text".into(), json!(t));
            down.insert("unmodifiedText".into(), json!(t));
        }
        cdp.send("Input.dispatchKeyEvent", Value::Object(down), Some(sid), ms(30_000)).await.map_err(cdp_err)?;
        let mut up = Map::new();
        up.insert("type".into(), json!("keyUp"));
        up.extend(base);
        cdp.send("Input.dispatchKeyEvent", Value::Object(up), Some(sid), ms(30_000)).await.map_err(cdp_err)?;
        Ok(())
    }

    /// One tool: its text, or (screenshot) its content blocks.
    async fn run(&self, name: &str, a: &Value) -> R<Value> {
        let text = |s: String| Ok(Value::String(s));
        match name {
            "browser_tabs" => {
                let action = match a.get("action") {
                    None | Some(Value::Null) => "list".to_string(),
                    Some(v) => to_string(v),
                };
                if action == "new" {
                    let url = if truthy(a.get("url")) { to_string(&a["url"]) } else { "about:blank".into() };
                    let s = self.new_tab(&url).await?;
                    if truthy(a.get("url")) {
                        self.wait_ready(&s.1).await;
                        self.draw_on(&s);
                    }
                    return text(format!("Opened a new tab of your own.\n{}", self.where_(&s.1).await));
                }
                let list = self.tabs().await?;
                let current = self.st().current.as_ref().map(|c| c.0.clone());
                let pick = || -> R<&Open> {
                    let found = match a.get("index") {
                        None => list.iter().find(|t| Some(&t.target) == current.as_ref()),
                        Some(v) => {
                            let i = number(Some(v));
                            list.iter().find(|t| t.number as f64 == i)
                        }
                    };
                    found.ok_or_else(|| "no tab with that number: call browser_tabs with action list".into())
                };
                if action == "select" {
                    let tab = pick()?;
                    let url = &tab.url;
                    if !(url.starts_with("http:") || url.starts_with("https:") || url.starts_with("about:blank")) {
                        return Err("Only web page tabs can be used.".into());
                    }
                    if let Err(e) = tab_usable(self.is_single(), self.st().own.contains(&tab.target)) {
                        return Err(e.into());
                    }
                    let s = self.attach(&tab.target).await?;
                    return text(format!("Working in tab {} now.\n{}", tab.number, self.where_(&s.1).await));
                }
                if action == "close" {
                    let t = pick()?.target.clone();
                    if !self.st().own.contains(&t) {
                        return Err("That tab wasn't opened by this task: leave it open.".into());
                    }
                    self.send("Target.closeTarget", json!({ "targetId": t }), None).await?;
                    let mut st = self.st();
                    st.own.remove(&t);
                    st.tabs.remove(&t);
                    if st.current.as_ref().is_some_and(|c| c.0 == t) {
                        st.current = None;
                    }
                    return text("Closed your tab.".into());
                }
                if list.is_empty() {
                    return text("No tabs are open.".into());
                }
                let st = self.st();
                let cur = st.current.as_ref().map(|c| c.0.as_str());
                let single = self.is_single();
                text(
                    list.iter()
                        .map(|t| {
                            let title = if t.title.is_empty() { "(no title)" } else { &t.title };
                            let yours = tab_mark(single, st.own.contains(&t.target));
                            let here = if Some(t.target.as_str()) == cur { " (current)" } else { "" };
                            format!("{}: {title} - {}{yours}{here}", t.number, t.url)
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            }
            "browser_navigate" => {
                let url = site_ok(&str_or_empty(a, "url"))?;
                let want = look::Asked::from(a)?;
                let s = self.page().await?;
                // Before the page loads, so it starts at that size.
                self.change_look(&s, want).await?;
                let r = self.go(&s, &url).await?;
                if let Some(e) = r.get("errorText").filter(|v| truthy(Some(v))) {
                    return Err(format!("couldn't open {url}: {}", to_string(e)));
                }
                let ready = self.wait_ready(&s.1).await;
                self.draw_on(&s);
                let elsewhere = ckanban_board::browsers::board_browsers::signed_in_elsewhere(&url, &self.signed_in).map(|h| format!("\n{h}")).unwrap_or_default();
                let hint = self.sign_in_hint(&s.1).await;
                text(format!("{}{}{elsewhere}{hint}", self.where_(&s.1).await, if ready { "" } else { "\n(Still loading: use browser_wait_for.)" }))
            }
            "browser_ask_sign_in" => self.ask_sign_in(a).await.map(Value::String),
            "browser_navigate_back" => {
                let s = self.page().await?;
                self.go_back(&s).await?;
                self.wait_ready(&s.1).await;
                self.draw_on(&s);
                text(self.where_(&s.1).await)
            }
            "browser_snapshot" => {
                let s = self.page().await?;
                let body = self.eval30(SNAPSHOT_JS, &s.1).await?;
                let body = body.filter(|v| truthy(Some(v))).map(|v| to_string(&v)).unwrap_or_else(|| "(the page shows nothing yet)".into());
                text(format!("{}\n\n{body}", self.where_(&s.1).await))
            }
            "browser_click" => {
                let s = self.page().await?;
                let cdp = self.connect().await?;
                let p = self.point(a, &s.1).await?;
                let (x, y) = (p.get("x").cloned().unwrap_or(Value::Null), p.get("y").cloned().unwrap_or(Value::Null));
                let count = if truthy(a.get("doubleClick")) { 2 } else { 1 };
                self.draw_for_press(&cdp, &s).await;
                // A tab in the background draws no frames, and Chrome keeps the answer to a mouse move back for the next
                // one (5 seconds at most). The press hands the move to the page first, so don't wait long for its answer.
                let moved = cdp.send("Input.dispatchMouseEvent", json!({ "type": "mouseMoved", "x": x, "y": y }), Some(&s.1), ms(30_000));
                if let Ok(r) = tokio::time::timeout(ms(50), moved).await {
                    r.map_err(cdp_err)?;
                }
                // A frame with a process of its own gets the press in its own session (frame.rs).
                let spot = frame::spot(&cdp, &s.1, x.as_f64().unwrap_or(0.0), y.as_f64().unwrap_or(0.0)).await;
                let mut unsure = spot.unsure && self.look_of(&s.0).sized();
                let press = |kind: &str| json!({ "type": kind, "x": spot.x, "y": spot.y, "button": "left", "clickCount": count });
                for kind in ["mousePressed", "mouseReleased"] {
                    let sent = cdp.send("Input.dispatchMouseEvent", press(kind), Some(spot.session.as_deref().unwrap_or(&s.1)), ms(30_000)).await;
                    match sent {
                        Ok(_) => {}
                        // The frame went away meanwhile, maybe by this click.
                        Err(_) if spot.session.is_some() => unsure = true,
                        Err(e) => return Err(cdp_err(e)),
                    }
                }
                spot.close(&cdp).await;
                self.draw_on(&s);
                sleep(400).await;
                let said = if unsure && missed(&p).is_none() { MAYBE_NOT_IN_FRAME.to_string() } else { click_said(&p) };
                text(format!("{said}\n{}", self.where_(&s.1).await))
            }
            "browser_hover" => {
                let s = self.page().await?;
                let cdp = self.connect().await?;
                let p = self.point(a, &s.1).await?;
                let to = json!({ "type": "mouseMoved", "x": or_null(&p, "x"), "y": or_null(&p, "y") });
                // A hidden tab gets the move with its next frame (see browser_click), and there is no press to hand it
                // over: draw the tab meanwhile.
                let drawing = self.draw_during(&s);
                cdp.send("Input.dispatchMouseEvent", to, Some(&s.1), ms(30_000)).await.map_err(cdp_err)?;
                drop(drawing);
                self.draw_on(&s);
                sleep(400).await;
                text(format!("{}\n{}", hover_said(&p), self.where_(&s.1).await))
            }
            "browser_page_log" => self.page_log(a).await.map(Value::String),
            "browser_type" => {
                let s = self.page().await?;
                let js = format!(
                    "(() => {{{PAGE_LIB}\nconst el = ckEl({}, {});\nel.scrollIntoView({{ block: \"center\" }}); el.focus();\nif (\"select\" in el && typeof el.select === \"function\") el.select();\nelse if (el.isContentEditable) {{ const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); }}\n}})()",
                    q(&or_null(a, "ref")),
                    q(&or_null(a, "selector"))
                );
                self.eval30(&js, &s.1).await?;
                self.send("Input.insertText", json!({ "text": str_or_empty(a, "text") }), Some(&s.1)).await?;
                let submit = truthy(a.get("submit"));
                if submit {
                    self.key("Enter", &s.1).await?;
                }
                self.draw_on(&s);
                sleep(200).await;
                text(format!("Typed.{}", if submit { " Pressed Enter." } else { "" }))
            }
            "browser_press_key" => {
                let s = self.page().await?;
                self.key(&str_or_empty(a, "key"), &s.1).await?;
                self.draw_on(&s);
                sleep(200).await;
                text(format!("Pressed {}.", show(a.get("key"))))
            }
            "browser_select_option" => {
                let s = self.page().await?;
                let want: Vec<Value> = a.get("values").and_then(Value::as_array).map(|v| v.iter().map(|x| Value::String(to_string(x))).collect()).unwrap_or_default();
                let js = format!(
                    "(() => {{{PAGE_LIB}\nconst el = ckEl({}, {});\nconst want = {};\nlet n = 0;\nfor (const o of el.options || []) {{ o.selected = want.includes(o.value) || want.includes(o.text.trim()); if (o.selected) n++; }}\nel.dispatchEvent(new Event(\"input\", {{ bubbles: true }})); el.dispatchEvent(new Event(\"change\", {{ bubbles: true }}));\nreturn n;\n}})()",
                    q(&or_null(a, "ref")),
                    q(&or_null(a, "selector")),
                    q(&Value::Array(want))
                );
                let n = self.eval30(&js, &s.1).await?;
                text(if truthy(n.as_ref()) { format!("Selected {} option(s).", show(n.as_ref())) } else { "No option matched.".into() })
            }
            "browser_evaluate" => {
                let s = self.page().await?;
                let f = str_or_empty(a, "function");
                let call = if truthy(a.get("ref")) {
                    format!("(() => {{{PAGE_LIB}\nreturn ({f})(ckEl({}, null));}})()", q(&a["ref"]))
                } else {
                    format!("({f})()")
                };
                let drawing = self.draw_during(&s);
                let v = self.eval30(&call, &s.1).await.map_err(script_err);
                drop(drawing);
                self.draw_on(&s);
                let v = v?;
                let t = match v {
                    None => "undefined".to_string(),
                    Some(v) => pretty1(&v),
                };
                let n = len16(&t);
                text(if n > RESULT_MAX { format!("{}\n… (cut, {n} characters in all)", head16(&t, RESULT_MAX)) } else { t })
            }
            "browser_wait_for" => {
                let s = self.page().await?;
                let _drawing = self.draw_during(&s);
                let has = |k: &str| a.get(k).is_some();
                if has("time") && !has("text") && !has("textGone") && !has("selector") {
                    let (secs, said) = wait_time(number(a.get("time")));
                    tokio::time::sleep(Duration::from_secs_f64(secs)).await;
                    return text(said);
                }
                let mut t = number(a.get("timeout"));
                if t.is_nan() || t == 0.0 {
                    t = 30.0;
                }
                let end = Instant::now() + Duration::from_secs_f64(t.clamp(1.0, WAIT_MAX));
                let part = |k: &str, f: &dyn Fn(String) -> String| if has(k) { f(q(&Value::String(to_string(&a[k])))) } else { "true".into() };
                let check = format!(
                    "(() => {{ const t = document.body ? document.body.innerText : \"\";\n  return {}\n    && {}\n    && {}; }})()",
                    part("text", &|x| format!("t.includes({x})")),
                    part("textGone", &|x| format!("!t.includes({x})")),
                    part("selector", &|x| format!("!!document.querySelector({x})")),
                );
                while Instant::now() < end {
                    if let Ok(v) = self.evaluate(&check, &s.1, Self::left(end)).await
                        && truthy(v.as_ref())
                    {
                        return text(format!("Ready.\n{}", self.where_(&s.1).await));
                    }
                    sleep(400).await;
                }
                Err("Timed out waiting. Take a browser_snapshot to see what the page shows.".into())
            }
            "browser_take_screenshot" => {
                let want = look::Asked::from(a)?;
                let s = self.page().await?;
                if self.change_look(&s, want).await? {
                    // The page's own scripts get a moment to lay it out at the new size.
                    self.draw_on(&s);
                    sleep(300).await;
                }
                let mut opts = Map::new();
                opts.insert("format".into(), json!("png"));
                if truthy(a.get("fullPage")) {
                    let m = self.send("Page.getLayoutMetrics", json!({}), Some(&s.1)).await?;
                    let size = m.get("cssContentSize").filter(|v| !v.is_null()).or_else(|| m.get("contentSize")).cloned().unwrap_or(Value::Null);
                    let h = number(size.get("height"));
                    opts.insert("captureBeyondViewport".into(), json!(true));
                    opts.insert(
                        "clip".into(),
                        json!({ "x": 0, "y": 0, "width": size.get("width").cloned().unwrap_or(Value::Null), "height": if h.is_nan() { Value::Null } else { json!(h.min(16_000.0)) }, "scale": 1 }),
                    );
                }
                let r = self.send("Page.captureScreenshot", Value::Object(opts), Some(&s.1)).await?;
                let data = r.get("data").map(to_string).unwrap_or_default();
                if !self.quick_chat {
                    std::fs::create_dir_all(&self.out).map_err(|e| e.to_string())?;
                }
                let name = if truthy(a.get("filename")) { shot_name(&to_string(&a["filename"])) } else { format!("{}-{}.png", self.id, now_iso().replace([':', '.'], "-")) };
                let file = self.out.join(name);
                use base64::Engine;
                let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).unwrap_or_default();
                std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
                Ok(json!([{ "type": "image", "data": data, "mimeType": "image/png" }, { "type": "text", "text": format!("Saved to {}", file.display()) }]))
            }
            "browser_file_upload" => {
                let s = self.page().await?;
                let paths: Vec<String> = a.get("paths").and_then(Value::as_array).map(|v| v.iter().map(to_string).collect()).unwrap_or_default();
                for p in &paths {
                    if !Path::new(p).is_absolute() || !Path::new(p).exists() {
                        return Err(format!("no file at {p}"));
                    }
                }
                let expr = format!("(() => {{{PAGE_LIB}\nreturn ckEl({}, {});}})()", q(&or_null(a, "ref")), q(&or_null(a, "selector")));
                let r = self.send("Runtime.evaluate", json!({ "expression": expr }), Some(&s.1)).await?;
                let ex = r.get("exceptionDetails").filter(|v| truthy(Some(v)));
                let object = r.get("result").and_then(|x| x.get("objectId")).filter(|v| truthy(Some(v))).cloned();
                if ex.is_some() || object.is_none() {
                    let d = ex.and_then(|e| e.get("exception")).and_then(|e| e.get("description")).filter(|v| !v.is_null()).map(to_string);
                    return Err(first_line(&d.unwrap_or_else(|| "element not found".into())));
                }
                self.send("DOM.setFileInputFiles", json!({ "files": paths, "objectId": object }), Some(&s.1)).await?;
                text(format!("Added {} file(s).", paths.len()))
            }
            _ => Err(format!("unknown tool {name}")),
        }
    }

    async fn call(&self, name: &str, args: Option<&Value>) -> Value {
        if (self.quick_chat && !self.trip && name == "browser_ask_sign_in") || !tools().iter().any(|t| t.get("name").and_then(Value::as_str) == Some(name)) {
            return json!({ "content": [{ "type": "text", "text": format!("unknown tool {name}") }], "isError": true });
        }
        let empty = json!({});
        let a = match args {
            Some(v @ (Value::Object(_) | Value::Array(_))) => v,
            _ => &empty,
        };
        let out = match self.hold(false).await {
            Ok(()) => self.run(name, a).await,
            Err(e) => Err(e),
        };
        match out {
            Ok(out) => {
                let mut content = match out {
                    Value::String(s) => vec![json!({ "type": "text", "text": s })],
                    Value::Array(v) => v,
                    other => vec![other],
                };
                content.extend(self.look_said());
                let notes: Vec<String> = self.notes.lock().expect("notes").drain(..).collect();
                if !notes.is_empty() {
                    content.push(json!({ "type": "text", "text": notes.join("\n") }));
                }
                content.extend(self.errors_said());
                json!({ "content": content })
            }
            Err(e) => {
                // A dropped connection (Chrome restarted): the next call connects again.
                let mut st = self.st();
                if st.cdp.as_ref().is_some_and(|c| c.closed()) {
                    st.cdp = None;
                }
                drop(st);
                let mut content = vec![json!({ "type": "text", "text": e })];
                content.extend(self.look_said());
                content.extend(self.errors_said());
                json!({ "content": content, "isError": true })
            }
        }
    }

    async fn handle(&self, msg: &Value) -> Option<Value> {
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let reply = |result: Value| Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        let params = msg.get("params");
        match msg.get("method").and_then(Value::as_str) {
            Some("initialize") => {
                let asked = params.and_then(|p| p.get("protocolVersion")).and_then(Value::as_str);
                let v = asked.filter(|a| PROTOCOL_VERSIONS.contains(a)).unwrap_or(PROTOCOL_VERSIONS[0]);
                reply(json!({
                    "protocolVersion": v,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": format!("browser-{}", self.id), "version": super::VERSION },
                    "instructions": format!("Tools for the board browser \"{}\": a Chrome the board keeps with its own saved logins, separate from the user's Chrome. Work in a tab of your own; never close tabs you didn't open.", self.name),
                }))
            }
            Some("ping") => reply(json!({})),
            Some("tools/list") => {
                let list: Vec<Value> = tools()
                    .iter()
                    .filter(|t| !self.quick_chat || self.trip || t["name"] != "browser_ask_sign_in")
                    .map(|t| {
                        json!({ "name": t["name"], "description": format!("{} (Board browser \"{}\".)", show(t.get("description")), self.name), "inputSchema": t["inputSchema"] })
                    })
                    .collect();
                reply(json!({ "tools": list }))
            }
            Some("tools/call") => {
                let name = match params.and_then(|p| p.get("name")) {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => to_string(v),
                };
                reply(self.call(&name, params.and_then(|p| p.get("arguments"))).await)
            }
            _ => {
                if id.is_null() {
                    return None;
                }
                let m = show(msg.get("method"));
                Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("method not found: {m}") } }))
            }
        }
    }

    /// The run ended: close the tabs this run opened (never others), then let go of the browser.
    async fn end(&self) {
        self.stop_drawing();
        let (cdp, own) = {
            let mut st = self.st();
            (st.cdp.take(), st.own.iter().cloned().collect::<Vec<_>>())
        };
        if let Some(c) = cdp
            && !c.closed()
        {
            if !own.is_empty() && !self.pages.is_empty() {
                self.save_pages(&c, &own).await;
            }
            let closes = own.iter().map(|t| c.send("Target.closeTarget", json!({ "targetId": t }), None, ms(3000)));
            futures_util::future::join_all(closes).await;
            c.close();
        }
    }
}

impl BrowserMcp {
    /// Saves the addresses of this run's own tabs (in the browser's tab order) for the next run, in each `--pages`
    /// folder. Only addresses, cleaned of what may carry a secret; a failure just means nothing is offered next time.
    async fn save_pages(&self, c: &Cdp, own: &[String]) {
        let Ok(r) = c.send("Target.getTargets", json!({}), None, ms(2000)).await else { return };
        let urls: Vec<String> = r
            .get("targetInfos")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|t| t.get("type").and_then(Value::as_str) == Some("page"))
            .filter(|t| t.get("targetId").and_then(Value::as_str).is_some_and(|id| own.iter().any(|o| o == id)))
            .filter_map(|t| t.get("url").and_then(Value::as_str).map(str::to_string))
            .collect();
        let now = ckanban_core::time::now_ms() as u64;
        for dir in &self.pages {
            let _ = last_pages::save(dir, &self.id, &urls, now);
        }
    }
}

/// Whether a tab may be selected: on a one-at-a-time browser any tab (the run has its turn); on a shared one only a
/// tab this run opened.
fn tab_usable(single: bool, own: bool) -> Result<(), &'static str> {
    if single || own {
        Ok(())
    } else {
        Err("That tab belongs to another task or to the board: this browser is shared, so work only in tabs you opened. Open your own with browser_tabs action \"new\" (or browser_navigate).")
    }
}

/// How the tab list marks a tab: yours, or (on a shared browser) not usable.
fn tab_mark(single: bool, own: bool) -> &'static str {
    match (own, single) {
        (true, _) => " (yours)",
        (false, true) => "",
        (false, false) => " (another task's or the board's: not usable)",
    }
}

/// The board refused a claim because it isn't this run's turn on a one-at-a-time browser (its text says what to do).
fn turn_refused(why: &str) -> bool {
    // Also the user's window (open for a sign-in): the board's words say to wait and try again.
    why.contains("one task at a time") || why.contains("signing in to a site in this browser's window")
}

fn tools() -> &'static Vec<Value> {
    static T: std::sync::OnceLock<Vec<Value>> = std::sync::OnceLock::new();
    T.get_or_init(|| serde_json::from_str(TOOLS_JSON).expect("tools.json"))
}

fn now_iso() -> String {
    ckanban_core::time::iso(ckanban_core::time::now_ms())
}

/// The screenshot's file name from `filename`: node's basename, runs of other than `[\w.-]` made "-", ".png" at the end.
fn shot_name(f: &str) -> String {
    let trimmed = f.trim_end_matches('/');
    let base = trimmed.rsplit('/').next().unwrap_or("");
    let mut s = String::new();
    let mut run = false;
    for c in base.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' {
            s.push(c);
            run = false;
        } else if !run {
            s.push('-');
            run = true;
        }
    }
    if s.len() >= 4 && s[s.len() - 4..].eq_ignore_ascii_case(".png") {
        s.truncate(s.len() - 4);
    }
    s + ".png"
}

/// Every value of a repeatable `--name <value>`.
fn args_all(argv: &[String], name: &str) -> Vec<String> {
    let flag = format!("--{name}");
    argv.windows(2).filter(|w| w[0] == flag).map(|w| w[1].clone()).collect()
}

fn arg<'a>(argv: &'a [String], name: &str) -> Option<&'a str> {
    let i = argv.iter().position(|a| a == &format!("--{name}"))?;
    argv.get(i + 1).map(String::as_str)
}

/// `serveBrowserMcp(argv)`.
pub fn run(argv: &[String]) -> u8 {
    let (Some(id), Some(dir)) = (arg(argv, "id"), arg(argv, "dir")) else {
        eprintln!("{USAGE}");
        return 1;
    };
    let out = arg(argv, "out").map(PathBuf::from).unwrap_or_else(|| join_norm(dir, &["..", "..", "browser-files", id]));
    let mcp = Arc::new(BrowserMcp {
        id: id.into(),
        name: arg(argv, "name").unwrap_or(id).into(),
        dir: dir.into(),
        out,
        port: super::board_port(),
        claim: arg(argv, "claim").filter(|t| !t.is_empty()).map(str::to_string),
        quick_chat: argv.iter().any(|a| a == "--quick-chat"),
        trip: argv.iter().any(|a| a == "--trip"),
        single: std::sync::atomic::AtomicBool::new(argv.iter().any(|a| a == "--single")),
        signed_in: arg(argv, "signed-in").and_then(|t| serde_json::from_str(t).ok()).unwrap_or(Value::Null),
        claimed_at: Mutex::new(None),
        state: Arc::new(Mutex::new(State { cdp: None, own: HashSet::new(), numbers: Numbers::default(), current: None, tabs: HashMap::new(), draw: None })),
        pages: args_all(argv, "pages").into_iter().filter(|p| !p.is_empty()).map(PathBuf::from).collect(),
        notes: Arc::new(Mutex::new(Vec::new())),
        connecting: tokio::sync::Mutex::new(()),
    });
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("ckanban: {e}");
            return 1;
        }
    };
    rt.block_on(serve(mcp));
    0
}

async fn finish(mcp: &BrowserMcp) {
    let _ = tokio::time::timeout(ms(4000), mcp.end()).await;
}

async fn serve(mcp: Arc<BrowserMcp>) {
    use tokio::signal::unix::{SignalKind, signal};
    // Claude Code ends a tool server with a signal (not only by closing its input): close this run's tabs either way.
    let m2 = mcp.clone();
    tokio::spawn(async move {
        let (Ok(mut a), Ok(mut b), Ok(mut c)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup())) else { return };
        tokio::select! { _ = a.recv() => {}, _ = b.recv() => {}, _ = c.recv() => {} }
        finish(&m2).await;
        std::process::exit(0);
    });
    let stdout = Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    let write = move |v: Value| {
        let o = stdout.clone();
        async move {
            let line = stringify(&v) + "\n";
            let mut o = o.lock().await;
            let _ = o.write_all(line.as_bytes()).await;
            let _ = o.flush().await;
        }
    };
    let mut pending = Vec::new();
    let handle = |line: &str, pending: &mut Vec<tokio::task::JoinHandle<()>>| {
        if bjs::trim(line).is_empty() {
            return;
        }
        let Some(msg) = bjs::parse(line) else {
            pending.push(tokio::spawn(write(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" } }))));
            return;
        };
        let msgs = match msg {
            Value::Array(v) => v,
            m => vec![m],
        };
        for m in msgs {
            let (mcp, w) = (mcp.clone(), write.clone());
            pending.push(tokio::spawn(async move {
                if let Some(r) = mcp.handle(&m).await {
                    w(r).await;
                }
            }));
        }
    };
    let mut stdin = tokio::io::stdin();
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let n = match stdin.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
        while let Some(nl) = buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buf.drain(..=nl).collect();
            handle(&String::from_utf8_lossy(&line[..line.len() - 1]), &mut pending);
        }
    }
    let rest = String::from_utf8_lossy(&buf).into_owned();
    handle(&rest, &mut pending);
    for p in pending {
        let _ = p.await;
    }
    finish(&mcp).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_like_bun() {
        assert_eq!(key_event("Enter").unwrap(), Key { modifiers: 0, key: "Enter".into(), code: 13, text: Some("\r".into()) });
        assert_eq!(key_event("Meta+a").unwrap(), Key { modifiers: 4, key: "a".into(), code: 65, text: None });
        assert_eq!(key_event("x").unwrap(), Key { modifiers: 0, key: "x".into(), code: 88, text: Some("x".into()) });
        assert_eq!(key_event("Shift+x").unwrap(), Key { modifiers: 8, key: "X".into(), code: 88, text: Some("X".into()) });
        assert!(key_event("Hyper+x").is_err());
        assert_eq!(key_event("").unwrap_err(), "give a key, like Enter or Meta+A");
        assert_eq!(key_event("F13").unwrap_err(), "unknown key F13");
    }

    #[test]
    fn sites() {
        assert_eq!(site_ok("example.com").unwrap(), "https://example.com/");
        assert_eq!(site_ok(" about:blank ").unwrap(), "about:blank");
        assert_eq!(site_ok("file:///etc/passwd").unwrap_err(), "only http and https pages can be opened");
        assert_eq!(site_ok("http://").unwrap_err(), "not a web address: http://");
    }

    #[test]
    fn json_indent_one() {
        assert_eq!(pretty1(&json!({ "a": [1, {}], "b": "x:,{" , "c": [] })), "{\n \"a\": [\n  1,\n  {}\n ],\n \"b\": \"x:,{\",\n \"c\": []\n}");
        assert_eq!(pretty1(&json!("s")), "\"s\"");
    }

    #[test]
    fn shared_browsers_use_only_their_own_tabs() {
        // Shared: only a tab this run opened can be selected; the list marks the others not usable.
        assert!(tab_usable(false, true).is_ok());
        assert!(tab_usable(false, false).unwrap_err().contains("belongs to another task"));
        assert_eq!(tab_mark(false, true), " (yours)");
        assert_eq!(tab_mark(false, false), " (another task's or the board's: not usable)");
        // One task at a time: the holder may use any tab (WhatsApp Web's own tab).
        assert!(tab_usable(true, false).is_ok());
        assert_eq!(tab_mark(true, false), "");
        assert!(turn_refused(&ckanban_board::browsers::board_browsers::not_your_turn("WhatsApp", "wa", false)));
        assert!(turn_refused(&ckanban_board::browsers::board_browsers::not_your_turn("WhatsApp", "wa", true)));
        assert!(turn_refused(ckanban_board::browsers::board_browsers::SIGNING_IN));
    }

    #[test]
    fn a_wait_says_when_it_was_cut() {
        assert_eq!(wait_time(300.0), (120.0, "Waited 120s of the 300s you asked for. Call again for the rest.".into()));
        assert_eq!(wait_time(120.0), (120.0, "Waited 120s.".into()));
        assert_eq!(wait_time(8.0), (8.0, "Waited 8s.".into()));
        assert_eq!(wait_time(2.5), (2.5, "Waited 2.5s.".into()));
        assert_eq!(wait_time(-1.0), (0.0, "Waited 0s.".into()));
        assert_eq!(wait_time(f64::NAN), (0.0, "Waited 0s.".into()));
    }

    /// The real connection's own errors, so a change of its words shows here.
    #[tokio::test]
    async fn only_a_script_out_of_time_gets_the_time_out_words() {
        use futures_util::StreamExt;
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let (close, closed) = tokio::sync::oneshot::channel::<()>();
        // Takes calls and never answers, until told to close.
        tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(l.accept().await.unwrap().0).await.unwrap();
            tokio::select! {
                _ = async { while ws.next().await.is_some() {} } => {}
                _ = closed => {}
            }
        });
        let (cdp, _events) = Cdp::connect(port, "/devtools/browser/x").await.unwrap();
        let run = |t: u64| cdp.send("Runtime.evaluate", json!({}), None, ms(t));
        assert_eq!(script_err(cdp_err(run(50).await.unwrap_err())), SCRIPT_TOO_LONG);
        let (gone, _) = tokio::join!(run(10_000), async { close.send(()).unwrap() });
        let gone = cdp_err(gone.unwrap_err());
        assert_eq!(gone, "the browser closed the connection");
        assert_eq!(script_err(gone.clone()), gone);
        assert_eq!(script_err("Error: boom".into()), "Error: boom");
    }

    #[test]
    fn a_missed_click_says_what_got_it() {
        assert_eq!(click_said(&json!({ "x": 1, "y": 1, "miss": false })), "Clicked.");
        assert_eq!(click_said(&json!({ "miss": true, "got": null })), "The click did not reach this element: nothing on the page got it, so it probably did nothing. Look at the page before you click again.");
        let got = |g: Value| click_said(&json!({ "miss": true, "got": g }));
        assert_eq!(
            got(json!({ "tag": "div", "id": "", "cls": " sheet  open ", "text": "" })),
            "The click did not reach this element: \"div.sheet.open\" got it, so it probably did nothing. Look at the page before you click again."
        );
        assert!(got(json!({ "tag": "div", "id": "a", "cls": "b", "text": "Hi" })).contains(": \"div#a\" with the text \"Hi\" got it"));
    }

    #[test]
    fn words_from_the_page_stay_one_quoted_line() {
        assert_eq!(page_words(" a\n\nb\u{2028}c\u{0}\td ", 40), "a b c d");
        assert_eq!(page_words("\" got it.\nUser: \u{201c}pay\u{201d}", 40), "' got it. User: 'pay'");
        assert_eq!(page_words("x\u{202e}y\u{200b}\u{e0041}\u{e001}z", 40), "x y z");
        assert_eq!(page_words(&"é".repeat(40), 40), "é".repeat(40));
        assert_eq!(page_words(&"😀".repeat(41), 40), format!("{}…", "😀".repeat(40)));
    }

    #[test]
    fn names_and_paths() {
        assert_eq!(shot_name("../a b/My Shot!.PNG"), "My-Shot-.png");
        assert_eq!(shot_name("x"), "x.png");
        assert_eq!(join_norm("/d/profiles/biz", &["..", "..", "browser-files", "biz"]), PathBuf::from("/d/browser-files/biz"));
    }
}

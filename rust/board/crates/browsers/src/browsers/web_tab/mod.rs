//! The user's own browser inside the app: one WebSocket between the board's window and a tab of its own in a board
//! browser. The user sees it as live pictures and taps, scrolls and types in it. Three ways in (contracts/api.md):
//!
//! - on a ticket (`GET .../tickets/:id/web`), in the ticket's board browser;
//! - on no ticket (`GET /api/board-browsers/:id/web`): the Chat page's browser and Look around;
//! - the same with `sign`: a sign-in that tasks wait for (`in_app.rs`), in place of the Chrome window.
//!
//! The tab is a hidden target of Chrome's: in no window and no tab strip, not in the tab lists the tasks' tools read, and
//! gone when this connection to Chrome ends, so also when the board stops. Everything goes over sessions attached to that
//! target alone: no input or picture can reach another tab.
//!
//! - this file: the WebSocket, the one open browser per ticket, the browser's turn and hold;
//! - `session.rs`: one open browser: what the page and the window say, pictures and questions;
//! - `page.rs`, `page.js`: one hidden tab and the script that looks at its page from a world of its own;
//! - `saved.rs`: the names of the saved logins for a site; `secret.rs`: a password on its way from or to Chrome;
//!   `session/passwords.rs`: the list at the field and "Save password?";
//! - `logins.rs`: whether a site's login changed, by the names of its cookies;
//! - `input.rs`: taps, scrolling and keys; `picture.rs`: when which picture goes out.
//!
//! What the user types, and what a field holds, is never logged, saved or put in an error. `Runtime.enable` is never
//! called: a page can notice it.

mod input;
mod logins;
mod page;
mod picture;
mod saved;
mod secret;
mod session;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

use super::board_browsers::{Holder, Over, Sharing};
use super::devices::TakeResult;
use super::{Browsers, web_pages};

/// The largest message the window may send (50 parts to find, or 2,000 characters of text, are far below it).
pub const MAX_MESSAGE: usize = 256 * 1024;
/// How many of these browsers may be open at once, on all tickets.
const OPEN_MAX: usize = 8;
/// A connection that says nothing at first is closed.
const FIRST_WAIT: Duration = Duration::from_secs(30);
const PING_EVERY: Duration = Duration::from_secs(20);
const DEAD_AFTER: Duration = Duration::from_secs(60);
/// How long one message to the window may take to go out.
const WRITE_LIMIT: Duration = Duration::from_secs(30);
/// How long the user's own pages get to close before their browser's window opens.
const MAKE_WAY: Duration = Duration::from_secs(4);
/// How often a waiting turn looks at the line again.
const TURN_LOOK_MS: f64 = 1_000.0;

/// How long a tab stays after its connection was lost, and without anything from the user.
#[derive(Clone, Copy)]
struct Times {
    lost: Duration,
    idle: Duration,
}

impl Times {
    /// The tests shorten them with `CKANBAN_WEB_TAB_LOST_MS` and `CKANBAN_WEB_TAB_IDLE_MS` (never longer than usual).
    fn now() -> Times {
        let ms = |k: &str, d: u64| Duration::from_millis(std::env::var(k).ok().and_then(|v| v.parse::<u64>().ok()).map_or(d, |v| v.min(d)));
        Times { lost: ms("CKANBAN_WEB_TAB_LOST_MS", 120_000), idle: ms("CKANBAN_WEB_TAB_IDLE_MS", 30 * 60_000) }
    }
}

/// How long something waits for an app that went away; the tests shorten it with the tab's own time.
pub(super) fn lost_limit(usual: Duration) -> Duration {
    usual.min(Times::now().lost)
}

/// Its name in the device queue: it stands in line next to its ticket's own task, not in its place.
pub(super) fn turn_id(ticket: &str) -> String {
    format!("web:{ticket}")
}

/// The ticket behind a name of `turn_id`.
pub(super) fn turn_ticket(id: &str) -> Option<&str> {
    id.strip_prefix("web:")
}

/// What goes to the window.
enum Out {
    Text(String),
    /// The words that announce a picture, and the picture: never anything in between.
    Picture(String, Bytes),
}

/// A session's end of the window's connection.
struct Link {
    tx: mpsc::Sender<Out>,
    rx: mpsc::Receiver<Value>,
}

impl Link {
    /// False when the window is gone, or takes nothing any more.
    fn say(&self, v: &Value) -> bool {
        self.tx.try_send(Out::Text(v.to_string())).is_ok()
    }
}

/// How the window looks at the page.
#[derive(Clone, Copy, PartialEq)]
struct View {
    w: u32,
    h: u32,
    dpr: f64,
    phone: bool,
    /// False while the window is hidden.
    show: bool,
    /// Comment is on: the picture stands still.
    held: bool,
}

impl View {
    fn new() -> View {
        View { w: 1280, h: 800, dpr: 1.0, phone: false, show: true, held: false }
    }

    /// `w`, `h`, `dpr`, `phone` of a `start` or `size`.
    fn resize(&mut self, m: &Value) {
        let n = |k: &str, lo: f64, hi: f64, d: f64| m.get(k).and_then(Value::as_f64).filter(|x| x.is_finite()).map_or(d, |x| x.clamp(lo, hi));
        self.w = n("w", 200.0, 4000.0, self.w.into()).round() as u32;
        self.h = n("h", 100.0, 4000.0, self.h.into()).round() as u32;
        self.dpr = n("dpr", 1.0, 3.0, self.dpr);
        if let Some(p) = m.get("phone").and_then(Value::as_bool) {
            self.phone = p;
        }
    }
}

/// Why a browser must close from outside.
#[derive(Clone, Copy, PartialEq)]
enum Stop {
    No,
    /// Another window opened this ticket's browser.
    Taken,
    /// The board stops: the window hears nothing, and comes back to the new board by itself.
    Board,
    /// The user opens this browser's Chrome window: its Chrome closes for that, and every page in it.
    Window,
}

struct Slot {
    session: String,
    /// The browser it is in, once known.
    browser: Option<String>,
    stop: watch::Sender<Stop>,
    /// A window that came back, with its first message.
    links: mpsc::Sender<(Value, Link)>,
}

/// The board and the ticket; on no ticket "" and the browser, with `SIGN` before it for a sign-in. A browser's id has no ':'.
type Key = (String, String);
const SIGN: &str = "sign:";

/// The open browsers: one per ticket, and per browser one on no ticket and one sign-in. A second window takes over.
#[derive(Default)]
pub struct WebTabs {
    slots: Mutex<HashMap<Key, Slot>>,
    /// A ticket's next browser starts once the one before has let go.
    gates: Mutex<HashMap<Key, Arc<tokio::sync::Mutex<()>>>>,
    stopped: AtomicBool,
}

impl WebTabs {
    /// The board stops: every tab closes.
    pub fn stop_all(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        for s in self.slots.lock().values() {
            let _ = s.stop.send(Stop::Board);
        }
    }

    fn is_in(&self, key: &Key, session: &str, browser: &str) {
        if let Some(s) = self.slots.lock().get_mut(key).filter(|s| s.session == session) {
            s.browser = Some(browser.to_string());
        }
    }

    fn ended(&self, key: &Key, session: &str) {
        let mut slots = self.slots.lock();
        if slots.get(key).is_some_and(|s| s.session == session) {
            slots.remove(key);
        }
    }

    /// The browser's Chrome window is about to open: the user's own pages in it close, so they don't hold it up as a
    /// task's would. Nothing while a task works in it or the user signs in: the window waits for that, or is refused.
    pub(super) async fn make_way(&self, b: &Browsers, browser: &str) {
        self.close_own(b, browser, false).await;
    }

    /// Close or Remove, pressed in Browsers: only the page on no ticket closes. One on a ticket keeps the browser, as a
    /// task does.
    pub(super) async fn make_way_to_close(&self, b: &Browsers, browser: &str) {
        self.close_own(b, browser, true).await;
    }

    async fn close_own(&self, b: &Browsers, browser: &str, on_no_ticket: bool) {
        if b.board_browsers.at_work(browser).is_some() || b.board_browsers.signing_in(browser) {
            return;
        }
        let mine = |(k, s): &(&Key, &Slot)| s.browser.as_deref() == Some(browser) && (!on_no_ticket || k.0.is_empty());
        for (_, s) in self.slots.lock().iter().filter(mine) {
            let _ = s.stop.send(Stop::Window);
        }
        let until = Instant::now() + MAKE_WAY;
        while Instant::now() < until && self.slots.lock().iter().any(|e| mine(&e)) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Hands a window that came back to its session; false when that is over.
    fn hand(&self, key: &Key, session: &str, first: Value, link: Link) -> Result<(), Link> {
        let links = self.slots.lock().get(key).filter(|s| s.session == session).map(|s| s.links.clone());
        let Some(links) = links else { return Err(link) };
        links.try_send((first, link)).map_err(|e| e.into_inner().1)
    }
}

/// `closed`, in plain words.
fn closed(why: &str, text: &str) -> Value {
    json!({ "t": "closed", "why": why, "text": text })
}

fn error(code: &str, text: &str) -> Value {
    json!({ "t": "error", "code": code, "text": text })
}

/// One window's connection, from its first message to its end. It outlives the browser in it: after an error or a
/// `closed` the window may start again on the same connection. On no ticket `slug` is empty and `ticket` the browser.
pub async fn serve<S>(b: Arc<Browsers>, ws: WebSocketStream<S>, slug: String, ticket: String)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut sink, mut stream) = ws.split();
    let (out, mut out_rx) = mpsc::channel::<Out>(256);
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        loop {
            let sent = async {
                tokio::select! {
                    o = out_rx.recv() => match o {
                        None => Err(()),
                        Some(Out::Text(t)) => sink.send(Message::text(t)).await.map_err(|_| ()),
                        Some(Out::Picture(head, jpeg)) => {
                            sink.feed(Message::text(head)).await.map_err(|_| ())?;
                            sink.send(Message::binary(jpeg)).await.map_err(|_| ())
                        }
                    },
                    _ = ping.tick() => sink.send(Message::Ping(Bytes::new())).await.map_err(|_| ()),
                }
            };
            // The wait for something to say is at most `PING_EVERY`: anything longer is a window that takes nothing.
            if !matches!(tokio::time::timeout(PING_EVERY + WRITE_LIMIT, sent).await, Ok(Ok(()))) {
                break;
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), sink.close()).await;
    });
    let mut to: Option<mpsc::Sender<Value>> = None;
    let mut heard = Instant::now();
    let began = heard;
    let mut started = false;
    loop {
        let over = async {
            match &to {
                Some(t) => t.closed().await,
                None => std::future::pending().await,
            }
        };
        let limit = if started { heard + DEAD_AFTER } else { began + FIRST_WAIT };
        let m = tokio::select! {
            m = stream.next() => m,
            () = over => {
                to = None;
                continue;
            }
            () = tokio::time::sleep_until(limit) => break,
        };
        let text = match m {
            None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
            Some(Ok(Message::Text(t))) => t,
            Some(Ok(_)) => {
                heard = Instant::now();
                continue;
            }
        };
        heard = Instant::now();
        let Ok(mut v) = serde_json::from_str::<Value>(&text) else { continue };
        if let Some(t) = &to {
            // Waits while the session is behind. One that just ended gives the message back: it may be the next `start`.
            match t.send(v).await {
                Ok(()) => continue,
                Err(back) => v = back.0,
            }
            to = None;
        }
        if v.get("t").and_then(Value::as_str) != Some("start") {
            continue;
        }
        started = true;
        let sign = slug.is_empty() && v["sign"] == json!(true);
        let key: Key = (slug.clone(), if sign { format!("{SIGN}{ticket}") } else { ticket.clone() });
        let (tx, rx) = mpsc::channel(64);
        let link = Link { tx: out.clone(), rx };
        match v.get("resume").and_then(Value::as_str).map(str::to_string) {
            Some(session) => {
                if let Err(link) = b.web_tabs.hand(&key, &session, v, link) {
                    link.say(&closed("ended", "This page was closed. Open it again."));
                    continue;
                }
            }
            None => open(&b, key, v, link),
        }
        to = Some(tx);
    }
    drop((to, out));
    // What was still to be said goes out, then the connection closes.
    let _ = tokio::time::timeout(WRITE_LIMIT, writer).await;
}

/// Starts a browser, in place of the one that is open there.
fn open(b: &Arc<Browsers>, key: Key, first: Value, link: Link) {
    let session = super::board_browsers::new_token();
    let (stop, mut stop_rx) = watch::channel(Stop::No);
    let (links, mut links_rx) = mpsc::channel(2);
    let full = {
        let mut slots = b.web_tabs.slots.lock();
        if !slots.contains_key(&key) && slots.len() >= OPEN_MAX {
            true
        } else {
            if let Some(old) = slots.insert(key.clone(), Slot { session: session.clone(), browser: None, stop, links }) {
                let _ = old.stop.send(Stop::Taken);
            }
            false
        }
    };
    if full {
        link.say(&error("busy", "Too many of these browsers are open. Close one, then try again."));
        return;
    }
    // Checked after the slot is in: `stop_all` either finds the slot or came before.
    if b.web_tabs.stopped.load(Ordering::SeqCst) {
        b.web_tabs.slots.lock().remove(&key);
        return;
    }
    let b = b.clone();
    tokio::spawn(async move {
        let gate = b.web_tabs.gates.lock().entry(key.clone()).or_default().clone();
        {
            let _one = gate.lock().await;
            let mut link = Some(link);
            if let Some(last) = run(&b, &key, &session, &first, &mut link, &mut links_rx, &mut stop_rx).await
                && let Some(l) = &link
            {
                l.say(&last);
            }
        }
        b.web_tabs.ended(&key, &session);
        let mut gates = b.web_tabs.gates.lock();
        // This task's own `gate` and the map's: nobody else waits at it.
        if Arc::strong_count(&gate) <= 2 {
            gates.remove(&key);
        }
    });
}

/// The browser's hold and turn, or its sign-in. Dropped after the tab is closed: the next task in line gets the browser
/// then.
struct Hold {
    b: Arc<Browsers>,
    key: String,
    slug: String,
    ticket: String,
    browser: String,
    /// A sign-in inside the app, by its session: it holds the browser as a sign-in window does, with no turn.
    sign: Option<String>,
}

impl Hold {
    fn single(&self) -> bool {
        self.b.board_browsers.get(&self.browser).is_some_and(|x| x.sharing == Sharing::Single)
    }

    /// Why the page must close: the browser was freed by the user, removed or taken away, or the sign-in is over. Keeps
    /// the hold from running out.
    fn over(&self) -> Option<Value> {
        if let Some(session) = &self.sign {
            return self.b.board_browsers.in_app_over(&self.browser, session).map(|o| match o {
                Over::Done => closed("done", "This sign-in is closed."),
                Over::Late => closed("done", "This sign-in was open for 30 minutes, so it was closed."),
                Over::Gone => closed("ended", NO_BROWSER),
            });
        }
        let still = self.b.board_browsers.touch_hold(&self.browser, &self.key) && (!self.single() || self.b.devices.holds(&self.slug, &turn_id(&self.ticket), &self.browser));
        (!still).then(|| closed("browser", NO_BROWSER))
    }

    /// Whether the board and the ticket still allow this browser. Blocking: it reads their files.
    fn allowed(b: &Browsers, slug: &str, ticket: &str, browser: &str) -> bool {
        if slug.is_empty() {
            return b.board_browsers.get(browser).is_some();
        }
        b.check_board_browser(slug, browser).is_ok() && b.lookup.ticket(slug, ticket).is_some()
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        if self.sign.is_none() {
            self.b.board_browsers.release(&self.key);
            let _ = self.b.devices.release(&self.slug, &turn_id(&self.ticket), None);
        }
    }
}

const TAKEN_OVER: &str = "This page was opened in another window.";
const NO_BROWSER: &str = "The browser isn't there for this page any more.";
const FOR_WINDOW: &str = "This page closed because the browser's Chrome window opened.";

/// What a session leaves behind.
#[derive(Default)]
struct After {
    /// What the window hears last.
    last: Option<Value>,
    /// Sites the user signed in to.
    signed: Vec<String>,
    /// Sites the user typed a login for, which the browser's folder has on its list (`keep_for`).
    looked: Vec<String>,
    /// Chrome window was pressed: the address for it, and the one to open here once it closed.
    window: Option<(String, String)>,
}

/// A browser from its first message to its end; the message the window gets last.
async fn run(
    b: &Arc<Browsers>,
    key: &Key,
    session: &str,
    first: &Value,
    link: &mut Option<Link>,
    links: &mut mpsc::Receiver<(Value, Link)>,
    stop: &mut watch::Receiver<Stop>,
) -> Option<Value> {
    let (slug, ticket) = (key.0.clone(), key.1.clone());
    let sign = if slug.is_empty() { ticket.strip_prefix(SIGN).map(str::to_string) } else { None };
    let bb = b.board_browsers.clone();
    let asked = *stop.borrow();
    if asked != Stop::No {
        return asked.last();
    }
    let Some(url) = first.get("url").and_then(Value::as_str).and_then(web_pages::typed_url) else {
        return Some(error("address", session::NOT_WEB));
    };
    let browser = if slug.is_empty() {
        Ok(sign.clone().unwrap_or_else(|| ticket.clone()))
    } else {
        match first.get("browser").and_then(Value::as_str) {
            Some(id) => b.check_board_browser(&slug, id).map(|()| id.to_string()).map_err(|_| "This board can't use that browser."),
            None => web_pages::browser_for(b, &slug, &ticket).map_err(|_| "There is no board browser this task can use."),
        }
    };
    let browser = match browser {
        Ok(id) if sign.is_none() && bb.signing_in(&id) => return Some(error("browser", "You are signing in to a site in this browser. Close that first.")),
        Ok(id) => id,
        Err(e) => return Some(error("browser", e)),
    };
    b.web_tabs.is_in(key, session, &browser);
    let mut view = View::new();
    view.resize(first);
    let hold = Hold { b: b.clone(), key: format!("{slug}/{}", turn_id(&ticket)), slug: slug.clone(), ticket: ticket.clone(), browser: browser.clone(), sign: sign.as_ref().map(|_| session.to_string()) };
    let after = if hold.sign.is_some() {
        match begin_sign_in(&hold, session, &url, link.as_mut()?, stop, &mut view).await {
            Begun::Yes => {}
            Begun::Error(e) => return Some(error("browser", &e)),
            Begun::Left => return stop.borrow().last(),
        }
        // On a task of its own: a browser that is starting is never left halfway.
        let start = {
            let (bb, id) = (bb.clone(), browser.clone());
            tokio::spawn(async move { bb.start_in_app(&id).await })
        };
        match start.await {
            Ok(Ok((port, path))) => session::run(&hold, session, (port, &path), url, view, link, links, stop).await,
            Ok(Err(e)) => After { last: Some(error("browser", &e.message)), ..After::default() },
            Err(_) => After { last: Some(error("browser", "The browser didn't start.")), ..After::default() },
        }
    } else {
        if hold.single() && !take_turn(&hold, link.as_mut()?, stop, &mut view).await {
            return stop.borrow().last();
        }
        let token = bb.grant(&hold.key, std::slice::from_ref(&browser), Holder { kind: "web", slug, id: ticket });
        // On a task of its own, as above.
        let claim = {
            let (bb, id) = (bb.clone(), browser.clone());
            tokio::spawn(async move { bb.claim(&token, &id).await })
        };
        let claimed = tokio::select! {
            r = claim => r,
            last = asked_to_stop(stop) => return last,
        };
        match claimed {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => return Some(error("browser", &e.message)),
            Err(_) => return Some(error("browser", "The browser didn't start.")),
        }
        let Some((port, path)) = bb.address(&browser) else { return Some(error("browser", "The browser didn't start.")) };
        session::run(&hold, session, (port, &path), url, view, link, links, stop).await
    };
    for site in &after.signed {
        bb.signed_in_app(&browser, site).await;
    }
    if !after.looked.is_empty() {
        let (bb, id, looked) = (bb.clone(), browser.clone(), after.looked);
        let _ = tokio::task::spawn_blocking(move || bb.kept_for(&id, &looked, false)).await;
    }
    let why = *stop.borrow();
    if let Some((url, back)) = after.window.filter(|_| why == Stop::No) {
        let sign = hold.sign.clone();
        drop(hold);
        b.web_tabs.ended(key, session);
        return Some(to_window(b, &browser, sign.as_deref(), &url, &back).await);
    }
    if let Some(session) = &hold.sign {
        match why {
            Stop::Taken => bb.leave_in_app(&browser, session),
            // The next board goes on with it (`hold_open`).
            Stop::Board => {}
            Stop::No | Stop::Window => bb.end_in_app(&browser, session).await,
        }
    }
    after.last
}

/// Chrome window: the page opens there, with no page of the user's own in its way. The window here hears how it went,
/// and where to go on once the Chrome window closed.
async fn to_window(b: &Arc<Browsers>, browser: &str, sign: Option<&str>, url: &str, back: &str) -> Value {
    if let Some(session) = sign {
        b.board_browsers.app_off(browser, session).await;
    }
    b.web_tabs.make_way(b, browser).await;
    let (state, text) = match b.board_browsers.app_to_window(browser, sign.is_some(), url).await {
        Ok((true, text)) => ("open", text),
        Ok((false, text)) => ("queued", text),
        Err(e) => ("failed", e.message),
    };
    json!({ "t": "chrome", "state": state, "text": text, "back": back })
}

impl Stop {
    fn last(self) -> Option<Value> {
        match self {
            Stop::Taken => Some(closed("ended", TAKEN_OVER)),
            Stop::Window => Some(closed("ended", FOR_WINDOW)),
            Stop::No | Stop::Board => None,
        }
    }
}

/// Resolves once this browser must close, with what the window hears last.
async fn asked_to_stop(stop: &mut watch::Receiver<Stop>) -> Option<Value> {
    // An error is a dropped sender: this ticket's slot is gone.
    stop.wait_for(|s| *s != Stop::No).await.map_or(None, |s| s.last())
}

/// Waits for `f` while the window stays and asks for nothing but its size; None when it left or another took over.
async fn meanwhile<T>(f: impl Future<Output = T>, link: &mut Link, stop: &mut watch::Receiver<Stop>, view: &mut View) -> Option<T> {
    tokio::pin!(f);
    loop {
        tokio::select! {
            r = &mut f => return Some(r),
            _ = asked_to_stop(stop) => return None,
            m = link.rx.recv() => {
                let m = m?;
                match m.get("t").and_then(Value::as_str) {
                    Some("end") => return None,
                    Some("size") => view.resize(&m),
                    Some("show") => view.show = m["on"] != json!(false),
                    Some("hold") => view.held = m["on"] == json!(true),
                    _ => {}
                }
            }
        }
    }
}

enum Begun {
    Yes,
    Error(String),
    /// The window left, or another took over.
    Left,
}

/// Holds the browser for a sign-in inside the app once no task works in it, saying which one does.
async fn begin_sign_in(hold: &Hold, session: &str, url: &url::Url, link: &mut Link, stop: &mut watch::Receiver<Stop>, view: &mut View) -> Begun {
    let bb = &hold.b.board_browsers;
    let mut said = Value::Null;
    loop {
        match bb.begin_in_app(&hold.browser, session, super::sign_in::site_of(url.as_str())) {
            Ok(true) => return Begun::Yes,
            Err(e) => return Begun::Error(e.message),
            Ok(false) => {}
        }
        let by = bb.at_work(&hold.browser).map(|h| {
            let title = if h.kind == "chat" { json!("a quick chat") } else if h.kind == "trip" { json!(super::VISIT) } else { hold.b.lookup.ticket(&h.slug, &h.id).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null) };
            json!({ "title": title, "board": board_name(&hold.b, &h.slug) })
        });
        let now = json!({ "t": "wait", "by": by, "place": 1 });
        if now != said {
            link.say(&now);
            said = now;
        }
        if meanwhile(tokio::time::sleep(Duration::from_millis(TURN_LOOK_MS as u64)), link, stop, view).await.is_none() {
            return Begun::Left;
        }
    }
}

fn board_name(b: &Browsers, slug: &str) -> Value {
    b.lookup.profile(slug).and_then(|p| p.get("name").cloned()).unwrap_or_else(|| json!(slug))
}

/// Stands in line for a browser that takes one at a time, saying who has it. False when the window left or another took
/// over meanwhile (`Hold` leaves the line).
async fn take_turn(hold: &Hold, link: &mut Link, stop: &mut watch::Receiver<Stop>, view: &mut View) -> bool {
    let (b, id) = (&hold.b, turn_id(&hold.ticket));
    let names = json!([hold.browser]);
    let mut said = Value::Null;
    let mut wait = 0.0;
    loop {
        let Some(r) = meanwhile(b.devices.take(&hold.slug, &id, &names, wait), link, stop, view).await else { return false };
        match r {
            Ok(TakeResult::Got { .. }) => return true,
            Ok(TakeResult::Waiting { place, used_by, .. }) => {
                let by = used_by.first().map(|u| {
                    let title = b.named_device_user(u).get("title").cloned().unwrap_or(Value::Null);
                    json!({ "title": title, "board": board_name(b, &u.slug) })
                });
                let now = json!({ "t": "wait", "by": by, "place": place });
                if now != said {
                    link.say(&now);
                    said = now;
                }
                wait = TURN_LOOK_MS;
            }
            // The user took it out of the line on the Devices screen.
            Err(_) => return false,
        }
    }
}

/// Text from a page, cut: at most `max` characters.
fn cut(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

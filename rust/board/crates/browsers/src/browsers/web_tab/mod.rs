//! The user's own browser on a ticket (`GET .../tickets/:id/web`, contracts/api.md): one WebSocket between the board's
//! window and a tab of its own in the ticket's board browser. The user sees it as live pictures and taps, scrolls and
//! types in it.
//!
//! The tab is a hidden target of Chrome's: in no window and no tab strip, not in the tab lists the tasks' tools read, and
//! gone when this connection to Chrome ends, so also when the board stops. Everything goes over sessions attached to that
//! target alone: no input or picture can reach another tab.
//!
//! - this file: the WebSocket, the one open browser per ticket, the browser's turn and hold;
//! - `session.rs`: one open browser: what the page and the window say, pictures and questions;
//! - `page.rs`, `page.js`: one hidden tab and the script that looks at its page from a world of its own;
//! - `input.rs`: taps, scrolling and keys; `picture.rs`: when which picture goes out.
//!
//! What the user types, and what a field holds, is never logged, saved or put in an error. `Runtime.enable` is never
//! called: a page can notice it.

mod input;
mod page;
mod picture;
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

use super::board_browsers::{Holder, Sharing};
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
}

struct Slot {
    session: String,
    stop: watch::Sender<Stop>,
    /// A window that came back, with its first message.
    links: mpsc::Sender<(Value, Link)>,
}

type Key = (String, String);

/// The open browsers: one per ticket, a second window takes over.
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
/// `closed` the window may start again on the same connection.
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
        let (tx, rx) = mpsc::channel(64);
        let link = Link { tx: out.clone(), rx };
        match v.get("resume").and_then(Value::as_str).map(str::to_string) {
            Some(session) => {
                if let Err(link) = b.web_tabs.hand(&(slug.clone(), ticket.clone()), &session, v, link) {
                    link.say(&closed("ended", "This page was closed. Open it again."));
                    continue;
                }
            }
            None => open(&b, &slug, &ticket, v, link),
        }
        to = Some(tx);
    }
    drop((to, out));
    // What was still to be said goes out, then the connection closes.
    let _ = tokio::time::timeout(WRITE_LIMIT, writer).await;
}

/// Starts a ticket's browser, in place of the one it has.
fn open(b: &Arc<Browsers>, slug: &str, ticket: &str, first: Value, link: Link) {
    let key: Key = (slug.to_string(), ticket.to_string());
    let session = super::board_browsers::new_token();
    let (stop, mut stop_rx) = watch::channel(Stop::No);
    let (links, mut links_rx) = mpsc::channel(2);
    let full = {
        let mut slots = b.web_tabs.slots.lock();
        if !slots.contains_key(&key) && slots.len() >= OPEN_MAX {
            true
        } else {
            if let Some(old) = slots.insert(key.clone(), Slot { session: session.clone(), stop, links }) {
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
        {
            let mut slots = b.web_tabs.slots.lock();
            if slots.get(&key).is_some_and(|s| s.session == session) {
                slots.remove(&key);
            }
        }
        let mut gates = b.web_tabs.gates.lock();
        // This task's own `gate` and the map's: nobody else waits at it.
        if Arc::strong_count(&gate) <= 2 {
            gates.remove(&key);
        }
    });
}

/// The browser's hold and turn. Dropped after the tab is closed: the next task in line gets the browser then.
struct Hold {
    b: Arc<Browsers>,
    key: String,
    slug: String,
    ticket: String,
    browser: String,
}

impl Hold {
    fn single(&self) -> bool {
        self.b.board_browsers.get(&self.browser).is_some_and(|x| x.sharing == Sharing::Single)
    }

    /// Still this browser's: not freed by the user, removed or taken away. Keeps the hold from running out.
    fn still(&self) -> bool {
        self.b.board_browsers.touch_hold(&self.browser, &self.key) && (!self.single() || self.b.devices.holds(&self.slug, &turn_id(&self.ticket), &self.browser))
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        self.b.board_browsers.release(&self.key);
        let _ = self.b.devices.release(&self.slug, &turn_id(&self.ticket), None);
    }
}

const TAKEN_OVER: &str = "This page was opened in another window.";
const NO_BROWSER: &str = "The browser isn't there for this page any more.";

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
    let asked = *stop.borrow();
    if asked != Stop::No {
        return asked.last();
    }
    let Some(url) = first.get("url").and_then(Value::as_str).and_then(web_pages::typed_url) else {
        return Some(error("address", session::NOT_WEB));
    };
    let browser = match first.get("browser").and_then(Value::as_str) {
        Some(id) => b.check_board_browser(&slug, id).map(|()| id.to_string()).map_err(|_| "This board can't use that browser."),
        None => web_pages::browser_for(b, &slug, &ticket).map_err(|_| "There is no board browser this task can use."),
    };
    let browser = match browser {
        Ok(id) if b.board_browsers.signing_in(&id) => return Some(error("browser", "You are signing in to a site in this browser. Close that window first.")),
        Ok(id) => id,
        Err(e) => return Some(error("browser", e)),
    };
    let mut view = View::new();
    view.resize(first);
    let hold = Hold { b: b.clone(), key: format!("{slug}/{}", turn_id(&ticket)), slug: slug.clone(), ticket: ticket.clone(), browser: browser.clone() };
    if hold.single() && !take_turn(&hold, link.as_mut()?, stop, &mut view).await {
        return stop.borrow().last();
    }
    let token = b.board_browsers.grant(&hold.key, std::slice::from_ref(&browser), Holder { kind: "web", slug, id: ticket });
    // On a task of its own: a browser that is starting is never left halfway.
    let claim = {
        let (bb, id) = (b.board_browsers.clone(), browser.clone());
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
    let Some((port, path)) = b.board_browsers.address(&browser) else { return Some(error("browser", "The browser didn't start.")) };
    session::run(&hold, session, (port, &path), url, view, link, links, stop).await
}

impl Stop {
    fn last(self) -> Option<Value> {
        (self == Stop::Taken).then(|| closed("ended", TAKEN_OVER))
    }
}

/// Resolves once this browser must close, with what the window hears last.
async fn asked_to_stop(stop: &mut watch::Receiver<Stop>) -> Option<Value> {
    // An error is a dropped sender: this ticket's slot is gone.
    stop.wait_for(|s| *s != Stop::No).await.map_or(None, |s| s.last())
}

/// Stands in line for a browser that takes one at a time, saying who has it. False when the window left or another took
/// over meanwhile (`Hold` leaves the line).
async fn take_turn(hold: &Hold, link: &mut Link, stop: &mut watch::Receiver<Stop>, view: &mut View) -> bool {
    let (b, id) = (&hold.b, turn_id(&hold.ticket));
    let names = json!([hold.browser]);
    let mut said = Value::Null;
    let mut wait = 0.0;
    loop {
        let take = b.devices.take(&hold.slug, &id, &names, wait);
        tokio::pin!(take);
        let r = loop {
            tokio::select! {
                r = &mut take => break r,
                _ = asked_to_stop(stop) => return false,
                m = link.rx.recv() => match m {
                    None => return false,
                    Some(m) => match m.get("t").and_then(Value::as_str) {
                        Some("end") => return false,
                        Some("size") => view.resize(&m),
                        Some("show") => view.show = m["on"] != json!(false),
                        Some("hold") => view.held = m["on"] == json!(true),
                        _ => {}
                    },
                },
            }
        };
        match r {
            Ok(TakeResult::Got { .. }) => return true,
            Ok(TakeResult::Waiting { place, used_by, .. }) => {
                let by = used_by.first().map(|u| {
                    let title = b.named_device_user(u).get("title").cloned().unwrap_or(Value::Null);
                    let board = b.lookup.profile(&u.slug).and_then(|p| p.get("name").cloned()).unwrap_or_else(|| json!(u.slug));
                    json!({ "title": title, "board": board })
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

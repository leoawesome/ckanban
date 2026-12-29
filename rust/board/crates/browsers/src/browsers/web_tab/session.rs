//! One open browser: a single task owns what is known of it and hears the page, the window and its own timers. Slow calls
//! to Chrome run beside it and hand their results back, so a page that hangs never stops the window's messages.

mod passwords;

use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use bytes::Bytes;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use url::Url;

use super::input::{self, Act, Job};
use super::page::{NoPage, Page};
use super::logins::Logins;
use super::saved::Login;
use super::secret::Way as Reach;
pub use passwords::Typed;
use passwords::{Fill, Offer, Passwords};
use super::picture::{self, Frame, Looks};
use super::{After, Hold, Link, NO_BROWSER, Out, Times, View, closed, cut, error};
use crate::browsers::cdp::{Cdp, CdpError, CdpEvent};
use crate::browsers::board_browsers::shows_sign_in;
use crate::browsers::{last_pages, login_health, sign_in, web_pages};

pub const NOT_WEB: &str = "Only web pages open here: addresses that start with http or https.";
const GONE: &str = "The browser closed, and this page with it.";
/// Windows a page opened on top of each other, at most.
const TABS_MAX: usize = 5;
const QUESTIONS_MAX: usize = 5;
/// How long a page may take to answer before the window is told: one on this Mac, and any other.
const SILENT: Duration = Duration::from_secs(12);
const SLOW: Duration = Duration::from_secs(30);
/// How long the page that is there may take to answer before the user leaves it: then its script is stopped.
const LETS_GO: Duration = Duration::from_secs(3);
/// How long Chrome may take to show a page whose server answered. Longer: the process it should show in is stuck.
const SHOWS: Duration = Duration::from_secs(5);
const SHOT_LIMIT: Duration = Duration::from_secs(8);
/// Live pictures begin with one of the page as it is. Now and then, asked for just as a page opens, they never begin:
/// they are asked for again after this long.
const CAST_LIMIT: Duration = Duration::from_millis(400);
const LIVE_QUALITY: u32 = 60;
const CLEAR_QUALITY: u32 = 85;
const URL_MAX: usize = 4000;
const NO_FILES: (&str, &str) = ("Files can't be downloaded here. Use Chrome window for that.", "Files can't be downloaded here. Use Open on your Mac for that.");
const TITLE_MAX: usize = 300;
const NO_APPS: &str = "This link opens an app on your computer, so nothing happened here.";
/// A title that changes while the page stands there is written to the history this often.
const TITLES: u8 = 3;
/// A page is in the history once it stood this long: one that changes its address all the time can't fill it.
const STOOD: Duration = Duration::from_secs(2);
const WORDS_MAX: usize = 2000;

/// What the calls beside the session found. The first field is the tab they looked at.
pub enum Ev {
    /// Something was done in the page.
    Acted(String, Did),
    Picked(String, Value),
    Found(String, Value),
    /// The field with the cursor and the title: the page's first answer and that of the frame with the cursor.
    Read(String, Option<(Value, Value)>),
    /// The saved logins for an address.
    Names(String, Option<Vec<Login>>),
    Filled(String, Login, Fill),
    /// The user sent what they typed; None when they followed a link instead.
    Sent(String, Option<Typed>),
    /// Whether the page still asks for a password; None when it didn't answer.
    Asks(Option<bool>),
    Offer(Offer),
    Saved(&'static str),
    Shot { target: String, sharp: bool, jpeg: Option<Bytes> },
    /// Opening an address failed before anything loaded.
    Missed(String),
    History(String, Next, Vec<(i64, String)>, usize),
    /// The page that is there was looked at, for the user's `go` number so many: whether nothing holds its tab.
    Free(u64, Way, bool),
    /// The server answered that `go` a while ago, in this tab.
    Late(u64, String),
    /// A tab to go on in, in place of the one that is stuck.
    Fresh(u64, Result<Arc<Page>, NoPage>, Url),
    /// A window the user wanted to see, and its address.
    Opened(Result<Arc<Page>, NoPage>, Url),
    /// The board and the ticket still allow this browser.
    Allowed(bool),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Did {
    Tap,
    /// Tab: the cursor went on to another field.
    Next,
    Scroll,
    Other,
}

/// Where the user goes.
#[derive(Clone)]
pub enum Way {
    To(Url),
    Reload,
    Back,
}

/// Why the history was read.
#[derive(Clone, Copy, PartialEq)]
pub enum Next {
    /// Only whether there is a page to go back to.
    Look,
    Back,
    /// The page went somewhere it may not: away from there.
    Leave,
}

struct Tab {
    page: Arc<Page>,
    url: String,
    title: String,
    loading: bool,
    /// A web page is in it: it may be seen and used.
    ok: bool,
    /// Nothing opened in it yet: it still has its own blank page.
    fresh: bool,
    back: bool,
    /// Where it is on its way to, once known.
    to: Option<Url>,
    /// Asked for a page and heard nothing yet, since then.
    asked: Option<Instant>,
    /// The window was told that this load failed.
    told: bool,
    /// Its page stopped working: there is nothing to wait for.
    crashed: bool,
    /// The user leaves the page: what still loads in it ends, which says nothing about where they go.
    leaving: bool,
    /// On its way to an address the user gave. Only such a one may be asked for a second time: what a page sends itself
    /// (an order, a form) must not go out twice.
    given: bool,
    /// Its script didn't stop: only a new tab gets away from it.
    held: bool,
    /// The server answered for it, and nothing shows yet.
    answered: bool,
    /// When it was last sent back from a page it may not show.
    left: Option<Instant>,
    /// Chrome's "blocked" page stands there, in place of an app.
    blocked: bool,
    /// Counts the pages that stood in it, and what the server said to the last one (200, 404).
    pages: u64,
    status: u64,
}

struct Question {
    id: String,
    target: String,
    kind: &'static str,
    text: String,
    value: Option<String>,
    /// The address of a new window; None for a question of the page itself.
    window: Option<Url>,
    said: bool,
}

/// A page that needs the real Chrome window: it isn't loaded here.
struct Needs {
    /// The address for the window.
    url: String,
    /// The one to open here once the window closed.
    back: String,
}

/// A picture for the window.
struct Pic {
    jpeg: Bytes,
    sharp: bool,
}

struct Session<'a> {
    hold: &'a Hold,
    id: &'a str,
    name: String,
    /// Sites this browser is known to be signed in to.
    sites: Vec<String>,
    cdp: Arc<Cdp>,
    link: Option<Link>,
    view: View,
    tabs: Vec<Tab>,
    questions: Vec<Question>,
    asked: u64,
    /// Counts the times the user went to an address, reloaded or went back: only the last one counts.
    goes: u64,
    /// The last address the user gave got a new tab. Only once: another one would land in the same stuck process.
    swapped: bool,
    said_page: Value,
    said_field: Value,
    /// The page that is in the user's history now, and how often its title was written there.
    visited: (String, String, u8),
    /// The address that stands there, and since when.
    stands: (String, Instant),
    /// When each line was last said (there are only the few of this file).
    said_notes: Vec<(&'static str, Instant)>,
    /// Raised when queued input no longer fits: another page, a question.
    turn: Arc<AtomicU64>,
    /// Google asks for a sign-in, which it refuses here: the window shows the way to Chrome in place of the page.
    needs: Option<Needs>,
    /// Sites the user typed a login on (`sign_in::site_of`).
    typed: Vec<String>,
    /// Something was typed since the field was last looked at: what kind of field it was may only show then.
    wrote: bool,
    /// Chrome window was pressed (`After::window`).
    window: Option<(String, String)>,
    jobs: mpsc::Sender<Job>,
    ev: mpsc::Sender<Ev>,
    acted: Instant,
    /// When to look at the field again.
    reads: Vec<Instant>,
    reading: bool,
    /// The window hears which field a tap landed in, also when it is the same one as before.
    tapped: bool,
    // Pictures.
    n: u64,
    /// The window has a picture it didn't draw yet.
    drawing: bool,
    next: Option<Pic>,
    /// The live pictures come from this tab.
    casting: Option<String>,
    /// Since when they should come, until the first one does.
    waiting: Option<Instant>,
    /// Something was done in the page: a look at it then, if no live picture came since.
    check: Option<Instant>,
    looks: Looks,
    /// The last clear picture, to tell whether the page changed without a live one.
    last_clear: u64,
    shooting: bool,
    /// While held: when to take the picture again; true: send it even if it is the same.
    sharp: Vec<(Instant, bool)>,
    last_sharp: u64,
    /// The parts the window looks for while held.
    parts: Option<Value>,
    pw: Passwords,
}

/// Closes the connection to Chrome, and with it every tab, however the session ends.
struct Shut(Arc<Cdp>);

impl Drop for Shut {
    fn drop(&mut self) {
        self.0.close();
    }
}

fn hash(b: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    b.hash(&mut h);
    h.finish()
}

/// Runs until the browser ends.
#[allow(clippy::too_many_arguments)]
pub async fn run(
    hold: &Hold,
    id: &str,
    (port, path): (u16, &str),
    url: Url,
    view: View,
    link: &mut Option<Link>,
    links: &mut mpsc::Receiver<(Value, Link)>,
    stop: &mut watch::Receiver<super::Stop>,
) -> After {
    let Ok((cdp, mut events)) = Cdp::connect(port, path).await else { return failed("The browser didn't answer. Try again.") };
    let _shut = Shut(cdp.clone());
    let before = Logins::read(&cdp).await;
    let first = match Page::open(&cdp, &view).await {
        Ok(p) => p,
        Err(NoPage::Old) => return failed("This needs a newer Google Chrome. Update it, then try again."),
        Err(NoPage::Failed) => return failed("The browser couldn't open a page. Try again."),
    };
    let bb = hold.b.board_browsers.clone();
    bb.own_tab(&hold.browser, &first.target);
    let first_site = sign_in::site_of(url.as_str());
    let name = bb.get(&hold.browser).map(|b| b.name).unwrap_or_default();
    let browser = hold.browser.clone();
    let sites = tokio::task::spawn_blocking(move || bb.signed_in_sites(&browser)).await.unwrap_or_default();
    let (jobs, jobs_rx) = mpsc::channel(256);
    let (ev, mut ev_rx) = mpsc::channel(256);
    let turn = Arc::new(AtomicU64::new(0));
    let worker = tokio::spawn(input::work(jobs_rx, turn.clone(), ev.clone()));
    let now = Instant::now();
    let mut s = Session {
        hold,
        id,
        name,
        sites,
        cdp: cdp.clone(),
        link: link.take(),
        view,
        tabs: vec![Tab::new(first)],
        questions: Vec::new(),
        asked: 0,
        goes: 0,
        swapped: false,
        said_page: Value::Null,
        said_field: Value::Null,
        visited: Default::default(),
        stands: (String::new(), Instant::now()),
        said_notes: Vec::new(),
        turn,
        needs: None,
        typed: Vec::new(),
        wrote: false,
        window: None,
        jobs,
        ev,
        acted: now,
        reads: Vec::new(),
        reading: false,
        tapped: false,
        n: 0,
        drawing: false,
        next: None,
        casting: None,
        waiting: None,
        check: None,
        looks: Looks::default(),
        last_clear: 0,
        shooting: false,
        sharp: Vec::new(),
        last_sharp: 0,
        parts: None,
        pw: Passwords::new(Reach { bb: hold.b.board_browsers.clone(), browser: hold.browser.clone(), port, path: path.to_string() }),
    };
    let last = s.live(url, &mut events, &mut ev_rx, links, stop).await;
    worker.abort();
    let stopped = *stop.borrow() == super::Stop::Board;
    let signed = match &before {
        Some(b) if !stopped => s.signed(b, first_site.filter(|_| hold.sign.is_some())).await,
        _ => Vec::new(),
    };
    let (looked, window) = (if stopped { Vec::new() } else { std::mem::take(&mut s.typed) }, s.window.take());
    // The tab is closed before the browser's turn goes to the next one (a page can't hold this up with a question).
    futures_util::future::join_all(s.tabs.iter().map(|t| t.page.shut())).await;
    *link = s.link.take();
    After { last, signed, looked, window }
}

fn failed(text: &str) -> After {
    After { last: Some(error("browser", text)), ..After::default() }
}

impl Tab {
    fn new(page: Arc<Page>) -> Tab {
        Tab { page, url: String::new(), title: String::new(), loading: true, ok: false, fresh: true, back: false, to: None, asked: None, told: false, crashed: false, leaving: false, given: false, held: false, answered: false, left: None, blocked: false, pages: 0, status: 0 }
    }
}

impl Tab {
    /// The address it is on its way to, else the one it has.
    fn going(&self) -> Option<Url> {
        self.to.clone().or_else(|| Url::parse(&self.url).ok())
    }
}

impl Session<'_> {
    async fn live(
        &mut self,
        url: Url,
        events: &mut mpsc::UnboundedReceiver<CdpEvent>,
        found: &mut mpsc::Receiver<Ev>,
        links: &mut mpsc::Receiver<(Value, Link)>,
        stop: &mut watch::Receiver<super::Stop>,
    ) -> Option<Value> {
        let times = Times::now();
        let mut lost: Option<Instant> = None;
        let mut second = tokio::time::interval(Duration::from_secs(1));
        second.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut seconds = 0u64;
        self.hello();
        self.go(url);
        loop {
            // A window that takes nothing any more is a lost one.
            if self.link.is_none() && lost.is_none() {
                lost = Some(Instant::now());
                self.recast();
            }
            let due = self.due();
            tokio::select! {
                last = super::asked_to_stop(stop) => return last,
                e = events.recv() => match e {
                    None => return Some(closed("browser", GONE)),
                    Some(e) => if self.event(e) { return Some(closed("browser", GONE)) },
                },
                m = hear(&mut self.link) => match m {
                    None => self.link = None,
                    Some(m) => if self.message(&m) { return None },
                },
                Some((first, link)) = links.recv() => {
                    lost = None;
                    self.view = View { show: true, held: false, ..self.view };
                    self.view.resize(&first);
                    self.link = Some(link);
                    self.came_back();
                }
                Some(e) = found.recv() => if let Some(end) = self.found(e) { return Some(end) },
                () = tokio::time::sleep_until(due) => self.timers(),
                _ = second.tick() => {
                    seconds += 1;
                    if lost.is_some_and(|t| t.elapsed() >= times.lost) {
                        return None;
                    }
                    if self.acted.elapsed() >= times.idle {
                        return Some(closed("idle", "Nothing happened here for a while, so this page was closed."));
                    }
                    if let Some(last) = self.hold.over() {
                        return Some(last);
                    }
                    if self.cdp.closed() {
                        return Some(closed("browser", NO_BROWSER));
                    }
                    if seconds.is_multiple_of(5) {
                        self.look_allowed();
                    }
                    self.each_second();
                }
            }
        }
    }

    // ---- Logins

    /// The user typed into the page: a login, when the field is a secret one or the page is a sign-in page. Its site is
    /// noted before the page may have saved it, so the browser keeps it (`keep_for`).
    fn typing(&mut self) {
        let t = self.top();
        if !t.ok {
            return;
        }
        let secret = self.said_field["field"]["password"] == json!(true);
        let login = matches!(sign_in::classify_by_address(&t.url, ""), Some(sign_in::ByAddress::Known(sign_in::PageSignIn::Out)));
        let Some(site) = sign_in::site_of(&t.url).filter(|_| secret || login) else { return };
        if self.typed.contains(&site) || self.typed.len() >= 20 {
            return;
        }
        self.typed.push(site.clone());
        let (bb, id) = (self.hold.b.board_browsers.clone(), self.hold.browser.clone());
        tokio::task::spawn_blocking(move || bb.keep_for(&id, &[site], false));
    }

    /// The sites with a new login: of those the user typed one on, and in a sign-in the site it is for and those tasks
    /// wait for. A site whose sign-in page still shows isn't one.
    async fn signed(&self, before: &Logins, at: Option<String>) -> Vec<String> {
        let mut maybe: Vec<String> = Vec::new();
        if self.hold.sign.is_some() {
            maybe.extend(self.hold.b.board_browsers.paused_sites(&self.hold.browser));
        }
        maybe.extend(at);
        maybe.extend(self.typed.iter().cloned());
        if maybe.is_empty() {
            return maybe;
        }
        let still = self.tabs.iter().filter(|t| matches!(sign_in::classify_by_address(&t.url, ""), Some(sign_in::ByAddress::Known(sign_in::PageSignIn::Out)))).filter_map(|t| sign_in::site_of(&t.url));
        let still: Vec<String> = still.map(|s| login_health::site_key(&s)).collect();
        let changed = before.changed(&self.cdp).await;
        let mut keys: Vec<String> = Vec::new();
        maybe.retain(|s| {
            let k = login_health::site_key(s);
            let new = changed.contains(&k) && !still.contains(&k) && !keys.contains(&k);
            if new {
                keys.push(k);
            }
            new
        });
        maybe
    }

    /// Chrome window: the page goes on there. False when there is none.
    fn to_window(&mut self) -> bool {
        self.window = match self.needs.take() {
            Some(n) => Some((n.url, n.back)),
            None => {
                let t = self.top();
                let url = if t.ok && t.to.is_none() { Url::parse(&t.url).ok() } else { t.going() };
                url.filter(|u| matches!(u.scheme(), "http" | "https")).map(|u| (u.to_string(), u.to_string()))
            }
        };
        self.window.is_some()
    }

    /// Google's sign-in page was about to show. `held`: its request is stopped, so the page before it stays.
    fn google(&mut self, target: &str, url: &str, held: bool) {
        if !self.is_top(target) {
            return;
        }
        let below = self.tabs.len().checked_sub(2).map(|i| self.tabs[i].url.clone());
        let t = self.tabs.last_mut().expect("a tab");
        // The address the user gave, else the page that led there: a sign-in's own address would only ask again.
        let back = below.clone().or_else(|| t.to.as_ref().filter(|_| t.given || t.fresh).map(|u| u.to_string())).unwrap_or_else(|| t.url.clone());
        let back = if shows_sign_in(&back) || web_pages::web_url(&back).is_none() { "https://myaccount.google.com/".to_string() } else { back };
        // A window on top of a page gives its answer to that page, so all of it is done there.
        let url = below.unwrap_or_else(|| url.to_string());
        if held {
            (t.asked, t.to, t.loading, t.given, t.told) = (None, None, false, false, true);
        }
        self.needs = Some(Needs { url, back });
        self.changed();
    }

    // ---- To the window

    fn say(&mut self, v: &Value) {
        if self.link.as_ref().is_some_and(|l| !l.say(v)) {
            self.link = None;
        }
    }

    /// Whether a line may be said now: a page that keeps trying gets one line a second, and the same one every 10.
    fn may_note(&mut self, text: &'static str) -> bool {
        let now = Instant::now();
        let soon = |(t, at): &(&'static str, Instant)| now - *at < Duration::from_secs(if *t == text { 10 } else { 1 });
        if self.said_notes.iter().any(soon) {
            return false;
        }
        self.said_notes.retain(|(t, _)| *t != text);
        self.said_notes.push((text, now));
        true
    }

    /// One plain line.
    fn note(&mut self, text: &'static str) {
        if self.may_note(text) {
            self.say(&json!({ "t": "note", "text": text }));
        }
    }

    /// `note` for what only the Chrome window can do: the way there has another name on a phone.
    fn note_use(&mut self, computer: &'static str, phone: &'static str) {
        self.note(if self.view.phone { phone } else { computer });
    }

    fn refuse(&mut self) {
        if self.may_note(NOT_WEB) {
            self.say(&error("address", NOT_WEB));
        }
    }

    fn hello(&mut self) {
        let v = json!({ "t": "started", "session": self.id, "browser": { "id": self.hold.browser, "name": self.name } });
        self.say(&v);
    }

    /// The window came back: everything is said again.
    fn came_back(&mut self) {
        self.said_page = Value::Null;
        self.said_field = Value::Null;
        self.said_notes.clear();
        self.drawing = false;
        self.next = None;
        self.parts = None;
        self.sharp.clear();
        for q in &mut self.questions {
            q.said = false;
        }
        self.hello();
        self.say_page();
        self.say_field(json!(null));
        self.say_question();
        self.say_passwords_again();
        for t in &self.tabs {
            t.page.resize(&self.view);
        }
        self.fresh_picture();
        self.read_soon();
    }

    fn say_page(&mut self) {
        let t = self.top();
        let url = Url::parse(&t.url).ok();
        let known = url.as_ref().and_then(|u| sign_in::site_of(u.as_str())).is_some_and(|s| self.sites.iter().any(|f| sign_in::same_login(&s, f)));
        let v = json!({
            "t": "page", "url": t.url, "share": shared_url(&t.url), "title": t.title, "loading": t.loading, "back": t.back || self.tabs.len() > 1 || (self.needs.is_some() && !t.fresh),
            "local": url.as_ref().is_some_and(web_pages::is_local), "signedIn": known,
            "needs": self.needs.as_ref().map(|_| "google"),
        });
        if v != self.said_page {
            self.say(&v);
            self.said_page = v;
        }
    }

    /// Each second: a page that stands there goes into the user's history (`history.rs`), its title again when that
    /// comes later. Not what opens during a sign-in.
    fn visit(&mut self) {
        let t = self.top();
        if self.hold.sign.is_some() || self.needs.is_some() || !t.ok || t.loading || t.crashed || web_pages::web_url(&t.url).is_none() {
            return;
        }
        let (url, title) = (t.url.clone(), t.title.clone());
        if self.stands.0 != url {
            self.stands = (url, Instant::now());
            return;
        }
        if self.stands.1.elapsed() < STOOD {
            return;
        }
        let again = self.visited.0 == url;
        // A title that keeps changing (a counter, a clock) isn't written each time.
        if again && (title.is_empty() || title == self.visited.1 || self.visited.2 >= TITLES) {
            return;
        }
        self.visited = (url.clone(), title.clone(), if again { self.visited.2 + 1 } else { 0 });
        let bb = self.hold.b.board_browsers.clone();
        let Ok(folder) = bb.folder(&self.hold.browser) else { return };
        tokio::task::spawn_blocking(move || {
            // Without the address: it isn't for the log.
            if let Err(e) = super::super::history::note(&folder, &url, &title, again, ckanban_core::time::now_ms()) {
                eprintln!("[browsers] a page wasn't added to the history: {e}");
            }
        });
    }

    fn say_field(&mut self, field: Value) {
        let v = json!({ "t": "field", "field": field });
        if v != self.said_field {
            self.say(&v);
            self.said_field = v;
        }
    }

    // ---- Tabs

    fn top(&self) -> &Tab {
        self.tabs.last().expect("a session always has a tab")
    }

    fn is_top(&self, target: &str) -> bool {
        self.top().page.target == target
    }

    fn tab(&mut self, target: &str) -> Option<&mut Tab> {
        self.tabs.iter_mut().find(|t| t.page.target == target)
    }

    /// Another page or tab is in front, or the page is new: queued input is dropped, and it is looked at afresh.
    fn changed(&mut self) {
        self.turn.fetch_add(1, Ordering::SeqCst);
        self.say_page();
        self.say_field(json!(null));
        self.passwords_moved_on();
        self.fresh_picture();
        self.read_soon();
    }

    /// Runs a call beside the session; what it found comes back as an event.
    fn beside(&self, f: impl std::future::Future<Output = Option<Ev>> + Send + 'static) {
        let ev = self.ev.clone();
        tokio::spawn(async move {
            if let Some(e) = f.await {
                let _ = ev.send(e).await;
            }
        });
    }

    /// Opens an address (checked by the caller) in the tab in front.
    fn go(&mut self, url: Url) {
        self.swapped = false;
        self.open(url);
    }

    fn open(&mut self, url: Url) {
        let t = self.tabs.last_mut().expect("a tab");
        t.loading = true;
        if t.fresh {
            t.url = shown_url(&url);
        }
        t.to = Some(url.clone());
        self.leave(Way::To(url));
        self.say_page();
    }

    /// Leaves the page that is there, once none of its scripts holds it.
    fn leave(&mut self, way: Way) {
        self.settle();
        self.forget_try();
        self.needs = None;
        self.goes += 1;
        let go = self.goes;
        let t = self.tabs.last_mut().expect("a tab");
        let on_its_way = t.asked.is_some();
        if !matches!(way, Way::Back) {
            (t.asked, t.told) = (Some(Instant::now()), false);
        }
        (t.given, t.answered) = (matches!(way, Way::To(_)), false);
        if t.fresh || t.crashed {
            return self.free(go, way, true);
        }
        t.leaving = true;
        let page = t.page.clone();
        // On its way to another page, Chrome answers nothing for the one that is there: a slow server would look like a
        // page that hangs.
        if on_its_way {
            page.post("Page.stopLoading", json!({}));
        }
        self.beside(async move {
            let free = page.free(LETS_GO).await;
            Some(Ev::Free(go, way, free))
        });
    }

    /// The page can be left (`free`), or its tab can: off, unless the user went elsewhere since.
    fn free(&mut self, go: u64, way: Way, free: bool) {
        if go != self.goes {
            return;
        }
        let t = self.tabs.last_mut().expect("a tab");
        (t.leaving, t.held) = (false, !free);
        let page = t.page.clone();
        match way {
            Way::To(url) if !free => self.swap(url),
            Way::Reload if !free => {
                if let Ok(url) = Url::parse(&t.url) {
                    self.swap(url);
                }
            }
            Way::To(url) => self.navigate(&page, &url),
            Way::Reload => page.post("Page.reload", json!({})),
            Way::Back => {
                // What loaded was stopped; it may stay where it is.
                (t.asked, t.loading) = (None, false);
                self.say_page();
                self.history(&page.target, Next::Back);
            }
        }
    }

    fn navigate(&self, page: &Arc<Page>, url: &Url) {
        page.named_for(url);
        let (page, url) = (page.clone(), url.clone());
        self.beside(async move {
            let r = page.send("Page.navigate", json!({ "url": url.as_str() }), Duration::from_secs(120)).await;
            let failed = match &r {
                Ok(v) => v["errorText"].as_str().is_some_and(|e| !e.is_empty() && e != "net::ERR_ABORTED"),
                Err(_) => false,
            };
            failed.then(|| Ev::Missed(page.target.clone()))
        });
    }

    /// The user leaves a page that has a question open: that ends the question.
    fn settle(&mut self) {
        let target = self.top().page.target.clone();
        if self.questions.iter().any(|q| q.target == target && q.window.is_none()) {
            self.top().page.post("Page.handleJavaScriptDialog", json!({ "accept": false }));
        }
        self.drop_questions(|q| q.target == target);
    }

    /// The tab in front is still on its way to the address the user gave, and nothing of it shows.
    fn still_going(&self, go: u64) -> bool {
        go == self.goes && self.top().asked.is_some()
    }

    /// The server answered, and the page doesn't show: the address opens in a new tab, in this one's place.
    fn late(&mut self, go: u64, target: &str) {
        let t = self.top();
        if !self.still_going(go) || t.page.target != target || !t.answered {
            return;
        }
        // A page that asks whether to leave isn't stuck: the user answers it.
        if self.questions.iter().any(|q| q.target == *target && q.kind == "leave") {
            return;
        }
        // The second time it is told; it goes on trying, and shows if it still comes.
        let Some(url) = t.to.clone().filter(|_| !self.swapped) else { return self.failed(target) };
        self.swap(url);
    }

    /// Opens the address in a new tab, in the place of the one in front.
    fn swap(&mut self, url: Url) {
        self.swapped = true;
        let t = self.tabs.last_mut().expect("a tab");
        (t.to, t.asked, t.told, t.loading) = (Some(url.clone()), Some(Instant::now()), false, true);
        self.say_page();
        let (cdp, view, go) = (self.cdp.clone(), self.view, self.goes);
        self.beside(async move { Some(Ev::Fresh(go, Page::open(&cdp, &view).await, url)) });
    }

    fn fresh(&mut self, go: u64, page: Arc<Page>, url: Url) {
        if !self.still_going(go) {
            self.cdp.post("Target.closeTarget", json!({ "targetId": page.target }), None);
            return;
        }
        self.hold.b.board_browsers.own_tab(&self.hold.browser, &page.target);
        // In the list before the old one closes: a page without a tab is the end of it all.
        let old = std::mem::replace(self.tabs.last_mut().expect("a tab"), Tab::new(page));
        self.drop_questions(|q| q.target == old.page.target);
        tokio::spawn(async move { old.page.shut().await });
        self.open(url);
        self.changed();
    }

    fn history(&self, target: &str, next: Next) {
        let Some(t) = self.tabs.iter().find(|t| t.page.target == target) else { return };
        let page = t.page.clone();
        self.beside(async move {
            let h = page.send("Page.getNavigationHistory", json!({}), Duration::from_secs(5)).await.ok()?;
            let list = h["entries"].as_array()?.iter().map(|e| (e["id"].as_i64().unwrap_or(-1), e["url"].as_str().unwrap_or("").to_string())).collect();
            Some(Ev::History(page.target.clone(), next, list, h["currentIndex"].as_u64()? as usize))
        });
    }

    /// Closes the window on top; the one below is the page again.
    fn close_top(&mut self) {
        if self.tabs.len() < 2 {
            return;
        }
        self.goes += 1;
        self.needs = None;
        let t = self.tabs.pop().expect("two tabs");
        let target = t.page.target.clone();
        tokio::spawn(async move { t.page.shut().await });
        self.drop_questions(|q| q.target == target);
        self.said_page = Value::Null;
        self.changed();
        self.say_question();
    }

    fn look_allowed(&self) {
        let h = (self.hold.b.clone(), self.hold.slug.clone(), self.hold.ticket.clone(), self.hold.browser.clone());
        let ev = self.ev.clone();
        tokio::task::spawn_blocking(move || {
            let (b, slug, ticket, browser) = h;
            let ok = Hold::allowed(&b, &slug, &ticket, &browser);
            let _ = ev.blocking_send(Ev::Allowed(ok));
        });
    }

    // ---- Questions

    fn ask(&mut self, target: &str, kind: &'static str, text: String, value: Option<String>, window: Option<Url>) {
        self.asked += 1;
        let q = Question { id: format!("q{}", self.asked), target: target.into(), kind, text, value, window, said: false };
        // A question of the page stops everything in it, so it comes before a window it asked for.
        if q.window.is_none() { self.questions.insert(0, q) } else { self.questions.push(q) }
        self.turn.fetch_add(1, Ordering::SeqCst);
        self.say_question();
    }

    /// The question that is open now: the first one of the page in front.
    fn open_question(&self) -> Option<usize> {
        let target = &self.top().page.target;
        self.questions.iter().position(|q| q.target == *target)
    }

    fn say_question(&mut self) {
        let Some(i) = self.open_question() else { return };
        // One at a time: another one that was on the screen goes back in line.
        let shown: Vec<String> = self.questions.iter_mut().enumerate().filter(|(k, q)| *k != i && q.said).map(|(_, q)| { q.said = false; q.id.clone() }).collect();
        for id in shown {
            self.say(&json!({ "t": "gone", "id": id }));
        }
        let q = &mut self.questions[i];
        if q.said {
            return;
        }
        q.said = true;
        let mut v = json!({ "t": "question", "id": q.id, "kind": q.kind, "text": q.text });
        if let Some(x) = &q.value {
            v["value"] = json!(x);
        }
        self.say(&v);
    }

    /// Questions that ended without the user's answer.
    fn drop_questions(&mut self, which: impl Fn(&Question) -> bool) {
        let (gone, left): (Vec<Question>, Vec<Question>) = std::mem::take(&mut self.questions).into_iter().partition(|q| which(q));
        self.questions = left;
        for q in gone.iter().filter(|q| q.said) {
            self.say(&json!({ "t": "gone", "id": q.id }));
        }
    }

    fn answer(&mut self, m: &Value) {
        let Some(i) = self.open_question().filter(|i| Some(self.questions[*i].id.as_str()) == m["id"].as_str()) else { return };
        let q = self.questions.remove(i);
        let ok = m["ok"] == json!(true);
        match q.window {
            None => {
                let mut p = json!({ "accept": ok });
                if let Some(t) = m["text"].as_str().filter(|_| q.kind == "prompt" && ok) {
                    p["promptText"] = json!(cut(t, WORDS_MAX));
                }
                if let Some(t) = self.tab(&q.target) {
                    t.page.post("Page.handleJavaScriptDialog", p);
                }
            }
            Some(url) if ok => {
                let (cdp, view) = (self.cdp.clone(), self.view);
                self.beside(async move { Some(Ev::Opened(Page::open(&cdp, &view).await, url)) });
            }
            Some(_) => {}
        }
        self.say_question();
        self.look_again();
    }

    /// A question is over: the page goes on, and may look different.
    fn look_again(&mut self) {
        self.read_soon();
        let (now, held) = (Instant::now(), self.view.held);
        if held { self.sharp.push((now + Duration::from_millis(150), true)) } else { self.looks.reset(now) }
    }

    // ---- What the window says

    /// True when the user closed it.
    fn message(&mut self, m: &Value) -> bool {
        let on = m["on"] == json!(true);
        let kind = m["t"].as_str().unwrap_or("");
        if !matches!(kind, "seen" | "show" | "size" | "start") {
            self.acted = Instant::now();
        }
        // What the user does now may be refused again: they hear it again.
        if matches!(kind, "tap" | "key" | "go") {
            self.said_notes.clear();
        }
        match kind {
            "end" => return true,
            "chrome" => return self.to_window(),
            "seen" => {
                if m["n"].as_u64() == Some(self.n) {
                    self.drawing = false;
                    self.send_next();
                }
            }
            "show" => {
                if self.view.show != on {
                    self.view.show = on;
                    self.next = None;
                    self.drawing = false;
                    self.fresh_picture();
                }
            }
            "hold" => {
                let was = std::mem::replace(&mut self.view.held, on);
                if on {
                    // Always a sharp picture, also when asked again after the page changed.
                    self.next = None;
                    self.recast();
                    self.sharp.push((Instant::now(), true));
                    if !was {
                        self.turn.fetch_add(1, Ordering::SeqCst);
                    }
                } else if was {
                    self.parts = None;
                    self.sharp.clear();
                    self.fresh_picture();
                }
            }
            "size" => {
                let old = self.view;
                self.view.resize(m);
                if self.view != old {
                    for t in &self.tabs {
                        t.page.resize(&self.view);
                    }
                    self.fresh_picture();
                    self.read_soon();
                }
            }
            "go" => match m["url"].as_str().and_then(web_pages::typed_url) {
                Some(u) => self.go(u),
                None => self.say(&error("address", NOT_WEB)),
            },
            "reload" => {
                let t = self.top();
                match t.fresh.then(|| Url::parse(&t.url).ok()).flatten() {
                    // Nothing ever opened in it: a reload would only load the blank page again.
                    Some(u) => self.go(u),
                    None => self.leave(Way::Reload),
                }
            }
            // Back from Google's sign-in: the page before it never left.
            "back" if self.needs.is_some() && !self.top().fresh => {
                self.needs = None;
                if self.tabs.len() > 1 && !self.top().ok { self.close_top() } else { self.changed() }
            }
            "back" => self.leave(Way::Back),
            "answer" => self.answer(m),
            "login" => self.pick_login(m),
            "save" => self.answer_offer(m),
            _ => self.act(m),
        }
        false
    }

    fn act(&mut self, m: &Value) {
        let Some(act) = Act::of(m) else { return };
        if matches!(act, Act::Text(_) | Act::Fill(_)) {
            self.wrote = true;
            self.pw.typed_here = true;
            self.typing();
        }
        if act.writes() {
            self.writes();
        }
        if let Act::Find(list) = &act {
            self.parts = Some(list.clone());
        }
        let pick = matches!(act, Act::Pick { .. });
        // Only a page the user can see: not Chrome's own error page, and not one behind a question.
        if !self.top().ok || self.needs.is_some() || self.open_question().is_some() || (self.view.held && !act.while_held()) {
            if pick {
                self.say(&json!({ "t": "part", "part": null, "rect": null }));
            }
            return;
        }
        self.job(act);
    }

    fn job(&self, act: Act) {
        let job = Job { page: self.top().page.clone(), phone: self.view.phone, turn: self.turn.load(Ordering::SeqCst), typed: self.pw.typed_here, act };
        // Full: the page has been busy for hundreds of taps and keys; more of them help nobody.
        let _ = self.jobs.try_send(job);
    }

    // ---- What Chrome says

    /// True when the page itself is gone.
    fn event(&mut self, (method, p, session): CdpEvent) -> bool {
        let Some(session) = session else {
            // A tab that ended by itself (Chrome closed it, or another program did).
            if method == "Target.detachedFromTarget" {
                let gone = p["sessionId"].as_str().unwrap_or("");
                let Some(i) = self.tabs.iter().position(|t| t.page.session == gone) else { return false };
                if i == 0 {
                    return true;
                }
                while self.tabs.len() > i {
                    self.close_top();
                }
            }
            return false;
        };
        let Some(i) = self.tabs.iter().position(|t| t.page.owns(&session)) else { return false };
        let page = self.tabs[i].page.clone();
        let target = page.target.clone();
        let front = i + 1 == self.tabs.len();
        let of_main = |k: &str| p[k].as_str() == Some(&target);
        match method.as_str() {
            "Page.screencastFrame" => self.live_picture(&target, &session, &p),
            "Target.attachedToTarget" => {
                if let (Some(s), Some(f)) = (p["sessionId"].as_str(), p["targetInfo"]["targetId"].as_str()) {
                    if p["targetInfo"]["type"] == json!("worker") { page.worker_in(&session, s) } else { page.frame_in(f, s) }
                }
            }
            "Target.detachedFromTarget" => page.frame_out(p["sessionId"].as_str().unwrap_or("")),
            "Page.frameNavigated" if p["frame"]["parentId"].is_null() && p["frame"]["id"].as_str() == Some(&target) => self.navigated(i, &p["frame"]),
            "Page.navigatedWithinDocument" if of_main("frameId") => {
                if let Some(u) = p["url"].as_str().and_then(web_pages::web_url) {
                    self.tabs[i].url = shown_url(&u);
                    self.history(&target, Next::Look);
                    // Google says no without a new page.
                    if front && shows_sign_in(u.as_str()) {
                        self.google(&target, u.as_str(), false);
                    }
                    if front {
                        self.say_page();
                        self.read_soon();
                    }
                }
            }
            "Page.frameStartedLoading" if of_main("frameId") => {
                let t = &mut self.tabs[i];
                t.loading = true;
                if t.asked.is_none() {
                    (t.asked, t.told) = (Some(Instant::now()), false);
                }
                self.say_page();
            }
            "Page.frameStoppedLoading" if of_main("frameId") => {
                let t = &mut self.tabs[i];
                if t.leaving {
                    return false;
                }
                (t.loading, t.asked, t.given) = (false, None, false);
                let next = if std::mem::take(&mut t.blocked) { Next::Leave } else { Next::Look };
                self.history(&target, next);
                if front {
                    self.say_page();
                    self.read_soon();
                    self.sharp_soon();
                }
            }
            // A link or script on its way to another address, before it goes there.
            "Page.frameScheduledNavigation" | "Page.frameRequestedNavigation" if of_main("frameId") && p["disposition"].as_str().is_none_or(|d| d == "currentTab") => {
                let to = p["url"].as_str().unwrap_or("");
                if Url::parse(to).is_ok_and(|u| !matches!(u.scheme(), "http" | "https" | "javascript")) {
                    if goes_to_app(to) { self.note(NO_APPS) } else { self.refuse() }
                } else if let Some(u) = web_pages::web_url(to) {
                    self.tabs[i].to = Some(u);
                }
            }
            "Page.windowOpen" => self.window_asked(&target, &p),
            "Page.javascriptDialogOpening" => {
                let kind = match p["type"].as_str() {
                    Some("alert") => "alert",
                    Some("prompt") => "prompt",
                    Some("beforeunload") => "leave",
                    _ => "confirm",
                };
                let value = (kind == "prompt").then(|| cut(p["defaultPrompt"].as_str().unwrap_or(""), WORDS_MAX));
                let text = if kind == "leave" { String::new() } else { cut(p["message"].as_str().unwrap_or(""), WORDS_MAX) };
                self.ask(&target, kind, text, value, None);
            }
            "Page.javascriptDialogClosed" => {
                self.drop_questions(|q| q.target == target && q.window.is_none());
                self.say_question();
                self.look_again();
            }
            "Page.fileChooserOpened" => self.note_use("This page can't pick a file here. Use Chrome window for that.", "This page can't pick a file here. Use Open on your Mac for that."),
            "Page.downloadWillBegin" => {
                if let Some(g) = p["guid"].as_str() {
                    self.cdp.post("Browser.cancelDownload", json!({ "guid": g }), None);
                }
                self.note_use(NO_FILES.0, NO_FILES.1);
            }
            "DeviceAccess.deviceRequestPrompted" => {
                self.cdp.post("DeviceAccess.cancelPrompt", json!({ "id": p["id"] }), Some(&session));
                self.note("This page can't use a device here.");
            }
            "Fetch.authRequired" => {
                let answer = json!({ "requestId": p["requestId"], "authChallengeResponse": { "response": "CancelAuth" } });
                self.cdp.post("Fetch.continueWithAuth", answer, Some(&session));
                self.note_use("This site asks for a password in a box this browser can't show. Use Chrome window for that.", "This site asks for a password in a box this browser can't show. Use Open on your Mac for that.");
            }
            "Fetch.requestPaused" => self.answer_came(&p, &session, of_main("frameId")),
            "Inspector.targetCrashed" if session == page.session => {
                page.moved_on();
                self.drop_questions(|q| q.target == target);
                let t = &mut self.tabs[i];
                (t.ok, t.loading, t.asked, t.crashed) = (false, false, None, true);
                if front {
                    self.say_page();
                    self.say(&error("failed", "This page stopped working. Reload it to try again."));
                }
            }
            _ => {}
        }
        false
    }

    /// A request for a page, on its way out (no status yet) or with its answer: held back until it is clear that Chrome shows it as one.
    fn answer_came(&mut self, p: &Value, session: &str, main: bool) {
        let id = &p["requestId"];
        let header = |name: &str| {
            p["responseHeaders"].as_array().into_iter().flatten().find(|h| h["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(name))).and_then(|h| h["value"].as_str()).unwrap_or("")
        };
        let status = p["responseStatusCode"].as_u64().unwrap_or(0);
        let to = header("location");
        let elsewhere = main && (300..400).contains(&status) && !to.is_empty() && {
            let base = p["request"]["url"].as_str().and_then(|u| Url::parse(u).ok());
            // Chrome reads it from the page's address too; one it can't read goes nowhere.
            base.and_then(|b| b.join(to).ok()).is_some_and(|u| !matches!(u.scheme(), "http" | "https"))
        };
        // Google refuses a sign-in here: its page never loads (`catch_of`, as in an open window).
        let google = main && status == 0 && p["request"]["url"].as_str().filter(|u| shows_sign_in(u)).is_some();
        let file = header("content-disposition").trim_start().to_ascii_lowercase().starts_with("attachment");
        if google {
            self.cdp.post("Fetch.failRequest", json!({ "requestId": id, "errorReason": "Aborted" }), Some(session));
            let (target, url) = (p["frameId"].as_str().unwrap_or("").to_string(), p["request"]["url"].as_str().unwrap_or("").to_string());
            self.google(&target, &url, true);
        } else if elsewhere || file {
            // "Aborted" leaves the page that was there.
            self.cdp.post("Fetch.failRequest", json!({ "requestId": id, "errorReason": "Aborted" }), Some(session));
            if elsewhere { self.refuse() } else { self.note_use(NO_FILES.0, NO_FILES.1) }
        } else {
            self.cdp.post("Fetch.continueRequest", json!({ "requestId": id }), Some(session));
            if main
                && status > 0
                && let Some(t) = self.tabs.iter_mut().find(|t| t.page.session == session)
            {
                t.status = status;
            }
            if main && status > 0 && !(300..400).contains(&status) && session == self.top().page.session && self.top().given {
                self.tabs.last_mut().expect("a tab").answered = true;
                let (go, target) = (self.goes, self.top().page.target.clone());
                self.beside(async move {
                    tokio::time::sleep(SHOWS).await;
                    Some(Ev::Late(go, target))
                });
            }
        }
    }

    fn navigated(&mut self, i: usize, f: &Value) {
        let front = i + 1 == self.tabs.len();
        let t = &mut self.tabs[i];
        let target = t.page.target.clone();
        t.page.moved_on();
        let missed = f["unreachableUrl"].as_str().filter(|u| !u.is_empty());
        let raw = format!("{}{}", f["url"].as_str().unwrap_or(""), f["urlFragment"].as_str().unwrap_or(""));
        let blank = t.fresh && raw == "about:blank";
        if blank {
            return;
        }
        t.pages += 1;
        let was = std::mem::replace(&mut t.fresh, false);
        if front {
            self.needs = None;
        }
        let t = &mut self.tabs[i];
        (t.asked, t.to, t.crashed, t.given, t.answered, t.blocked) = (None, None, false, false, false, false);
        t.title.clear();
        match (missed, web_pages::web_url(&raw)) {
            // Chrome's own "blocked" page, in place of the app (`no_apps.rs`): back to the page that asked. The link said
            // so already, a redirect didn't.
            (Some(u), _) if goes_to_app(u) => {
                t.ok = false;
                t.fresh = was;
                // Left once it is there: a step back that comes while it loads can get lost.
                t.blocked = true;
                self.note(NO_APPS);
            }
            (Some(u), _) => {
                t.ok = false;
                if let Ok(u) = Url::parse(u) {
                    t.url = shown_url(&u);
                }
                self.failed(&target);
            }
            (None, Some(u)) => {
                t.ok = true;
                t.told = false;
                t.url = shown_url(&u);
            }
            // A page Chrome made itself, or one from inside another page: nothing of it is shown or can be touched.
            (None, None) => {
                t.ok = false;
                t.fresh = was;
                self.refuse();
                self.history(&target, Next::Leave);
            }
        }
        self.history(&target, Next::Look);
        self.drop_questions(|q| q.target == target && q.window.is_none());
        if front {
            self.changed();
            self.sharp_soon();
        }
    }

    /// A page didn't load: said once.
    fn failed(&mut self, target: &str) {
        let front = self.is_top(target);
        let Some(t) = self.tab(target) else { return };
        t.loading = false;
        if std::mem::replace(&mut t.told, true) || !front {
            return;
        }
        let (going, answered) = (t.going(), t.answered);
        self.say_page();
        let mut e = match going.as_ref().filter(|u| web_pages::is_local(u)) {
            _ if answered => error("failed", "The browser is still busy with the page before this one. Close this page, choose Close window for the browser in the Browsers settings, then open the page again."),
            Some(u) => {
                let at = u.port().map_or(String::new(), |p| format!(":{p}"));
                error("silent", &format!("Nothing answers at {}{at} on this Mac. The page's server may not be running.", cut(u.host_str().unwrap_or(""), 100)))
            }
            None => error("failed", "This page didn't load. Check the address, or try again."),
        };
        // The page it is about: the one that is there can still be another.
        if let Some(u) = going {
            (e["url"], e["share"]) = (json!(shown_url(&u)), json!(shared_url(u.as_str())));
        }
        self.say(&e);
    }

    fn window_asked(&mut self, target: &str, p: &Value) {
        let raw = p["url"].as_str().unwrap_or("");
        let Some(url) = web_pages::web_url(raw) else {
            if raw.is_empty() || raw == "about:blank" {
                self.note_use("This page tried to open an empty window. Use Chrome window if you need it.", "This page tried to open an empty window. Use Open on your Mac if you need it.");
            } else if goes_to_app(raw) {
                self.note(NO_APPS);
            } else {
                self.refuse();
            }
            return;
        };
        if p["userGesture"] != json!(true) {
            // Chrome blocks these in every window.
            self.note("This page tried to open a window by itself.");
        } else if self.tabs.len() >= TABS_MAX || self.questions.len() >= QUESTIONS_MAX {
            self.note("This page opened too many windows. Go back first.");
        } else {
            self.ask(target, "window", shown_url(&url), None, Some(url));
        }
    }

    // ---- What the calls beside found

    fn found(&mut self, e: Ev) -> Option<Value> {
        match e {
            Ev::Allowed(ok) => {
                if !ok {
                    return Some(closed("browser", NO_BROWSER));
                }
            }
            Ev::Acted(target, did) => {
                if self.is_top(&target) {
                    self.read_soon();
                    self.tapped |= did == Did::Tap;
                    if matches!(did, Did::Tap | Did::Next) {
                        self.went_to_field();
                    }
                    if self.casting.is_some() {
                        self.check = Some(Instant::now() + CAST_LIMIT);
                    }
                    if did == Did::Scroll && self.view.held {
                        let now = Instant::now();
                        self.sharp.retain(|(_, always)| *always);
                        self.sharp.extend([150, 700].map(|ms| (now + Duration::from_millis(ms), false)));
                    }
                }
            }
            Ev::Picked(target, v) => {
                let v = if self.is_top(&target) { v } else { Value::Null };
                self.say(&json!({ "t": "part", "part": part(&v["part"]), "rect": rect(&v["rect"]) }));
                if self.view.held {
                    // The page may have moved under the still picture since it was taken.
                    self.sharp.push((Instant::now(), false));
                }
            }
            Ev::Found(target, v) => {
                if self.is_top(&target) {
                    self.say(&parts(&v));
                }
            }
            Ev::Read(target, r) => {
                self.reading = false;
                if self.is_top(&target)
                    && let Some((first, last)) = r
                {
                    let title = cut(first["title"].as_str().unwrap_or(""), TITLE_MAX);
                    if let (Some(w), Some(h)) = (first["w"].as_f64(), first["h"].as_f64()) {
                        *self.top().page.shown.lock() = (w, h);
                    }
                    self.tabs.last_mut().expect("a tab").title = title;
                    if first["passkey"] == json!(true) || last["passkey"] == json!(true) {
                        self.note_use("Passkeys don't work here. Use Chrome window for that.", "Passkeys don't work here. Use Open on your Mac for that.");
                    }
                    self.say_page();
                    if std::mem::take(&mut self.tapped) && last["field"].is_object() {
                        self.said_field = Value::Null;
                    }
                    self.say_field(last["field"].clone());
                    self.login_field(&first, &last);
                    if std::mem::take(&mut self.wrote) {
                        self.typing();
                    }
                }
            }
            Ev::Names(origin, list) => self.names_read(origin, list),
            Ev::Filled(target, login, how) => self.login_filled(&target, login, how),
            Ev::Sent(target, typed) => self.sent(&target, typed),
            Ev::Asks(asks) => self.looked(asks),
            Ev::Offer(o) => self.offer_came(o),
            Ev::Saved(text) => self.password_saved(text),
            Ev::Shot { target, sharp, jpeg } => self.shot(&target, sharp, jpeg),
            Ev::Missed(target) => self.failed(&target),
            Ev::Free(go, way, free) => self.free(go, way, free),
            Ev::Late(go, target) => self.late(go, &target),
            Ev::Fresh(go, Ok(page), url) => self.fresh(go, page, url),
            // The one that is there goes on trying, and its silence is told.
            Ev::Fresh(_, Err(_), _) => {}
            Ev::Opened(Ok(page), url) => {
                self.tabs.last_mut().expect("a tab").leaving = false;
                self.hold.b.board_browsers.own_tab(&self.hold.browser, &page.target);
                self.tabs.push(Tab::new(page));
                self.said_page = Value::Null;
                self.go(url);
                self.changed();
            }
            Ev::Opened(Err(_), _) => self.note("That window couldn't be opened."),
            Ev::History(target, next, list, at) => self.went(&target, next, &list, at),
        }
        None
    }

    fn went(&mut self, target: &str, next: Next, list: &[(i64, String)], at: usize) {
        let web = |e: &&(i64, String)| web_pages::web_url(&e.1).is_some();
        let before = list.iter().take(at).rev().find(web).map(|e| e.0);
        let many = self.tabs.len() > 1;
        let front = self.is_top(target);
        let acted = self.acted;
        let Some(t) = self.tab(target) else { return };
        let to = match next {
            Next::Look => {
                t.back = before.is_some();
                if front {
                    self.say_page();
                }
                return;
            }
            Next::Back if before.is_none() => {
                if many && front {
                    self.close_top();
                }
                return;
            }
            Next::Back if t.held => {
                let url = list.iter().take(at).rev().find(web).and_then(|e| web_pages::web_url(&e.1));
                if let Some(url) = url {
                    self.swap(url);
                }
                return;
            }
            Next::Back => before,
            // It went there again at once, by itself: leave it, or this would never end.
            Next::Leave if t.left.replace(Instant::now()).is_some_and(|l| l.elapsed() < Duration::from_secs(5) && acted < l) => None,
            Next::Leave => before.or_else(|| list.iter().skip(at + 1).find(web).map(|e| e.0)),
        };
        match to {
            Some(id) => {
                (t.asked, t.told) = (Some(Instant::now()), false);
                t.page.post("Page.navigateToHistoryEntry", json!({ "entryId": id }));
            }
            // Nothing to go back to: an empty tab stays, and the address field works.
            None => t.page.post("Page.stopLoading", json!({})),
        }
    }

    // ---- Timers

    fn due(&self) -> Instant {
        let mut at = Instant::now() + Duration::from_secs(60);
        if !self.reading {
            at = self.reads.iter().fold(at, |a, r| a.min(*r));
        }
        for t in [self.waiting.map(|t| t + CAST_LIMIT), self.check].into_iter().flatten() {
            at = at.min(t);
        }
        if !self.shooting && self.can_show() {
            if self.view.held {
                at = self.sharp.iter().fold(at, |a, s| a.min(s.0));
            } else if let Some(d) = self.looks.due() {
                at = at.min(d);
            }
        }
        at
    }

    fn timers(&mut self) {
        let now = Instant::now();
        if !self.reading && self.reads.iter().any(|r| *r <= now) {
            self.reads.retain(|r| *r > now);
            self.read();
        }
        if self.waiting.is_some_and(|t| t + CAST_LIMIT <= now) {
            self.cast_again();
        }
        if self.check.is_some_and(|t| t <= now) {
            self.check = None;
            self.looks.look(now);
        }
        if !self.shooting && self.can_show() {
            if self.view.held && self.sharp.iter().any(|s| s.0 <= now) {
                // One picture serves everything that is due.
                if self.sharp.iter().any(|s| s.0 <= now && s.1) {
                    self.last_sharp = 0;
                }
                self.sharp.retain(|s| s.0 > now);
                self.shoot(true);
            } else if !self.view.held && self.looks.due().is_some_and(|d| d <= now) {
                self.looks.taking();
                self.shoot(false);
            }
        }
    }

    fn each_second(&mut self) {
        self.visit();
        self.look_at_try();
        // What a page does by itself: a title, a field that got the cursor.
        if self.link.is_some() && self.view.show && self.reads.is_empty() {
            self.reads.push(Instant::now());
        }
        let late: Vec<String> = self
            .tabs
            .iter()
            .filter(|t| {
                let limit = if t.going().is_some_and(|u| web_pages::is_local(&u)) { SILENT } else { SLOW };
                !t.told && t.asked.is_some_and(|a| a.elapsed() > limit)
            })
            .map(|t| t.page.target.clone())
            .collect();
        for t in late {
            if self.open_question().is_none() {
                self.failed(&t);
            }
        }
    }

    // ---- The field with the cursor

    fn read_soon(&mut self) {
        let now = Instant::now();
        self.reads = vec![now + Duration::from_millis(40), now + Duration::from_millis(300)];
    }

    fn read(&mut self) {
        if !self.top().ok || self.needs.is_some() || self.link.is_none() || self.open_question().is_some() {
            return;
        }
        self.reading = true;
        let page = self.top().page.clone();
        self.beside(async move {
            let r = page.deep("field", &[]).await.ok();
            Some(Ev::Read(page.target.clone(), r))
        });
    }

    // ---- Pictures

    /// Somebody looks, at a page that may be seen.
    fn can_show(&self) -> bool {
        self.link.is_some() && self.view.show && self.top().ok && self.needs.is_none()
    }

    /// Live pictures from the page in front, and from nowhere else; none while held or hidden.
    fn recast(&mut self) {
        let want = (self.can_show() && !self.view.held).then(|| self.top().page.target.clone());
        if self.casting == want {
            return;
        }
        self.stop_cast();
        if let Some(t) = &want {
            if let Some(t) = self.tab(t) {
                t.page.post("Page.startScreencast", json!({ "format": "jpeg", "quality": LIVE_QUALITY, "everyNthFrame": 1 }));
            }
            self.casting = want;
            self.waiting = Some(Instant::now());
        }
    }

    fn stop_cast(&mut self) {
        (self.waiting, self.check) = (None, None);
        if let Some(t) = self.casting.take()
            && let Some(t) = self.tab(&t)
        {
            t.page.post("Page.stopScreencast", json!({}));
        }
    }

    fn cast_again(&mut self) {
        self.stop_cast();
        self.recast();
    }

    /// What the window shows is out of date: another page, size or window.
    fn fresh_picture(&mut self) {
        self.stop_cast();
        self.next = None;
        self.recast();
        let now = Instant::now();
        self.looks.reset(now);
        if self.view.held {
            self.sharp.push((now + Duration::from_millis(150), true));
        }
    }

    /// The page changed while held.
    fn sharp_soon(&mut self) {
        if self.view.held {
            self.sharp.push((Instant::now() + Duration::from_millis(150), false));
        }
    }

    fn live_picture(&mut self, target: &str, session: &str, p: &Value) {
        // Answered at once, so Chrome goes on: the window gets the newest one whenever it is ready for it.
        self.cdp.post("Page.screencastFrameAck", json!({ "sessionId": p["sessionId"] }), Some(session));
        if self.casting.as_deref() != Some(target) || !self.can_show() {
            return;
        }
        (self.waiting, self.check) = (None, None);
        let data = p["data"].as_str().unwrap_or("");
        let looks = self.looks.frame(hash(data.as_bytes()), Instant::now(), self.acted);
        if looks == Frame::Show
            && let Ok(jpeg) = base64::engine::general_purpose::STANDARD.decode(data)
        {
            self.next = Some(Pic { jpeg: jpeg.into(), sharp: false });
            self.send_next();
        }
    }

    fn shoot(&mut self, sharp: bool) {
        // The page stands still behind its question: its last picture is right.
        if self.questions.iter().any(|q| q.window.is_none() && q.target == self.top().page.target) {
            return;
        }
        self.shooting = true;
        let page = self.top().page.clone();
        self.beside(async move {
            let r: Result<Value, CdpError> = page.sharp_picture(CLEAR_QUALITY, SHOT_LIMIT).await;
            let data = r.ok().and_then(|v| v["data"].as_str().map(str::to_string));
            // A few hundred KB: decoded away from the threads that answer requests.
            let jpeg = match data {
                Some(d) => tokio::task::spawn_blocking(move || base64::engine::general_purpose::STANDARD.decode(d).ok().map(Bytes::from)).await.ok().flatten(),
                None => None,
            };
            Some(Ev::Shot { target: page.target.clone(), sharp, jpeg })
        });
    }

    fn shot(&mut self, target: &str, sharp: bool, jpeg: Option<Bytes>) {
        self.shooting = false;
        let now = Instant::now();
        if !self.can_show() || !self.is_top(target) || sharp != self.view.held {
            // Asked again if it is still wanted: by then the page is the right one.
            if self.can_show() && !self.view.held {
                self.looks.missed(now);
            }
            return;
        }
        let Some(jpeg) = jpeg else {
            if sharp { self.sharp.push((now + Duration::from_secs(1), true)) } else { self.looks.missed(now) }
            return;
        };
        if sharp {
            let h = hash(&jpeg);
            if h != self.last_sharp {
                self.last_sharp = h;
                self.next = Some(Pic { jpeg, sharp });
                self.send_next();
            }
            // The marks move with the page.
            if let Some(list) = self.parts.clone() {
                self.job(Act::Find(list));
            }
        } else if self.looks.taken(now) {
            let h = hash(&jpeg);
            if std::mem::replace(&mut self.last_clear, h) == h && !self.looks.moved() {
                return;
            }
            if !self.looks.moved() {
                // It changed, and no live picture said so.
                self.cast_again();
            }
            self.next = Some(Pic { jpeg, sharp });
            self.send_next();
        }
    }

    /// The newest picture, once the window has drawn the last one.
    fn send_next(&mut self) {
        if self.drawing {
            return;
        }
        let Some(p) = self.next.take() else { return };
        self.n += 1;
        let (w, h) = picture::size(&p.jpeg).unwrap_or((self.view.w, self.view.h));
        let head = json!({ "t": "picture", "n": self.n, "w": w, "h": h, "sharp": p.sharp }).to_string();
        self.drawing = true;
        if self.link.as_ref().is_some_and(|l| l.tx.try_send(Out::Picture(head, p.jpeg)).is_err()) {
            self.link = None;
        }
    }
}

/// The next message of the window; None once when it is gone, then never.
async fn hear(link: &mut Option<Link>) -> Option<Value> {
    match link {
        Some(l) => l.rx.recv().await,
        None => std::future::pending().await,
    }
}

/// An address as the window shows it: no name and password, cut.
fn shown_url(u: &Url) -> String {
    let mut u = u.clone();
    let _ = u.set_username("");
    let _ = u.set_password(None);
    cut(u.as_str(), URL_MAX)
}

/// An address for the comments and the chat: without anything that may be secret.
fn shared_url(u: &str) -> String {
    last_pages::share_url(u).map(|u| cut(&u, URL_MAX)).unwrap_or_default()
}

/// A link that starts another program (mail, a phone call, an app's own kind), not one of the browser's own pages.
fn goes_to_app(url: &str) -> bool {
    Url::parse(url).is_ok_and(|u| !matches!(u.scheme(), "http" | "https" | "file" | "filesystem" | "data" | "blob" | "about" | "javascript" | "view-source" | "ftp" | "ws" | "wss") && !u.scheme().starts_with("chrome") && !u.scheme().starts_with("devtools"))
}

/// The page's answers are its own words: only the known fields go on, cut to the lengths a mockup's comments have.
fn part(v: &Value) -> Value {
    if !v.is_object() {
        return Value::Null;
    }
    let s = |k: &str, max: usize| cut(v[k].as_str().unwrap_or(""), max);
    json!({ "kind": s("kind", 40), "words": s("words", 120), "near": s("near", 120), "selector": selector(&v["selector"]), "key": s("key", 200) })
}

/// One that is too long would name something else when cut: it is left out.
fn selector(v: &Value) -> &str {
    v.as_str().filter(|s| s.chars().count() <= 300).unwrap_or("")
}

fn rect(v: &Value) -> Value {
    let n = |k: &str| v[k].as_f64().filter(|x| x.is_finite());
    match (n("x"), n("y"), n("w"), n("h")) {
        (Some(x), Some(y), Some(w), Some(h)) => json!({ "x": x, "y": y, "w": w, "h": h }),
        _ => Value::Null,
    }
}

fn parts(v: &Value) -> Value {
    let list = |k: &str| v[k].as_array().cloned().unwrap_or_default();
    let id = |x: &Value| cut(x.as_str().unwrap_or(""), 20);
    let found: Vec<Value> = list("found").iter().filter(|f| rect(&f["rect"]).is_object()).map(|f| json!({ "id": id(&f["id"]), "rect": rect(&f["rect"]) })).collect();
    let missing: Vec<String> = list("missing").iter().map(id).collect();
    let moved: Vec<Value> = list("moved").iter().map(|m| json!({ "id": id(&m["id"]), "selector": selector(&m["selector"]) })).collect();
    json!({ "t": "parts", "found": found, "missing": missing, "moved": moved })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_page_says_is_cut_and_shaped() {
        let p = part(&json!({ "kind": "button", "words": "x".repeat(500), "extra": "<script>", "selector": 5 }));
        assert_eq!(p["words"].as_str().unwrap().len(), 120);
        assert_eq!(p["selector"], json!(""));
        assert!(p.get("extra").is_none());
        assert_eq!(part(&Value::Null), Value::Null);
        assert_eq!(rect(&json!({ "x": 0.1, "y": 0, "w": "1", "h": 1 })), Value::Null);
        let v = parts(&json!({ "found": [{ "id": "m_a", "rect": null }], "missing": ["m_b"] }));
        assert_eq!(v, json!({ "t": "parts", "found": [], "missing": ["m_b"], "moved": [] }));
    }

    #[test]
    fn links_to_apps_and_to_pages_that_are_refused() {
        for u in ["mailto:a@example.com", "tel:123", "slack://open", "x-apple.systempreferences:"] {
            assert!(goes_to_app(u), "{u}");
        }
        for u in ["file:///etc/passwd", "chrome://settings", "chrome-extension://x/y", "data:text/html,x", "https://example.com"] {
            assert!(!goes_to_app(u), "{u}");
        }
        assert_eq!(shown_url(&Url::parse("https://me:pw@example.com/a").unwrap()), "https://example.com/a");
    }
}

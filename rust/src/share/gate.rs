//! The share port: where Cloudflare's tunnel sends the share address, on 127.0.0.1 only. It has its own small list of
//! routes and never reaches the board's request handling, so a new board route is closed here until somebody adds it.
//!
//! It listens while something is shared and for a day after. Whatever isn't on the list, for whatever reason, is the
//! same `404 {"error":"not found"}`.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddrV4};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use ckanban_board::gate::request::{HUDDLE_HEADER, LISTENER_HEADER, LOGIN_HEADER, RUN_HEADER};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, COOKIE, HOST, HeaderMap, HeaderName, HeaderValue, ORIGIN, REFERRER_POLICY, UPGRADE, X_CONTENT_TYPE_OPTIONS};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use parking_lot::Mutex;
use serde_json::{Value, json as j};
use tokio::net::TcpListener;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

use super::store::{State, is_share_id};
use super::{Shares, Visitor};
use crate::guarded::Guarded;
use crate::routes::Native;
use crate::web::{Body, Web, full};

/// The cookie of a person's pass, before the share's id.
pub const COOKIE_NAME: &str = "__Host-ckshare-";
/// A JSON body: a message of 20,000 characters, each at most 12 bytes escaped.
const BODY_MAX: usize = 256 * 1024;
const BODY_WAIT: Duration = Duration::from_secs(30);
/// Reads one person has worked on at a time. The page asks for more at once: those wait in line.
const READS: usize = 4;
const LINE_WAIT: Duration = Duration::from_secs(20);

const PAGE_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CLOSED_PAGE: &str = "<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>This link has closed</title><body style=\"font:16px -apple-system,system-ui,sans-serif;margin:2rem;max-width:32rem\"><h1 style=\"font-size:1.3rem\">This link has closed</h1><p>Ask whoever sent it to you for a new one.</p></body></html>\n";

/// What would make a request count as one of the board's own.
const BOARD_HEADERS: [&str; 8] = [RUN_HEADER, HUDDLE_HEADER, "x-ckanban-quick-chat", "x-ckanban-ask", "x-ckanban-agent", "x-ckanban-agent-pass", "x-ckanban-team-pass", LOGIN_HEADER];

/// A read's own parts beside its path.
pub(super) struct Asked<'a> {
    pub get: bool,
    pub query: &'a str,
    pub headers: &'a HeaderMap,
    pub native: &'a Native,
}

pub struct ShareGate {
    port: u16,
    shares: Arc<Shares>,
    web: Arc<Web>,
    native: Arc<Native>,
    accept: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Bumped to end every open connection.
    epoch: watch::Sender<u64>,
    said: OnceLock<()>,
    /// By share and person: their reads now, and those in line.
    reads: Mutex<HashMap<(String, String), Arc<Semaphore>>>,
}

pub(super) fn json(status: u16, v: &Value) -> Response<Body> {
    let mut r = Response::new(full(Bytes::from(v.to_string())));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    r
}

fn not_found() -> Response<Body> {
    json(404, &j!({ "error": "not found" }))
}

pub(super) fn busy() -> Response<Body> {
    json(429, &j!({ "error": "too much at once; try again in a moment" }))
}

fn html(status: StatusCode, text: &'static str) -> Response<Body> {
    let mut r = Response::new(full(Bytes::from_static(text.as_bytes())));
    *r.status_mut() = status;
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    r
}

/// The header's one value; None when it is missing, repeated or not plain text.
fn one<'a>(h: &'a HeaderMap, name: &HeaderName) -> Option<&'a str> {
    let mut all = h.get_all(name).iter();
    let v = all.next()?;
    if all.next().is_some() { None } else { v.to_str().ok() }
}

/// The path's parts, each decoded once. None for anything a path of ours never holds: empty, "." and ".." parts,
/// encoded slashes, control characters, escapes that aren't UTF-8.
fn split(path: &str) -> Option<Vec<String>> {
    path.strip_prefix('/')?.split('/').map(part).collect()
}

fn part(raw: &str) -> Option<String> {
    let b = raw.as_bytes();
    let whole = (0..b.len()).all(|i| b[i] != b'%' || (b.get(i + 1).is_some_and(u8::is_ascii_hexdigit) && b.get(i + 2).is_some_and(u8::is_ascii_hexdigit)));
    let p = percent_encoding::percent_decode_str(raw).decode_utf8().ok()?.into_owned();
    let bad = !whole || p.is_empty() || p == "." || p == ".." || p.contains(['/', '\\']) || p.chars().any(char::is_control);
    (!bad).then_some(p)
}

/// A board, ticket, huddle, tool call or teammate as it stands in a path. No "%", so a second decoding changes nothing.
fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 200 && !s.starts_with('.') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-.:|=@~".contains(&b))
}

/// The passes a request carries: share id and pass. A cookie sent twice counts as none.
fn passes(h: &HeaderMap) -> Vec<(String, String)> {
    let mut all: Vec<(String, String)> = vec![];
    for line in h.get_all(COOKIE) {
        for pair in line.to_str().unwrap_or_default().split(';') {
            if let Some((k, v)) = pair.trim().split_once('=')
                && let Some(sid) = k.strip_prefix(COOKIE_NAME).filter(|s| is_share_id(s))
            {
                all.push((sid.to_string(), v.to_string()));
            }
        }
    }
    let twice = |sid: &str| all.iter().filter(|(s, _)| s == sid).count() > 1;
    // More shares than one board can have: not a browser of ours.
    all.iter().filter(|(s, _)| !twice(s)).take(40).cloned().collect()
}

/// Who a limit counts: the visitor's address as Cloudflare saw it (an IPv6 home by its network).
fn visitor(h: &HeaderMap) -> String {
    match one(h, &HeaderName::from_static("cf-connecting-ip")).and_then(|v| v.trim().parse::<IpAddr>().ok()) {
        Some(IpAddr::V6(a)) => format!("{:?}", &a.segments()[..4]),
        Some(a) => a.to_string(),
        None => "unknown".into(),
    }
}

impl ShareGate {
    pub fn new(port: u16, shares: Arc<Shares>, web: Arc<Web>, native: Arc<Native>) -> Arc<ShareGate> {
        Arc::new(ShareGate { port, shares, web, native, accept: Mutex::new(None), epoch: watch::Sender::new(0), said: OnceLock::new(), reads: Mutex::default() })
    }

    /// Listens while something is shared and for a day after, else not. Whether it listens now.
    pub fn sync(self: &Arc<Self>) -> bool {
        if !self.shares.port_wanted() {
            self.close();
            return false;
        }
        self.listen()
    }

    /// Takes the port. False: another program has it, and the address must not lead there.
    pub fn listen(self: &Arc<Self>) -> bool {
        let mut accept = self.accept.lock();
        if accept.as_ref().is_some_and(|a| !a.is_finished()) {
            return true;
        }
        // Loopback only. A std bind doesn't wait, so no lock is held across an await.
        let l = std::net::TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.port)).and_then(|l| l.set_nonblocking(true).map(|_| l)).and_then(TcpListener::from_std);
        match l {
            Ok(l) => {
                *accept = Some(tokio::spawn(self.clone().serve(l)));
                eprintln!("[share] listening on 127.0.0.1:{}", self.port);
                true
            }
            Err(e) => {
                self.said.get_or_init(|| eprintln!("[share] can't listen on 127.0.0.1:{}: {e} (another port: sharePort in config.json)", self.port));
                false
            }
        }
    }

    /// Why nothing can be shared while `listen` is false.
    pub fn taken(&self) -> String {
        format!("Another program on this computer uses port {}, which shared tickets need. Close that program and try again.", self.port)
    }

    /// One read's turn. None: the person has more than four going and the line didn't move in time.
    pub(super) async fn turn(&self, who: &Visitor) -> Option<OwnedSemaphorePermit> {
        let line = {
            let mut all = self.reads.lock();
            if all.len() > 256 {
                all.retain(|_, s| Arc::strong_count(s) > 1);
            }
            all.entry((who.share.id.clone(), who.person.id.clone())).or_insert_with(|| Arc::new(Semaphore::new(READS))).clone()
        };
        tokio::time::timeout(LINE_WAIT, line.acquire_owned()).await.ok()?.ok()
    }

    pub fn close(&self) {
        if let Some(a) = self.accept.lock().take() {
            a.abort();
            self.epoch.send_modify(|e| *e += 1);
            eprintln!("[share] port 127.0.0.1:{} closed", self.port);
        }
    }

    async fn serve(self: Arc<Self>, listener: TcpListener) {
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(x) => x,
                Err(e) => {
                    eprintln!("[share] accept: {e}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let _ = stream.set_nodelay(true);
            let (stream, _) = Guarded::until_changed(stream, &self.epoch);
            let me = self.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req| {
                    let me = me.clone();
                    async move { Ok::<_, std::convert::Infallible>(me.handle(req).await) }
                });
                // No upgrades: a request that asks for one is "not found".
                let _ = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(120)).serve_connection(TokioIo::new(stream), svc).await;
            });
        }
    }

    async fn handle(self: &Arc<Self>, req: Request<Incoming>) -> Response<Body> {
        let mut res = self.route(req).await.unwrap_or_else(not_found);
        let page = res.headers().get(CONTENT_TYPE).is_some_and(|t| t.as_bytes().starts_with(b"text/html"));
        let h = res.headers_mut();
        h.insert(LISTENER_HEADER, HeaderValue::from_static("share"));
        h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        h.insert("x-robots-tag", HeaderValue::from_static("noindex"));
        h.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        // A file of the ticket keeps its own, which allows less.
        if page && !h.contains_key(CONTENT_SECURITY_POLICY) {
            h.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_POLICY));
        }
        res
    }

    /// None: not found.
    async fn route(self: &Arc<Self>, req: Request<Incoming>) -> Option<Response<Body>> {
        let h = req.headers();
        if req.uri().authority().is_some() || req.uri().scheme().is_some() || h.contains_key(UPGRADE) || BOARD_HEADERS.iter().any(|n| h.contains_key(*n)) {
            return None;
        }
        let host = self.shares.hostname()?;
        if !one(h, &HOST).is_some_and(|x| x.eq_ignore_ascii_case(&host)) {
            return None;
        }
        let get = req.method() == Method::GET;
        if !get && one(h, &ORIGIN) != Some(&format!("https://{host}")) {
            return None;
        }
        let parts = split(req.uri().path());
        if parts.as_ref().and_then(|p| p.first()).is_none_or(|p| p != "api") {
            if !get {
                return None;
            }
            if self.shares.store.with(|f| !f.shares.iter().any(|s| s.open())) {
                return Some(html(StatusCode::GONE, CLOSED_PAGE));
            }
            return self.page(&parts?).await;
        }
        let parts = parts?;
        let p: Vec<&str> = parts.iter().skip(1).map(String::as_str).collect();
        match p.as_slice() {
            ["share", sid, rest @ ..] if is_share_id(sid) => self.shares.clone().colleague(sid, rest, req).await,
            _ => {
                let who = self.shares.people_of(req.headers());
                let Some(turn) = self.turn(who.first()?).await else { return Some(busy()) };
                // In its own task: a visitor who hangs up doesn't free the turn while the board still works on it.
                let me = self.clone();
                tokio::spawn(async move {
                    let _turn = turn;
                    me.read(&parts.iter().skip(1).map(String::as_str).collect::<Vec<_>>(), req).await
                })
                .await
                .ok()?
            }
        }
    }

    /// The page and its build files. No other file of the board's page, and never its own start page.
    async fn page(&self, p: &[String]) -> Option<Response<Body>> {
        match p.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
            ["t", sid] if is_share_id(sid) => self.web.one_file(&["share.html"]).await,
            ["assets", rest @ ..] if !rest.is_empty() => self.web.one_file(&[&["assets"], rest].concat()).await,
            [icon] if [".png", ".ico", ".svg"].iter().any(|e| icon.ends_with(e)) => self.web.one_file(&[icon]).await,
            _ => None,
        }
    }

    /// The board's reads.
    async fn read(&self, p: &[&str], req: Request<Incoming>) -> Option<Response<Body>> {
        let (me, b) = (&self.shares, self.shares.board()?);
        let who = me.people_of(req.headers());
        let first = who.first()?;
        let get = req.method() == Method::GET;
        if !get && req.method() != Method::POST {
            return None;
        }
        let query = req.uri().query().unwrap_or_default().to_string();
        let headers = req.headers().clone();
        let a = Asked { get, query: &query, headers: &headers, native: &self.native };
        match p {
            ["avatars"] if get => me.read_avatars(&b, first).await,
            ["attachments", name] if get && is_id(name) => me.read_attachment(&b, &who, name, false, &a).await,
            ["attachments", name, "info"] if get && is_id(name) => me.read_attachment(&b, &who, name, true, &a).await,
            ["profiles", slug, "tickets", id, rest @ ..] if is_id(slug) && is_id(id) => {
                // Only an output's name is free text; it is looked up inside the ticket's outputs folder.
                if rest.first() != Some(&"outputs") && !rest.iter().all(|x| is_id(x)) {
                    return None;
                }
                let v = me.person_for(&who, slug, id).await?;
                let body = if get { None } else { Some(body(req).await?) };
                me.read_ticket(&b, &v, slug, id, rest, &a, body).await
            }
            ["profiles", slug, "huddles", rest @ ..] if get && is_id(slug) && rest.iter().all(|x| is_id(x)) => {
                let host = match rest {
                    [] => url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == "ticket").map(|(_, v)| v.into_owned())?,
                    [hid, ..] => {
                        let (hs, s, h) = (b.huddles.clone(), slug.to_string(), hid.to_string());
                        tokio::task::spawn_blocking(move || hs.get(&s, &h).ok().and_then(|h| h.get("hostTicket").and_then(Value::as_str).map(str::to_string))).await.ok()??
                    }
                };
                if !is_id(&host) {
                    return None;
                }
                let v = me.person_for(&who, slug, &host).await?;
                me.read_huddle(&b, &v, slug, rest, &a).await
            }
            _ => None,
        }
    }
}

/// A change's JSON body. None: not JSON, too long, or it didn't come in time.
pub(super) async fn body(req: Request<Incoming>) -> Option<Value> {
    let ty = one(req.headers(), &CONTENT_TYPE).unwrap_or_default().split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    if ty != "application/json" {
        return None;
    }
    let b = tokio::time::timeout(BODY_WAIT, Limited::new(req.into_body(), BODY_MAX).collect()).await.ok()?.ok()?.to_bytes();
    if b.is_empty() { Some(j!({})) } else { serde_json::from_slice(&b).ok().filter(Value::is_object) }
}

/// The address limits count.
pub(super) fn from_where(h: &HeaderMap) -> String {
    visitor(h)
}

impl Shares {
    /// Whose passes the request carries: everyone who is in on a share that is open.
    fn people_of(&self, h: &HeaderMap) -> Vec<Visitor> {
        passes(h).into_iter().filter_map(|(sid, pass)| self.store.holder(&sid, &pass)).filter(|(s, p)| s.open() && p.state == State::In).map(|(share, person)| Visitor { share, person }).collect()
    }

    /// The one whose share covers this ticket.
    async fn person_for(self: &Arc<Self>, who: &[Visitor], slug: &str, id: &str) -> Option<Visitor> {
        let (me, who, slug, id) = (self.clone(), who.to_vec(), slug.to_string(), id.to_string());
        tokio::task::spawn_blocking(move || {
            // A deleted ticket is in no share, and neither is one of another board.
            who.into_iter().find(|v| me.covers(&v.share, &slug, &id) && me.ticket(&slug, &id).is_some())
        })
        .await
        .ok()?
    }

    /// The pass a request carries for one share.
    pub(super) fn pass_of(h: &HeaderMap, sid: &str) -> Option<String> {
        passes(h).into_iter().find(|(s, _)| s == sid).map(|(_, p)| p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_is_split_and_decoded_once() {
        assert_eq!(split("/api/share/x%20y").unwrap(), ["api", "share", "x y"]);
        assert_eq!(split("/a/%2541").unwrap(), ["a", "%41"]);
        for bad in ["", "a/b", "/a//b", "/a/", "/a/../b", "/a/./b", "/a/%2e%2e/b", "/a/%2E/b", "/a%2fb", "/a%5Cb", "/a\\b", "/a/%00", "/a/%0a", "/a/%zz", "/a/%4", "/a/%ff"] {
            assert!(split(bad).is_none(), "{bad}");
        }
        assert!(is_id("t_20261225_jxtr") && is_id("toolu_01A") && !is_id("%41") && !is_id("a b") && !is_id(".x") && !is_id("é") && !is_id("a?b") && !is_id("a#b"));
    }

    #[test]
    fn a_cookie_sent_twice_is_none() {
        let mut h = HeaderMap::new();
        h.append(COOKIE, HeaderValue::from_static("a=1; __Host-ckshare-aaaaaaaaaa=p1; __Host-ckshare-bbbbbbbbbb=p2; __Host-ckshare-bad=x"));
        assert_eq!(passes(&h), [("aaaaaaaaaa".to_string(), "p1".to_string()), ("bbbbbbbbbb".into(), "p2".into())]);
        h.append(COOKIE, HeaderValue::from_static("__Host-ckshare-aaaaaaaaaa=p3"));
        assert_eq!(passes(&h), [("bbbbbbbbbb".to_string(), "p2".to_string())]);
    }

    #[test]
    fn an_ipv6_home_counts_as_one() {
        let v = |ip: &'static str| {
            let mut h = HeaderMap::new();
            h.insert("cf-connecting-ip", HeaderValue::from_static(ip));
            visitor(&h)
        };
        assert_eq!(v("2001:db8:1:2:3::4"), v("2001:db8:1:2:9::1"));
        assert_ne!(v("2001:db8:1:2::1"), v("2001:db8:1:3::1"));
        assert_ne!(v("1.2.3.4"), v("1.2.3.5"));
    }
}

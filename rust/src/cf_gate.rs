//! The Cloudflare gate port: a third loopback port (CKANBAN_CF_PORT, config.json `cloudflarePort`, else the board's
//! port + 2) that is the only port Cloudflare's tunnel (`cloudflared`) may point at. Every request first needs a valid
//! Cloudflare Access login (`outside::cloudflare::token`) for an allowed email, checked against `cloudflare.json`;
//! only then is it served like a phone request (`BoardMode::handle` with `Listener::Cloudflare`: the board's address
//! as Host, its page as Origin of a change, and the login counts as the user for user-only actions). Anything else is
//! a plain 403 page, never the board: settings missing, half done or off, no token, a bad one, or no team keys.
//!
//! One path skips the login: exactly `/mcp` and `/mcp/...` go to the remote agents' MCP endpoint
//! (`crate::remote_agents::endpoint`), which needs its own key on every request and never reaches another route
//! (Cloudflare lets that path through with an Access bypass app the setup makes). Every other path keeps the login.
//!
//! The port only listens while the settings are ready (`sync`, also run every `SYNC_EVERY`): the setup calls
//! `CfGate::sync` after it saves them, and turning it off closes the open connections too (event streams, sockets).

use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use bytes::Bytes;
use ckanban_board::gate::request::Listener;
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Response, StatusCode};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use crate::board_mode::BoardMode;
use crate::outside::cloudflare::settings::{self, CfSettings, SettingsFile};
use crate::outside::cloudflare::token::{self, Refusal, Verifier};
use crate::routes::Native;
use crate::web::Web;

type Body = http_body_util::combinators::BoxBody<Bytes, hyper::Error>;

/// Header on every answer of the gate port (`X-Ckanban-Listener: cloudflare`), so a test or a person can tell the gate
/// port answered and not another program.
pub const LISTENER_VALUE: &str = "cloudflare";
/// How often the port's state follows the settings file (changed by hand or by another process).
const SYNC_EVERY: Duration = Duration::from_secs(5);
/// A request that passed is written to `lastVisitAt` at most this often.
const VISIT_EVERY: Duration = Duration::from_secs(5 * 60);
/// The same refusal reason is logged at most this often.
const LOG_EVERY: Duration = Duration::from_secs(60);

const REFUSED_PAGE: &str = "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>Not allowed</title><body style=\"font:16px -apple-system,system-ui,sans-serif;margin:2rem;max-width:32rem\"><h1 style=\"font-size:1.3rem\">This board isn't open to you here</h1><p>Open the board's address and sign in with the email it allows. If you are its owner, check phone access through Cloudflare in the board on your Mac.</p></body>\n";

struct Running {
    accept: tokio::task::JoinHandle<()>,
    /// The login settings the open connections were let in under (`fingerprint`).
    under: String,
}

/// What a connection was let in under: when any of it changes, open connections end.
fn fingerprint(s: &CfSettings) -> String {
    let mut emails: Vec<String> = s.allowed_emails.iter().map(|e| e.to_ascii_lowercase()).collect();
    emails.sort();
    format!("{}\n{}\n{}\n{}", s.team_domain, s.aud, s.hostname, emails.join(","))
}

pub struct CfGate {
    port: u16,
    file: Arc<SettingsFile>,
    verifier: Arc<Verifier>,
    parts: OnceLock<(Arc<Web>, Arc<Native>, Arc<BoardMode>)>,
    running: Mutex<Option<Running>>,
    /// Bumped to end every open connection (WebSockets and event streams included): each one ends when it differs
    /// from the value it started with.
    epoch: watch::Sender<u64>,
    last_visit: Mutex<Option<Instant>>,
    /// Why the port couldn't listen the last time it tried ("" once it listens or is closed on purpose).
    bind_error: Mutex<String>,
    logged: Mutex<Vec<(&'static str, Instant)>>,
}

impl CfGate {
    pub fn new(port: u16, file: Arc<SettingsFile>) -> Arc<CfGate> {
        Self::with(port, file, Verifier::new())
    }

    pub fn with(port: u16, file: Arc<SettingsFile>, verifier: Arc<Verifier>) -> Arc<CfGate> {
        Arc::new(CfGate {
            port,
            file,
            verifier,
            parts: OnceLock::new(),
            running: Mutex::new(None),
            epoch: watch::Sender::new(0),
            last_visit: Mutex::new(None),
            bind_error: Mutex::new(String::new()),
            logged: Mutex::new(Vec::new()),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The gate port is listening.
    pub fn running(&self) -> bool {
        self.running.lock().as_ref().is_some_and(|r| !r.accept.is_finished())
    }

    /// The connector's check (`connector::GateCheck`): Ok while the port listens, else why not in plain words. The
    /// connector only runs while this is Ok, so cloudflared never sends requests to a port the gate doesn't hold.
    pub fn listening(&self) -> Result<(), String> {
        if self.running() {
            return Ok(());
        }
        let why = self.bind_error.lock().clone();
        Err(if why.contains("in use") {
            format!(
                "Another program is using the board's web address port (127.0.0.1:{}), so the connector is stopped. Close that program, or set another port (cloudflarePort in the board's config.json), then restart the board.",
                self.port
            )
        } else if why.is_empty() {
            format!("The board's web address port (127.0.0.1:{}) isn't listening yet; the connector starts within a few seconds once it is.", self.port)
        } else {
            format!("The board's web address port couldn't open ({why}), so the connector is stopped.")
        })
    }

    /// Starts serving (once the board is up), follows the settings now and every `SYNC_EVERY` after, and refreshes
    /// the team's keys when they are due.
    pub fn start(self: &Arc<Self>, web: Arc<Web>, native: Arc<Native>, board: Arc<BoardMode>) {
        let _ = self.parts.set((web, native, board));
        let me = self.clone();
        tokio::spawn(async move {
            loop {
                let _ = me.sync();
                if let Ok(s) = me.file.ready() {
                    me.verifier.refresh_if_due(&s).await;
                }
                tokio::time::sleep(SYNC_EVERY).await;
            }
        });
    }

    /// Makes the port follow the settings: listening while they are ready, closed (with its connections) when not.
    /// Ok(true): listening now. The setup calls this right after it saves `cloudflare.json`.
    pub fn sync(self: &Arc<Self>) -> Result<bool, String> {
        match self.file.ready() {
            Ok(s) => self.open(&fingerprint(&s)),
            Err(_) => {
                self.close();
                Ok(false)
            }
        }
    }

    /// Closes the port and its open connections (the settings still decide what a later `sync` does).
    pub fn close(&self) {
        self.bind_error.lock().clear();
        if let Some(r) = self.running.lock().take() {
            r.accept.abort();
            self.epoch.send_modify(|e| *e += 1);
            eprintln!("ckanban-rs: Cloudflare gate port 127.0.0.1:{} closed", self.port);
        }
    }

    fn open(self: &Arc<Self>, under: &str) -> Result<bool, String> {
        let mut running = self.running.lock();
        if let Some(r) = running.as_mut()
            && !r.accept.is_finished()
        {
            // Another team, app, address or email list: what was let in before ends.
            if r.under != under {
                r.under = under.to_string();
                self.epoch.send_modify(|e| *e += 1);
                eprintln!("ckanban-rs: Cloudflare gate: the login settings changed; open connections closed");
            }
            return Ok(true);
        }
        if self.parts.get().is_none() {
            return Err("the board isn't up yet".into());
        }
        // Loopback only. A std bind is quick and doesn't wait, so no lock is held across an await.
        let std_listener = std::net::TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.port))
            .and_then(|l| l.set_nonblocking(true).map(|_| l))
            .map_err(|e| {
                let why = if e.kind() == io::ErrorKind::AddrInUse { "address in use".to_string() } else { e.to_string() };
                let first = *self.bind_error.lock() != why;
                // Logged once per reason: `sync` tries again every few seconds.
                if first {
                    eprintln!("ckanban-rs: Cloudflare gate port: can't listen on 127.0.0.1:{}: {e}", self.port);
                }
                *self.bind_error.lock() = why.clone();
                format!("can't listen on 127.0.0.1:{}: {why}", self.port)
            })?;
        self.bind_error.lock().clear();
        let listener = TcpListener::from_std(std_listener).map_err(|e| e.to_string())?;
        // Connections from an earlier run of the port (if any) end.
        self.epoch.send_modify(|e| *e += 1);
        let accept = tokio::spawn(self.clone().serve(listener));
        *running = Some(Running { accept, under: under.to_string() });
        eprintln!("ckanban-rs: Cloudflare gate port listening on 127.0.0.1:{}", self.port);
        Ok(true)
    }

    async fn serve(self: Arc<Self>, listener: TcpListener) {
        loop {
            let (stream, peer) = match listener.accept().await {
                Ok(x) => x,
                Err(e) => {
                    eprintln!("ckanban-rs: Cloudflare gate accept: {e}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let _ = stream.set_nodelay(true);
            let me = self.clone();
            // The stream itself fails once the gate closes, the login settings change or (for a socket or event
            // stream) the token expires: an upgraded WebSocket lives on in its route's own task, so dropping this
            // task alone wouldn't end it.
            let mut rx = self.epoch.subscribe();
            let mine = *rx.borrow_and_update();
            let stop: StopFuture = Box::pin(async move {
                let _ = rx.wait_for(|e| *e != mine).await;
            });
            let deadline: Deadline = Arc::new(Mutex::new(None));
            let stream = Guarded { inner: stream, stop, deadline: deadline.clone(), sleep: None };
            tokio::spawn(async move {
                let cleared = crate::board_mode::Cleared::default();
                let svc = service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
                    req.extensions_mut().insert(cleared.clone());
                    crate::web::normalize_target(&mut req);
                    let (me, deadline) = (me.clone(), deadline.clone());
                    async move { Ok::<_, std::convert::Infallible>(me.handle(req, peer, &deadline).await) }
                });
                // One `Conn` per connection: what the caller check found out is kept while it is open.
                let _ = crate::guard::per_connection(http1::Builder::new().half_close(true).serve_connection(TokioIo::new(stream), svc).with_upgrades()).await;
            });
        }
    }

    async fn handle(&self, mut req: hyper::Request<hyper::body::Incoming>, peer: SocketAddr, deadline: &Deadline) -> Response<Body> {
        // Remote agents: `/mcp` only (the path as `normalize_target` left it, so `/mcp/../api` is `/api` and needs the
        // login below), with an agent key instead of the login, and never the board's routes.
        if crate::remote_agents::endpoint::claims(req.uri().path()) {
            let mut res = match self.parts.get() {
                Some((_, _, board)) => crate::remote_agents::endpoint::handle(&board.remote_agents, board.board_port(), req, peer).await,
                None => self.refuse("the board isn't up yet"),
            };
            res.headers_mut().insert(ckanban_board::gate::request::LISTENER_HEADER, hyper::header::HeaderValue::from_static(LISTENER_VALUE));
            return res;
        }
        let mut res = match self.check(req.headers()).await {
            Ok(exp) => match self.parts.get() {
                Some((web, native, board)) => {
                    // A WebSocket or the event stream holds this connection: it ends when the token expires.
                    if req.headers().contains_key(hyper::header::UPGRADE) || req.uri().path() == "/api/events" {
                        let left = (exp + token::LEEWAY - now_secs()).max(0) as u64;
                        *deadline.lock() = Some(tokio::time::Instant::now() + Duration::from_secs(left));
                    }
                    // The routes behind never need the token.
                    strip_token(req.headers_mut());
                    board.handle(req, peer, Listener::Cloudflare, native, web).await
                }
                None => self.refuse("the board isn't up yet"),
            },
            Err(why) => self.refuse(why),
        };
        res.headers_mut().insert(ckanban_board::gate::request::LISTENER_HEADER, hyper::header::HeaderValue::from_static(LISTENER_VALUE));
        res
    }

    /// The settings and the login token. Err: the refusal reason (logged, never the token).
    /// Ok: the token's `exp`.
    async fn check(&self, headers: &hyper::HeaderMap) -> Result<i64, &'static str> {
        let s = self.file.ready()?;
        let Some(t) = token::token_of(headers) else { return Err(Refusal::NoToken.reason()) };
        let (_, exp) = self.verifier.verify_until(&t, &s, now_secs()).await.map_err(Refusal::reason)?;
        self.note_visit();
        Ok(exp)
    }

    fn refuse(&self, why: &'static str) -> Response<Body> {
        let log = {
            let mut logged = self.logged.lock();
            logged.retain(|(_, at)| at.elapsed() < LOG_EVERY);
            let fresh = !logged.iter().any(|(w, _)| *w == why);
            if fresh {
                logged.push((why, Instant::now()));
            }
            fresh
        };
        if log {
            eprintln!("ckanban-rs: Cloudflare gate refused a request: {why}");
        }
        let mut r = Response::new(Full::new(Bytes::from_static(REFUSED_PAGE.as_bytes())).map_err(|never| match never {}).boxed());
        *r.status_mut() = StatusCode::FORBIDDEN;
        r.headers_mut().insert(hyper::header::CONTENT_TYPE, hyper::header::HeaderValue::from_static("text/html; charset=utf-8"));
        r.headers_mut().insert(hyper::header::CACHE_CONTROL, hyper::header::HeaderValue::from_static("no-store"));
        r
    }

    /// Writes the time of a visit that passed into `cloudflare.json`, at most every `VISIT_EVERY`, off the async
    /// threads.
    fn note_visit(&self) {
        {
            let mut last = self.last_visit.lock();
            if last.is_some_and(|t| t.elapsed() < VISIT_EVERY) {
                return;
            }
            *last = Some(Instant::now());
        }
        let root = self.file.root().to_path_buf();
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        tokio::task::spawn_blocking(move || {
            if let Err(e) = settings::write_visit(&root, &at) {
                eprintln!("ckanban-rs: can't save the Cloudflare visit time: {e}");
            }
        });
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Drops the login token (header and cookie) before the routes see the request.
fn strip_token(h: &mut hyper::HeaderMap) {
    h.remove(token::TOKEN_HEADER);
    let kept: Vec<String> = h
        .get_all(hyper::header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(|line| line.split(';').map(str::trim).filter(|p| p.split_once('=').is_none_or(|(k, _)| k.trim() != token::TOKEN_COOKIE)).collect::<Vec<_>>().join("; "))
        .filter(|line| !line.is_empty())
        .collect();
    h.remove(hyper::header::COOKIE);
    for line in kept {
        if let Ok(v) = hyper::header::HeaderValue::from_str(&line) {
            h.append(hyper::header::COOKIE, v);
        }
    }
}

type StopFuture = Pin<Box<dyn Future<Output = ()> + Send>>;
/// When the connection must end (a socket's or event stream's token expiry); None: no limit.
type Deadline = Arc<Mutex<Option<tokio::time::Instant>>>;

/// A gate connection's stream: every read and write fails (and pending ones wake) once `stop` finishes or the
/// deadline passes, so whatever holds the stream (hyper, or a route's WebSocket task after an upgrade) ends.
struct Guarded {
    inner: TcpStream,
    stop: StopFuture,
    deadline: Deadline,
    sleep: Option<(tokio::time::Instant, Pin<Box<tokio::time::Sleep>>)>,
}

impl Guarded {
    fn cut(&mut self, cx: &mut Context<'_>) -> bool {
        if self.stop.as_mut().poll(cx).is_ready() {
            return true;
        }
        let want = *self.deadline.lock();
        match want {
            None => self.sleep = None,
            Some(at) => {
                if self.sleep.as_ref().is_none_or(|(a, _)| *a != at) {
                    self.sleep = Some((at, Box::pin(tokio::time::sleep_until(at))));
                }
                if let Some((_, sl)) = self.sleep.as_mut()
                    && sl.as_mut().poll(cx).is_ready()
                {
                    return true;
                }
            }
        }
        false
    }
}

fn closed() -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, "the Cloudflare gate closed this connection")
}

impl AsyncRead for Guarded {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if self.cut(cx) {
            return Poll::Ready(Err(closed()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for Guarded {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if self.cut(cx) {
            return Poll::Ready(Err(closed()));
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.cut(cx) {
            return Poll::Ready(Err(closed()));
        }
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn pair() -> (TcpStream, TcpStream) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = TcpStream::connect(l.local_addr().unwrap()).await.unwrap();
        let (b, _) = l.accept().await.unwrap();
        (a, b)
    }

    #[tokio::test]
    async fn a_pending_read_ends_when_the_gate_closes() {
        let (client, server) = pair().await;
        let tx = watch::Sender::new(0u64);
        let mut r = tx.subscribe();
        let stop: StopFuture = Box::pin(async move {
            let _ = r.wait_for(|e| *e != 0).await;
        });
        let mut g = Guarded { inner: server, stop, deadline: Arc::new(Mutex::new(None)), sleep: None };
        let reader = tokio::spawn(async move {
            let mut b = [0u8; 8];
            g.read(&mut b).await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!reader.is_finished());
        tx.send_modify(|e| *e += 1);
        let got = tokio::time::timeout(Duration::from_secs(2), reader).await.unwrap().unwrap();
        assert_eq!(got.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        drop(client);
    }

    #[tokio::test]
    async fn the_stream_ends_at_its_deadline() {
        let (mut client, server) = pair().await;
        let deadline: Deadline = Arc::new(Mutex::new(None));
        let mut g = Guarded { inner: server, stop: Box::pin(std::future::pending()), deadline: deadline.clone(), sleep: None };
        client.write_all(b"hi").await.unwrap();
        let mut b = [0u8; 2];
        g.read_exact(&mut b).await.unwrap();
        *deadline.lock() = Some(tokio::time::Instant::now() + Duration::from_millis(100));
        let got = tokio::time::timeout(Duration::from_secs(2), g.read(&mut b)).await.unwrap();
        assert_eq!(got.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        assert!(g.write(b"x").await.is_err());
    }

    #[test]
    fn the_token_cookie_is_stripped() {
        let mut h = hyper::HeaderMap::new();
        h.append(token::TOKEN_HEADER, hyper::header::HeaderValue::from_static("t"));
        h.append(hyper::header::COOKIE, hyper::header::HeaderValue::from_static("a=1; CF_Authorization=t; b=2"));
        h.append(hyper::header::COOKIE, hyper::header::HeaderValue::from_static("CF_Authorization=t"));
        strip_token(&mut h);
        assert!(h.get(token::TOKEN_HEADER).is_none());
        let c: Vec<_> = h.get_all(hyper::header::COOKIE).iter().map(|v| v.to_str().unwrap().to_string()).collect();
        assert_eq!(c, vec!["a=1; b=2".to_string()]);
    }

    #[test]
    fn fingerprint_follows_the_login_settings() {
        let a = CfSettings { team_domain: "t.cloudflareaccess.com".into(), aud: "a".into(), hostname: "h.dev".into(), allowed_emails: vec!["X@y.z".into()], ..Default::default() };
        let mut b = a.clone();
        b.allowed_emails = vec!["x@y.z".into()];
        b.tunnel_name = "other".into();
        assert_eq!(fingerprint(&a), fingerprint(&b));
        b.allowed_emails.clear();
        assert_ne!(fingerprint(&a), fingerprint(&b));
    }
}

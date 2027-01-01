//! Who is calling, for the user-only routes Rust answers itself: `userOnly` in `src/api/context.ts` with
//! `fromUserBrowser` from `src/integrations/guard.ts`. A board run, a check script or another program can't save a
//! key or change a pass: only a web browser that the board didn't start, and not one driven by a program.
//!
//! Bun looks up the process behind the caller's TCP port; here the caller connects to this server, so the same
//! lookup works directly. Every process this server started (the Bun daemon, and through it every board run) descends
//! from this process, so "not started by the board" is "not a descendant of this process". Anything that can't be
//! told counts as not the user (fail closed).
//!
//! The answer about a connection is kept for as long as that connection is open (`Conn`, one per connection, set by
//! the listeners with `per_connection`): the program holding a socket can't change, so a page pays for the look once
//! and not on every click. A browser's first request on a connection starts the look at once (`warm`), so the click
//! that needs it finds it done. A look that finds nobody, or is too slow, is not kept.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::sync::OnceCell;

use hyper::header::HeaderMap;
use regex::Regex;
use tokio::process::Command;

/// `RUN_HEADER` and `HUDDLE_HEADER` in `src/core/env.ts`: sent by board runs and huddle helpers.
const RUN_HEADER: &str = "x-ckanban-run";
const HUDDLE_HEADER: &str = "x-ckanban-huddle-agent";

/// `userOnly`'s refusal text.
pub fn refusal(what: &str) -> String {
    format!(
        "{what} is for the user only, from the board in a browser: a board run, a check script or another program can't do it. Ask the user to do it in the board."
    )
}

/// What was found out about one connection's caller, kept while the connection is open. Each check has its own answer
/// (a browser on this Mac, a program outside the board, Tailscale's forwarder, the Cloudflare connector); the headers
/// are still checked on every request.
#[derive(Default)]
pub struct Conn {
    browser: OnceCell<bool>,
    outside: OnceCell<bool>,
    forwarder: OnceCell<bool>,
    connector: OnceCell<bool>,
    /// Set once the caller was found to be a board browser; a "no" isn't kept (a Chrome may just be starting).
    board_browser: OnceCell<()>,
    warming: AtomicBool,
}

tokio::task_local! {
    static CONN: Arc<Conn>;
}

/// Runs one connection's requests with a `Conn` of their own: the listeners wrap each connection in it.
pub async fn per_connection<F: Future>(f: F) -> F::Output {
    CONN.scope(Arc::new(Conn::default()), f).await
}

/// The connection the current request came on, to hand to work done on another thread (`in_conn`).
pub fn conn() -> Option<Arc<Conn>> {
    CONN.try_with(Arc::clone).ok()
}

/// Runs `f` as part of the connection `c` (from `conn`): for checks made on the blocking pool.
pub async fn in_conn<F: Future>(c: Option<Arc<Conn>>, f: F) -> F::Output {
    match c {
        Some(c) => CONN.scope(c, f).await,
        None => f.await,
    }
}

/// How many first looks for browsers may run at once (`warm`): anyone can send a browser's headers, so a flood of
/// connections only costs this many looks at a time.
static WARMERS: LazyLock<Arc<tokio::sync::Semaphore>> = LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(4)));

/// Whether a request carries what every web browser sends with each request (the page's fetches included): an Origin,
/// `Sec-Fetch-Mode` or a Mozilla user agent. It only decides when the look starts, never its answer.
pub fn looks_like_browser(h: &HeaderMap) -> bool {
    has(h, "origin") || has(h, "sec-fetch-mode") || h.get("user-agent").and_then(|v| v.to_str().ok()).is_some_and(|u| u.starts_with("Mozilla/"))
}

/// Starts the browser look for the current connection in the background, once, so the user's first click on it
/// doesn't wait for it (on a busy Mac it can take seconds). For this Mac's listener.
pub fn warm(peer_port: u16) {
    let Some(c) = conn() else { return };
    if peer_port == 0 || c.browser.initialized() || c.warming.swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(permit) = WARMERS.clone().try_acquire_owned() else {
        c.warming.store(false, Ordering::SeqCst);
        return;
    };
    tokio::spawn(in_conn(Some(c.clone()), async move {
        let _permit = permit;
        from_user_browser(peer_port, std::process::id()).await;
        // A look that kept nothing (a tool too slow) lets a later request on this connection warm it again.
        if !c.browser.initialized() {
            c.warming.store(false, Ordering::SeqCst);
        }
    }));
}

/// A check's answer: (allowed, keep it for the connection). None: a tool was too slow.
type Look = Option<(bool, bool)>;

/// A check of the current connection's caller, kept in its `Conn` (`pick`) once it found somebody. Two requests that
/// ask at once share one look. Without a connection (a test) or when not kept, it is asked every time.
async fn remembered<F, Fut>(what: &str, pick: fn(&Conn) -> &OnceCell<bool>, check: F) -> bool
where
    F: Fn(Duration) -> Fut,
    Fut: Future<Output = Look>,
{
    let look = || async { slow_retry(what, &check).await };
    let Some(c) = conn() else { return look().await.is_some_and(|(ok, _)| ok) };
    let cell = pick(&c);
    match cell
        .get_or_try_init(|| async {
            match look().await {
                Some((ok, true)) => Ok(ok),
                Some((ok, false)) => Err(ok),
                None => Err(false),
            }
        })
        .await
    {
        Ok(ok) => *ok,
        Err(ok) => ok,
    }
}

/// `req.headers.get(name)` is a non-empty string (JS truthiness): every line of the header joined with ", ", as
/// Fetch reads it (two lines, the first empty, are ", x": truthy).
fn has(headers: &HeaderMap, name: &str) -> bool {
    ckanban_board::gate::request::has(headers, name)
}

/// The header checks `userOnly` makes before it looks at the caller: false refuses.
pub fn headers_allow(headers: &HeaderMap) -> bool {
    !has(headers, RUN_HEADER) && !has(headers, HUDDLE_HEADER) && has(headers, "origin")
}

/// `userOnly` on the board's own port: the headers, then the caller must be the user's own browser.
pub async fn user_only(headers: &HeaderMap, peer_port: u16) -> bool {
    headers_allow(headers) && from_user_browser(peer_port, std::process::id()).await
}

/// Whether a change comes from the user, whatever its headers say: their browser or phone (`user_on`), or a program
/// on this Mac that the board didn't start (their own terminal: no Origin, no run or huddle header, `outside_board`).
/// Nothing the board started passes: no run, job or check script, nor a program in a live run's or job's process
/// group or session.
pub async fn from_user(via: ckanban_board::gate::request::Listener, h: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    let outside = !via.is_phone() && !has(h, "origin") && !has(h, HUDDLE_HEADER) && !has(h, RUN_HEADER) && outside_board(peer_port, std::process::id()).await;
    outside || user_on(via, h, peer_port, remote_port).await
}

/// The header Tailscale fills with the visitor's tailnet address; `tailscale serve` replaces any copy the client sent.
const FORWARDED_FOR: &str = "x-forwarded-for";

/// `userOnly` on the phone access port: the headers, then the request really came through `tailscale serve` from
/// another device (the owner's phone). Fails closed: anything that can't be told counts as not the user.
pub async fn phone_user(headers: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    headers_allow(headers) && from_phone(headers, peer_port, remote_port).await
}

/// `userOnly` on the Cloudflare gate port. Nothing reaches a route on that port without a valid Cloudflare Access login
/// for an allowed email (`crate::cf_gate` checks it first). A program on this Mac that got hold of such a token could
/// call the port itself, so user-only actions also need the caller's end of the connection to be the daemon's own
/// connector (`connector::running_pid`). Fails closed: no connector, a replayed request (`peer_port` 0), or a lookup
/// that can't be done is not the user (reading the board with a valid token is unaffected).
pub async fn cloudflare_user(headers: &HeaderMap, peer_port: u16) -> bool {
    let connector = crate::outside::cloudflare::connector::running_pid();
    headers_allow(headers) && from_connector(peer_port, connector, std::process::id()).await
}

/// Whether every process on the caller's end of `peer_port` (this daemon left out) is `connector`, the cloudflared the
/// daemon started.
pub async fn from_connector(peer_port: u16, connector: Option<u32>, own_pid: u32) -> bool {
    let Some(connector) = connector.filter(|p| *p > 0) else { return false };
    if peer_port == 0 {
        return false;
    }
    let ok = remembered("Cloudflare user-only check", |c| &c.connector, |limit| async move {
        let pids = caller_pids(peer_port, limit).await?;
        Some((only_connector(&pids, connector, own_pid), pids.iter().any(|p| *p != own_pid)))
    })
    .await;
    if !ok {
        eprintln!("ckanban-rs: Cloudflare gate: refused a user-only request: its caller isn't the board's connector");
    }
    ok
}

/// The caller's pids (`caller_pids`, this daemon's own left out) are exactly the connector: at least one, all of them it.
pub fn only_connector(pids: &[u32], connector: u32, own_pid: u32) -> bool {
    let callers: Vec<u32> = pids.iter().copied().filter(|p| *p != own_pid).collect();
    !callers.is_empty() && callers.iter().all(|p| *p == connector)
}

/// `userOnly` for a read (GET) of a user-only route, such as the Remote agents list and log: the same caller check as
/// `user_on`, without the Origin a change needs. A browser sends no Origin on a same-origin GET, and the Origin of a
/// read protects nothing (another site can't read the answer, and the Host check stops a rebound name). A board run or
/// huddle helper (their headers) and a remote agent's board calls (`AGENT_HEADER`) are still refused.
pub async fn user_reads(via: ckanban_board::gate::request::Listener, headers: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    use ckanban_board::gate::request::Listener;
    if has(headers, RUN_HEADER) || has(headers, HUDDLE_HEADER) || headers.contains_key(ckanban_board::tickets::routes::AGENT_HEADER) {
        return false;
    }
    match via {
        Listener::Local => from_user_browser(peer_port, std::process::id()).await,
        Listener::Remote => from_phone(headers, peer_port, remote_port).await,
        Listener::Cloudflare => from_connector(peer_port, crate::outside::cloudflare::connector::running_pid(), std::process::id()).await,
        Listener::Share => false,
    }
}

/// `userOnly` for the listener the request came in on.
pub async fn user_on(via: ckanban_board::gate::request::Listener, headers: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    use ckanban_board::gate::request::Listener;
    match via {
        Listener::Local => user_only(headers, peer_port).await,
        Listener::Remote => phone_user(headers, peer_port, remote_port).await,
        Listener::Cloudflare => cloudflare_user(headers, peer_port).await,
        Listener::Share => false,
    }
}

/// Whether a phone-port request came through Tailscale from another device, in three steps:
/// - The caller's end of the TCP connection belongs to Tailscale's own forwarder: a root process that is the standalone
///   app's system extension or the open-source `tailscaled`. A board run, a shell, curl or a script runs as this user,
///   and other system users this user can steer (such as the printing system) run other programs, so calling the port
///   directly with forged headers is refused. `lsof` run as this user can't see a root process's sockets, so the owner
///   comes from `netstat -anv`, which lists every socket's pid. (The Mac App Store app's extension runs as the user:
///   there the phone can still read the board but not do user-only actions.)
/// - Tailscale's settings forward no raw TCP port at all (`tailscale serve --tcp`): through a forward to the phone port
///   Tailscale's forwarder carries whatever a program on this Mac sends, X-Forwarded-For included. Not airtight: a
///   program that adds a forward, connects and removes it before asking is not seen (an open forwarded connection
///   outlives the forward); a board run that goes that far could change the board's data files directly anyway.
/// - The visitor's address (`X-Forwarded-For`, set by Tailscale's HTTPS proxy, which replaces any copy the client
///   sent) is not one of this Mac's own. A request from this Mac to its own tailnet name goes through Tailscale too
///   and carries the owner's login, so a board run could pass that way; the user's own browser on this Mac uses
///   localhost instead.
///
/// Each step runs a system tool (netstat, ps, tailscale: about 50 ms together, seconds on a very busy Mac). The first
/// step's answer is kept for the connection (`Conn`): Tailscale's forwarder holds it for as long as it is open. The
/// settings and the visitor's address are checked on every request.
pub async fn from_phone(headers: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    if peer_port == 0 || remote_port == 0 {
        return false;
    }
    let forwarder = std::env::var(FORWARDER_UID_ENV).ok().filter(|f| !f.trim().is_empty());
    let f = forwarder.clone();
    if !remembered("phone access check", |c| &c.forwarder, |limit| forwarder_check(peer_port, remote_port, f.clone(), limit)).await {
        return false;
    }
    // The tests' stand-in forwarder has no Tailscale settings to read.
    if forwarder.is_none() {
        let status = match crate::outside::phone::tailscale_serve_status().await {
            Some(s) => s,
            None => return refuse("Tailscale's settings couldn't be read"),
        };
        if !serve_has_no_tcp_forward(&status) {
            return refuse("Tailscale's settings forward a raw TCP port (tailscale serve --tcp), which could reach the phone port");
        }
    }
    let Some(visitor) = forwarded_for(headers) else {
        return refuse("no visitor address from Tailscale");
    };
    if visitor.is_loopback() || visitor.is_unspecified() || own_addrs().contains(&visitor) {
        return refuse("it came from this Mac itself, not the phone");
    }
    true
}

/// A phone access refusal, written to the daemon's log.
fn refuse(why: &str) -> bool {
    eprintln!("ckanban-rs: phone access: refused a user-only request: {why}");
    false
}

/// `from_phone`'s first step: the caller's end of the connection belongs to Tailscale's forwarder. None when a tool
/// was too slow.
async fn forwarder_check(peer_port: u16, remote_port: u16, forwarder: Option<String>, limit: Duration) -> Look {
    // SAFETY: getuid has no preconditions and can't fail.
    let me = unsafe { libc::getuid() };
    if cfg!(target_os = "linux") {
        // Linux: the kernel's table names each connection's owner; tailscaled runs as root, which this user's
        // programs can't be.
        let uids = blocking(limit, move || ckanban_core::procs::caller_uids(peer_port, remote_port)).await?;
        if uids.is_empty() {
            return Some((refuse("its caller isn't Tailscale's forwarder (no socket found)"), false));
        }
        if !uids.iter().all(|u| linux_forwarder_uid(*u, me, forwarder.as_deref())) {
            return Some((refuse("its caller is a program on this computer, not Tailscale's forwarder"), true));
        }
    } else {
        // netstat lists every TCP socket on the Mac (a few hundred rows), with root's too, which this user can't see
        // otherwise.
        let netstat = run_tool(&[NETSTAT, "-anv", "-p", "tcp"], limit).await?;
        let pids = netstat_caller_pids(&netstat, peer_port, remote_port);
        if pids.is_empty() {
            return Some((refuse("its caller isn't Tailscale's forwarder (no socket found)"), false));
        }
        // A socket has one owner in netstat; every row found must be the forwarder's.
        for pid in &pids {
            let line = run_tool(&[PS, "-o", "uid=,comm=", "-p", &pid.to_string()], limit).await?;
            if !is_forwarder(&line, me, forwarder.as_deref()) {
                return Some((refuse("its caller is a program on this Mac, not Tailscale's forwarder"), true));
            }
        }
    }
    Some((true, true))
}

/// Whether a `ps -o uid=,comm=` line (uid, then the program's path) is Tailscale's forwarder: a root process that is the
/// standalone app's system extension (`/Library/SystemExtensions/.../io.tailscale.ipn.*`, only root installs there) or
/// `tailscaled`. With `CKANBAN_PHONE_FORWARDER_UID` set (contract tests), exactly that uid, any program.
pub fn is_forwarder(ps_line: &str, me: u32, forwarder: Option<&str>) -> bool {
    let line = ps_line.trim();
    let (uid, comm) = line.split_once(char::is_whitespace).map_or((line, ""), |(u, c)| (u, c.trim()));
    let Ok(uid) = uid.parse::<u32>() else { return false };
    if let Some(f) = forwarder {
        return f.trim().parse::<u32>().is_ok_and(|f| f == uid);
    }
    if uid != 0 || uid == me {
        return false;
    }
    let name = comm.rsplit('/').next().unwrap_or("");
    (comm.starts_with("/Library/SystemExtensions/") && name.starts_with("io.tailscale.ipn.")) || name == "tailscaled"
}

/// On Linux, whether a connection owned by `uid` is Tailscale's forwarder: root (tailscaled), never this user; with
/// `CKANBAN_PHONE_FORWARDER_UID` set (tests), exactly that uid.
pub fn linux_forwarder_uid(uid: u32, me: u32, forwarder: Option<&str>) -> bool {
    match forwarder {
        Some(f) => f.trim().parse::<u32>().is_ok_and(|f| f == uid),
        None => uid == 0 && uid != me,
    }
}

/// Whether `tailscale serve status --json` has no raw TCP forward (`TCPForward`, plain or TLS-terminated) at all, in
/// any part of the settings (background, foreground, services). Any forward counts, not only one to the phone port:
/// Tailscale accepts a port written many ways (`07778`, a service name from /etc/services), and the board's own
/// settings never use one. The text must be JSON (an object or null).
pub fn serve_has_no_tcp_forward(status: &str) -> bool {
    fn any_forward(v: &serde_json::Value) -> bool {
        match v {
            serde_json::Value::Object(m) => m.iter().any(|(k, v)| k == "TCPForward" || any_forward(v)),
            serde_json::Value::Array(a) => a.iter().any(any_forward),
            _ => false,
        }
    }
    let status = status.trim();
    let parsed = if status.is_empty() { None } else { serde_json::from_str::<serde_json::Value>(status).ok() };
    match parsed {
        Some(v @ (serde_json::Value::Object(_) | serde_json::Value::Null)) => !any_forward(&v),
        _ => false,
    }
}

/// Contract tests only: the macOS user id whose programs count as Tailscale's forwarder on the phone port (the tests
/// call it from their own process, which runs as this user), and the Tailscale settings check is skipped. Unset or
/// empty, as on every real Mac: only Tailscale's root forwarder. Read from the daemon's own environment, which a board
/// run can't change.
pub const FORWARDER_UID_ENV: &str = "CKANBAN_PHONE_FORWARDER_UID";

/// The pids on the caller's end of 127.0.0.1:<peer_port> -> 127.0.0.1:<remote_port>, from `netstat -anv -p tcp`
/// (macOS). The pid column is found by its header name, as macOS versions add columns. Empty when none is found.
pub fn netstat_caller_pids(text: &str, peer_port: u16, remote_port: u16) -> Vec<u32> {
    let mut lines = text.lines();
    // "Local Address" and "Foreign Address" are two words each in the header, one in a row.
    let Some(col) = lines.by_ref().find(|l| l.starts_with("Proto")).and_then(|h| h.split_whitespace().position(|w| w == "pid")).and_then(|i| i.checked_sub(2)) else {
        return Vec::new();
    };
    let (local, foreign) = (format!("127.0.0.1.{peer_port}"), format!("127.0.0.1.{remote_port}"));
    lines
        .map(|l| l.split_whitespace().collect::<Vec<_>>())
        .filter(|w| w.len() > col && w[0].starts_with("tcp") && w[3] == local && w[4] == foreign && w[5] == "ESTABLISHED")
        .filter_map(|w| w[col].parse::<u32>().ok())
        .filter(|p| *p > 0)
        .collect()
}

/// The visitor's address in `X-Forwarded-For`: exactly one address (Tailscale sends one), else None.
pub fn forwarded_for(headers: &HeaderMap) -> Option<std::net::IpAddr> {
    let mut it = headers.get_all(FORWARDED_FOR).iter();
    let one = it.next()?;
    if it.next().is_some() {
        return None;
    }
    let ip: std::net::IpAddr = one.to_str().ok()?.trim().parse().ok()?;
    Some(ip.to_canonical())
}

/// A phone-port request that came through Tailscale from this Mac itself: a program here asking for the board by its
/// tailnet name, whom the caller check can't see (it finds Tailscale).
pub fn from_this_mac(headers: &HeaderMap) -> bool {
    forwarded_for(headers).is_some_and(|v| v.is_loopback() || v.is_unspecified() || own_addrs().contains(&v))
}

/// Every address on this Mac's network interfaces (the Tailscale one included).
fn own_addrs() -> Vec<std::net::IpAddr> {
    let mut addrs = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills a list we only read and then free with freeifaddrs.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return addrs;
        }
        let mut cur = head;
        while !cur.is_null() {
            let sa = (*cur).ifa_addr;
            if !sa.is_null() {
                match (*sa).sa_family as i32 {
                    libc::AF_INET => {
                        let a = &*(sa as *const libc::sockaddr_in);
                        addrs.push(std::net::IpAddr::V4(std::net::Ipv4Addr::from(u32::from_be(a.sin_addr.s_addr))));
                    }
                    libc::AF_INET6 => {
                        let a = &*(sa as *const libc::sockaddr_in6);
                        addrs.push(std::net::IpAddr::V6(std::net::Ipv6Addr::from(a.sin6_addr.s6_addr)).to_canonical());
                    }
                    _ => {}
                }
            }
            cur = (*cur).ifa_next;
        }
        libc::freeifaddrs(head);
    }
    addrs
}

/// The system tools the caller checks run, by full path: the daemon's PATH starts with folders a board run can write
/// (~/.local/bin, /opt/homebrew/bin), where a fake `ps` could vouch for any caller.
const NETSTAT: &str = "/usr/sbin/netstat";
const PS: &str = "/bin/ps";

/// How long one of those tools may take on a caller check's first try.
const TOOL_TIMEOUT: Duration = Duration::from_secs(3);
/// The second try's limit, when a tool was slower than `TOOL_TIMEOUT`: a busy Mac (test suites, security software
/// checking every file) can make a look slow, and refusing then turns the user's own browser away. Past this limit
/// the check refuses. It was 10 s, which a Mac at a load of 100 passed (t_20261216_msmu); waiting longer once per
/// connection is better than refusing the user.
const SLOW_TOOL_TIMEOUT: Duration = Duration::from_secs(30);

/// For tests: every look for a caller's process waits this long first (`CKANBAN_CALLER_LOOKUP_DELAY_MS`), as on a Mac
/// too busy to answer quickly. It can only make the check slower (and refuse more), never let anyone through.
const LOOKUP_DELAY_ENV: &str = "CKANBAN_CALLER_LOOKUP_DELAY_MS";

/// Runs a command and returns its stdout; None when it can't start or takes longer than `limit` (it is killed then).
/// A tool that ends with an error still gives its output (lsof ends with 1 when it finds nothing).
async fn run_tool(argv: &[&str], limit: Duration) -> Option<String> {
    let run = Command::new(argv[0]).args(&argv[1..]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(limit, run).await {
        Ok(Ok(o)) => Some(String::from_utf8_lossy(&o.stdout).into_owned()),
        _ => None,
    }
}

/// Runs a caller check with each tool limited to `TOOL_TIMEOUT`; when one was too slow (None), once more with
/// `SLOW_TOOL_TIMEOUT`. Still too slow: None (refused).
async fn slow_retry<T, F, Fut>(what: &str, check: F) -> Option<T>
where
    F: Fn(Duration) -> Fut,
    Fut: Future<Output = Option<T>>,
{
    if let Some(v) = check(TOOL_TIMEOUT).await {
        return Some(v);
    }
    eprintln!("ckanban-rs: {what}: looking up the caller took over {}s; checking once more", TOOL_TIMEOUT.as_secs());
    let v = check(SLOW_TOOL_TIMEOUT).await;
    if v.is_none() {
        eprintln!("ckanban-rs: {what}: looking up the caller took over {}s again; refused", SLOW_TOOL_TIMEOUT.as_secs());
    }
    v
}

/// `slow_retry` for a yes or no; too slow twice is no.
async fn with_slow_retry<F, Fut>(what: &str, check: F) -> bool
where
    F: Fn(Duration) -> Fut,
    Fut: Future<Output = Option<bool>>,
{
    slow_retry(what, check).await.unwrap_or(false)
}

/// `fromUserBrowser`: whether every process on the caller's end of `peer_port` is a browser this server didn't start
/// and no program drives. Kept for the connection (`Conn`).
pub async fn from_user_browser(peer_port: u16, own_pid: u32) -> bool {
    if peer_port == 0 {
        return false;
    }
    remembered("user-only check", |c| &c.browser, |limit| user_browser_check(peer_port, own_pid, limit)).await
}

/// One try of `from_user_browser`; None when a tool was too slow.
async fn user_browser_check(peer_port: u16, own_pid: u32, limit: Duration) -> Look {
    let pids: Vec<u32> = caller_pids(peer_port, limit).await?.into_iter().filter(|p| *p != own_pid).collect();
    if pids.is_empty() {
        return Some((false, false));
    }
    let tree = tree(limit).await?;
    let marks = board_marks(own_pid, &tree);
    let (commands, args) = programs(&pids, &tree.parents, limit).await?;
    Some((
        pids.iter().all(|p| {
            !of_board(*p, own_pid, &tree, &marks) && is_browser(commands.get(p).map_or("", String::as_str)) && !driven_browser(*p, &tree.parents, &args)
        }),
        true,
    ))
}

/// Whether the caller is a page in one of the board's own browsers: a browser's program in or below one of `browsers`
/// (`BoardBrowsers::pids`), on every process that holds the connection. None: it can't be told (nobody found, or a tool
/// too slow twice). Who reads something for it takes None as no; who refuses a change takes it as yes.
pub async fn of_board_browser(peer_port: u16, own_pid: u32, browsers: &[u32]) -> Option<bool> {
    let c = conn();
    if c.as_ref().is_some_and(|c| c.board_browser.initialized()) {
        return Some(true);
    }
    if browsers.is_empty() {
        return Some(false);
    }
    if peer_port == 0 {
        return None;
    }
    let found = slow_retry("board browser check", |limit| async move {
        let pids: Vec<u32> = caller_pids(peer_port, limit).await?.into_iter().filter(|p| *p != own_pid).collect();
        if pids.is_empty() {
            return Some(None);
        }
        let parents = tree(limit).await?.parents;
        if !pids.iter().all(|p| below_one(*p, browsers, &parents)) {
            return Some(Some(false));
        }
        let (commands, _) = programs(&pids, &parents, limit).await?;
        Some(Some(pids.iter().all(|p| is_browser(commands.get(p).map_or("", String::as_str)))))
    })
    .await
    .flatten();
    if let (Some(true), Some(c)) = (found, c) {
        let _ = c.board_browser.set(());
    }
    found
}

/// `pid` is one of `browsers` or below one.
fn below_one(pid: u32, browsers: &[u32], parents: &HashMap<u32, u32>) -> bool {
    browsers.iter().any(|b| descends_from(pid, *b, parents))
}

/// Whether a teammate looks at the page in a board browser: for the reads that show the user's chats, and nothing else
/// (`contracts/api.md`, "Looking from a board browser"). Only on this Mac's own port, and only for a page that names
/// nobody: a run, a huddle helper, a quick chat, an ask_ticket answer and a remote agent keep their own rights.
pub async fn looks_on(via: ckanban_board::gate::request::Listener, headers: &HeaderMap, peer_port: u16, browsers: &[u32]) -> bool {
    via == ckanban_board::gate::request::Listener::Local
        && !NAMES.iter().any(|n| headers.contains_key(*n))
        && of_board_browser(peer_port, std::process::id(), browsers).await == Some(true)
}

/// The headers that say who is calling.
const NAMES: [&str; 6] = [
    RUN_HEADER,
    HUDDLE_HEADER,
    crate::board_mode::QUICK_CHAT_HEADER,
    ckanban_board::runloop::ask::ASK_HEADER,
    ckanban_board::tickets::routes::AGENT_HEADER,
    crate::identify::PASS_HEADER,
];

/// The refusals of `press_refused`.
const LOOK_ONLY: &str = "A page in a board browser can only look at the board, not change anything there. Use the ckanban tools, or ask the user to do it in the board.";
const TOO_BUSY: &str = "This computer is too busy to tell which browser this came from, so nothing was changed. Try again in a moment.";
const USE_LOCALHOST: &str = "Nothing was changed: on this computer, open the board at its localhost address to change something while a board browser runs.";

/// Why a change (or a WebSocket) is refused because a page in a board browser may have sent it: text on a page an AI reads
/// could make it press something there, and it would count as the user's. Only a request with a browser's headers is
/// looked up (a page can't leave them out), and the user's own browser first: its answer is kept for the connection.
/// `browsers`: `BoardBrowsers::live_pids`. On the phone's port the caller is always Tailscale: while a board browser
/// runs, a page opened on this Mac under its tailnet name is refused, whichever browser it is in.
pub async fn press_refused(via: ckanban_board::gate::request::Listener, headers: &HeaderMap, peer_port: u16, browsers: &[u32]) -> Option<&'static str> {
    use ckanban_board::gate::request::Listener;
    if !looks_like_browser(headers) {
        return None;
    }
    if via == Listener::Remote {
        return (!browsers.is_empty() && from_this_mac(headers)).then_some(USE_LOCALHOST);
    }
    let known = conn().is_some_and(|c| c.board_browser.initialized());
    if via != Listener::Local || (browsers.is_empty() && !known) || (!known && from_user_browser(peer_port, std::process::id()).await) {
        return None;
    }
    match of_board_browser(peer_port, std::process::id(), browsers).await {
        Some(true) => Some(LOOK_ONLY),
        Some(false) => None,
        None => Some(TOO_BUSY),
    }
}

/// `outsideBoard`: whether every process on the caller's end of `peer_port` is a program this server didn't start (the
/// user's own Claude or terminal, a browser): not a board run, its shell, a job's command or the satellite, nor a
/// program left in a live run's or job's process group or session (`of_board`). Nothing found counts as the board's.
/// Kept for the connection (`Conn`).
pub async fn outside_board(peer_port: u16, own_pid: u32) -> bool {
    if peer_port == 0 {
        return false;
    }
    remembered("outside-board check", |c| &c.outside, |limit| outside_board_check(peer_port, own_pid, limit)).await
}

/// One try of `outside_board`; None when a tool was too slow. A process list that doesn't come refuses: with no
/// process tree every caller would look like it came from outside.
async fn outside_board_check(peer_port: u16, own_pid: u32, limit: Duration) -> Look {
    let pids: Vec<u32> = caller_pids(peer_port, limit).await?.into_iter().filter(|p| *p != own_pid).collect();
    if pids.is_empty() {
        return Some((false, false));
    }
    let tree = tree(limit).await?;
    let marks = board_marks(own_pid, &tree);
    Some((pids.iter().all(|p| !of_board(*p, own_pid, &tree, &marks)), true))
}

/// Every process's parent, process group and session.
#[derive(Default)]
pub struct Tree {
    pub parents: HashMap<u32, u32>,
    pub groups: HashMap<u32, u32>,
    pub sessions: HashMap<u32, u32>,
}

/// The process groups and sessions of what the board runs now (the groups, then the sessions): those of every live
/// process below this server (each run and job starts a group of its own), and this server's own group and session
/// when it leads them (under launchd it does; started from a terminal it doesn't, and that group and session are the
/// terminal's, which stay the user's). A program a run or job detached from itself keeps its group and session, so
/// it is still found while that run or job lives. One that starts a session of its own (`setsid`), or outlives every
/// process of its group and session, is not.
pub fn board_marks(own: u32, t: &Tree) -> (HashSet<u32>, HashSet<u32>) {
    let (own_group, own_session) = (t.groups.get(&own).copied(), t.sessions.get(&own).copied());
    let (mut groups, mut sessions) = (HashSet::new(), HashSet::new());
    for &pid in t.parents.keys() {
        if pid == own || !descends_from(pid, own, &t.parents) {
            continue;
        }
        if let Some(g) = t.groups.get(&pid).copied().filter(|g| Some(*g) != own_group) {
            groups.insert(g);
        }
        if let Some(s) = t.sessions.get(&pid).copied().filter(|s| Some(*s) != own_session) {
            sessions.insert(s);
        }
    }
    if own_group == Some(own) {
        groups.insert(own);
    }
    if own_session == Some(own) {
        sessions.insert(own);
    }
    (groups, sessions)
}

/// Whether `pid` is the board's: below this server, or in a group or session of what the board runs now
/// (`board_marks`).
pub fn of_board(pid: u32, own: u32, t: &Tree, marks: &(HashSet<u32>, HashSet<u32>)) -> bool {
    descends_from(pid, own, &t.parents) || t.groups.get(&pid).is_some_and(|g| marks.0.contains(g)) || t.sessions.get(&pid).is_some_and(|s| marks.1.contains(s))
}

/// Whether the caller on `peer_port` is a process of one of the runs in `runs` (the pids of chat guests and ask_ticket
/// answers alive now): the run itself, a program it started, or one left in its process group after its shell ended.
/// Such a run may use the board only with its Ask pass, but `curl` in its shell sends none. No caller found: on this
/// Mac's own port (`local`) it counts as a guest, since a program that closed its sending side can't be found; on the
/// phone's it doesn't (that caller is Tailscale's, a root process). A look that is too slow twice counts as one.
/// It can't see a program that detached itself from the run into a group of its own (a guest runs as the ticket's own
/// AI would, with no sandbox of the board's around it: Leo, 2026-12-16).
pub async fn from_guest(peer_port: u16, runs: Vec<u32>, local: bool) -> bool {
    if peer_port == 0 || runs.is_empty() {
        return false;
    }
    let runs = &runs;
    !with_slow_retry("chat guest check", |limit| async move {
        let pids = caller_pids(peer_port, limit).await?;
        if pids.is_empty() {
            return Some(!local);
        }
        let (parents, groups) = parents_and_groups(limit).await?;
        Some(!pids.iter().any(|p| of_runs(*p, runs, &parents, &groups)))
    })
    .await
}

/// `pid` is one of `runs`, below one, or in its process group (each run starts as the leader of its own).
pub fn of_runs(pid: u32, runs: &[u32], parents: &HashMap<u32, u32>, groups: &HashMap<u32, u32>) -> bool {
    runs.iter().any(|r| descends_from(pid, *r, parents) || groups.get(&pid) == Some(r))
}

/// pid -> parent pid and pid -> process group for every process.
async fn parents_and_groups(limit: Duration) -> Option<(HashMap<u32, u32>, HashMap<u32, u32>)> {
    let t = tree(limit).await?;
    Some((t.parents, t.groups))
}

/// Every process's parent, group and session: asked of the kernel on a Mac (`crate::mac_procs`), /proc on Linux.
async fn tree(limit: Duration) -> Option<Tree> {
    lookup_delay(limit).await?;
    blocking(limit, || {
        #[cfg(target_os = "macos")]
        {
            let (parents, groups) = crate::mac_procs::parents_and_groups();
            let sessions = parents.keys().filter_map(|p| Some((*p, crate::mac_procs::session(*p)?))).collect();
            Tree { parents, groups, sessions }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut t = Tree::default();
            for (pid, (ppid, group, session)) in ckanban_core::procs::stat_map() {
                t.parents.insert(pid, ppid);
                t.groups.insert(pid, group);
                t.sessions.insert(pid, session);
            }
            t
        }
    })
    .await
}

/// Waits `LOOKUP_DELAY_ENV` (tests only), given up (None) past `limit` as a slow tool is.
async fn lookup_delay(limit: Duration) -> Option<()> {
    let ms: u64 = std::env::var(LOOKUP_DELAY_ENV).ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    if ms > 0 {
        tokio::time::timeout(limit, tokio::time::sleep(Duration::from_millis(ms))).await.ok()?;
    }
    Some(())
}

/// The pids on the caller's end of 127.0.0.1:<peer_port>: asked of the kernel on a Mac (`crate::mac_procs`; this
/// server itself is in the list too), /proc on Linux (crate::procs). None when the look took
/// longer than `limit`.
async fn caller_pids(peer_port: u16, limit: Duration) -> Option<Vec<u32>> {
    lookup_delay(limit).await?;
    #[cfg(target_os = "macos")]
    return blocking(limit, move || crate::mac_procs::caller_pids(peer_port)).await;
    #[cfg(not(target_os = "macos"))]
    return blocking(limit, move || ckanban_core::procs::caller_pids(peer_port)).await;
}

/// The programs (the path each was started by, as `ps -o comm=` shows it on a Mac) of `pids`, and the arguments of
/// them and every process above them (`driven_browser` reads those): kern.procargs2 on a Mac, /proc on Linux.
async fn programs(pids: &[u32], parents: &HashMap<u32, u32>, limit: Duration) -> Option<(HashMap<u32, String>, HashMap<u32, String>)> {
    let (pids, parents) = (pids.to_vec(), parents.clone());
    blocking(limit, move || {
        let (mut commands, mut args) = (HashMap::new(), HashMap::new());
        for pid in pids {
            let mut p = pid;
            for depth in 0..200 {
                if p <= 1 || (depth > 0 && args.contains_key(&p)) {
                    break;
                }
                #[cfg(target_os = "macos")]
                let found = crate::mac_procs::command_and_args(p);
                #[cfg(not(target_os = "macos"))]
                let found = {
                    let a = ckanban_core::procs::args(p);
                    ckanban_core::procs::exe(p).or_else(|| a.as_ref().map(|a| a.split(' ').next().unwrap_or("").to_string())).map(|c| (c, a.unwrap_or_default()))
                };
                if let Some((command, arguments)) = found {
                    if depth == 0 {
                        commands.insert(p, command);
                    }
                    args.insert(p, arguments);
                }
                p = parents.get(&p).copied().unwrap_or(0);
            }
        }
        (commands, args)
    })
    .await
}

/// A look through /proc on the blocking pool, given up (None) past `limit`.
async fn blocking<T: Send + 'static>(limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::time::timeout(limit, tokio::task::spawn_blocking(f)).await.ok()?.ok()
}

/// Whether `pid` is `ancestor` or one of its descendants.
pub fn descends_from(pid: u32, ancestor: u32, parents: &HashMap<u32, u32>) -> bool {
    let mut p = pid;
    for _ in 0..200 {
        if p <= 1 {
            return false;
        }
        if p == ancestor {
            return true;
        }
        p = parents.get(&p).copied().unwrap_or(0);
    }
    false
}

/// `BROWSER` in guard.ts: the process that holds a browser's connections.
static BROWSER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"/(Google Chrome|Google Chrome Helper|Chromium|Chromium Helper|Brave Browser|Brave Browser Helper|Microsoft Edge|Microsoft Edge Helper|Arc|Arc Helper|Vivaldi|Vivaldi Helper|Opera|Opera Helper|Orion|Firefox|firefox|plugin-container)(\.app)?(/|$)|com\.apple\.WebKit\.Networking").unwrap()
});
/// `DRIVEN` in guard.ts: a browser started to be driven by a program.
static DRIVEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]--(headless|remote-debugging-port|remote-debugging-pipe|enable-automation|marionette|remote-allow-origins)(?-u:\b)").unwrap()
});

/// A browser's program on Linux (`/proc/<pid>/exe`): Chrome, Chromium (also as a snap), Brave, Edge, Firefox, Vivaldi,
/// Opera, GNOME Web.
static LINUX_BROWSER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"/(chrome|chromium|chromium-browser|brave|msedge|firefox|firefox-bin|firefox-esr|vivaldi-bin|opera|epiphany|WebKitNetworkProcess)$").unwrap()
});

pub fn is_browser(command: &str) -> bool {
    BROWSER.is_match(command) || (cfg!(target_os = "linux") && LINUX_BROWSER.is_match(command))
}

/// Whether `pid` or any process above it runs as a driven browser.
pub fn driven_browser(pid: u32, parents: &HashMap<u32, u32>, args: &HashMap<u32, String>) -> bool {
    let mut p = pid;
    for _ in 0..200 {
        if p <= 1 {
            return false;
        }
        if DRIVEN.is_match(&format!(" {}", args.get(&p).map_or("", String::as_str))) {
            return true;
        }
        p = parents.get(&p).copied().unwrap_or(0);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    #[test]
    fn only_the_connector_counts_on_the_gate_port() {
        assert!(only_connector(&[42, 7], 42, 7));
        assert!(!only_connector(&[7], 42, 7), "only the daemon itself: no caller found");
        assert!(!only_connector(&[], 42, 7));
        assert!(!only_connector(&[42, 99, 7], 42, 7), "another program on the same connection");
        assert!(!only_connector(&[99, 7], 42, 7));
    }

    /// A real connection to a port this test holds: the caller is the "connector" only when its pid is the one given.
    /// A program on this Mac (here this test process itself, or `nc` with another pid named) is refused.
    #[tokio::test]
    async fn gate_port_caller_must_be_the_connector() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut nc = tokio::process::Command::new("/usr/bin/nc")
            .args(["127.0.0.1", &port.to_string()])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let (_held, peer) = listener.accept().await.unwrap();
        let nc_pid = nc.id().unwrap();
        let me = std::process::id();
        assert!(from_connector(peer.port(), Some(nc_pid), me).await, "the connector's own connection counts");
        assert!(!from_connector(peer.port(), Some(nc_pid + 100_000), me).await, "a caller that isn't the connector");
        assert!(!from_connector(peer.port(), None, me).await, "no connector running");
        assert!(!from_connector(0, Some(nc_pid), me).await, "a replayed request");
        // This process calls the port itself (a program on the Mac with a token): refused even if named the connector
        // of another pid, and it can't name itself (its own pid is left out as the daemon's).
        let _own = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (_held2, own_peer) = listener.accept().await.unwrap();
        assert!(!from_connector(own_peer.port(), Some(nc_pid), me).await);
        assert!(!from_connector(own_peer.port(), Some(me), me).await);
        let _ = nc.kill().await;
    }

    /// A guest's shell calls the port with a program of its own: it is found below the run, and by the run's group once
    /// the shell in between is gone. Another program's call is not the guest's.
    #[tokio::test]
    async fn a_guests_shell_is_recognised_by_its_run() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let call = |script: String| {
            tokio::process::Command::new("/bin/sh").args(["-c", &script]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).process_group(0).kill_on_drop(true).spawn().unwrap()
        };
        let mut guest = call(format!("/usr/bin/nc 127.0.0.1 {port}; true"));
        let (_a, peer) = listener.accept().await.unwrap();
        let mut other = call("read x".into());
        assert!(from_guest(peer.port(), vec![guest.id().unwrap()], true).await);
        assert!(from_guest(peer.port(), vec![other.id().unwrap(), guest.id().unwrap()], true).await);
        assert!(!from_guest(peer.port(), vec![other.id().unwrap()], true).await, "not that run's");
        assert!(!from_guest(peer.port(), vec![], true).await, "no guest works");
        assert!(!from_guest(0, vec![guest.id().unwrap()], true).await, "a replayed request");
        // One that closed its sending side isn't found any more.
        let half = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let (_h, gone) = listener.accept().await.unwrap();
        half.shutdown(std::net::Shutdown::Write).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(from_guest(gone.port(), vec![other.id().unwrap()], true).await, "nobody found on this Mac's port");
        assert!(!from_guest(gone.port(), vec![other.id().unwrap()], false).await, "nobody found on the phone's");
        let _ = guest.kill().await;
        let _ = other.kill().await;

        let parents = HashMap::from([(10, 5), (11, 10), (12, 1), (13, 1)]);
        let groups = HashMap::from([(10, 10), (11, 11), (12, 10), (13, 13)]);
        assert!(of_runs(11, &[10], &parents, &groups), "below the run in a group of its own");
        assert!(of_runs(12, &[10], &parents, &groups), "its shell ended, the group stays");
        assert!(!of_runs(13, &[10], &parents, &groups));
        assert!(!of_runs(5, &[10], &parents, &groups), "the daemon above it");
    }

    fn h(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut m = HeaderMap::new();
        for (k, v) in pairs {
            m.insert(*k, HeaderValue::from_static(v));
        }
        m
    }

    const NETSTAT_SAMPLE: &str = "Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat    pid   epid state  options           gencnt    flags   flags1 usecnt rtncnt fltrs
tcp4       0      0  127.0.0.1.7778         127.0.0.1.64526        ESTABLISHED        28312        14416  394880  146988   8733      0 00102 00000004 00000000024cdd35 00000081 01000900      2      0 000000
tcp4       0      0  127.0.0.1.64526        127.0.0.1.7778         ESTABLISHED        29560        13792  394240  146988  84444      0 00182 00000008 00000000024cdd34 00000080 04000900      2      0 000000
tcp4       0      0  127.0.0.1.64527        127.0.0.1.7777         ESTABLISHED        29560        13792  394240  146988    555      0 00182 00000008 00000000024cdd34 00000080 04000900      2      0 000000
tcp4       0      0  127.0.0.1.64000        127.0.0.1.7778         TIME_WAIT          59044        13631  379520  146988  84444      0 021b1 00000008 00000000024cb45f 00000080 04000900      0      0 000000
tcp4       0      0  127.0.0.1.7778         *.*                    LISTEN                 0            0  131072  131072   8733      0 00100 00000006 00000000024b6dd4 00000001 00000900      1      0 000000
";

    #[test]
    fn netstat_gives_the_pid_on_the_callers_end_only() {
        assert_eq!(netstat_caller_pids(NETSTAT_SAMPLE, 64526, 7778), vec![84444]);
        // Another server port, a closed connection and an unknown port find nothing.
        assert!(netstat_caller_pids(NETSTAT_SAMPLE, 64527, 7778).is_empty());
        assert!(netstat_caller_pids(NETSTAT_SAMPLE, 64000, 7778).is_empty());
        assert!(netstat_caller_pids(NETSTAT_SAMPLE, 1, 7778).is_empty());
        // No header with a pid column: nothing (fail closed).
        assert!(netstat_caller_pids("tcp4 0 0 127.0.0.1.64526 127.0.0.1.7778 ESTABLISHED 1 2 3 4 84444", 64526, 7778).is_empty());
        assert!(netstat_caller_pids("", 64526, 7778).is_empty());
    }

    #[test]
    fn only_tailscales_root_program_is_the_forwarder() {
        let ext = "    0 /Library/SystemExtensions/3635F8D3/io.tailscale.ipn.macsys.network-extension.systemextension/Contents/MacOS/io.tailscale.ipn.macsys.network-extension";
        assert!(is_forwarder(ext, 501, None));
        assert!(is_forwarder("0 /usr/local/bin/tailscaled", 501, None));
        // This user, another system user (the printing system), another root program, a look-alike path: refused.
        assert!(!is_forwarder(&ext.replacen("    0", "  501", 1), 501, None));
        assert!(!is_forwarder("26 /usr/libexec/cups/backend/socket", 501, None));
        assert!(!is_forwarder("26 /usr/local/bin/tailscaled", 501, None));
        assert!(!is_forwarder("0 /usr/libexec/cups/backend/socket", 501, None));
        assert!(!is_forwarder("0 /tmp/io.tailscale.ipn.macsys.network-extension", 501, None));
        assert!(!is_forwarder("0 /usr/local/bin/tailscaled-not", 501, None));
        assert!(!is_forwarder("", 501, None));
        assert!(!is_forwarder("x /usr/local/bin/tailscaled", 501, None));
        // A daemon running as root never trusts its own uid.
        assert!(!is_forwarder("0 /usr/local/bin/tailscaled", 0, None));
        // The tests' stand-in: exactly that uid, any program; a value that isn't a number lets no one in.
        assert!(is_forwarder("501 /bin/bun", 501, Some("501")));
        assert!(!is_forwarder(ext, 501, Some("501")));
        assert!(!is_forwarder("0 /usr/local/bin/tailscaled", 501, Some("root")));
    }

    #[test]
    fn any_raw_tcp_forward_anywhere_in_the_settings_refuses() {
        let board = r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"mac.tail.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7778"}}}}}"#;
        assert!(serve_has_no_tcp_forward(board));
        assert!(serve_has_no_tcp_forward("null"));
        assert!(serve_has_no_tcp_forward("{}"));
        for forward in ["127.0.0.1:7778", "127.0.0.1:07778", "127.0.0.1:interwise", "localhost:7778", "[::1]:7778", "127.0.0.1:7799"] {
            let status = format!(r#"{{"TCP":{{"18443":{{"TCPForward":"{forward}"}}}}}}"#);
            assert!(!serve_has_no_tcp_forward(&status), "{forward}");
        }
        assert!(!serve_has_no_tcp_forward(r#"{"TCP":{"1":{"TCPForward":"localhost:7778","TerminateTLS":"mac.tail.ts.net"}}}"#));
        assert!(!serve_has_no_tcp_forward(r#"{"Foreground":{"abc":{"TCP":{"1":{"TCPForward":"127.0.0.1:7778"}}}}}"#));
        assert!(!serve_has_no_tcp_forward(r#"{"Services":{"svc:x":{"TCP":{"1":{"TCPForward":"[::1]:7778"}}}}}"#));
        // Unreadable settings refuse.
        assert!(!serve_has_no_tcp_forward(""));
        assert!(!serve_has_no_tcp_forward("not json"));
        assert!(!serve_has_no_tcp_forward("[]"));
    }

    #[test]
    fn the_visitor_address_is_one_address_or_nothing() {
        assert_eq!(forwarded_for(&h(&[("x-forwarded-for", "100.64.1.2")])), Some("100.64.1.2".parse().unwrap()));
        // A program on this Mac asking by the tailnet name, not the phone.
        assert!(from_this_mac(&h(&[("x-forwarded-for", "127.0.0.1")])) && !from_this_mac(&h(&[("x-forwarded-for", "100.64.1.2")])) && !from_this_mac(&h(&[])));
        assert_eq!(forwarded_for(&h(&[("x-forwarded-for", " fd7a:115c:a1e0::1 ")])), Some("fd7a:115c:a1e0::1".parse().unwrap()));
        assert_eq!(forwarded_for(&h(&[("x-forwarded-for", "::ffff:100.64.1.2")])), Some("100.64.1.2".parse().unwrap()));
        assert_eq!(forwarded_for(&h(&[])), None);
        assert_eq!(forwarded_for(&h(&[("x-forwarded-for", "100.64.1.2, 100.64.1.3")])), None);
        assert_eq!(forwarded_for(&h(&[("x-forwarded-for", "nope")])), None);
        let mut two = HeaderMap::new();
        two.append("x-forwarded-for", HeaderValue::from_static("100.64.1.2"));
        two.append("x-forwarded-for", HeaderValue::from_static("100.64.1.3"));
        assert_eq!(forwarded_for(&two), None);
    }

    #[test]
    fn this_macs_loopback_is_among_its_own_addresses() {
        assert!(own_addrs().contains(&"127.0.0.1".parse().unwrap()));
    }

    #[tokio::test]
    async fn a_program_of_this_user_calling_the_phone_port_is_not_the_phone() {
        // A real connection from this test (this user) to a listener: the caller is found and refused.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let c = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (_s, peer) = l.accept().await.unwrap();
        assert_eq!(peer.port(), c.local_addr().unwrap().port());
        let pids = netstat_caller_pids(&run_tool(&[NETSTAT, "-anv", "-p", "tcp"], TOOL_TIMEOUT).await.unwrap_or_default(), peer.port(), port);
        assert_eq!(pids, vec![std::process::id()]);
        let forged = h(&[("origin", "https://mac.tail.ts.net"), ("x-forwarded-for", "100.64.1.2")]);
        assert!(!phone_user(&forged, peer.port(), port).await);
        assert!(!phone_user(&forged, 0, port).await);
    }

    #[test]
    fn runs_huddles_and_callers_without_origin_are_refused_by_headers() {
        let origin = ("origin", "http://localhost:7777");
        assert!(headers_allow(&h(&[origin])));
        assert!(!headers_allow(&h(&[])));
        assert!(!headers_allow(&h(&[("origin", "")])));
        assert!(!headers_allow(&h(&[origin, ("x-ckanban-run", "abc")])));
        assert!(!headers_allow(&h(&[origin, ("x-ckanban-huddle-agent", "1")])));
        // An empty run header is falsy in Bun too.
        assert!(headers_allow(&h(&[origin, ("x-ckanban-run", "")])));
        // Two lines, the first empty: Bun reads ", abc", a run.
        let mut two = h(&[origin]);
        two.append("x-ckanban-run", HeaderValue::from_static(""));
        two.append("x-ckanban-run", HeaderValue::from_static("abc"));
        assert!(!headers_allow(&two));
    }

    #[test]
    fn only_what_is_in_or_below_a_board_browser_is_one() {
        // 1 launchd, 10 the daemon, 20 a board browser with its network process 21, 30 a run's own headless Chrome.
        let parents = HashMap::from([(10, 1), (20, 10), (21, 20), (30, 10), (40, 1)]);
        assert!(below_one(20, &[20], &parents) && below_one(21, &[20], &parents));
        for other in [10, 30, 40] {
            assert!(!below_one(other, &[20], &parents), "{other}");
        }
    }

    #[tokio::test]
    async fn this_macs_tailnet_address_presses_nothing_while_a_board_browser_runs() {
        use ckanban_board::gate::request::Listener::Remote;
        let from = |ip: &'static str| h(&[("origin", "https://mac.example.ts.net"), (FORWARDED_FOR, ip)]);
        assert_eq!(press_refused(Remote, &from("127.0.0.1"), 1, &[20]).await, Some(USE_LOCALHOST));
        assert_eq!(press_refused(Remote, &from("127.0.0.1"), 1, &[]).await, None);
        assert_eq!(press_refused(Remote, &from("100.64.0.2"), 1, &[20]).await, None, "the phone");
    }

    #[tokio::test]
    async fn without_a_board_browser_nobody_is_one_and_an_unknown_caller_is_not_cleared() {
        let me = std::process::id();
        assert_eq!(of_board_browser(1, me, &[]).await, Some(false));
        assert_eq!(of_board_browser(0, me, &[me]).await, None);
    }

    #[test]
    fn reads_browsers_and_driven_browsers_like_guard_ts() {
        let parents = HashMap::from([(1, 0), (50, 1), (60, 50), (70, 60)]);
        assert!(descends_from(70, 50, &parents));
        assert!(!descends_from(70, 99, &parents));
        assert!(!descends_from(1, 1, &parents));
        assert!(is_browser("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
        assert!(!is_browser("/bin/zsh"));
        assert!(is_browser("/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking"));
        assert!(!is_browser("/usr/local/bin/curl"));
        let s = |v: &[(u32, &str)]| v.iter().map(|(p, a)| (*p, a.to_string())).collect::<HashMap<u32, String>>();
        let args = s(&[(60, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new"), (70, "helper --type=renderer")]);
        assert!(driven_browser(70, &parents, &args));
        let calm = s(&[(60, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --no-first-run")]);
        assert!(!driven_browser(70, &parents, &calm));
    }

    /// What the board runs now, by group and session: a program a run or job detached from itself is still the board's
    /// while that run or job lives; the user's terminal never is, also when the daemon was started from it.
    #[test]
    fn a_program_detached_from_a_live_run_is_the_boards() {
        // 100 the daemon; 200 a run (its own group); 201 a program the run detached (parent launchd, the run's group);
        // 300 a job that started a session of its own; 301 detached from it; 400 the user's terminal and 401 a program
        // in it; 500 a board browser (setsid) gone, 501 left over from it.
        let tree = |own_group: u32, own_session: u32| Tree {
            parents: HashMap::from([(100, 1), (200, 100), (201, 1), (300, 100), (301, 1), (400, 1), (401, 400), (501, 1)]),
            groups: HashMap::from([(100, own_group), (200, 200), (201, 200), (300, 300), (301, 300), (400, 400), (401, 401), (501, 500)]),
            sessions: HashMap::from([(100, own_session), (200, own_session), (201, own_session), (300, 300), (301, 300), (400, 400), (401, 400), (501, 500)]),
        };
        // Under launchd: the daemon leads its own group and session.
        let t = tree(100, 100);
        let m = board_marks(100, &t);
        assert!(of_board(200, 100, &t, &m) && of_board(201, 100, &t, &m), "a run and what it detached");
        assert!(of_board(301, 100, &t, &m), "detached from a job with a session of its own");
        assert!(!of_board(400, 100, &t, &m) && !of_board(401, 100, &t, &m), "the user's terminal");
        assert!(!of_board(501, 100, &t, &m), "nothing of the board's lives in its group or session any more");
        // Started from the user's terminal: the daemon is in the terminal's group and session, which stay the user's.
        let t = tree(400, 400);
        let m = board_marks(100, &t);
        assert!(!of_board(401, 100, &t, &m), "the terminal's other programs");
        assert!(of_board(201, 100, &t, &m), "still found by the run's group");
    }

    /// The same with real processes: a shell in a group of its own (as every run and job starts) detaches `nc`, which
    /// calls this test's port; the caller check finds it by its group, not below this process.
    #[tokio::test]
    async fn a_detached_caller_of_a_live_job_is_not_outside_the_board() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // The outer shell starts `sh -c '...' &`, whose child is left to launchd when it ends; then waits, as a live job.
        let script = format!("/bin/sh -c '(sleep 20 | /usr/bin/nc 127.0.0.1 {port}) &'; sleep 20");
        let mut job = tokio::process::Command::new("/bin/sh").args(["-c", &script]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).process_group(0).kill_on_drop(true).spawn().unwrap();
        let (_held, peer) = listener.accept().await.unwrap();
        let me = std::process::id();
        let caller = *caller_pids(peer.port(), TOOL_TIMEOUT).await.unwrap().iter().find(|p| **p != me).expect("nc found");
        // The shell in between ends a moment after nc connects.
        let mut detached = false;
        for _ in 0..50 {
            if !descends_from(caller, me, &tree(TOOL_TIMEOUT).await.unwrap().parents) {
                detached = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(detached, "nc was detached from this process");
        assert!(!outside_board_check(peer.port(), me, TOOL_TIMEOUT).await.unwrap().0, "found by the job's group");
        let job_pid = job.id().unwrap();
        let _ = job.kill().await;
        // SAFETY: kill on the job's process group only (the shell's own group), to end nc and sleep.
        unsafe { libc::kill(-(job_pid as i32), libc::SIGKILL) };
    }

    #[tokio::test]
    async fn this_test_process_is_not_the_users_browser() {
        // Port 1 has no established connection: nothing found, so not the user.
        assert!(!from_user_browser(1, std::process::id()).await);
        assert!(!from_user_browser(0, std::process::id()).await);
    }
}

//! Who is calling, for the user-only routes Rust answers itself: `userOnly` in `src/api/context.ts` with
//! `fromUserBrowser` from `src/integrations/guard.ts`. A board run, a check script or another program can't save a
//! key or change a pass: only a web browser that the board didn't start, and not one driven by a program.
//!
//! Bun looks up the process behind the caller's TCP port; here the caller connects to this server, so the same
//! lookup works directly. Every process this server started (the Bun daemon, and through it every board run) descends
//! from this process, so "not started by the board" is "not a descendant of this process". Anything that can't be
//! told counts as not the user (fail closed).

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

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
    let ok = with_slow_retry("Cloudflare user-only check", |limit| async move {
        let pids = caller_pids(peer_port, limit).await?;
        Some(only_connector(&pids, connector, own_pid))
    })
    .await;
    if !ok {
        eprintln!("ckanban-rs: Cloudflare gate: refused a user-only request: its caller isn't the board's connector");
    }
    ok
}

/// The caller's pids (from lsof, this daemon's own left out) are exactly the connector: at least one, all of them it.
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
    }
}

/// `userOnly` for the listener the request came in on.
pub async fn user_on(via: ckanban_board::gate::request::Listener, headers: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    use ckanban_board::gate::request::Listener;
    match via {
        Listener::Local => user_only(headers, peer_port).await,
        Listener::Remote => phone_user(headers, peer_port, remote_port).await,
        Listener::Cloudflare => cloudflare_user(headers, peer_port).await,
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
/// Each step runs a system tool (netstat, ps, tailscale: about 50 ms together), which is fine for user-only actions,
/// which are rare; nothing is kept between requests.
pub async fn from_phone(headers: &HeaderMap, peer_port: u16, remote_port: u16) -> bool {
    if peer_port == 0 || remote_port == 0 {
        return false;
    }
    let refuse = |why: &str| {
        eprintln!("ckanban-rs: phone access: refused a user-only request: {why}");
        false
    };
    // SAFETY: getuid has no preconditions and can't fail.
    let me = unsafe { libc::getuid() };
    let forwarder = std::env::var(FORWARDER_UID_ENV).ok().filter(|f| !f.trim().is_empty());
    if cfg!(target_os = "linux") {
        // Linux: the kernel's table names each connection's owner; tailscaled runs as root, which this user's
        // programs can't be.
        let uids = blocking(TOOL_TIMEOUT, move || ckanban_core::procs::caller_uids(peer_port, remote_port)).await.unwrap_or_default();
        if uids.is_empty() {
            return refuse("its caller isn't Tailscale's forwarder (no socket found)");
        }
        if !uids.iter().all(|u| linux_forwarder_uid(*u, me, forwarder.as_deref())) {
            return refuse("its caller is a program on this computer, not Tailscale's forwarder");
        }
    } else {
        // netstat lists every TCP socket on the Mac (a few hundred rows): fine for rare user-only actions.
        let netstat = out(&[NETSTAT, "-anv", "-p", "tcp"]).await;
        let pids = netstat_caller_pids(&netstat, peer_port, remote_port);
        if pids.is_empty() {
            return refuse("its caller isn't Tailscale's forwarder (no socket found)");
        }
        // A socket has one owner in netstat; every row found must be the forwarder's.
        for pid in &pids {
            let line = out(&[PS, "-o", "uid=,comm=", "-p", &pid.to_string()]).await;
            if !is_forwarder(&line, me, forwarder.as_deref()) {
                return refuse("its caller is a program on this Mac, not Tailscale's forwarder");
            }
        }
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
const LSOF: &str = "/usr/sbin/lsof";

/// How long one of those tools may take on a caller check's first try.
const TOOL_TIMEOUT: Duration = Duration::from_secs(3);
/// The second try's limit, when a tool was slower than `TOOL_TIMEOUT`: a busy Mac (test suites, security software
/// checking every file) can make lsof or ps slow, and refusing then turns the user's own browser away. Past this limit
/// the check refuses.
const SLOW_TOOL_TIMEOUT: Duration = Duration::from_secs(10);

/// Runs a command and returns its stdout; None when it can't start or takes longer than `limit` (it is killed then).
/// A tool that ends with an error still gives its output (lsof ends with 1 when it finds nothing).
async fn run_tool(argv: &[&str], limit: Duration) -> Option<String> {
    let run = Command::new(argv[0]).args(&argv[1..]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(limit, run).await {
        Ok(Ok(o)) => Some(String::from_utf8_lossy(&o.stdout).into_owned()),
        _ => None,
    }
}

/// `run_tool` with `TOOL_TIMEOUT`; "" when it fails or is too slow.
async fn out(argv: &[&str]) -> String {
    run_tool(argv, TOOL_TIMEOUT).await.unwrap_or_default()
}

/// Runs a caller check with each tool limited to `TOOL_TIMEOUT`; when one was too slow (None), once more with
/// `SLOW_TOOL_TIMEOUT`. Still too slow: refused.
async fn with_slow_retry<F, Fut>(what: &str, check: F) -> bool
where
    F: Fn(Duration) -> Fut,
    Fut: std::future::Future<Output = Option<bool>>,
{
    if let Some(ok) = check(TOOL_TIMEOUT).await {
        return ok;
    }
    eprintln!("ckanban-rs: {what}: lsof or ps took over {}s; checking once more", TOOL_TIMEOUT.as_secs());
    check(SLOW_TOOL_TIMEOUT).await.unwrap_or_else(|| {
        eprintln!("ckanban-rs: {what}: lsof or ps took over {}s again; refused", SLOW_TOOL_TIMEOUT.as_secs());
        false
    })
}

/// `fromUserBrowser`: whether every process on the caller's end of `peer_port` is a browser this server didn't start
/// and no program drives.
pub async fn from_user_browser(peer_port: u16, own_pid: u32) -> bool {
    if peer_port == 0 {
        return false;
    }
    with_slow_retry("user-only check", |limit| user_browser_check(peer_port, own_pid, limit)).await
}

/// One try of `from_user_browser`; None when a tool was too slow.
async fn user_browser_check(peer_port: u16, own_pid: u32, limit: Duration) -> Option<bool> {
    let pids: Vec<u32> = caller_pids(peer_port, limit).await?.into_iter().filter(|p| *p != own_pid).collect();
    if pids.is_empty() {
        return Some(false);
    }
    let (parents, commands, args) = process_maps(limit).await?;
    Some(pids.iter().all(|p| {
        !descends_from(*p, own_pid, &parents) && is_browser(commands.get(p).map_or("", String::as_str)) && !driven_browser(*p, &parents, &args)
    }))
}

/// `outsideBoard`: whether every process on the caller's end of `peer_port` is a program this server didn't start (the
/// user's own Claude or terminal, a browser): not a board run, its shell, a job's command or the satellite. Nothing
/// found counts as the board's. Like `from_user_browser` it can't see a process a run detached from the server.
pub async fn outside_board(peer_port: u16, own_pid: u32) -> bool {
    if peer_port == 0 {
        return false;
    }
    with_slow_retry("outside-board check", |limit| outside_board_check(peer_port, own_pid, limit)).await
}

/// One try of `outside_board`; None when a tool was too slow. A ps that doesn't answer refuses: with no process tree
/// every caller would look like it came from outside.
async fn outside_board_check(peer_port: u16, own_pid: u32, limit: Duration) -> Option<bool> {
    let pids: Vec<u32> = caller_pids(peer_port, limit).await?.into_iter().filter(|p| *p != own_pid).collect();
    if pids.is_empty() {
        return Some(false);
    }
    let parents = parents(limit).await?;
    Some(pids.iter().all(|p| !descends_from(*p, own_pid, &parents)))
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

/// pid -> parent pid and pid -> process group for every process (Linux: parents only).
async fn parents_and_groups(limit: Duration) -> Option<(HashMap<u32, u32>, HashMap<u32, u32>)> {
    if cfg!(target_os = "linux") {
        return Some((parents(limit).await?, HashMap::new()));
    }
    let ps = run_tool(&[PS, "-A", "-o", "pid=,ppid=,pgid="], limit).await?;
    let groups = ps.lines().filter_map(|l| {
        let mut w = l.split_whitespace();
        Some((w.next()?.parse().ok()?, w.nth(1)?.parse().ok()?))
    });
    Some((parent_map(&ps), groups.collect()))
}

/// The pids on the caller's end of 127.0.0.1:<peer_port>: lsof on a Mac, /proc on Linux (crate::procs). None when
/// the look took longer than `limit`.
async fn caller_pids(peer_port: u16, limit: Duration) -> Option<Vec<u32>> {
    if cfg!(target_os = "linux") {
        return blocking(limit, move || ckanban_core::procs::caller_pids(peer_port)).await;
    }
    let lsof = run_tool(&[LSOF, "-nP", &caller_lsof_addr(peer_port), "-sTCP:ESTABLISHED", "-Fp"], limit).await?;
    Some(lsof_pids(&lsof))
}

/// pid -> parent pid for every process: ps on a Mac, /proc on Linux.
async fn parents(limit: Duration) -> Option<HashMap<u32, u32>> {
    if cfg!(target_os = "linux") {
        return blocking(limit, ckanban_core::procs::parent_map).await;
    }
    Some(parent_map(&run_tool(&[PS, "-A", "-o", "pid=,ppid="], limit).await?))
}

/// Parents, programs (their full path) and arguments of every process: ps on a Mac, /proc on Linux.
async fn process_maps(limit: Duration) -> Option<(HashMap<u32, u32>, HashMap<u32, String>, HashMap<u32, String>)> {
    if cfg!(target_os = "linux") {
        return blocking(limit, || (ckanban_core::procs::parent_map(), ckanban_core::procs::command_map(), ckanban_core::procs::args_map())).await;
    }
    let (parents, commands, args) =
        tokio::join!(run_tool(&[PS, "-A", "-o", "pid=,ppid="], limit), run_tool(&[PS, "-A", "-o", "pid=,comm="], limit), run_tool(&[PS, "-A", "-o", "pid=,args="], limit));
    Some((parent_map(&parents?), command_map(&commands?), command_map(&args?)))
}

/// A look through /proc on the blocking pool, given up (None) past `limit`.
async fn blocking<T: Send + 'static>(limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::time::timeout(limit, tokio::task::spawn_blocking(f)).await.ok()?.ok()
}

/// `callerLsofArgs` in guard.ts: lsof's `-i` for the caller (it matches 127.0.0.1 on one end and the port on either
/// end, not one exact connection; an extra pid can only refuse). This server listens on
/// 127.0.0.1 only, so the caller's end is 127.0.0.1:<peer_port>. A bare `-iTCP:<port>` also matched any other socket on
/// the Mac with that port number (another address, or as its remote port), such as a desktop app's connection to the
/// internet: that pid isn't a browser, so the user's own browser was refused.
pub fn caller_lsof_addr(peer_port: u16) -> String {
    format!("-iTCP@127.0.0.1:{peer_port}")
}

/// Pids in `lsof -F` output (lines `p<pid>`).
pub fn lsof_pids(text: &str) -> Vec<u32> {
    text.lines().filter_map(|l| l.strip_prefix('p')).filter_map(|n| n.parse::<u32>().ok()).filter(|n| *n > 0).collect()
}

/// pid -> parent pid, from `ps -A -o pid=,ppid=`.
pub fn parent_map(ps: &str) -> HashMap<u32, u32> {
    let mut m = HashMap::new();
    for line in ps.lines() {
        let mut it = line.split_whitespace();
        if let (Some(Ok(pid)), Some(Ok(ppid))) = (it.next().map(str::parse::<u32>), it.next().map(str::parse::<u32>))
            && pid > 0
        {
            m.insert(pid, ppid);
        }
    }
    m
}

/// pid -> the rest of the line, from `ps -A -o pid=,comm=` (macOS prints the full path) or `pid=,args=`.
pub fn command_map(ps: &str) -> HashMap<u32, String> {
    let mut m = HashMap::new();
    for line in ps.lines() {
        let t = line.trim_start();
        let digits = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
        if digits == 0 {
            continue;
        }
        let rest = &t[digits..];
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        let cmd = rest.trim();
        if let (Ok(pid), false) = (t[..digits].parse::<u32>(), cmd.is_empty()) {
            m.insert(pid, cmd.to_string());
        }
    }
    m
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
        let pids = netstat_caller_pids(&out(&[NETSTAT, "-anv", "-p", "tcp"]).await, peer.port(), port);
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
    fn parses_ps_and_lsof_like_guard_ts() {
        assert_eq!(lsof_pids("p123\nf7\np456\nx\np0\n"), vec![123, 456]);
        // Only the caller's end on 127.0.0.1 (guard.test.ts checks lsof skips the same port number elsewhere).
        assert_eq!(caller_lsof_addr(51234), "-iTCP@127.0.0.1:51234");
        let parents = parent_map("  1 0\n 50 1\n 60 50\n 70 60\nbad line\n");
        assert_eq!(parents.get(&70), Some(&60));
        assert!(descends_from(70, 50, &parents));
        assert!(!descends_from(70, 99, &parents));
        assert!(!descends_from(1, 1, &parents));
        let cmds = command_map("  70 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n 71 /bin/zsh\n");
        assert!(is_browser(&cmds[&70]));
        assert!(!is_browser(&cmds[&71]));
        assert!(is_browser("/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking"));
        assert!(!is_browser("/usr/local/bin/curl"));
        let args = command_map(" 60 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new\n 70 helper --type=renderer\n");
        assert!(driven_browser(70, &parents, &args));
        let calm = command_map(" 60 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --no-first-run\n");
        assert!(!driven_browser(70, &parents, &calm));
    }

    #[tokio::test]
    async fn this_test_process_is_not_the_users_browser() {
        // Port 1 has no established connection: nothing found, so not the user.
        assert!(!from_user_browser(1, std::process::id()).await);
        assert!(!from_user_browser(0, std::process::id()).await);
    }
}

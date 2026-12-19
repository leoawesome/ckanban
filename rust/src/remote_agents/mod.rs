//! Remote agents: AI agents elsewhere (first Grok, through xAI's remote MCP tool) that use the board's tools through
//! `https://<Cloudflare address>/mcp` with a key of their own (`endpoint.rs`), and the user's routes that make, list and
//! revoke those keys (`api.rs`).
//!
//! The keys are profile-wide (one daemon, one address): `<data>/remote-agents.json` (0600) holds each agent's id, name,
//! the SHA-256 of its key (never the key), when it was added and last used, and how many tool calls it made. Each
//! agent's tool calls are appended to `<data>/remote-agents/<id>.jsonl`, one line per call; past `LOG_MAX_BYTES` the
//! file moves to `<id>.1.jsonl` (the one before is dropped), so a log is read from its end in bounded time.
//!
//! Revoking a key keeps the agent's entry (marked `revokedAt`, its key never works again) and its log, so the user can
//! still see what a revoked key did. At most `MAX_REVOKED` revoked agents are kept; past that the oldest revoked one
//! goes, with its log.
//!
//! The tools a remote agent calls reach the board's own API from inside the daemon, with the agent's name
//! (`AGENT_HEADER`) and this daemon's own pass (`PASS_HEADER`, made at start and never written down). The board takes
//! the name only with that pass, on this Mac's port, and then only the routes the agent's tools use (`board_gate`); its
//! routes treat the agent like a board run, never like the user.
//!
//! The list is small (at most `MAX_AGENTS`) and kept in memory; every file write runs on the blocking pool, one at a
//! time, and always writes the newest state.

pub mod api;
pub mod endpoint;
pub mod stop;

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// The keys file in the data folder.
pub const FILE: &str = "remote-agents.json";
/// The folder of the agents' logs.
pub const LOG_DIR: &str = "remote-agents";
/// What every key starts with, so a person (or a secret scanner) can tell what it is.
pub const KEY_PREFIX: &str = "ckb_";
/// The most agents one board keeps (not counting revoked ones).
pub const MAX_AGENTS: usize = 50;
/// Revoked agents kept for their log; past this the oldest revoked one goes, log and all.
pub const MAX_REVOKED: usize = 50;
/// The longest agent name (characters).
pub const NAME_MAX: usize = 60;
/// A log moves aside past this size.
const LOG_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// Tickets kept per agent in `Agent::tickets` (recent history only).
pub const TICKETS_KEEP: usize = 200;
/// The tools that can start a run on the ticket they name (or make): their tickets appear in history.
pub const STARTS_RUNS: [&str; 4] = ["create_ticket", "update_ticket", "move_ticket", "chat_ticket"];
/// Log entries one page answers.
pub const LOG_PAGE: usize = 50;
/// Failed key attempts one client address may make in `FAIL_WINDOW` before it gets 429.
pub const FAIL_LIMIT: usize = 10;
pub const FAIL_WINDOW: Duration = Duration::from_secs(10 * 60);
/// Client addresses whose failures are remembered (the oldest is forgotten past this).
const FAIL_ADDRESSES: usize = 4096;
/// Open MCP sessions kept (the least recently used goes past this), and how long an idle one lives.
const MAX_SESSIONS: usize = 1000;
const SESSION_IDLE: Duration = Duration::from_secs(24 * 3600);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    /// SHA-256 of the key, lowercase hex.
    pub key_hash: String,
    pub added_at: String,
    #[serde(default)]
    pub last_used_at: Option<String>,
    #[serde(default)]
    pub actions: u64,
    /// When the key was revoked: it never works again; the entry stays for its log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
    /// Freeze pre-ID history on upgrade. Later touches cannot claim or evict these name-only starts.
    #[serde(default)]
    legacy_tickets: Option<Vec<Touched>>,
    /// Recent history, newest last (at most `TICKETS_KEEP`). Never shown by the API.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tickets: Vec<Touched>,
}

/// A ticket an agent's call could have started a run on. `profile`: its board (None when unknown, as for a call cut
/// off by the revoke: then every board is looked at).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Touched {
    pub ticket: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

impl Agent {
    /// The agent as the API shows it: never the key's hash. `revokedAt` only on a revoked one.
    pub fn view(&self) -> Value {
        let mut v = json!({ "id": self.id, "name": self.name, "addedAt": self.added_at, "lastUsedAt": self.last_used_at, "actions": self.actions });
        if let Some(at) = &self.revoked_at {
            v["revokedAt"] = json!(at);
        }
        v
    }

    pub fn active(&self) -> bool {
        self.revoked_at.is_none()
    }
}

/// Internal headers paired with the remote name on board calls.
pub const ID_HEADER: &str = "x-ckanban-agent-id";
pub const PASS_HEADER: &str = "x-ckanban-agent-pass";

/// This daemon's pass for its remote agents' board calls: random, made once per start, kept only in memory.
pub fn pass() -> &'static str {
    static P: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| random(32).iter().map(|x| format!("{x:02x}")).collect());
    &P
}

/// Whether a board request may carry a remote agent's name, and whether the route is one its tools use. Called for
/// every request that has `AGENT_HEADER` or `PASS_HEADER`; Err is the 403's reason.
/// - Only on this Mac's port (`local`), with exactly one name and this daemon's pass, and none of the board's own
///   caller headers (a run, a huddle helper, a quick chat, an ask_ticket answer).
/// - Only the routes of `crate::mcp::REMOTE_ALLOWED`'s tools.
pub fn board_gate(local: bool, method: &str, path: &str, h: &hyper::HeaderMap) -> Result<(), &'static str> {
    const NOT_OURS: &str = "x-ckanban-agent is set only by the board's own /mcp endpoint";
    let one = |n: &str| h.get_all(n).iter().count() == 1;
    if !local || !one(ckanban_board::tickets::routes::AGENT_HEADER) || !one(PASS_HEADER) {
        return Err(NOT_OURS);
    }
    let given = h.get(PASS_HEADER).map(|v| v.as_bytes()).unwrap_or_default();
    if !same(given, pass().as_bytes()) {
        return Err(NOT_OURS);
    }
    let board = ["x-ckanban-run", "x-ckanban-huddle-agent", "x-ckanban-quick-chat", "x-ckanban-ask"];
    if board.iter().any(|n| h.contains_key(*n)) || h.contains_key(hyper::header::UPGRADE) {
        return Err(NOT_OURS);
    }
    if agent_route(method, path) { Ok(()) } else { Err("remote agents can't use this part of the board") }
}

/// The board routes `crate::mcp::REMOTE_ALLOWED`'s tools call.
pub fn agent_route(method: &str, path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/") else { return false };
    let p: Vec<&str> = rest.split('/').collect();
    if p.iter().any(|x| x.is_empty()) {
        return false;
    }
    match (method, p.as_slice()) {
        ("POST", ["profiles", _, "teammates", "create" | "manage"]) => true,
        ("GET", ["profiles"]) => true,
        ("GET", ["profiles", _, "tickets"]) | ("GET", ["profiles", _, "tickets", _]) => true,
        ("GET", ["profiles", _, "tickets", _, "family" | "comments"]) => true,
        ("GET", ["profiles", _, "chat", "search" | "read"]) => true,
        ("GET", ["profiles", _, "schedules"]) | ("GET", ["profiles", _, "schedules", _, "history"]) | ("GET", ["profiles", _, "jobs"]) => true,
        ("POST", ["profiles", _, "tickets"]) | ("PATCH", ["profiles", _, "tickets", _]) => true,
        ("POST", ["profiles", _, "tickets", _, "stop" | "comments" | "chat"]) => true,
        _ => false,
    }
}

/// `Store::any_active` from `remote-agents.json`, for a program without the daemon's list (the CLI's Cloudflare
/// setup). A small file (at most `MAX_AGENTS` active entries); missing or broken is none.
pub fn any_active_on_disk(root: &Path) -> bool {
    std::fs::read_to_string(root.join(FILE)).ok().and_then(|t| serde_json::from_str::<FileShape>(&t).ok()).is_some_and(|f| f.agents.iter().any(Agent::active))
}

#[derive(Default, Serialize, Deserialize)]
struct FileShape {
    #[serde(default)]
    agents: Vec<Agent>,
}

/// Who a valid key belongs to, for one request.
#[derive(Clone, Debug, PartialEq)]
pub struct Caller {
    pub id: String,
    pub name: String,
}

struct Session {
    agent: String,
    seen: Instant,
}

/// Lives through the actual blocking board write, even if the HTTP caller disconnects.
pub struct Admission<'a>(&'a Store, String);

impl Drop for Admission<'_> {
    fn drop(&mut self) {
        let mut pending = self.0.pending.lock();
        let count = pending.get_mut(&self.1).unwrap();
        *count -= 1;
        if *count == 0 {
            pending.remove(&self.1);
            self.0.drained.notify_all();
        }
    }
}

pub struct Store {
    pending: Mutex<HashMap<String, usize>>,
    drained: parking_lot::Condvar,
    root: PathBuf,
    agents: Mutex<Vec<Agent>>,
    /// One file write at a time (each writes the newest list).
    writing: Arc<Mutex<()>>,
    /// Bumped on every revoke: requests in progress look whether their agent is still there.
    revoked: tokio::sync::watch::Sender<u64>,
    sessions: Mutex<HashMap<String, Session>>,
    fails: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
}

/// Lowercase hex of SHA-256.
fn sha_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

/// Equal without an early exit, so the time taken doesn't tell how much of a hash matched.
fn same(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    getrandom::fill(&mut b).expect("random bytes");
    b
}

/// A new key: the prefix and 32 random bytes, base64url without padding.
fn new_key() -> String {
    format!("{KEY_PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random(32)))
}

fn new_id() -> String {
    format!("ra_{}", random(6).iter().map(|x| format!("{x:02x}")).collect::<String>())
}

/// A name as saved: trimmed, at most `NAME_MAX` characters, no control characters.
pub fn clean_name(raw: &str) -> Result<String, &'static str> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("name is required");
    }
    if name.chars().count() > NAME_MAX {
        return Err("name is too long (60 characters at most)");
    }
    if name.chars().any(char::is_control) {
        return Err("name can't hold line breaks or control characters");
    }
    Ok(name.to_string())
}

/// An agent id as made by `new_id` (also keeps a path built from it inside the log folder).
pub fn valid_id(id: &str) -> bool {
    id.len() == 15 && id.starts_with("ra_") && id[3..].bytes().all(|b| b.is_ascii_hexdigit())
}

impl Store {
    /// Reads `remote-agents.json` (a small file: at most `MAX_AGENTS` entries). A missing or broken file is no agents.
    pub fn load(root: &Path) -> Arc<Store> {
        let agents = std::fs::read_to_string(root.join(FILE)).ok().and_then(|t| serde_json::from_str::<FileShape>(&t).ok()).map(|f| f.agents).unwrap_or_default();
        let agents = agents.into_iter().filter(|a| valid_id(&a.id) && a.key_hash.len() == 64).map(|mut a| {
            a.legacy_tickets.get_or_insert_with(|| a.tickets.clone());
            a
        }).collect();
        Arc::new(Store {
            pending: Mutex::default(),
            drained: parking_lot::Condvar::new(),
            root: root.to_path_buf(),
            agents: Mutex::new(agents),
            writing: Arc::new(Mutex::new(())),
            revoked: tokio::sync::watch::Sender::new(0),
            sessions: Mutex::new(HashMap::new()),
            fails: Mutex::new(HashMap::new()),
        })
    }

    pub fn list(&self) -> Vec<Agent> {
        self.agents.lock().clone()
    }

    /// Whether any agent is active (not revoked): Cloudflare's `/mcp` rule exists only then.
    pub fn any_active(&self) -> bool {
        self.agents.lock().iter().any(Agent::active)
    }

    /// Makes an agent; the key is returned this once and never kept. Blocking (writes the file).
    pub fn create(&self, raw_name: &str) -> Result<(Agent, String), (u16, String)> {
        let name = clean_name(raw_name).map_err(|e| (400, e.to_string()))?;
        let key = new_key();
        let agent = Agent { id: new_id(), name: name.clone(), key_hash: sha_hex(key.as_bytes()), added_at: ckanban_core::time::iso(ckanban_core::time::now_ms()), last_used_at: None, actions: 0, revoked_at: None, legacy_tickets: Some(vec![]), tickets: vec![] };
        {
            let mut list = self.agents.lock();
            if list.iter().filter(|a| a.active()).count() >= MAX_AGENTS {
                return Err((409, format!("at most {MAX_AGENTS} remote agents; revoke one first")));
            }
            if list.iter().any(|a| a.active() && a.name.to_lowercase() == name.to_lowercase()) {
                return Err((409, format!("a remote agent named \"{name}\" already exists")));
            }
            list.push(agent.clone());
        }
        if let Err(e) = self.save_now() {
            self.agents.lock().retain(|a| a.id != agent.id);
            return Err((500, format!("can't save the remote agents: {e}")));
        }
        Ok((agent, key))
    }

    /// Register under the same lock that disables the key. No lock spans the write.
    pub fn admit(&self, id: &str, name: &str) -> Option<Admission<'_>> {
        let agents = self.agents.lock();
        agents.iter().find(|a| a.id == id && a.name == name && a.active())?;
        *self.pending.lock().entry(id.to_owned()).or_default() += 1;
        Some(Admission(self, id.to_owned()))
    }

    /// Revokes an agent: its key stops working at once (requests in progress end, its sessions close); its entry and
    /// log stay, marked revoked. Past `MAX_REVOKED` revoked agents the oldest revoked one goes, with its log. Blocking
    /// (writes the file). False when there was no such agent, or it was already revoked.
    pub fn revoke(&self, id: &str) -> Result<bool, String> {
        let dropped: Vec<String> = {
            let mut list = self.agents.lock();
            let Some(a) = list.iter_mut().find(|a| a.id == id && a.active()) else { return Ok(false) };
            a.revoked_at = Some(ckanban_core::time::iso(ckanban_core::time::now_ms()));
            let mut revoked: Vec<(String, String)> = list.iter().filter_map(|a| a.revoked_at.clone().map(|at| (at, a.id.clone()))).collect();
            revoked.sort();
            let extra = revoked.len().saturating_sub(MAX_REVOKED);
            let dropped: Vec<String> = revoked.into_iter().take(extra).map(|(_, id)| id).collect();
            list.retain(|a| !dropped.contains(&a.id));
            dropped
        };
        self.sessions.lock().retain(|_, s| s.agent != id);
        self.revoked.send_modify(|n| *n += 1);
        {
            let mut pending = self.pending.lock();
            while pending.contains_key(id) {
                self.drained.wait(&mut pending);
            }
        }
        let _g = self.writing.lock();
        let dir = self.root.join(LOG_DIR);
        for old in dropped.iter().filter(|x| valid_id(x)) {
            let _ = std::fs::remove_file(dir.join(format!("{old}.jsonl")));
            let _ = std::fs::remove_file(dir.join(format!("{old}.1.jsonl")));
        }
        self.save_locked().map(|()| true).map_err(|e| e.to_string())
    }

    /// Only old starts without a stable ID need a list of candidates.
    pub fn started(&self, id: &str) -> Option<(String, Vec<Touched>)> {
        self.agents.lock().iter().find(|a| a.id == id).map(|a| (a.name.clone(), a.legacy_tickets.clone().unwrap_or_default()))
    }

    /// Whether this agent is kept (active or revoked): its log can be read.
    pub fn known(&self, id: &str) -> bool {
        self.agents.lock().iter().any(|a| a.id == id)
    }

    /// The agent a key belongs to. Every stored hash is compared in full, whatever matched.
    pub fn check(&self, key: &str) -> Option<Caller> {
        if !key.starts_with(KEY_PREFIX) || key.len() > 200 {
            return None;
        }
        let hash = sha_hex(key.as_bytes());
        let mut hit = None;
        for a in self.agents.lock().iter() {
            if same(a.key_hash.as_bytes(), hash.as_bytes()) && a.active() {
                hit = Some(Caller { id: a.id.clone(), name: a.name.clone() });
            }
        }
        hit
    }

    /// Whether this agent's key still works (not revoked).
    pub fn alive(&self, id: &str) -> bool {
        self.agents.lock().iter().any(|a| a.id == id && a.active())
    }

    /// Ends when `id` is revoked (or right away when it already is).
    pub async fn revoked(&self, id: &str) {
        let mut rx = self.revoked.subscribe();
        loop {
            if !self.alive(id) {
                return;
            }
            if rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    // ---- Failed attempts ----

    /// Too many failed key attempts from this address lately. Asked only after a key failed: a valid key is never
    /// refused for its address.
    pub fn blocked(&self, ip: IpAddr) -> bool {
        let mut fails = self.fails.lock();
        let Some(q) = fails.get_mut(&ip) else { return false };
        while q.front().is_some_and(|t| t.elapsed() >= FAIL_WINDOW) {
            q.pop_front();
        }
        if q.is_empty() {
            fails.remove(&ip);
            return false;
        }
        q.len() >= FAIL_LIMIT
    }

    pub fn failed(&self, ip: IpAddr) {
        let mut fails = self.fails.lock();
        if !fails.contains_key(&ip) && fails.len() >= FAIL_ADDRESSES {
            fails.retain(|_, q| q.back().is_some_and(|t| t.elapsed() < FAIL_WINDOW));
            if fails.len() >= FAIL_ADDRESSES {
                let oldest = fails.iter().min_by_key(|(_, q)| q.back().copied()).map(|(k, _)| *k);
                if let Some(k) = oldest {
                    fails.remove(&k);
                }
            }
        }
        let q = fails.entry(ip).or_default();
        q.push_back(Instant::now());
        while q.len() > FAIL_LIMIT {
            q.pop_front();
        }
    }

    // ---- MCP sessions ----

    pub fn open_session(&self, agent: &str) -> String {
        let id: String = random(16).iter().map(|x| format!("{x:02x}")).collect();
        let mut s = self.sessions.lock();
        s.retain(|_, v| v.seen.elapsed() < SESSION_IDLE);
        if s.len() >= MAX_SESSIONS {
            let oldest = s.iter().min_by_key(|(_, v)| v.seen).map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                s.remove(&k);
            }
        }
        s.insert(id.clone(), Session { agent: agent.to_string(), seen: Instant::now() });
        id
    }

    /// A session of this agent that is still open (and now seen again).
    pub fn session_ok(&self, id: &str, agent: &str) -> bool {
        let mut s = self.sessions.lock();
        match s.get_mut(id) {
            Some(v) if v.agent == agent && v.seen.elapsed() < SESSION_IDLE => {
                v.seen = Instant::now();
                true
            }
            _ => false,
        }
    }

    pub fn close_session(&self, id: &str, agent: &str) -> bool {
        let mut s = self.sessions.lock();
        if s.get(id).is_some_and(|v| v.agent == agent) {
            s.remove(id);
            return true;
        }
        false
    }

    // ---- Use and the log ----

    /// One tool call by an agent: its log line, `lastUsedAt` and `actions`. Written on the blocking pool. `cut_off`: the
    /// key was revoked while the call ran (the board may already have acted on it).
    pub fn record(self: &Arc<Self>, agent: &str, tool: &str, ticket: Option<String>, profile: Option<String>, cut_off: bool) {
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        {
            let mut list = self.agents.lock();
            let Some(a) = list.iter_mut().find(|a| a.id == agent) else { return };
            a.last_used_at = Some(at.clone());
            a.actions += 1;
            if let Some(t) = ticket.as_ref().filter(|_| STARTS_RUNS.contains(&tool)) {
                let touched = Touched { ticket: t.clone(), profile: profile.clone() };
                a.tickets.retain(|x| *x != touched);
                a.tickets.push(touched);
                let extra = a.tickets.len().saturating_sub(TICKETS_KEEP);
                a.tickets.drain(..extra);
            }
        }
        let me = self.clone();
        let mut line = json!({ "at": at, "tool": tool, "ticket": ticket, "profile": profile });
        if cut_off {
            line["cutOff"] = json!(true);
        }
        let line = line.to_string();
        let agent = agent.to_string();
        tokio::task::spawn_blocking(move || {
            if let Err(e) = me.append_log(&agent, &line) {
                eprintln!("ckanban-rs: can't write a remote agent's log: {e}");
            }
            if let Err(e) = me.save_now() {
                eprintln!("ckanban-rs: can't save the remote agents: {e}");
            }
        });
    }

    fn append_log(&self, agent: &str, line: &str) -> std::io::Result<()> {
        if !valid_id(agent) {
            return Ok(());
        }
        let _g = self.writing.lock();
        // Dropped meanwhile (too many revoked agents): no log comes back.
        if !self.known(agent) {
            return Ok(());
        }
        let dir = self.root.join(LOG_DIR);
        std::fs::create_dir_all(&dir)?;
        let file = dir.join(format!("{agent}.jsonl"));
        if std::fs::metadata(&file).is_ok_and(|m| m.len() > LOG_MAX_BYTES) {
            std::fs::rename(&file, dir.join(format!("{agent}.1.jsonl")))?;
        }
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&file)?;
        f.write_all(format!("{line}\n").as_bytes())
    }

    /// Writes the newest list (0600). Blocking; one write at a time.
    fn save_now(&self) -> std::io::Result<()> {
        let _g = self.writing.lock();
        self.save_locked()
    }

    /// `save_now` with the write lock already held.
    fn save_locked(&self) -> std::io::Result<()> {
        let agents = self.agents.lock().clone();
        let text = serde_json::to_string_pretty(&FileShape { agents }).map_err(std::io::Error::other)? + "\n";
        std::fs::create_dir_all(&self.root)?;
        crate::outside::cloudflare::settings::write_private(&self.root.join(FILE), text.as_bytes())
    }

    /// A page of an agent's log, newest first: entries older than `before` (an `at`), and the `at` to ask for the next
    /// page (null at the end). Read from the end of the files. Blocking.
    pub fn log_page(&self, agent: &str, before: Option<&str>) -> (Vec<Value>, Option<String>) {
        if !valid_id(agent) {
            return (vec![], None);
        }
        let dir = self.root.join(LOG_DIR);
        let mut out: Vec<Value> = vec![];
        for name in [format!("{agent}.jsonl"), format!("{agent}.1.jsonl")] {
            let done = read_back(&dir.join(name), &mut |line| {
                let Ok(v) = serde_json::from_str::<Value>(line) else { return false };
                let at = v.get("at").and_then(Value::as_str).unwrap_or("");
                if before.is_some_and(|b| at >= b) {
                    return false;
                }
                out.push(v);
                out.len() > LOG_PAGE
            });
            if done {
                break;
            }
        }
        let more = out.len() > LOG_PAGE;
        out.truncate(LOG_PAGE);
        let next = if more { out.last().and_then(|v| v.get("at")).and_then(Value::as_str).map(str::to_string) } else { None };
        (out, next)
    }
}

/// Calls `each` with the file's lines from the last to the first, reading 64 KB at a time from the end, until it
/// returns true (then true). A missing file has no lines.
fn read_back(file: &Path, each: &mut dyn FnMut(&str) -> bool) -> bool {
    let Ok(mut f) = std::fs::File::open(file) else { return false };
    let Ok(mut pos) = f.seek(SeekFrom::End(0)) else { return false };
    let mut tail: Vec<u8> = vec![];
    const CHUNK: u64 = 64 * 1024;
    while pos > 0 {
        let n = CHUNK.min(pos);
        pos -= n;
        let mut buf = vec![0u8; n as usize];
        if f.seek(SeekFrom::Start(pos)).is_err() || f.read_exact(&mut buf).is_err() {
            return false;
        }
        buf.extend_from_slice(&tail);
        tail = buf;
        // Every line after the first newline is whole; the part before it may continue in the chunk before.
        while let Some(nl) = tail.iter().rposition(|&b| b == b'\n') {
            let line = tail.split_off(nl + 1);
            tail.pop();
            let text = String::from_utf8_lossy(&line);
            if !text.trim().is_empty() && each(text.trim()) {
                return true;
            }
        }
    }
    let text = String::from_utf8_lossy(&tail);
    !text.trim().is_empty() && each(text.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_hashed_checked_and_revoked() {
        let dir = tempfile_dir();
        let s = Store::load(&dir);
        let (a, key) = s.create("  Grok Bot ").unwrap();
        assert_eq!(a.name, "Grok Bot");
        assert!(key.starts_with(KEY_PREFIX) && key.len() == 4 + 43);
        let text = std::fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(!text.contains(&key) && text.contains(&sha_hex(key.as_bytes())));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.join(FILE)).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(s.check(&key), Some(Caller { id: a.id.clone(), name: "Grok Bot".into() }));
        assert_eq!(s.check(&format!("{key}x")), None);
        assert_eq!(s.check("nope"), None);
        assert_eq!(s.create("grok bot").unwrap_err().0, 409);
        assert_eq!(s.create(" ").unwrap_err().0, 400);
        // Saved and read back.
        assert_eq!(Store::load(&dir).check(&key).map(|c| c.id), Some(a.id.clone()));
        // Revoked: the key never works again, but the entry and its log stay.
        std::fs::create_dir_all(dir.join(LOG_DIR)).unwrap();
        std::fs::write(dir.join(LOG_DIR).join(format!("{}.jsonl", a.id)), "{\"at\":\"2026-12-11T00:00:00.000Z\",\"tool\":\"get_ticket\"}\n").unwrap();
        assert!(s.revoke(&a.id).unwrap());
        assert_eq!(s.check(&key), None);
        assert!(!s.alive(&a.id) && s.known(&a.id));
        assert!(!s.revoke(&a.id).unwrap());
        assert_eq!(Store::load(&dir).check(&key), None);
        let kept = Store::load(&dir).list().into_iter().find(|x| x.id == a.id).unwrap();
        assert!(kept.view()["revokedAt"].is_string());
        assert_eq!(s.log_page(&a.id, None).0.len(), 1);
        // Its name is free again for a new key.
        assert!(s.create("Grok Bot").is_ok());
    }

    #[tokio::test]
    async fn recent_history_is_bounded_and_private() {
        let dir = tempfile_dir();
        let s = Store::load(&dir);
        let a = s.create("Grok").unwrap().0;
        let p = || Some("kanban".to_string());
        s.record(&a.id, "get_ticket", Some("t_20261211_aaa".into()), p(), false);
        s.record(&a.id, "create_ticket", Some("t_20261211_bbb".into()), p(), false);
        s.record(&a.id, "move_ticket", Some("t_20261211_ccc".into()), None, true);
        s.record(&a.id, "chat_ticket", Some("t_20261211_bbb".into()), p(), false);
        let Agent { name, tickets, .. } = s.list().remove(0);
        assert_eq!(name, "Grok");
        let ids: Vec<&str> = tickets.iter().map(|t| t.ticket.as_str()).collect();
        assert_eq!(ids, ["t_20261211_ccc", "t_20261211_bbb"]);
        assert_eq!(tickets[0].profile, None);
        for i in 0..TICKETS_KEEP + 5 {
            s.record(&a.id, "update_ticket", Some(format!("t_20261211_{i:03}")), p(), false);
        }
        assert_eq!(s.list()[0].tickets.len(), TICKETS_KEEP);
        // Never shown by the API.
        assert!(s.list()[0].view().get("tickets").is_none());
    }

    #[test]
    fn only_so_many_revoked_agents_are_kept() {
        let dir = tempfile_dir();
        let s = Store::load(&dir);
        let first = s.create("A0").unwrap().0;
        assert!(s.revoke(&first.id).unwrap());
        std::fs::create_dir_all(dir.join(LOG_DIR)).unwrap();
        std::fs::write(dir.join(LOG_DIR).join(format!("{}.jsonl", first.id)), "{}\n").unwrap();
        for i in 1..=MAX_REVOKED {
            let a = s.create(&format!("A{i}")).unwrap().0;
            std::thread::sleep(Duration::from_millis(2));
            assert!(s.revoke(&a.id).unwrap());
        }
        assert_eq!(s.list().len(), MAX_REVOKED);
        assert!(!s.known(&first.id));
        assert!(!dir.join(LOG_DIR).join(format!("{}.jsonl", first.id)).exists());
    }

    #[test]
    fn the_board_takes_an_agent_name_only_with_the_pass_and_on_its_routes() {
        let h = |pairs: &[(&str, &str)]| {
            let mut m = hyper::HeaderMap::new();
            for (k, v) in pairs {
                m.append(hyper::header::HeaderName::from_bytes(k.as_bytes()).unwrap(), hyper::header::HeaderValue::from_str(v).unwrap());
            }
            m
        };
        let ok = h(&[("x-ckanban-agent", "Grok"), (PASS_HEADER, pass())]);
        assert!(board_gate(true, "POST", "/api/profiles/b/tickets", &ok).is_ok());
        assert!(board_gate(true, "GET", "/api/profiles/b/tickets/t_1/comments", &ok).is_ok());
        // Not on the phone or Cloudflare ports, not without the pass or with a wrong one, not with a run's header.
        assert!(board_gate(false, "POST", "/api/profiles/b/tickets", &ok).is_err());
        assert!(board_gate(true, "POST", "/api/profiles/b/tickets", &h(&[("x-ckanban-agent", "Grok")])).is_err());
        assert!(board_gate(true, "POST", "/api/profiles/b/tickets", &h(&[("x-ckanban-agent", "Grok"), (PASS_HEADER, "nope")])).is_err());
        assert!(board_gate(true, "POST", "/api/profiles/b/tickets", &h(&[("x-ckanban-agent", "Grok"), (PASS_HEADER, pass()), ("x-ckanban-run", "b/t")])).is_err());
        // Only the routes its tools use.
        for (m, p) in [
            ("DELETE", "/api/profiles/b/tickets/t_1"),
            ("POST", "/api/profiles/b/huddles/h_1/messages"),
            ("POST", "/api/profiles/b/jobs"),
            ("POST", "/api/profiles/b/jobs/j_1/run"),
            ("PATCH", "/api/profiles/b/jobs/j_1"),
            ("POST", "/api/profiles/b/tickets/t_1/follow-up"),
            ("GET", "/api/remote-agents"),
            ("POST", "/api/profiles/b/tickets/t_1/move"),
            ("POST", "/api/profiles/b/tickets/t_1/status"),
            ("POST", "/api/profiles/b/tickets/t_1/status/notes"),
            ("POST", "/api/profiles/b/tickets/t_1/note"),
            ("GET", "/api/profiles//tickets"),
        ] {
            assert!(board_gate(true, m, p, &ok).is_err(), "{m} {p}");
        }
    }

    #[tokio::test]
    async fn a_wait_on_revoke_ends_when_the_key_is_revoked() {
        let s = Store::load(&tempfile_dir());
        let (a, _) = s.create("Waiter").unwrap();
        let (b, _) = s.create("Other").unwrap();
        let s2 = s.clone();
        let id = a.id.clone();
        let wait = tokio::spawn(async move { s2.revoked(&id).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Another agent's revoke doesn't end it.
        assert!(s.revoke(&b.id).unwrap());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!wait.is_finished());
        assert!(s.revoke(&a.id).unwrap());
        tokio::time::timeout(Duration::from_secs(2), wait).await.unwrap().unwrap();
    }

    #[test]
    fn failures_block_an_address_after_the_limit() {
        let s = Store::load(&tempfile_dir());
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        assert!(!s.blocked(ip));
        for _ in 0..FAIL_LIMIT - 1 {
            s.failed(ip);
        }
        assert!(!s.blocked(ip));
        s.failed(ip);
        assert!(s.blocked(ip));
        assert!(!s.blocked("203.0.113.10".parse().unwrap()));
    }

    #[test]
    fn sessions_belong_to_their_agent() {
        let s = Store::load(&tempfile_dir());
        let id = s.open_session("ra_000000000001");
        assert!(s.session_ok(&id, "ra_000000000001"));
        assert!(!s.session_ok(&id, "ra_000000000002"));
        assert!(!s.close_session(&id, "ra_000000000002"));
        assert!(s.close_session(&id, "ra_000000000001"));
        assert!(!s.session_ok(&id, "ra_000000000001"));
    }

    #[test]
    fn the_log_pages_from_the_end() {
        let dir = tempfile_dir();
        let s = Store::load(&dir);
        let (a, _) = s.create("Grok").unwrap();
        // Older entries in the moved-aside file, newer in the current one; long lines cross the 64 KB chunks.
        let pad = "x".repeat(3000);
        let line = |i: usize| json!({ "at": format!("2026-12-11T00:00:{:02}.{:03}Z", i / 1000, i % 1000), "tool": "get_ticket", "ticket": pad, "profile": "p" }).to_string();
        let logs = dir.join(LOG_DIR);
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join(format!("{}.1.jsonl", a.id)), (0..40).map(|i| line(i) + "\n").collect::<String>()).unwrap();
        std::fs::write(logs.join(format!("{}.jsonl", a.id)), (40..120).map(|i| line(i) + "\n").collect::<String>()).unwrap();
        let (p1, n1) = s.log_page(&a.id, None);
        assert_eq!(p1.len(), LOG_PAGE);
        assert_eq!(p1[0]["at"], json!("2026-12-11T00:00:00.119Z"));
        let n1 = n1.unwrap();
        assert_eq!(n1, "2026-12-11T00:00:00.070Z");
        let (p2, n2) = s.log_page(&a.id, Some(&n1));
        assert_eq!(p2[0]["at"], json!("2026-12-11T00:00:00.069Z"));
        assert_eq!(p2.len(), LOG_PAGE);
        let (p3, n3) = s.log_page(&a.id, n2.as_deref());
        assert_eq!(p3.len(), 20);
        assert_eq!(p3.last().unwrap()["at"], json!("2026-12-11T00:00:00.000Z"));
        assert_eq!(n3, None);
        assert_eq!(s.log_page("../x", None).0.len(), 0);
    }

    pub(super) fn tempfile_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ck-remote-agents-{}", sha_hex(&random(8))));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}

//! `QuickChats` (`src/chat/quickchat.ts`): conversations with Claude in a board's folder that aren't tickets (the
//! phone's Ask tab, the computer's Claude panel). Each is a headless `claude -p` session, resumed for every message like
//! a ticket's chat, kept in `profiles/<slug>/chats/<id>.json` in Bun's exact format. Their runs don't take ticket run
//! slots; a restart waits for them like other runs.
//!
//! Locks: `runs` (who replies now) and each run's state are held only for a few field changes; `writes` is held across
//! one chat file's read and write (a few KB), so two changes of one chat never lose one, as in Bun's single thread.
//! File work runs on blocking threads; a run's callbacks only queue events and append one log line.
//!
//! Not here yet, each marked `STAND-IN` below: board browsers for the runs (R9: none), the Telegram front desk's
//! hooks (R13/P1: a front desk chat refuses to run, as Bun does when the front desk isn't plugged in).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use ckanban_core::DataDir;
use ckanban_core::atomic::{atomic_write, new_id};
use ckanban_core::time::{iso, now_ms};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tokio::sync::watch;

use super::ai::{self, ChatAi};
use super::index::{CHAT_PAGE, Chat, ChatIndex};
use ckanban_core::claude_accounts::{self as claude_accounts, Accounts};
use super::text::{self, CONTINUE_TEXT, Draft, DraftTracker, MESSAGE_MAX, TITLE_MAX};
use crate::bus::Bus;
use crate::runs::activity::summarize_event;
use crate::provider::{BoardTools, Conversation, Features, Identity, Narrow, OnEvent, Provider, RunHandle, RunSetup, RunWatch};
use crate::runs::js as rjs;
use crate::sessions::js;

const DRAFT_THROTTLE_MS: u64 = 120;
const ACTIVITY_THROTTLE_MS: f64 = 1000.0;
/// `QUICK_CHAT_ENV` (`src/core/env.ts`): the ckanban tools know they run in a quick chat.
pub const QUICK_CHAT_ENV: &str = "CKANBAN_QUICK_CHAT";
/// `BOARD_TOOLS_FILE`: the board's own MCP servers.
const BOARD_TOOLS_FILE: &str = "board-tools.json";
/// `SERVER_NAME` in `src/integrations/agents.ts`.
const SERVER_NAME: &str = "ckanban";
/// How long Delete and a shutdown wait for a stopped reply.
const STOP_WAIT: Duration = Duration::from_secs(6);

/// `QuickChatError`: an answer's status and message.
#[derive(Debug, Clone, PartialEq)]
pub struct ChatError {
    pub status: u16,
    pub message: String,
}

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, ChatError> {
    Err(ChatError { status, message: message.into() })
}

pub type McpConfig = Arc<dyn Fn(&str) -> BoardTools + Send + Sync>;
pub type SessionExists = Arc<dyn Fn(&str) -> bool + Send + Sync>;
pub type Flag = Arc<dyn Fn() -> bool + Send + Sync>;

/// `QuickChatOptions`.
#[derive(Clone)]
pub struct QuickChatOptions {
    /// `CKANBAN_CLAUDE_BIN`, else `claude`.
    pub claude_bin: String,
    /// More environment for every run (tests: the fake Claude's settings).
    pub env: BTreeMap<String, String>,
    /// Tool servers for the runs (default: this program's `mcp` with the board's own tools).
    pub mcp: Option<McpConfig>,
    /// Whether the provider has a transcript for a conversation (default: it says so).
    pub session_exists: Option<SessionExists>,
}

impl QuickChatOptions {
    pub fn from_env() -> Self {
        QuickChatOptions {
            claude_bin: std::env::var("CKANBAN_CLAUDE_BIN").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "claude".into()),
            env: BTreeMap::new(),
            mcp: None,
            session_exists: None,
        }
    }
}

/// The restart gate as quick chats see it (board mode sets it from the run loop, R7a); the default: never pending.
#[derive(Clone)]
pub struct RestartGate {
    /// `board.isRestartPending()`: messages that come as a run ends are held for after the restart.
    pub pending: Flag,
    /// `board.restartWorkChanged()`: a quick chat run ended (the gate may restart now).
    pub work_changed: Arc<dyn Fn() + Send + Sync>,
}

impl Default for RestartGate {
    fn default() -> Self {
        RestartGate { pending: Arc::new(|| false), work_changed: Arc::new(|| {}) }
    }
}

struct RunState {
    handle: Option<RunHandle>,
    started: bool,
    /// Sent after the run stopped taking input: the next run starts with them.
    later: Vec<String>,
    activity: Option<String>,
    stop_requested: bool,
    draft: DraftTracker,
    /// Bumped to cancel a throttled draft event.
    draft_gen: u64,
    draft_timer: bool,
    last_activity: f64,
    unbilled: Unbilled,
}

struct ActiveChat {
    slug: String,
    id: String,
    /// The message this run started with, until Claude has it (a restart before then sends it again).
    prompt: String,
    state: Mutex<RunState>,
    done: watch::Sender<bool>,
}

/// Called after each run of a chat ends, with the board and the chat id.
pub type RunEnded = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// What a hook narrows for one chat's run (`RunLimits`).
#[derive(Clone, Debug, Default)]
pub struct RunLimits {
    /// More tools the run can't use.
    pub disallowed: Vec<String>,
    /// More --settings (permission deny rules).
    pub settings: Option<Map<String, Value>>,
    /// The only built-in tools the run gets (--tools).
    pub tools: Option<Vec<String>>,
    /// Only the board's MCP servers (--strict-mcp-config).
    pub strict_mcp: bool,
    /// --max-budget-usd for the run.
    pub max_budget_usd: Option<f64>,
}

/// The Telegram front desk's hooks (`QuickChatHooks`, P1c): env, note and narrower rights for a chat's run, every
/// result line, and what a run that ended without one cost.
pub trait ChatHooks: Send + Sync {
    fn env(&self, slug: &str, c: &Map<String, Value>) -> Option<BTreeMap<String, String>>;
    fn note(&self, slug: &str, c: &Map<String, Value>) -> Option<String>;
    /// Narrower rights, or None for a normal chat; Err: no run starts (the front desk's cap is spent).
    fn limits(&self, slug: &str, c: &Map<String, Value>) -> Result<Option<RunLimits>, String>;
    fn on_result(&self, slug: &str, c: &Map<String, Value>, ev: &Value);
    fn on_unbilled(&self, slug: &str, c: &Map<String, Value>, cost_usd: f64, started: bool);
}

/// `UnbilledUsage`: what the model calls since the last result line cost, from their usage records.
#[derive(Default)]
struct Unbilled {
    calls: Vec<(String, f64)>,
    began: bool,
}

impl Unbilled {
    fn feed(&mut self, ev: &Value) {
        let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
        if ty == "result" {
            self.calls.clear();
            self.began = false;
            return;
        }
        if ty == "system" && ev.get("subtype").and_then(Value::as_str) == Some("init") {
            self.began = true;
        }
        let m = if ty == "assistant" {
            ev.get("message")
        } else if ty == "stream_event" && ev.get("event").and_then(|e| e.get("type")).and_then(Value::as_str) == Some("message_start") {
            ev.get("event").and_then(|e| e.get("message"))
        } else {
            None
        };
        let Some(m) = m else { return };
        let Some(usage) = m.get("usage").filter(|u| js::truthy(Some(*u))) else { return };
        self.began = true;
        let id = m.get("id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("#{}", self.calls.len()));
        let model = m.get("model").map(rjs::to_string).unwrap_or_default();
        let cost = crate::provider::claude::prices::message_cost(&model, usage);
        match self.calls.iter_mut().find(|(k, _)| *k == id) {
            Some((_, c)) => *c = c.max(cost),
            None => self.calls.push((id, cost)),
        }
    }

    fn open(&self) -> (f64, bool) {
        (self.calls.iter().map(|(_, c)| c).sum(), self.began || !self.calls.is_empty())
    }
}

pub struct QuickChats {
    dir: DataDir,
    bus: Arc<Bus>,
    /// The AI its chats run on (Claude Code as `opts.claude_bin`).
    provider: Arc<dyn Provider>,
    /// Every AI, for a front desk chat on the AI its board picks (`frontDeskProvider`).
    providers: crate::provider::Providers,
    opts: QuickChatOptions,
    rt: tokio::runtime::Handle,
    runs: Mutex<HashMap<String, Arc<ActiveChat>>>,
    /// Chats Make ticket is turning into tickets right now.
    pub(crate) making: Mutex<HashSet<String>>,
    /// Chats with a rewind, undo or fork under way (R7b).
    pub(crate) rewinding: Mutex<HashSet<String>>,
    shutting_down: AtomicBool,
    index: ChatIndex,
    pub(crate) writes: Mutex<()>,
    /// Make ticket: makes the ticket for a chat on the board (R7b; set by board mode).
    pub(crate) make_ticket: Mutex<Option<crate::chat::quick::MakeTicket>>,
    gate: Mutex<RestartGate>,
    me: Weak<QuickChats>,
    draft_seq: AtomicU64,
    /// Called after each run of a chat ends (R7b: the Context panel refreshes then).
    run_ended: Mutex<Vec<RunEnded>>,
    /// Say it simpler and the Context panel (R7b), for the routes.
    pub extras: std::sync::OnceLock<Weak<crate::chat::extras::ChatExtras>>,
    /// The Telegram front desk's hooks (P1c).
    hooks: Mutex<Option<Arc<dyn ChatHooks>>>,
    /// The board's saved keys as a run's environment (board mode sets it; none by default).
    key_env: std::sync::OnceLock<crate::runloop::board::KeyEnv>,
    /// The ckanban connection list for runs (board mode sets it): a normal chat's run gets the connections on for its
    /// AI and board, never the front desk.
    connections: std::sync::OnceLock<Arc<crate::runs::connections::Connections>>,
    /// Whether a board's list has one of the user's own Chromes (board mode sets it): Claude in Chrome only then.
    chrome_on: std::sync::OnceLock<Arc<dyn Fn(&str) -> bool + Send + Sync>>,
    /// Saves a key box's keys for a board (board mode sets it; the same store as a ticket's key box).
    pub(crate) save_keys: std::sync::OnceLock<crate::tickets::routes::SaveKeys>,
    /// Hides saved keys in a run log line (board mode sets it; the ticket run log's `mask_json`).
    mask_json: std::sync::OnceLock<crate::tickets::writer::TextMask>,
    /// Key and Connect boxes being answered right now (`slug/id/box`).
    pub(crate) answering: Mutex<HashSet<String>>,
    /// Whether a Claude account is signed in, as the board's background check last saw it (board mode sets it;
    /// None from it, or without it: asked now with `claude_accounts::signed_in`).
    account_signed_in: std::sync::OnceLock<Arc<dyn Fn(&str) -> Option<bool> + Send + Sync>>,
}

/// The AI a chat's runs use and, for Claude, the account: a front desk chat's board pick (`frontDeskProvider`, on the
/// account new runs use), else the chat's own `ai` (none: Claude A; an account no longer on the list: Claude on the
/// account new runs use, though the routes refuse to start that reply).
fn chat_ai(profile: &Map<String, Value>, c: &Map<String, Value>, list: &Accounts) -> (&'static str, Option<String>) {
    if js::truthy(c.get("frontDesk")) {
        return (crate::provider::board_pick(Some(profile), crate::provider::FRONT_DESK_AI), None);
    }
    match ai::parse(&ai::chat_ai_id(c), list) {
        Some(ChatAi::Claude(a)) => (crate::provider::CLAUDE, Some(a)),
        Some(ChatAi::Other(k)) => (k, None),
        None => (crate::provider::CLAUDE, None),
    }
}

/// What a chat's run on AI `ai` (and Claude `account`) changes in its setup. Another AI can't take the front desk's
/// narrow tool list and deny rules (Claude's own settings): a front desk chat on it runs read only (no file changes, no
/// commands) with only the board's tools. A normal chat on it gets the same access a Claude chat has. Both on the
/// board's model for that AI. A normal Claude chat runs on its own account, not the one new runs use (Claude in Chrome
/// then only on Chrome's account); the front desk keeps the account new runs use.
fn fit_to_ai(setup: &mut RunSetup, profile: &Map<String, Value>, ai: &str, account: Option<String>, desk: bool) {
    if ai != crate::provider::CLAUDE {
        if desk {
            setup.no_edit = true;
            setup.no_commands = true;
        }
        (setup.model, setup.effort) = crate::provider::board_model(Some(profile), ai);
    } else if !desk {
        setup.account = account;
    }
}

fn key(slug: &str, id: &str) -> String {
    format!("{slug}/{id}")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn s<'a>(c: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    c.get(k).and_then(Value::as_str)
}

fn now() -> String {
    iso(now_ms())
}

/// Reads one chat file (`get`): None when missing, unreadable, not an object or not this id.
fn read_chat(file: &Path, id: &str) -> Option<Chat> {
    let t = std::fs::read_to_string(file).ok()?;
    let v = rjs::parse(&t)?;
    let m = match v {
        Value::Object(m) => m,
        _ => return None,
    };
    (s(&m, "id") == Some(id)).then(|| Arc::new(ckanban_core::jsnum::normalize_map(m)))
}

impl QuickChats {
    /// Must be called on a tokio runtime (runs start on it).
    pub fn new(root: &Path, bus: Arc<Bus>, opts: QuickChatOptions) -> Arc<Self> {
        let dir = DataDir::new(root);
        Arc::new_cyclic(|me: &Weak<QuickChats>| {
            let d1 = dir.clone();
            let d2 = dir.clone();
            QuickChats {
                index: ChatIndex::new(move |slug| d1.chats_dir(slug), Box::new(move |slug, id| read_chat(&d2.chats_dir(slug).join(format!("{id}.json")), id))),
                dir,
                bus,
                provider: crate::provider::for_bin(opts.claude_bin.clone()),
                providers: crate::provider::Providers::new(opts.claude_bin.clone()),
                opts,
                rt: tokio::runtime::Handle::current(),
                runs: Mutex::new(HashMap::new()),
                making: Mutex::new(HashSet::new()),
                rewinding: Mutex::new(HashSet::new()),
                make_ticket: Mutex::new(None),
                shutting_down: AtomicBool::new(false),
                writes: Mutex::new(()),
                gate: Mutex::new(RestartGate::default()),
                me: me.clone(),
                draft_seq: AtomicU64::new(0),
                run_ended: Mutex::new(Vec::new()),
                extras: std::sync::OnceLock::new(),
                hooks: Mutex::new(None),
                key_env: std::sync::OnceLock::new(),
                connections: std::sync::OnceLock::new(),
                chrome_on: std::sync::OnceLock::new(),
                save_keys: std::sync::OnceLock::new(),
                mask_json: std::sync::OnceLock::new(),
                answering: Mutex::new(HashSet::new()),
                account_signed_in: std::sync::OnceLock::new(),
            }
        })
    }

    fn arc(&self) -> Arc<Self> {
        self.me.upgrade().expect("quick chats alive")
    }

    /// The Telegram front desk plugs in (env, prompt, rights and result hooks).
    pub fn set_hooks(&self, h: Arc<dyn ChatHooks>) {
        *self.hooks.lock() = Some(h);
    }

    /// Board mode plugs in the ckanban connection list for runs.
    pub fn set_connections(&self, c: Arc<crate::runs::connections::Connections>) {
        let _ = self.connections.set(c);
    }

    /// Board mode plugs in the board's saved keys: read for each run, saved from a quick chat's key box.
    pub fn set_keys(&self, env: crate::runloop::board::KeyEnv, save: crate::tickets::routes::SaveKeys) {
        let _ = self.key_env.set(env);
        let _ = self.save_keys.set(save);
    }

    /// Board mode plugs in the board's browser list: a chat gets Claude in Chrome only when the list has one of the
    /// user's own Chromes (or "Ask each time").
    pub fn set_chrome_allowed(&self, f: Arc<dyn Fn(&str) -> bool + Send + Sync>) {
        let _ = self.chrome_on.set(f);
    }

    /// Board mode plugs in how saved keys are hidden in the chat's run log.
    pub fn set_mask(&self, mask: crate::tickets::writer::TextMask) {
        let _ = self.mask_json.set(mask);
    }

    /// Board mode plugs in what its background check last saw of each Claude account's sign-in.
    pub fn set_account_signed_in(&self, f: Arc<dyn Fn(&str) -> Option<bool> + Send + Sync>) {
        let _ = self.account_signed_in.set(f);
    }

    /// Whether Claude account `id` is signed in: the board's last check, else asked now (a credentials file or the
    /// Keychain item's presence, a few ms). Blocking.
    fn account_is_signed_in(&self, id: &str) -> bool {
        match self.account_signed_in.get().and_then(|f| f(id)) {
            Some(yes) => yes,
            None => claude_accounts::signed_in(&self.dir.root, id),
        }
    }

    /// Why a reply of a chat on AI `ai_id` can't start now (its Claude account is out of usage, signed out or gone), as
    /// the 409 answer's body (`ai::blocked`); None when it can (and for every AI other than Claude). Blocking (the
    /// small accounts file, and the account's saved usage).
    pub fn account_block(&self, ai_id: &str) -> Option<Value> {
        let acct = ckanban_core::floating_ais::claude_account(ai_id)?;
        let list = Accounts::load(&self.dir.root);
        let now = now_ms();
        let clock = |at: f64| crate::runloop::limit::clock_time(at, now);
        ai::blocked(&list, &self.dir.root, acct, now, &|id| self.account_is_signed_in(id), &clock)
    }

    /// The account check for a message to an existing chat (`account_block`): only when no reply is under way (a
    /// message during one goes to it) and never for a front desk chat (its own rules). Blocking.
    pub fn chat_block(&self, slug: &str, c: &Map<String, Value>) -> Option<Value> {
        if js::truthy(c.get("frontDesk")) || js::truthy(c.get("ticketId")) || self.is_running(slug, s(c, "id").unwrap_or("")) {
            return None;
        }
        self.account_block(&ai::chat_ai_id(c))
    }

    /// The AI id a new chat may be made on: Err 400 for an id the board doesn't know now. Blocking (the small
    /// accounts file).
    pub fn check_ai(&self, id: &str) -> Result<(), ChatError> {
        match ai::parse(id, &Accounts::load(&self.dir.root)) {
            Some(_) => Ok(()),
            None => fail(400, format!("unknown AI: {id} (use claude:<account id> for a Claude account on this Mac, codex, gemini or grok)")),
        }
    }

    /// PATCH `{ai}`: the chat's next replies use that AI. Another Claude account carries on in the same conversation
    /// (Claude's history is shared between accounts); another kind of AI starts a fresh conversation at its next reply
    /// (`execute`). A front desk chat keeps its board's AI. Blocking.
    pub fn set_ai(&self, slug: &str, id: &str, ai_id: &str) -> Result<Value, ChatError> {
        let c = self.get_or_404(slug, id)?;
        if js::truthy(c.get("frontDesk")) {
            return fail(400, "A front desk chat uses the AI its board picks for the front desk.");
        }
        self.check_ai(ai_id)?;
        match self.patch(slug, id, obj(json!({ "ai": ai_id }))) {
            Some(c) => Ok(self.view(slug, &c)),
            None => fail(404, "chat not found"),
        }
    }

    fn hooks(&self) -> Option<Arc<dyn ChatHooks>> {
        self.hooks.lock().clone()
    }

    /// R7a plugs the restart gate in here.
    pub fn set_gate(&self, g: RestartGate) {
        *self.gate.lock() = g;
    }

    pub fn chats_dir(&self, slug: &str) -> PathBuf {
        self.dir.chats_dir(slug)
    }

    fn file(&self, slug: &str, id: &str) -> PathBuf {
        self.chats_dir(slug).join(format!("{id}.json"))
    }

    /// Result lines of the chat's runs, for today's spend (same shape as a ticket's activity log).
    /// One line of the chat's run log (`{run: 1, at, event}`), saved keys hidden.
    pub fn append_log(&self, slug: &str, id: &str, ev: &Value) {
        let line = rjs::stringify(&json!({ "run": 1, "at": now(), "event": ev }));
        let line = match self.mask_json.get() {
            Some(m) => m(&line),
            None => line,
        };
        if let Err(e) = crate::runs::run_log::append_line(&self.activity_path(slug, id), &line) {
            eprintln!("[board] run log of chat {slug}/{id}: {e}");
        }
    }

    pub fn activity_path(&self, slug: &str, id: &str) -> PathBuf {
        self.chats_dir(slug).join(format!("{id}.activity.jsonl"))
    }
    pub fn simplified_path(&self, slug: &str, id: &str) -> PathBuf {
        self.chats_dir(slug).join(format!("{id}.simplified.json"))
    }
    pub fn side_spend_path(&self, slug: &str, id: &str) -> PathBuf {
        self.chats_dir(slug).join(format!("{id}.side-spend.jsonl"))
    }
    pub fn context_path(&self, slug: &str, id: &str) -> PathBuf {
        self.chats_dir(slug).join(format!("{id}.context.json"))
    }

    fn attachments_dir(&self) -> PathBuf {
        self.dir.root.join("attachments")
    }

    /// The board's `profile.json` as JSON (`store.getProfile`).
    pub fn profile(&self, slug: &str) -> Option<Map<String, Value>> {
        self.dir.profile(slug).map(|p| p.record.0.clone())
    }

    pub(crate) fn session_exists(&self, id: &str) -> bool {
        match &self.opts.session_exists {
            Some(f) => f(id),
            None => self.provider.history().transcript(id).is_some(),
        }
    }

    /// `get`: the chat, or None.
    pub fn get(&self, slug: &str, id: &str) -> Option<Chat> {
        if !valid_id(id) {
            return None;
        }
        read_chat(&self.file(slug, id), id)
    }

    pub(crate) fn get_or_404(&self, slug: &str, id: &str) -> Result<Chat, ChatError> {
        self.get(slug, id).map_or_else(|| fail(404, "chat not found"), Ok)
    }

    /// The board's chats, latest first. Every chat: only for a page opened before the list came in pages.
    pub fn list(&self, slug: &str) -> Arc<Vec<Chat>> {
        self.index.all(slug)
    }

    /// A page of the board's chats, latest first ("Load older" asks with the last page's `next`).
    pub fn page(&self, slug: &str, limit: f64, before: Option<&str>) -> (Vec<Chat>, Option<String>) {
        self.page_on(slug, limit, before, None)
    }

    /// The board's chats on one AI (`ai`: its id; a chat without one counts as `claude:default`), latest first, from the
    /// kept index (no file read). Every chat with None.
    pub fn list_on(&self, slug: &str, ai_id: Option<&str>) -> Arc<Vec<Chat>> {
        let all = self.index.all(slug);
        match ai_id {
            None => all,
            // A pass over the chats already in memory (one string compare each): no file is read.
            Some(want) => Arc::new(all.iter().filter(|c| ai::chat_ai_id(c) == want).cloned().collect()),
        }
    }

    /// `page` of the chats on one AI (`list_on`).
    pub fn page_on(&self, slug: &str, limit: f64, before: Option<&str>, ai_id: Option<&str>) -> (Vec<Chat>, Option<String>) {
        let list = self.list_on(slug, ai_id);
        ChatIndex::page(&list, if limit.is_nan() { CHAT_PAGE } else { limit }, before)
    }

    /// `view`: the chat plus its live state.
    pub fn view(&self, slug: &str, c: &Map<String, Value>) -> Value {
        let id = s(c, "id").unwrap_or("");
        let run = self.runs.lock().get(&key(slug, id)).cloned();
        let mut out = Map::new();
        for (k, v) in c {
            if k != "pending" && k != "interrupted" && k != "title" {
                out.insert(k.clone(), v.clone());
            }
        }
        let title = c.get("title").filter(|v| !v.is_null());
        out.insert("title".into(), match title {
            Some(t) => t.clone(),
            None => Value::String(text::auto_title(s(c, "firstMessage"))),
        });
        out.insert("renamed".into(), Value::Bool(js::truthy(title)));
        out.insert("running".into(), Value::Bool(run.is_some()));
        let (activity, later) = run.as_ref().map_or((None, 0), |r| {
            let st = r.state.lock();
            (st.activity.clone(), st.later.len())
        });
        out.insert("activity".into(), activity.map_or(Value::Null, Value::String));
        let pending = c.get("pending").and_then(Value::as_array).map_or(0, Vec::len);
        out.insert("waiting".into(), json!(pending + later));
        Value::Object(out)
    }

    pub fn is_running(&self, slug: &str, id: &str) -> bool {
        self.runs.lock().contains_key(&key(slug, id))
    }

    /// Boards with a quick chat replying now: what a restart also waits for (`onRestartBusy`).
    pub fn restart_busy(&self) -> Vec<String> {
        self.runs.lock().values().map(|r| r.slug.clone()).collect()
    }

    pub(crate) fn save(&self, slug: &str, c: Map<String, Value>) -> Chat {
        let c = Arc::new(c);
        let file = self.file(slug, s(&c, "id").unwrap_or(""));
        let text = serde_json::to_string_pretty(&*c).unwrap_or_else(|_| "{}".into()) + "\n";
        let id = s(&c, "id").unwrap_or("").to_string();
        if let Err(e) = self.index.wrote(slug, &id, || atomic_write(&file, text), Some(c.clone())) {
            eprintln!("[board] quick chat {slug}/{id}: can't save: {e}");
        }
        c
    }

    /// The chat's conversation can't be resumed: the next reply starts a new one that carries the old chat as text
    /// (`carryChat`), the old conversation listed in `earlierSessions` (marked `lost`) so the chat keeps showing it
    /// from the run log. Blocking.
    pub(crate) fn continue_lost(&self, slug: &str, id: &str, c: &Chat) -> Option<Chat> {
        let mut list = c.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        if let Some(sid) = s(c, "sessionId").filter(|x| !x.is_empty()) {
            list.push(json!({ "sessionId": sid, "endedAt": now(), "lost": true }));
        }
        eprintln!("[board] quick chat {slug}/{id}: conversation {} not found, continuing in a new one with the old chat as text", s(c, "sessionId").unwrap_or(""));
        self.patch(slug, id, obj(json!({ "sessionId": text::random_uuid(), "started": false, "carryChat": true, "earlierSessions": list })))
    }

    /// The old chat of a chat continuing a lost conversation (and the ones lost before it), as text from the run log.
    /// Blocking (reads the log).
    pub(crate) fn carried_chat(&self, slug: &str, id: &str, c: &Chat) -> Option<crate::sessions::carry::Carried> {
        use crate::sessions::carry;
        let earlier: Vec<Value> = c.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let last = earlier.last().filter(|e| e.get("lost").and_then(Value::as_bool) == Some(true))?;
        let lost = last.get("sessionId").and_then(Value::as_str)?;
        let entries = carry::log_entries(&self.activity_path(slug, id), &carry::chain(&earlier, lost));
        carry::carry_text(&entries, carry::CARRY_TOKENS, None)
    }

    /// Saves a change to a chat that still exists (a run ending after Delete must not bring it back).
    pub(crate) fn patch(&self, slug: &str, id: &str, patch: Map<String, Value>) -> Option<Chat> {
        let next = {
            let _w = self.writes.lock();
            let mut c = (*self.get(slug, id)?).clone();
            for (k, v) in patch {
                c.insert(k, v);
            }
            self.save(slug, c)
        };
        self.emit(slug, &next);
        Some(next)
    }

    pub(crate) fn emit(&self, slug: &str, c: &Map<String, Value>) {
        self.bus.emit_json(json!({ "type": "chat.updated", "profile": slug, "id": s(c, "id"), "chat": self.view(slug, c) }));
    }

    fn emit_activity(&self, slug: &str, id: &str, activity: Option<&str>) {
        self.bus.emit_json(json!({ "type": "chat.activity", "profile": slug, "id": id, "activity": activity }));
    }

    fn emit_draft(&self, slug: &str, id: &str, text: &str, finished: Option<&str>) {
        let mut e = json!({ "type": "chat.draft", "profile": slug, "id": id, "text": text });
        if let Some(f) = finished.filter(|f| !f.is_empty()) {
            e["final"] = Value::String(f.to_string());
        }
        self.bus.emit_json(e);
    }

    /// `send`: a message in a new chat (id None), to a reply in progress, or as a new reply in the same conversation.
    /// Blocking (file reads and writes).
    pub fn send(&self, slug: &str, id: Option<&str>, text_in: &str) -> Result<Value, ChatError> {
        self.send_init(slug, id, text_in, None, None)
    }

    /// `send(slug, id, text, init)`: a new chat gets `init`'s title and front desk mark (the Telegram front desk).
    pub fn send_init(&self, slug: &str, id: Option<&str>, text_in: &str, init_title: Option<String>, init_desk: Option<Value>) -> Result<Value, ChatError> {
        self.send_with(slug, id, text_in, init_title, init_desk, None, false)
    }

    /// A new chat on AI `ai_id` (checked by the caller with `check_ai`), starting with its first message.
    pub fn send_new_on(&self, slug: &str, text_in: &str, ai_id: Option<String>) -> Result<Value, ChatError> {
        self.send_with(slug, None, text_in, None, None, ai_id, false)
    }

    /// `send` to an existing chat for a new run: a reply in progress doesn't read it, the run after it does (a key
    /// box's or Connect box's answer: a key saved or a tool connected now reaches only runs that start afterwards).
    pub(crate) fn send_next_run(&self, slug: &str, id: &str, text_in: &str) -> Result<Value, ChatError> {
        self.send_with(slug, Some(id), text_in, None, None, None, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn send_with(&self, slug: &str, id: Option<&str>, text_in: &str, init_title: Option<String>, init_desk: Option<Value>, init_ai: Option<String>, next_run: bool) -> Result<Value, ChatError> {
        let Some(profile) = self.profile(slug) else { return fail(404, format!("board {slug} not found")) };
        let msg = js::trim(text_in).to_string();
        if msg.is_empty() {
            return fail(400, "message is empty");
        }
        if js::len16(&msg) > MESSAGE_MAX {
            return fail(413, "message is too long");
        }
        let at = now();
        let _w = self.writes.lock();
        let mut c: Map<String, Value> = match id {
            None => {
                let v = json!({
                    "id": new_id(), "sessionId": text::random_uuid(), "title": init_title, "firstMessage": msg, "createdAt": at,
                    "updatedAt": at, "started": false, "ticketId": null, "error": null,
                });
                let mut m = v.as_object().cloned().unwrap_or_default();
                if let Some(d) = init_desk.filter(|d| js::truthy(Some(d))) {
                    m.insert("frontDesk".into(), d);
                } else if let Some(a) = init_ai {
                    m.insert("ai".into(), Value::String(a));
                }
                m
            }
            Some(id) => {
                let c = self.get_or_404(slug, id)?;
                if js::truthy(c.get("ticketId")) {
                    return fail(409, "This chat became a ticket. Continue it in the ticket's chat.");
                }
                if self.making.lock().contains(&key(slug, id)) {
                    return fail(409, "This chat is being made into a ticket. Continue it in the ticket's chat.");
                }
                if self.rewinding.lock().contains(&key(slug, id)) {
                    return fail(409, "The chat is being rewound, undone or forked right now. Try again in a moment.");
                }
                let mut c = (*c).clone();
                if c.get("firstMessage").is_none_or(Value::is_null) {
                    c.insert("firstMessage".into(), Value::String(msg.clone()));
                }
                c.insert("updatedAt".into(), Value::String(at));
                c.insert("error".into(), Value::Null);
                c.shift_remove("accountBlock");
                c
            }
        };
        let cid = s(&c, "id").unwrap_or("").to_string();
        let run = self.runs.lock().get(&key(slug, &cid)).cloned();
        let saved = if let Some(run) = run {
            // Claude is replying: it reads the message at its next step. Once its input has closed, the next run takes it.
            let local = text::localize_attachments(&msg, &self.attachments_dir());
            let mut st = run.state.lock();
            let sent = !next_run && !st.stop_requested && st.handle.as_ref().is_some_and(|h| h.send(&local, false));
            if !sent {
                st.later.push(msg);
            }
            drop(st);
            self.save(slug, c)
        } else if self.shutting_down.load(Ordering::SeqCst) {
            // Held until after the restart (recover sends it).
            let mut pending = c.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
            pending.push(Value::String(msg));
            c.insert("pending".into(), Value::Array(pending));
            self.save(slug, c)
        } else {
            let saved = self.save(slug, c);
            self.start(slug, profile, saved.clone(), msg);
            saved
        };
        drop(_w);
        let saved = self.get(slug, &cid).unwrap_or(saved);
        self.emit(slug, &saved);
        Ok(self.view(slug, &saved))
    }

    fn start(&self, slug: &str, profile: Map<String, Value>, c: Chat, prompt: String) {
        let id = s(&c, "id").unwrap_or("").to_string();
        let (done, _) = watch::channel(false);
        let run = Arc::new(ActiveChat {
            slug: slug.to_string(),
            id: id.clone(),
            prompt,
            state: Mutex::new(RunState {
                handle: None,
                started: false,
                later: Vec::new(),
                activity: Some("Starting…".into()),
                stop_requested: false,
                draft: DraftTracker::default(),
                draft_gen: 0,
                draft_timer: false,
                last_activity: 0.0,
                unbilled: Unbilled::default(),
            }),
            done,
        });
        self.runs.lock().insert(key(slug, &id), run.clone());
        let me = self.arc();
        self.rt.spawn(async move {
            if let Err(e) = me.clone().execute(run.clone(), profile, c, false).await {
                eprintln!("[board] quick chat {}/{}: {e}", run.slug, run.id);
                let (m, r) = (me.clone(), run.clone());
                let _ = tokio::task::spawn_blocking(move || m.patch(&r.slug, &r.id, obj(json!({ "error": e })))).await;
            }
            // STAND-IN (R9): board browsers would be let go here (`boardBrowsers.release`).
            let (m, r) = (me.clone(), run.clone());
            let _ = tokio::task::spawn_blocking(move || m.finished(&r)).await;
            let _ = run.done.send(true);
        });
    }

    fn execute(self: Arc<Self>, run: Arc<ActiveChat>, profile: Map<String, Value>, c: Chat, healed: bool) -> futures_util::future::BoxFuture<'static, Result<(), String>> {
        Box::pin(async move {
            let (slug, id) = (run.slug.clone(), run.id.clone());
            // A front desk chat runs on the AI its board picks; every other chat on its own AI (`ai`, Claude A without
            // one), a Claude chat on its own account. A chat whose conversation is on another AI than that (the setting
            // or the chat's AI changed) carries on in a new conversation; a normal chat keeps the old one listed in
            // `earlierSessions`, so it still shows above a "Fresh chat from here." note.
            let root = self.dir.root.clone();
            let list = tokio::task::spawn_blocking(move || Accounts::load(&root)).await.unwrap_or_default();
            let desk_chat = js::truthy(c.get("frontDesk"));
            let (ai, account) = chat_ai(&profile, &c, &list);
            // A Claude chat's own account is out of usage, signed out or gone (a box answer's reply, a queued message, or
            // it changed after the route's check): no run starts, and never on another account. The chat keeps the
            // route's 409 words in `error` and the whole answer (and the message not sent) in `accountBlock`.
            if !desk_chat && ai == crate::provider::CLAUDE {
                let me = self.clone();
                let (sl, cid, ai_id, prompt) = (slug.clone(), id.clone(), ai::chat_ai_id(&c), run.prompt.clone());
                let blocked = tokio::task::spawn_blocking(move || {
                    let mut block = me.account_block(&ai_id)?;
                    let error = block.get("error").cloned().unwrap_or(Value::Null);
                    if let Some(b) = block.as_object_mut() {
                        b.insert("unsent".into(), Value::String(prompt));
                    }
                    me.patch(&sl, &cid, obj(json!({ "error": error, "accountBlock": block })));
                    Some(())
                })
                .await
                .ok()
                .flatten();
                if blocked.is_some() {
                    return Ok(());
                }
            }
            let mut c = c;
            if c.get("provider").and_then(Value::as_str).unwrap_or(crate::provider::CLAUDE) != ai {
                let me = self.clone();
                let (sl, cid) = (slug.clone(), id.clone());
                let mut fresh = obj(json!({ "sessionId": text::random_uuid(), "started": false, "provider": if ai == crate::provider::CLAUDE { Value::Null } else { ai.into() } }));
                if !desk_chat && js::truthy(c.get("started")) && let Some(old) = s(&c, "sessionId").filter(|x| !x.is_empty()) {
                    let mut earlier = c.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
                    earlier.push(json!({ "sessionId": old, "endedAt": now() }));
                    fresh.insert("earlierSessions".into(), Value::Array(earlier));
                    fresh.insert("carryChat".into(), Value::Null);
                }
                if let Ok(Some(next)) = tokio::task::spawn_blocking(move || me.patch(&sl, &cid, fresh)).await {
                    c = next;
                }
            }
            let provider = self.providers.get(ai).unwrap_or_else(|| self.provider.clone());
            // Claude's file for a conversation that already started is gone (Claude Code deletes old ones): carry on in a
            // new conversation that gets the old chat as text, before trying a resume that can only fail.
            if !healed && ai == crate::provider::CLAUDE && js::truthy(c.get("started")) {
                let me = self.clone();
                let (sl, cid, c0) = (slug.clone(), id.clone(), c.clone());
                let next = tokio::task::spawn_blocking(move || {
                    let sid = s(&c0, "sessionId").unwrap_or("");
                    if sid.is_empty() || me.session_exists(sid) { None } else { me.continue_lost(&sl, &cid, &c0) }
                })
                .await
                .ok()
                .flatten();
                if let Some(next) = next {
                    c = next;
                }
            }
            let sid = s(&c, "sessionId").unwrap_or("").to_string();
            let me = self.clone();
            let sid2 = sid.clone();
            let started_flag = js::truthy(c.get("started"));
            let resume = started_flag
                || tokio::task::spawn_blocking(move || if ai == crate::provider::CLAUDE { me.session_exists(&sid2) } else { crate::provider::transcript(ai, &sid2).is_some() }).await.unwrap_or(false);
            // STAND-IN (R9): the board's browsers (`board.runBrowsers`); runs get none until R9.
            {
                let st = run.state.lock();
                if st.stop_requested || self.shutting_down.load(Ordering::SeqCst) {
                    return Ok(());
                }
            }
            let mut setup = self.run_setup(&slug, &profile, &c, resume)?;
            let desk = setup.narrow.is_some() || js::truthy(c.get("frontDesk"));
            fit_to_ai(&mut setup, &profile, ai, account, desk);
            setup.cwd = PathBuf::from(profile.get("path").and_then(Value::as_str).unwrap_or("."));
            // A normal chat (never the front desk) gets the ckanban connections on for its AI and board, under a claim
            // that ends with this reply's run.
            let conn_key = format!("chat:{slug}/{id}");
            if let (false, Some(conns)) = (desk, self.connections.get().cloned()) {
                let (sl, k) = (slug.clone(), conn_key.clone());
                let got = tokio::task::spawn_blocking(move || conns.for_run(&sl, ai, &k)).await.unwrap_or_default();
                if let Some(tools) = setup.tools.as_mut() {
                    crate::runs::connections::add_servers(&mut tools.servers, &got.servers);
                }
                setup.hide_tools.extend(got.hide_tools);
            }
            // A conversation that continues a lost one: the old chat as text after the message.
            let carried = if js::truthy(c.get("carryChat")) {
                let me = self.clone();
                let (sl, cid, c0) = (slug.clone(), id.clone(), c.clone());
                tokio::task::spawn_blocking(move || me.carried_chat(&sl, &cid, &c0)).await.ok().flatten()
            } else {
                None
            };
            let did_carry = carried.is_some();
            let prompt = match carried {
                Some(t) => format!("{}\n\n{}", run.prompt, crate::prompts::chat::quick_lost_block(&t.text)),
                None => run.prompt.clone(),
            };
            setup.prompt = Some(text::localize_attachments(&prompt, &self.attachments_dir()));
            run.state.lock().unbilled = Unbilled::default();
            let me = self.clone();
            let r = run.clone();
            let (ev_provider, mut ev_session) = (provider.clone(), (ai != crate::provider::CLAUDE).then(|| sid.clone()));
            let on_event: OnEvent = Box::new(move |ev: &Value| {
                // An AI that picks its own conversation ids reports it at the start: the chat's next reply resumes it.
                if let Some(old) = ev_session.take_if(|_| ev.get("type").and_then(Value::as_str) == Some("system")) {
                    match ev_provider.conversation_id(std::slice::from_ref(ev)).filter(|id| *id != old) {
                        Some(new) => {
                            let _ = me.patch(&r.slug, &r.id, obj(json!({ "sessionId": new })));
                        }
                        None => ev_session = Some(old),
                    }
                }
                me.on_event(&r, ev)
            });
            let handle = {
                let mut st = run.state.lock();
                let h = provider.start(setup, RunWatch { on_event, on_waiting: None, stall_ms: 0, on_stall: None });
                st.handle = Some(h.clone());
                h
            };
            let out = handle.wait().await;
            if let Some(conns) = self.connections.get() {
                conns.release(&conn_key);
            }
            // Stopped, crashed or cut off before its result line: what it spent is still spent (the front desk's cap).
            let (cost, began) = run.state.lock().unbilled.open();
            if began && let Some(h) = self.hooks() {
                let cur = self.get(&slug, &id).map(|x| (*x).clone()).unwrap_or_else(|| (*c).clone());
                h.on_unbilled(&slug, &cur, cost, began);
            }
            let draft = {
                let mut st = run.state.lock();
                st.draft_gen += 1;
                st.draft_timer = false;
                std::mem::take(&mut st.draft.text)
            };
            if !draft.is_empty() {
                self.emit_draft(&slug, &id, "", Some(&draft));
            }
            if self.shutting_down.load(Ordering::SeqCst) {
                return Ok(());
            }
            let me = self.clone();
            let (run2, out2, handle2, c2, pv) = (run.clone(), out.clone(), handle.clone(), c.clone(), provider.clone());
            let next = tokio::task::spawn_blocking(move || {
                let started = resume || run2.state.lock().started || me.session_exists(&sid);
                let mut patch = obj(json!({ "started": started, "updatedAt": now() }));
                if started && js::truthy(c2.get("carryChat")) {
                    patch.insert("carryChat".into(), Value::Null);
                    // The divider after the lost conversation says its messages were sent as text.
                    if did_carry
                        && let Some(list) = me.get(&run2.slug, &run2.id).and_then(|c| crate::sessions::carry::mark_carried(c.get("earlierSessions")))
                    {
                        patch.insert("earlierSessions".into(), list);
                    }
                }
                if out2.code != 0 && !handle2.stopped() {
                    let result = out2.events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result"));
                    let from_result = result.and_then(|r| r.get("result")).and_then(Value::as_str).map(|t| js::trim(t).to_string()).unwrap_or_default();
                    let stderr = js::trim(&out2.stderr).to_string();
                    let error = if !stderr.is_empty() {
                        stderr
                    } else if !from_result.is_empty() {
                        from_result
                    } else {
                        format!("claude exited with code {}", out2.code)
                    };
                    // The AI lost the conversation (its file is gone, or it stopped before saving it): carry on in a
                    // new one that gets the old chat as text.
                    if !healed && (text::session_missing(&error, &out2.events) || pv.conversation_missing(&error, &out2.events)) {
                        let cur = me.get(&run2.slug, &run2.id).unwrap_or_else(|| c2.clone());
                        let fresh = me.continue_lost(&run2.slug, &run2.id, &cur);
                        if let Some(f) = fresh {
                            run2.state.lock().started = false;
                            return Some(f);
                        }
                    }
                    patch.insert("error".into(), Value::String(text::error_line(&error)));
                }
                let _ = c2;
                me.patch(&run2.slug, &run2.id, patch);
                None
            })
            .await
            .unwrap_or(None);
            if let Some(fresh) = next {
                return self.execute(run, profile, fresh, true).await;
            }
            Ok(())
        })
    }

    /// One event of a chat's run: drafts, the run log, the activity line. Runs on the run's task: no waiting.
    fn on_event(&self, run: &Arc<ActiveChat>, ev: &Value) {
        let (slug, id) = (&run.slug, &run.id);
        let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
        let mut st = run.state.lock();
        st.unbilled.feed(ev);
        match st.draft.feed(ev) {
            Draft::Cleared => {
                st.draft_gen += 1;
                st.draft_timer = false;
                let finished = st.draft.finished.clone();
                drop(st);
                self.emit_draft(slug, id, "", Some(&finished));
                st = run.state.lock();
            }
            Draft::Changed if !st.draft_timer => {
                st.draft_timer = true;
                let at_gen = st.draft_gen;
                let (me, r) = (self.arc(), run.clone());
                self.draft_seq.fetch_add(1, Ordering::Relaxed);
                self.rt.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(DRAFT_THROTTLE_MS)).await;
                    let text = {
                        let mut st = r.state.lock();
                        if st.draft_gen != at_gen || !st.draft_timer {
                            return;
                        }
                        st.draft_timer = false;
                        st.draft.text.clone()
                    };
                    me.emit_draft(&r.slug, &r.id, &text, None);
                });
            }
            _ => {}
        }
        if ty == "stream_event" {
            return;
        }
        if (ty == "system" && ev.get("subtype").and_then(Value::as_str) == Some("init")) || ty == "assistant" {
            st.started = true;
        }
        // Every event, like a ticket's run log: result lines carry the cost today's spend adds up, the rest is the chat
        // as the board keeps it, shown when Claude's own file is gone (`sessions::log_chat`).
        self.append_log(slug, id, ev);
        if ty == "result" {
            if let Some(h) = self.hooks() {
                drop(st);
                if let Some(c) = self.get(slug, id) {
                    h.on_result(slug, &c, ev);
                }
                st = run.state.lock();
            }
        }
        if let Some(sum) = summarize_event(ev, false)
            && !st.stop_requested
        {
            st.activity = Some(sum);
        }
        let t = now_ms();
        if t - st.last_activity >= ACTIVITY_THROTTLE_MS || ty == "result" || ty == "user" {
            st.last_activity = t;
            let a = st.activity.clone();
            drop(st);
            self.emit_activity(slug, id, a.as_deref());
        }
    }

    /// The environment and flags a run of the chat gets (`runSetup`).
    /// `onRunEnd`: called after each run of a chat ends (the Context panel refreshes then).
    pub fn on_run_end(&self, f: RunEnded) {
        self.run_ended.lock().push(f);
    }

    /// `contextSpec` (the Context panel): the chat's run flags and environment, or None without a saved session;
    /// Err when the chat can't run (a front desk chat without the front desk). Blocking.
    pub fn context_spec(&self, slug: &str, id: &str) -> Result<Option<crate::chat::context::ContextSpec>, String> {
        let (Some(c), Some(profile)) = (self.get(slug, id), self.profile(slug)) else { return Ok(None) };
        // Claude's own `/context` only reads a Claude conversation.
        if chat_ai(&profile, &c, &Accounts::load(&self.dir.root)).0 != crate::provider::CLAUDE {
            return Ok(None);
        }
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        if !self.session_exists(&sid) {
            return Ok(None);
        }
        let setup = self.run_setup(slug, &profile, &c, true)?;
        // Claude-only: the Context panel runs Claude's own `/context` with the chat's command line (`Capabilities::context_panel`).
        let args = crate::provider::claude::run_args(&setup);
        let mut env = crate::provider::claude::run_env(&setup);
        crate::provider::claude::runner::artifact_env(&mut env, setup.features.artifacts);
        let cwd = profile.get("path").and_then(Value::as_str).unwrap_or("").to_string();
        Ok(Some(crate::chat::context::ContextSpec { session_id: sid, cwd, args, env, reported: None }))
    }

    /// The run a message of the chat starts (`runSetup`), without its folder and message.
    fn run_setup(&self, slug: &str, profile: &Map<String, Value>, c: &Map<String, Value>, resume: bool) -> Result<RunSetup, String> {
        let hooks = self.hooks();
        let mut extra_env = hooks.as_ref().and_then(|h| h.env(slug, c)).unwrap_or_default();
        let extra_note = hooks.as_ref().and_then(|h| h.note(slug, c)).filter(|n| !n.is_empty());
        let limits = match &hooks {
            Some(h) => h.limits(slug, c)?,
            None => None,
        };
        // A front desk chat never runs with a normal chat's rights (shell, file edits), even without the front desk.
        if js::truthy(c.get("frontDesk")) && limits.is_none() {
            return Err("The Telegram front desk isn't set up on this board right now, so nothing was run.".into());
        }
        // A normal chat gets the board's saved keys first (read for each run, so a key saved meanwhile reaches the next
        // reply); the board's own variables and the chat's fixed ones win. The Telegram front desk gets none.
        let desk = limits.is_some() || js::truthy(c.get("frontDesk"));
        let mut env = match (desk, self.key_env.get()) {
            (false, Some(f)) => f(slug),
            _ => BTreeMap::new(),
        };
        let key_names: Option<Vec<String>> = (!desk).then(|| env.keys().cloned().collect());
        env.extend(self.opts.env.clone());
        let frontdesk = extra_env.remove("CKANBAN_FRONTDESK");
        env.extend(extra_env);
        let tools = match &self.opts.mcp {
            Some(f) => f(slug),
            None => self.tool_set(slug),
        };
        let effort = match profile.get("effort").and_then(Value::as_str) {
            Some("ultracode") => Some("xhigh".to_string()),
            Some(e) if !e.is_empty() => Some(e.to_string()),
            _ => None,
        };
        let mut note = text::quick_chat_note(profile.get("name").unwrap_or(&Value::Null), slug, profile.get("path").unwrap_or(&Value::Null));
        if let Some(names) = &key_names {
            note = format!("{note} {}", text::quick_chat_keys_note(names));
        }
        let sid = s(c, "sessionId").unwrap_or("").to_string();
        Ok(RunSetup {
            conversation: Some(if resume { Conversation::Resume(sid) } else { Conversation::New(sid) }),
            instructions: Some(match extra_note {
                Some(n) => format!("{note}\n\n{n}"),
                None => note,
            }),
            model: profile.get("model").and_then(Value::as_str).map(str::to_string),
            effort,
            tools: Some(tools),
            narrow: limits.as_ref().map(|l| Narrow { tools: l.tools.clone(), denied: l.disallowed.clone(), only_board_tools: l.strict_mcp, settings: l.settings.clone() }),
            identity: Identity { frontdesk, quick_chat: Some(format!("{slug}/{}", s(c, "id").unwrap_or(""))), ..Default::default() },
            env,
            board: profile.clone(),
            // The Telegram front desk (limits) runs narrowed to its own tools: no artifact tools there.
            features: Features { chrome: self.chrome_on.get().is_none_or(|f| f(slug)), artifacts: limits.is_none() && crate::provider::artifacts_on(Some(profile)), ultracode: false },
            cap_usd: limits.as_ref().and_then(|l| l.max_budget_usd),
            ..Default::default()
        })
    }

    /// `mcpConfig(helperArgv + "mcp", board tools)`: the board's own servers, then this program's `mcp`.
    fn tool_set(&self, slug: &str) -> BoardTools {
        let mut servers = Map::new();
        let file = self.dir.profile_dir(slug).join(BOARD_TOOLS_FILE);
        if let Some(Value::Object(m)) = std::fs::read_to_string(file).ok().and_then(|t| rjs::parse(&t)).and_then(|v| v.get("mcpServers").cloned()) {
            for (k, v) in m {
                if v.is_object() && k != SERVER_NAME {
                    servers.insert(k, v);
                }
            }
        }
        // STAND-IN (R9): board browsers' MCP servers (`browserServers`).
        let exe = std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "ckanban".into());
        BoardTools { servers, ckanban: vec![exe, "mcp".into()] }
    }

    /// A run ended: messages that came meanwhile get their own reply, then the chat goes out again. Blocking.
    fn finished(&self, run: &Arc<ActiveChat>) {
        let k = key(&run.slug, &run.id);
        {
            let mut runs = self.runs.lock();
            if !runs.get(&k).is_some_and(|r| Arc::ptr_eq(r, run)) {
                return;
            }
            runs.remove(&k);
        }
        let gate = self.gate.lock().clone();
        (gate.work_changed)();
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let hooks: Vec<_> = self.run_ended.lock().clone();
        for f in hooks {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&run.slug, &run.id)));
        }
        let Some(c) = self.get(&run.slug, &run.id) else { return };
        let (later, stopped) = {
            let st = run.state.lock();
            (st.later.clone(), st.stop_requested)
        };
        if !later.is_empty() && !stopped {
            if (gate.pending)() {
                let mut pending = c.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
                pending.extend(later.into_iter().map(Value::String));
                self.patch(&run.slug, &run.id, obj(json!({ "pending": pending })));
            } else if let Some(profile) = self.profile(&run.slug) {
                return self.start(&run.slug, profile, c, later.join("\n\n"));
            }
        }
        let c = self.get(&run.slug, &run.id).unwrap_or(c);
        self.emit(&run.slug, &c);
    }

    /// `stop`: the reply in progress stops; messages queued for it are dropped.
    pub fn stop(&self, slug: &str, id: &str) {
        let Some(run) = self.runs.lock().get(&key(slug, id)).cloned() else { return };
        let mut st = run.state.lock();
        st.stop_requested = true;
        st.later.clear();
        st.activity = Some("Stopping…".into());
        if let Some(h) = &st.handle {
            h.stop();
        }
        drop(st);
        self.emit_activity(slug, id, Some("Stopping…"));
    }

    /// `rename`. Blocking.
    pub fn rename(&self, slug: &str, id: &str, title: Option<&str>) -> Result<Value, ChatError> {
        self.get_or_404(slug, id)?;
        let t = title.map(|t| js::slice16(js::trim(&js::squash_spaces(t)), 0, Some(TITLE_MAX)).to_string()).unwrap_or_default();
        let next = self.patch(slug, id, obj(json!({ "title": if t.is_empty() { Value::Null } else { Value::String(t) } })));
        match next {
            Some(c) => Ok(self.view(slug, &c)),
            None => fail(404, "chat not found"),
        }
    }

    /// `remove`: the chat leaves the board's list (Claude Code keeps its own copy of the conversation).
    pub async fn remove(&self, slug: &str, id: &str) -> Result<(), ChatError> {
        let me = self.arc();
        let (s1, i1) = (slug.to_string(), id.to_string());
        tokio::task::spawn_blocking(move || me.get_or_404(&s1, &i1).map(|_| ())).await.unwrap_or_else(|_| fail(500, "chat lookup failed"))?;
        let run = self.runs.lock().get(&key(slug, id)).cloned();
        if let Some(run) = run {
            self.stop(slug, id);
            let mut rx = run.done.subscribe();
            let _ = tokio::time::timeout(STOP_WAIT, rx.wait_for(|d| *d)).await;
        }
        let me = self.arc();
        let (s1, i1) = (slug.to_string(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            let _w = me.writes.lock();
            let file = me.file(&s1, &i1);
            me.index.wrote(&s1, &i1, || std::fs::remove_file(&file), None).ok();
            for f in [me.activity_path(&s1, &i1), me.simplified_path(&s1, &i1), me.side_spend_path(&s1, &i1), me.context_path(&s1, &i1)] {
                let _ = std::fs::remove_file(f);
            }
        })
        .await;
        self.bus.emit_json(json!({ "type": "chat.updated", "profile": slug, "id": id, "chat": null }));
        Ok(())
    }

    /// Board mode stopping: replies in progress are marked so `recover` continues them; every run is stopped. Blocking
    /// (one small file write per reply in progress); it doesn't wait for the runs to end.
    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let runs: Vec<Arc<ActiveChat>> = self.runs.lock().values().cloned().collect();
        for run in runs {
            // Same lock order as `send`: the chat's file first, then the run's state.
            let _w = self.writes.lock();
            let mut st = run.state.lock();
            if st.stop_requested {
                continue;
            }
            {
                if let Some(c) = self.get(&run.slug, &run.id) {
                    let mut c = (*c).clone();
                    let mut pending = c.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
                    pending.extend(st.later.iter().cloned().map(Value::String));
                    c.insert("interrupted".into(), if st.started { json!({}) } else { json!({ "prompt": run.prompt }) });
                    if !pending.is_empty() {
                        c.insert("pending".into(), Value::Array(pending));
                    }
                    self.save(&run.slug, c);
                }
            }
            st.stop_requested = true;
            if let Some(h) = &st.handle {
                h.stop();
            }
        }
    }

    /// After a restart: continue replies it cut off and send messages it held. Blocking (reads every board's chats
    /// once, a file at a time).
    pub fn recover(&self) {
        let Ok(profiles) = self.dir.list_profiles() else { return };
        for p in profiles {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            let all = self.index.all(&slug);
            for c in all.iter() {
                let interrupted = js::truthy(c.get("interrupted"));
                let pending: Vec<String> = c.get("pending").and_then(Value::as_array).map(|a| a.iter().map(rjs::to_string).collect()).unwrap_or_default();
                if !interrupted && pending.is_empty() {
                    continue;
                }
                let mut texts = Vec::new();
                if interrupted {
                    let prompt = c.get("interrupted").and_then(|i| i.get("prompt")).filter(|v| !v.is_null());
                    texts.push(prompt.map_or_else(|| CONTINUE_TEXT.to_string(), rjs::to_string));
                }
                texts.extend(pending);
                let mut next = (**c).clone();
                next.shift_remove("pending");
                next.shift_remove("interrupted");
                let next = {
                    let _w = self.writes.lock();
                    self.save(&slug, next)
                };
                if !js::truthy(next.get("ticketId")) {
                    self.start(&slug, p.record.0.clone(), next, texts.join("\n\n"));
                }
            }
        }
    }

    /// Waits until no chat is replying (tests).
    pub async fn idle(&self) {
        loop {
            let runs: Vec<Arc<ActiveChat>> = self.runs.lock().values().cloned().collect();
            if runs.is_empty() {
                return;
            }
            for r in runs {
                let mut rx = r.done.subscribe();
                let _ = rx.wait_for(|d| *d).await;
            }
        }
    }
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SLUG: &str = "kb";
    const SECRET: &str = "sk_test_VALUE_9f8e7d6c";

    /// Answers the front desk's chats like the Telegram front desk does: its own variable and narrower rights.
    struct Desk;
    impl ChatHooks for Desk {
        fn env(&self, slug: &str, c: &Map<String, Value>) -> Option<BTreeMap<String, String>> {
            js::truthy(c.get("frontDesk")).then(|| BTreeMap::from([("CKANBAN_FRONTDESK".to_string(), format!("{slug}/x/secret"))]))
        }
        fn note(&self, _: &str, _: &Map<String, Value>) -> Option<String> {
            None
        }
        fn limits(&self, _: &str, c: &Map<String, Value>) -> Result<Option<RunLimits>, String> {
            Ok(js::truthy(c.get("frontDesk")).then(RunLimits::default))
        }
        fn on_result(&self, _: &str, _: &Map<String, Value>, _: &Value) {}
        fn on_unbilled(&self, _: &str, _: &Map<String, Value>, _: f64, _: bool) {}
    }

    fn chats(dir: &Path, desk: bool) -> Arc<QuickChats> {
        let p = dir.join("profiles").join(SLUG);
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("profile.json"), json!({ "slug": SLUG, "name": "KB", "path": dir, "createdAt": "2026-12-07T00:00:00.000Z" }).to_string()).unwrap();
        let mut env = BTreeMap::new();
        // The board's own variables win over a saved key of the same name.
        env.insert("SHARED_NAME".to_string(), "board-wins".to_string());
        let opts = QuickChatOptions { claude_bin: "/nonexistent/claude".into(), env, mcp: Some(Arc::new(|_| BoardTools::default())), session_exists: Some(Arc::new(|_| true)) };
        let c = QuickChats::new(dir, Arc::new(Bus::new()), opts);
        c.set_keys(
            Arc::new(|slug: &str| {
                assert_eq!(slug, SLUG);
                BTreeMap::from([("POSTHOG_PERSONAL_API_KEY".to_string(), SECRET.to_string()), ("SHARED_NAME".to_string(), "key-loses".to_string())])
            }),
            Arc::new(|_, keys| Ok(keys.iter().map(|(n, _, _)| n.clone()).collect())),
        );
        if desk {
            c.set_hooks(Arc::new(Desk));
        }
        c
    }

    fn chat(c: &QuickChats, id: &str, desk: bool) {
        let mut m = json!({ "id": id, "sessionId": "s-1", "title": null, "firstMessage": "hi", "createdAt": "x", "updatedAt": "x", "started": true, "ticketId": null, "error": null })
            .as_object()
            .cloned()
            .unwrap();
        if desk {
            m.insert("frontDesk".into(), json!({ "chatId": 1 }));
        }
        c.save(SLUG, m);
    }

    fn note_of(args: &[String]) -> String {
        let i = args.iter().position(|a| a == "--append-system-prompt").expect("a note");
        args[i + 1].clone()
    }

    #[tokio::test]
    async fn a_normal_chat_gets_the_saved_keys_and_their_names_never_the_front_desk() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path(), true);
        chat(&c, "a1", false);
        chat(&c, "d1", true);
        let spec = c.context_spec(SLUG, "a1").unwrap().unwrap();
        assert_eq!(spec.env.get("POSTHOG_PERSONAL_API_KEY").map(String::as_str), Some(SECRET));
        assert_eq!(spec.env.get("SHARED_NAME").map(String::as_str), Some("board-wins"), "the board's variables win");
        assert_eq!(spec.env.get(QUICK_CHAT_ENV).map(String::as_str), Some("kb/a1"), "the chat's fixed variables win");
        let note = note_of(&spec.args);
        assert!(note.contains("$POSTHOG_PERSONAL_API_KEY"), "{note}");
        assert!(!note.contains(SECRET));
        assert!(note.contains("`ask_keys`") && note.contains("`ask_connection`") && note.contains("The user may not be technical"), "{note}");
        assert!(note.contains("this chat carries on by itself once it is connected"), "{note}");
        assert!(!note.contains("tool ticket"), "{note}");
        assert!(note.contains("this chat's next reply (and every later run on this board) gets it"), "{note}");
        // The front desk: no keys, no names, no box rules.
        let spec = c.context_spec(SLUG, "d1").unwrap().unwrap();
        assert!(!spec.env.contains_key("POSTHOG_PERSONAL_API_KEY"));
        assert_eq!(spec.env.get("CKANBAN_FRONTDESK").map(String::as_str), Some("kb/x/secret"));
        let note = note_of(&spec.args);
        assert!(!note.contains("POSTHOG") && !note.contains("ask_keys") && !note.contains("ask_connection"), "{note}");
    }

    #[test]
    fn front_desk_chats_stay_read_only_on_another_ai_and_normal_chats_get_full_access() {
        let profile = json!({ "geminiModel": "gemini-x", "codexModel": "gpt-y", "codexEffort": "low" }).as_object().cloned().unwrap();
        // The front desk on another AI: read only, on the board's model for it, never a pinned account.
        let mut s = RunSetup { narrow: Some(Narrow::default()), ..Default::default() };
        fit_to_ai(&mut s, &profile, crate::provider::GEMINI, None, true);
        assert!(s.no_edit && s.no_commands);
        assert_eq!(s.model.as_deref(), Some("gemini-x"));
        // The front desk on Claude: as before (its narrow rights come from its hooks), on the account new runs use.
        let mut s = RunSetup::default();
        fit_to_ai(&mut s, &profile, crate::provider::CLAUDE, Some("b".into()), true);
        assert!(!s.no_edit && !s.no_commands && s.account.is_none());
        // A normal chat on Codex: the same access a Claude chat has, on the board's Codex model.
        let mut s = RunSetup::default();
        fit_to_ai(&mut s, &profile, crate::provider::CODEX, None, false);
        assert!(!s.no_edit && !s.no_commands);
        assert_eq!((s.model.as_deref(), s.effort.as_deref()), (Some("gpt-y"), Some("low")));
        // A normal Claude chat: on its own account.
        let mut s = RunSetup::default();
        fit_to_ai(&mut s, &profile, crate::provider::CLAUDE, Some("b".into()), false);
        assert_eq!(s.account.as_deref(), Some("b"));
    }

    #[test]
    fn a_chat_runs_on_its_own_ai_and_old_chats_on_claude_a() {
        let list = Accounts::from_json(&json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }], "active": "b" }));
        let profile = json!({ "frontDeskProvider": "gemini" }).as_object().cloned().unwrap();
        let c = |v: Value| v.as_object().cloned().unwrap();
        assert_eq!(chat_ai(&profile, &c(json!({})), &list), ("claude", Some("default".into())), "an old chat: Claude A, not the account new runs use");
        assert_eq!(chat_ai(&profile, &c(json!({ "ai": "claude:b" })), &list), ("claude", Some("b".into())));
        assert_eq!(chat_ai(&profile, &c(json!({ "ai": "codex" })), &list), ("codex", None));
        assert_eq!(chat_ai(&profile, &c(json!({ "ai": "claude:gone" })), &list), ("claude", None));
        // The front desk keeps its board's pick whatever `ai` says.
        assert_eq!(chat_ai(&profile, &c(json!({ "frontDesk": { "chatId": 1 }, "ai": "codex" })), &list), ("gemini", None));
    }

    #[tokio::test]
    async fn without_saved_keys_the_note_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("profiles").join(SLUG);
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("profile.json"), json!({ "slug": SLUG, "name": "KB", "path": dir.path() }).to_string()).unwrap();
        let opts = QuickChatOptions { claude_bin: "/nonexistent".into(), env: BTreeMap::new(), mcp: Some(Arc::new(|_| BoardTools::default())), session_exists: Some(Arc::new(|_| true)) };
        let c = QuickChats::new(dir.path(), Arc::new(Bus::new()), opts);
        chat(&c, "a1", false);
        let note = note_of(&c.context_spec(SLUG, "a1").unwrap().unwrap().args);
        assert!(note.contains("No keys are saved for this board yet.") && note.contains("`ask_keys`"), "{note}");
    }

    fn entries() -> Vec<Value> {
        vec![
            json!({ "uuid": "tu_keys", "role": "assistant", "keys": { "keys": [{ "envName": "SENTRY_AUTH_TOKEN", "label": "Sentry token" }, { "envName": "OTHER_KEY", "label": "Other" }], "reason": "r", "replace": false } }),
            json!({ "uuid": "tu_connect", "role": "assistant", "connect": { "service": "claude.ai Gmail", "reason": "r" } }),
        ]
    }

    #[tokio::test]
    async fn box_answers_are_checked_saved_on_the_chat_and_resume_it() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path(), true);
        chat(&c, "a1", false);
        chat(&c, "d1", true);
        // Hold the resume message as a restart would, so no run starts in the test.
        c.shutting_down.store(true, Ordering::SeqCst);
        let e = entries();
        let keys = json!({ "keys": { "SENTRY_AUTH_TOKEN": "v-123", "NOT_ASKED": "zzz" } });
        assert_eq!(c.answer_key_box(SLUG, "d1", "tu_keys", &keys, &e).unwrap_err().status, 403, "never the front desk");
        assert_eq!(c.answer_key_box(SLUG, "nope", "tu_keys", &keys, &e).unwrap_err().status, 404);
        assert_eq!(c.answer_key_box(SLUG, "a1", "tu_none", &keys, &e).unwrap_err().status, 404);
        assert_eq!(c.answer_key_box(SLUG, "a1", "", &keys, &e).unwrap_err().status, 400);
        assert_eq!(c.answer_key_box(SLUG, "a1", "tu_keys", &json!({ "keys": { "SENTRY_AUTH_TOKEN": " " } }), &e).unwrap_err().status, 400);
        let v = c.answer_key_box(SLUG, "a1", "tu_keys", &keys, &e).unwrap();
        assert_eq!(v["keyCards"]["tu_keys"]["saved"], json!(["SENTRY_AUTH_TOKEN"]), "only the names the box asked for");
        assert!(!v.to_string().contains("v-123"));
        assert_eq!(c.answer_key_box(SLUG, "a1", "tu_keys", &keys, &e).unwrap_err().status, 409, "answered once");
        let held = c.get(SLUG, "a1").unwrap();
        let msg = held["pending"][0].as_str().unwrap();
        assert!(msg.contains("\nSaved on this Mac for this board: $SENTRY_AUTH_TOKEN (Sentry token)") && !msg.contains("v-123"), "{msg}");
        // Connect box.
        assert_eq!(c.answer_connect_box(SLUG, "a1", "tu_connect", &json!({ "state": "maybe" }), &e).unwrap_err().status, 400);
        assert_eq!(c.answer_connect_box(SLUG, "d1", "tu_connect", &json!({ "state": "connected" }), &e).unwrap_err().status, 403);
        let v = c.answer_connect_box(SLUG, "a1", "tu_connect", &json!({ "state": "skipped" }), &e).unwrap();
        assert_eq!(v["connectCards"]["tu_connect"]["state"], "skipped");
        assert_eq!(v["connectCards"]["tu_connect"]["service"], "claude.ai Gmail");
        assert_eq!(v["keyCards"]["tu_keys"]["saved"], json!(["SENTRY_AUTH_TOKEN"]), "the key box stays answered");
        assert_eq!(c.answer_connect_box(SLUG, "a1", "tu_connect", &json!({ "state": "connected" }), &e).unwrap_err().status, 409);
        let held = c.get(SLUG, "a1").unwrap();
        assert!(held["pending"][1].as_str().unwrap().contains("\nI skipped connecting Gmail."));
        // "I'll do it myself" saves nothing and still resumes.
        chat(&c, "a2", false);
        let v = c.answer_key_box(SLUG, "a2", "tu_keys", &json!({ "self": true }), &e).unwrap();
        assert_eq!(v["keyCards"]["tu_keys"]["self"], true);
        // Every resume message is the board's, hidden from the chat (and from all that counts the user's messages).
        for m in c.get(SLUG, "a1").unwrap()["pending"].as_array().unwrap().iter().chain(c.get(SLUG, "a2").unwrap()["pending"].as_array().unwrap()) {
            let m = m.as_str().unwrap();
            assert!(m.contains(r#"hidden="resume""#), "{m}");
            assert_eq!(crate::sessions::markers::user_text(&json!(m)), None, "{m}");
        }
    }

    /// A box answer's reply (or a queued message) on a chat whose Claude account is gone or out never runs on another
    /// account: no run starts, and the chat keeps the route's 409 answer.
    #[tokio::test]
    async fn a_box_answer_on_a_chat_whose_account_is_gone_or_out_starts_no_run() {
        let dir = tempfile::tempdir().unwrap();
        // Only A and C are on this Mac now; C is the account new runs use, A is out of usage.
        let now = now_ms();
        std::fs::write(
            dir.path().join(claude_accounts::FILE),
            json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "c", "name": "C" }], "active": "c", "out": { "default": now + 3_600_000.0 } }).to_string(),
        )
        .unwrap();
        let c = chats(dir.path(), false);
        c.set_account_signed_in(Arc::new(|_| Some(true)));
        let e = entries();
        for (id, ai_id, code) in [("b1", "claude:b", "account-gone"), ("a1", "claude:default", "account-out")] {
            chat(&c, id, false);
            c.patch(SLUG, id, obj(json!({ "ai": ai_id })));
            c.answer_key_box(SLUG, id, "tu_keys", &json!({ "self": true }), &e).unwrap();
            c.idle().await;
            let got = c.get(SLUG, id).unwrap();
            let block = got.get("accountBlock").unwrap_or_else(|| panic!("{id}: a run started anyway, error: {:?}", got.get("error")));
            assert_eq!(block["code"], code, "{id}");
            assert_eq!(got["error"], block["error"], "{id}");
            assert_eq!(block["ai"], ai_id);
            assert_eq!(block["offer"]["ai"], "claude:c", "{id}: Continue on C is offered, never taken");
            assert!(block["unsent"].as_str().unwrap().contains(r#"hidden="resume""#), "{id}: the message not sent");
        }
        assert_eq!(c.get(SLUG, "b1").unwrap()["error"], "Claude B isn't on this Mac anymore.");
        // The next message clears it.
        c.shutting_down.store(true, Ordering::SeqCst);
        c.send(SLUG, Some("b1"), "again").unwrap();
        let got = c.get(SLUG, "b1").unwrap();
        assert!(got.get("accountBlock").is_none() && got["error"].is_null());
    }

    #[tokio::test]
    async fn a_message_while_the_connect_box_waits_closes_it_and_a_late_answer_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path(), true);
        chat(&c, "a1", false);
        c.shutting_down.store(true, Ordering::SeqCst);
        let e = entries();
        c.carry_on_connect(SLUG, "a1", &e);
        let held = c.get(SLUG, "a1").unwrap();
        assert_eq!(held["connectCards"]["tu_connect"]["state"], "carried");
        assert!(held.get("pending").is_none(), "Claude is told nothing");
        for state in ["connected", "skipped"] {
            let err = c.answer_connect_box(SLUG, "a1", "tu_connect", &json!({ "state": state }), &e).unwrap_err();
            assert_eq!(err.status, 409);
            assert!(err.message.contains("already answered: you carried on in the chat"), "{}", err.message);
        }
        // The key box stays open after a message.
        assert!(c.answer_key_box(SLUG, "a1", "tu_keys", &json!({ "self": true }), &e).is_ok());
        // An answered box stays as it was; a box being answered is left to that answer.
        chat(&c, "a2", false);
        c.answer_connect_box(SLUG, "a2", "tu_connect", &json!({ "state": "connected" }), &e).unwrap();
        c.carry_on_connect(SLUG, "a2", &e);
        assert_eq!(c.get(SLUG, "a2").unwrap()["connectCards"]["tu_connect"]["state"], "connected");
        chat(&c, "a3", false);
        c.answering.lock().insert(format!("{SLUG}/a3/tu_connect"));
        c.carry_on_connect(SLUG, "a3", &e);
        assert!(c.get(SLUG, "a3").unwrap().get("connectCards").is_none());
    }
}

//! `QuickChats` (`src/chat/quickchat.ts`): conversations with Claude in a board's folder that aren't tickets (the
//! phone's Ask tab, the computer's Claude panel). Each is a headless `claude -p` session, resumed for every message like
//! a ticket's chat, kept in `profiles/<slug>/chats/<id>.json` in Bun's exact format. Their runs don't take ticket run
//! slots; a restart waits for them like other runs.
//!
//! Locks: `runs` (who replies now) and each run's state are held only for a few field changes; `writes` is held across
//! one chat file's read and write (a few KB), so two changes of one chat never lose one, as in Bun's single thread.
//! File work runs on blocking threads; a run's callbacks only queue events and append one log line.
//!
//! A chat an older ckanban's
//! Telegram front desk made (`frontDesk` in its file; Telegram was removed) refuses to run.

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

use super::ai::{self, Talk};
use super::index::{CHAT_PAGE, Chat, ChatIndex};
use crate::team::ai::{RunOn, run_on, saved_for};
use crate::team::who::Who;
use crate::runloop::writer::{self, By, Sent, Writer};
use super::text::{self, CONTINUE_TEXT, Draft, DraftTracker, MESSAGE_MAX, TITLE_MAX};
use crate::bus::Bus;
use crate::runs::activity::summarize_event;
use crate::provider::{BoardTools, Conversation, Features, Identity, OnEvent, Provider, RunHandle, RunSetup, RunWatch};
use crate::runs::js as rjs;
use crate::sessions::js;

mod ticket_draft;
pub mod cards;
pub mod sends;
mod title;
mod home;
pub mod fresh;
pub mod page;
pub mod routines;
pub(crate) mod side;
pub mod trip;
pub mod talk;
pub mod wake;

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
/// Why a chat an older ckanban's Telegram front desk made doesn't run (Telegram was removed).
pub const FRONT_DESK_GONE: &str = "This chat came from Telegram, which ckanban no longer has, so nothing was run. Start a new chat.";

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
    /// What the reply's AI was given and hasn't read yet, with who wrote it.
    sent: Sent,
    /// Sent after the run stopped taking input: the next run starts with them.
    later: Vec<Value>,
    activity: Option<String>,
    stop_requested: bool,
    browser_lease: Option<String>,
    draft: DraftTracker,
    /// Bumped to cancel a throttled draft event.
    draft_gen: u64,
    draft_timer: bool,
    last_activity: f64,
    /// A wake (`wake.rs`) was cut off by something that isn't its end: its news may wake again.
    wake_again: bool,
    /// A wake got to its end.
    wake_done: bool,
    /// The user stopped the talk with a teammate that the wake was reading: what else it had to answer is answered anew.
    redo: bool,
    /// The reply used a tool: what was asked may be done, whole or in part (`page::mark_acted`).
    acted: bool,
    /// A wake that the user's message or Try again ended (`yield_wake`).
    made_way: bool,
    /// The user's Stop came after that, and the wake hadn't ended: whether it means the message the wake makes way for
    /// (`page_stop`). The first press says; more of them mean the same reply.
    stop_next: Option<bool>,
    /// The `reply` of the wake that made way for this one: a Stop that names it means this reply too.
    after: Option<String>,
    /// The forms and cards the reply made so far (`cards.rs`).
    cards: Vec<Value>,
}

struct ActiveChat {
    /// The reply's own id while it runs, so Stop can say which one the user saw.
    reply: String,
    recipient: Option<(String, &'static str)>,
    /// Shutdown must not requeue a reply already published by this run.
    home_cursor: Option<u64>,
    slug: String,
    id: String,
    /// Where this reply works, settled when it starts: a new home board counts from the next one.
    at: WorksAt,
    /// The message this run started with, until Claude has it (a restart before then sends it again).
    prompt: String,
    writer: Writer,
    /// When it began (ms).
    began: f64,
    /// The board started this reply by itself on the Chat page.
    wake: Option<wake::Wake>,
    /// The token of the home chat's question this run answers, None for anything else.
    question: Option<Value>,
    state: Mutex<RunState>,
    done: watch::Sender<bool>,
}

/// The board a chat's replies work on: its folder, browser, saved keys, connections and memory.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct WorksAt {
    pub slug: String,
    /// It is the teammate's home board; else the board the chat is saved on.
    pub home: bool,
}

/// Called after each run of a chat ends, with the board and the chat id.
pub type RunEnded = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct QuickChats {
    dir: DataDir,
    bus: Arc<Bus>,
    /// The AI its chats run on (Claude Code as `opts.claude_bin`).
    provider: Arc<dyn Provider>,
    /// Every AI (a chat whose conversation is on another AI carries on in a new one on Claude).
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
    routine_context: std::sync::OnceLock<routines::Context>,
    look_rounds: std::sync::OnceLock<Arc<dyn routines::LookRounds>>,
    pub extras: std::sync::OnceLock<Weak<crate::chat::extras::ChatExtras>>,
    /// The board's saved keys as a run's environment (board mode sets it; none by default).
    pub(crate) key_env: std::sync::OnceLock<crate::runloop::board::KeyEnv>,
    /// The ckanban connection list for runs (board mode sets it): a chat's run gets the connections on for its AI and
    /// board.
    connections: std::sync::OnceLock<Arc<crate::runs::connections::Connections>>,
    team: std::sync::OnceLock<Arc<crate::team::Team>>,
    /// The Chat page's part of a home chat's reply (`page.rs`).
    pub(super) page: std::sync::OnceLock<page::PageHooks>,
    /// The line in the chat of a teammate that another one wrote to (`talk.rs`).
    pub(super) asked: std::sync::OnceLock<talk::OnAsked>,
    claude_login: std::sync::OnceLock<Arc<dyn crate::provider::catalog::ClaudeLogin>>,
    browser_runs: std::sync::OnceLock<Weak<crate::runloop::RunLoop>>,
    chrome_on: std::sync::OnceLock<Arc<dyn Fn(&str) -> bool + Send + Sync>>,
    /// Saves a key box's keys for a board (board mode sets it; the same store as a ticket's key box).
    pub(crate) save_keys: std::sync::OnceLock<crate::tickets::routes::SaveKeys>,
    /// Hide saved keys in plain title inputs and serialized log lines, respectively.
    mask_text: std::sync::OnceLock<crate::tickets::writer::TextMask>,
    mask_json: std::sync::OnceLock<crate::tickets::writer::TextMask>,
    /// Key and Connect boxes being answered right now (`slug/id/box`).
    pub(crate) answering: Mutex<HashSet<String>>,
    /// One yes to a teammate's message at a time (`sends.rs`). Taken before `writes`.
    sending: Mutex<()>,
}

fn limit_resume() -> String {
    crate::prompts::js::context(
        "Board: carry on after a usage limit",
        "Your reply stopped at a usage limit. Carry on now where you stopped: answer the user's last message if you haven't yet.",
        &[(crate::sessions::markers::HIDDEN_ATTR, crate::sessions::markers::HIDDEN_RESUME.to_string())],
    )
}

/// The reply had used a tool by the time it ended (every AI's tool calls come in this shape).
fn used_tool(events: &[Value]) -> bool {
    events.iter().filter(|e| e.get("type").and_then(Value::as_str) == Some("assistant")).any(|e| {
        let content = e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array);
        content.is_some_and(|c| c.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use")))
    })
}

fn fit_to_ai(setup: &mut RunSetup, profile: &Map<String, Value>, ai: &str, on: Option<&RunOn>) {
    if ai != crate::provider::CLAUDE {
        (setup.model, setup.effort) = crate::provider::board_model(Some(profile), ai);
    }
    if let Some(on) = on {
        setup.model = on.model.clone().or(setup.model.take());
        setup.effort = on.effort.clone().or(setup.effort.take());
    }
}

#[derive(Clone, Default)]
struct Again {
    healed: bool,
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

fn needs_recovery(c: &Map<String, Value>) -> bool {
    js::truthy(c.get("interrupted")) || c.get("pending").and_then(Value::as_array).is_some_and(|a| !a.is_empty())
}

/// Reads one chat file (`get`): None when missing, unreadable, not an object or not this id.
fn read_chat(file: &Path, id: &str) -> Option<Chat> {
    let t = std::fs::read_to_string(file).ok()?;
    let v = rjs::parse(&t)?;
    let m = match v {
        Value::Object(m) => m,
        _ => return None,
    };
    if s(&m, "id") != Some(id) {
        return None;
    }
    let mut m = ckanban_core::jsnum::normalize_map(m);
    // ticket.md is the commit point. A crash before it leaves the original revision
    // usable. A crash after it must resolve to the same ticket, even on the first GET.
    if let Some(Value::String(tid)) = m.shift_remove("pendingTicketId")
        && ckanban_core::layout::is_ticket_id(&tid)
    {
        let ticket = file.parent()?.parent()?.join("tickets").join(&tid).join("ticket.md");
        match ckanban_core::ticket::read(&ticket) {
            Ok(None) => {}
            Ok(Some(Ok(t))) if s(&t.meta, "quickChatId") != Some(id) => {}
            Ok(Some(Ok(_))) => {
                m.insert("ticketId".into(), tid.into());
                m.insert("started".into(), true.into());
            }
            _ => return None, // Cannot safely retry while the ticket is unreadable.
        }
    }
    Some(Arc::new(m))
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
                routine_context: Default::default(),
                look_rounds: Default::default(),
                extras: std::sync::OnceLock::new(),
                key_env: std::sync::OnceLock::new(),
                connections: std::sync::OnceLock::new(),
                team: std::sync::OnceLock::new(),
                page: std::sync::OnceLock::new(),
                asked: std::sync::OnceLock::new(),
                claude_login: std::sync::OnceLock::new(),
                browser_runs: std::sync::OnceLock::new(),
                chrome_on: std::sync::OnceLock::new(),
                save_keys: std::sync::OnceLock::new(),
                mask_text: std::sync::OnceLock::new(),
                mask_json: std::sync::OnceLock::new(),
                answering: Mutex::new(HashSet::new()),
                sending: Mutex::new(()),
            }
        })
    }

    fn arc(&self) -> Arc<Self> {
        self.me.upgrade().expect("quick chats alive")
    }

    /// The boards' teammates: an AI's own may have another handle, which its memory is under.
    pub fn set_team(&self, t: Arc<crate::team::Team>) {
        let _ = self.team.set(t);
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

    pub fn set_browser_runs(&self, runs: &Arc<crate::runloop::RunLoop>) {
        let _ = self.browser_runs.set(Arc::downgrade(runs));
    }

    /// Board mode plugs in the board's browser list: a chat gets Claude in Chrome only when the list has one of the
    /// user's own Chromes (or "Ask each time").
    pub fn set_chrome_allowed(&self, f: Arc<dyn Fn(&str) -> bool + Send + Sync>) {
        let _ = self.chrome_on.set(f);
    }

    /// Board mode plugs in how saved keys are hidden in JSON and raw text.
    pub fn set_mask(&self, mask: crate::tickets::writer::TextMask, text: crate::tickets::writer::TextMask) {
        let _ = self.mask_text.set(text);
        let _ = self.mask_json.set(mask);
    }


    /// The board's teammates, from memory. None without a team (tests).
    pub(super) fn who(&self, slug: &str) -> Option<Arc<Who>> {
        self.team.get().map(|t| ai::roster(t, Some(slug)))
    }

    /// Who chat `c` is with.
    pub fn talk(&self, slug: &str, c: &Map<String, Value>) -> Talk {
        let who = self.who(slug);
        let current = ai::talk(c, who.as_deref());
        if let Some(id) = s(c, "botId")
            && !current.missing_owner()
            && let Some(saved) = c.get("homeBot")
            && let Ok(bot) = serde_json::from_value::<crate::team::bots::Bot>(saved.clone())
            && bot.id == id
        {
            return home::talk(&bot);
        }
        current
    }

    pub fn set_claude_login(&self, login: Arc<dyn crate::provider::catalog::ClaudeLogin>) {
        let _ = self.claude_login.set(login);
    }

    pub fn ready(&self, talk: &Talk) -> Result<(), Value> {
        if talk.missing_owner() {
            return Err(ai::block(&talk.face, "owner-missing", "Choose an available teammate before continuing.".into(), None));
        }
        let now = now_ms();
        let clock = |at: f64| crate::runloop::limit::clock_time(at, now);
        if talk.ai == crate::provider::CLAUDE {
            if self.claude_login.get().and_then(|login| login.signed_in()) == Some(false) {
                let error = if talk.face == talk.ai { format!("{} is signed out.", talk.name) } else { format!("{} can't answer now: Claude is signed out.", talk.name) };
                return Err(ai::block(&talk.face, "account-signed-out", error, None));
            }
            return match ckanban_core::claude_accounts::full_until(&self.dir.root, now) {
                Some(t) => Err(self.other_out(talk, Some(t), &clock)),
                None => Ok(()),
            };
        }
        // Only a limit with a known reset: not set up or signed out is left to the run, which says what is missing.
        let till = self.team.get().map(|t| t.work(talk.ai)).filter(|w| !w.can).and_then(|w| w.rests_till);
        match till.as_deref().and_then(ckanban_core::time::parse_date).filter(|t| *t > now) {
            Some(t) => Err(self.other_out(talk, Some(t), &clock)),
            None => Ok(()),
        }
    }

    fn other_out(&self, talk: &Talk, until: Option<f64>, clock: &dyn Fn(f64) -> String) -> Value {
        let what = if talk.face == talk.ai { "it is".to_string() } else { format!("{} is", crate::provider::provider_name(talk.ai)) };
        ai::block(&talk.face, "account-out", ai::resting(&talk.name, &what, until, clock), until)
    }

    fn check_face(&self, slug: &str, c: &Map<String, Value>, expected: Option<&Value>) -> Result<(), ChatError> {
        if let Some(face) = expected {
            let Some(face) = face.as_str() else { return fail(400, "Invalid expected teammate.") };
            if face != ai::face_of(c, self.who(slug).as_deref()) {
                return fail(409, "This chat changed teammates. Reopen it before continuing.");
            }
        }
        Ok(())
    }

    /// Why a message to an existing chat can't be answered now (`ready`): asked only when no reply is under way (a
    /// message during one goes to it). Blocking.
    pub fn chat_block(&self, slug: &str, c: &Map<String, Value>) -> Option<Value> {
        if js::truthy(c.get("ticketId")) || self.is_running(slug, s(c, "id").unwrap_or("")) {
            return None;
        }
        if let Some(id)=s(c,"botId") {
            let at = self.works_at(slug, s(c, "id").unwrap_or(""));
            let roster=crate::team::bots::Store::new(&self.dir.root).list(Some(&at.slug)).ok()?;
            return self.ready(&home::talk(roster.select(id).ok()?)).err();
        }
        self.ready(&self.talk(slug, c)).err()
    }

    /// What a chat with `id` (an AI or a teammate's face id) saves: Err 400 for an id the board doesn't know now.
    pub fn fields_for(&self, slug: &str, id: &str) -> Result<Map<String, Value>, ChatError> {
        self.new_chat_fields(slug, Some(id))
    }

    /// Ordinary chats and board commands use the same saved default when no face was picked.
    pub(super) fn new_chat_fields(&self, slug: &str, face: Option<&str>) -> Result<Map<String, Value>, ChatError> {
        let who = self.who(slug);
        let default = who.as_deref().filter(|w| w.personal).map(|w| format!("teammate:{}", w.starter().unwrap_or("")));
        let id = face.or(default.as_deref()).unwrap_or(crate::provider::CLAUDE);
        match ai::fields_for(id, who.as_deref(), &now()) {
            Some(f) => Ok(f),
            None if who.as_ref().is_some_and(|w| w.personal) => fail(400, "Choose an available teammate with teammate:<id>"),
            None => fail(400, format!("unknown AI: {id} (choose a saved teammate with teammate:<id>)")),
        }
    }

    /// PATCH `{ai}`: the chat's next replies are from that AI or teammate, in a fresh conversation (`execute`); nothing
    /// changes when the chat is with it already. Blocking.
    pub fn set_ai(&self, slug: &str, id: &str, face: &str, expected: Option<&Value>) -> Result<Value, ChatError> {
        let next = {
            let _w = self.writes.lock();
            if self.making.lock().contains(&key(slug, id)) {
                return fail(409, "This chat is being made into a ticket.");
            }
            let mut c = (*self.get_or_404(slug, id)?).clone();
            self.check_face(slug, &c, expected)?;
            if js::truthy(c.get("ticketId")) || self.rewinding.lock().contains(&key(slug, id)) {
                return fail(409, "This chat cannot change teammates now.");
            }
            let fields = self.fields_for(slug, face)?;
            let who = self.who(slug);
            if !c.contains_key("teammate") && ai::face_of(&c, who.as_deref()) == ai::face_of(&fields, who.as_deref()) {
                return Ok(self.view(slug, &c));
            }
            for k in ai::TALK_FIELDS {
                c.shift_remove(k);
            }
            c.extend(fields);
            let next = Arc::new(c);
            self.write_chat(slug, &next, next.clone())?;
            next
        };
        self.emit(slug, &next);
        Ok(self.view(slug, &next))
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
        self.append_log_by(slug, id, ev, None);
    }

    /// `by`: who wrote the message this event is, when it is one.
    fn append_log_by(&self, slug: &str, id: &str, ev: &Value, by: Option<Writer>) {
        let line = rjs::stringify(&writer::line(1.into(), &now(), ev, by));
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
    /// The messages of the user's page that went in (`tickets::sent_ids`).
    pub fn sent_ids_path(&self, slug: &str, id: &str) -> PathBuf {
        self.chats_dir(slug).join(format!("{id}.sent-ids.json"))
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
        self.dir.work_profile(slug).map(|p| p.record.0.clone())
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

    /// Chats for one teammate, latest first. None includes unassigned history.
    pub fn list_on(&self, slug: &str, face: Option<&str>) -> Arc<Vec<Chat>> {
        let all = self.index.all(slug);
        let Some(face) = face else { return all };
        let who = self.who(slug);
        let want = ai::face_now(face, who.as_deref());
        // A pass over the chats already in memory (a few string compares each): no file is read.
        Arc::new(all.iter().filter(|c| ai::face_of(c, who.as_deref()) == want).cloned().collect())
    }

    /// `page` of the chats with one AI or teammate (`list_on`).
    pub fn page_on(&self, slug: &str, limit: f64, before: Option<&str>, face: Option<&str>) -> (Vec<Chat>, Option<String>) {
        self.search_page(slug, limit, before, face, "")
    }

    // Filter the in-memory index after seeking the cursor. Only clone one page.
    pub(super) fn search_page(&self, slug: &str, limit: f64, before: Option<&str>, face: Option<&str>, query: &str) -> (Vec<Chat>, Option<String>) {
        let list = self.index.all(slug);
        let who = self.who(slug);
        let want = face.map(|f| ai::face_now(f, who.as_deref()));
        let q = query.trim().to_lowercase();
        let scan = if q.is_empty() { usize::MAX } else { 500 };
        ChatIndex::filtered_page(&list, if limit.is_nan() { CHAT_PAGE } else { limit }, before, scan, |c| {
            if want.as_ref().is_some_and(|f| ai::face_of(c, who.as_deref()) != *f) {
                return false;
            }
            q.is_empty() || s(c, "firstMessage").is_some_and(|m| m.to_lowercase().contains(&q))
                || s(c, "title").map_or_else(|| text::full_title(s(c, "firstMessage")), str::to_owned).to_lowercase().contains(&q)
        })
    }

    /// `view` of each chat of a list: the board's teammates are asked for once.
    pub fn views(&self, slug: &str, chats: &[Chat]) -> Vec<Value> {
        let who = self.who(slug);
        chats.iter().map(|c| self.view_in(slug, c, who.as_deref())).collect()
    }

    /// `view`: the chat plus its live state.
    pub fn view(&self, slug: &str, c: &Map<String, Value>) -> Value {
        self.view_in(slug, c, self.who(slug).as_deref())
    }

    fn view_in(&self, slug: &str, c: &Map<String, Value>, who: Option<&Who>) -> Value {
        let id = s(c, "id").unwrap_or("");
        let run = self.runs.lock().get(&key(slug, id)).cloned();
        let mut out = Map::new();
        for (k, v) in c {
            if !["homeBot","homeStamp","homeSourceMs","homePending","pending", "held", "interrupted", "titleState", "title", "accountSwaps", "claudeAccount", "sideRun","homeQueue","homeSize","homePageTurns","homeWoke","homeWakeAfter","homeRetryNext","homeFresh","homeMissed","homeTrips","homeAsked","tripBack","tripTurn","tripAnswers","tripOver","tripUnsent","halted","homeHalted","homeTell","sendCards"].contains(&k.as_str()) {
                out.insert(k.clone(), v.clone());
            }
        }
        // One from before a fresh start keeps its Try again in its own place only.
        if run.is_none() && let Some(token)=c.get("homePending").filter(|t| t["sourceMs"].as_f64().is_none_or(|m| m > fresh::since(c))).and_then(|t|t.get("token")) {
            out.insert("homeRetry".into(),token.clone());
        }
        let title = c.get("title").filter(|v| !v.is_null());
        out.insert("title".into(), match title {
            Some(t) => t.clone(),
            None => Value::String(text::full_title(s(c, "firstMessage"))),
        });
        if title.is_none() && matches!(s(c, "titleState"), Some("opening" | "naming")) {
            out.insert("titlePreview".into(), Value::Bool(true));
        }
        out.insert("renamed".into(), Value::Bool(js::truthy(title) && s(c, "titleState") != Some("generated")));
        // Who it is with now: the list's filter and the floating faces go by it.
        out.insert("face".into(), Value::String(ai::face_of(c, who)));
        if !js::truthy(c.get("accountBlock")) && let Some(item) = c.get("held").and_then(|a| a.get(0)) {
            let mut block = ai::block(item["face"].as_str().unwrap_or(""), "owner-missing", "The recipient changed. Review this message before sending.".into(), None);
            block["unsent"] = item["prompt"].clone();
            out.insert("accountBlock".into(), block);
        }
        if let Some(b) = out.get_mut("accountBlock").and_then(Value::as_object_mut) {
            b.shift_remove("question");
            b.shift_remove("press");
            let ai = s(c, "botId").and_then(|id| who?.choice(id)).and_then(|r| s(r, "provider"));
            if self.goes_on_by_itself(slug, c, ai) {
                b.insert("goesOn".into(), true.into());
            }
        }
        if let Some(gone) = ai::gone_of(c, who) {
            out.insert("goneTeammate".into(), Value::String(gone));
        }
        out.insert("running".into(), Value::Bool(run.is_some()));
        if let Some(r) = run.as_ref().filter(|_| c.contains_key("botId")) {
            out.insert("reply".into(), json!(r.reply));
        }
        if let Some((face, _)) = run.as_ref().and_then(|r| r.recipient.as_ref()) {
            out.insert("runningFace".into(), json!(face));
        }
        let (activity, later) = run.as_ref().map_or((None, 0), |r| {
            let st = r.state.lock();
            (st.activity.clone(), st.later.len())
        });
        out.insert("activity".into(), activity.map_or(Value::Null, Value::String));
        let pending = c.get("pending").and_then(Value::as_array).map_or(0, Vec::len);
        out.insert("waiting".into(), json!(pending + later + page::queue(c).len()));
        Value::Object(out)
    }

    pub fn is_running(&self, slug: &str, id: &str) -> bool {
        self.runs.lock().contains_key(&key(slug, id))
    }

    /// Boards with a quick chat replying now: what a restart also waits for (`onRestartBusy`).
    /// The chats replying now, for `RunLoop::active_list`. `worksOn`: the board the reply works on, when that isn't the
    /// one its chat is kept on.
    pub fn working(&self) -> Vec<Value> {
        let mut runs: Vec<(String, String, String)> = self.runs.lock().values().map(|r| (r.slug.clone(), r.id.clone(), r.at.slug.clone())).collect();
        runs.sort();
        runs.into_iter()
            .map(|(b, id, at)| {
                let title = self.get(&b, &id).map(|c| s(&c, "title").map(str::to_string).unwrap_or_else(|| text::full_title(s(&c, "firstMessage")).to_string()));
                let mut row = json!({ "kind": "quickChat", "title": title, "board": b, "id": id, "carriesOn": true });
                if at != b {
                    row["worksOn"] = json!(at);
                }
                row
            })
            .collect()
    }

    pub fn restart_busy(&self) -> Vec<String> {
        self.runs.lock().values().map(|r| r.slug.clone()).collect()
    }

    pub(crate) fn save(&self, slug: &str, c: Map<String, Value>) -> Chat {
        let c = Arc::new(c);
        if let Err(e) = self.write_chat(slug, &c, c.clone()) {
            eprintln!("[board] quick chat {slug}: {}", e.message);
        }
        c
    }

    // During conversion the index shows the resolved chat, never the journal field.
    pub(crate) fn write_chat(&self, slug: &str, record: &Map<String, Value>, visible: Chat) -> Result<(), ChatError> {
        let id = s(record, "id").unwrap_or("");
        let file = self.file(slug, id);
        let text = serde_json::to_string_pretty(record).unwrap() + "\n";
        self.index.wrote(slug, id, || atomic_write(&file, text), Some(visible))
            .map_err(|e| ChatError { status: 500, message: format!("Could not save chat {id}: {e}") })
    }

    /// The chat's conversation can't be resumed: the next reply starts a new one that carries the old chat as text
    /// (`carryChat`), the old conversation listed in `earlierSessions` (marked `lost`) so the chat keeps showing it
    /// from the run log. Blocking.
    pub(crate) fn continue_lost(&self, slug: &str, id: &str, c: &Chat) -> Option<Chat> {
        let mut list = c.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        if let Some(sid) = s(c, "sessionId").filter(|x| !x.is_empty()) {
            let mut prior = json!({ "sessionId": sid, "endedAt": now(), "lost": true });
            if let Some(owner) = s(c, "conversationWith") {
                prior["conversationWith"] = json!(owner);
            }
            list.push(prior);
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
    pub(crate) fn patch(&self, slug: &str, id: &str, mut patch: Map<String, Value>) -> Option<Chat> {
        let next = {
            let _w = self.writes.lock();
            let mut c = (*self.get(slug, id)?).clone();
            // Rewind does file work outside this lock. A rename since its snapshot wins.
            if patch.get("firstMessage").is_some_and(Value::is_null) && s(&c, "titleState") != Some("generated") {
                patch.shift_remove("title");
            }
            // A fresh conversation cannot title the previous opener. A provider assigning
            // its own session id during startup only patches sessionId, not started.
            if patch.contains_key("sessionId") && patch.get("started") == Some(&Value::Bool(false))
                && matches!(s(&c, "titleState"), Some("pending" | "opening" | "naming"))
            {
                c.shift_remove("titleState");
            }
            // A terminal home result racing shutdown supersedes its recovery marker.
            if c.contains_key("botId") && (patch.contains_key("homeTurns") || patch.contains_key("error")) {
                c.shift_remove("interrupted");
            }
            trip::clear(&mut c, &mut patch);
            for (k, v) in patch {
                c.insert(k, v);
            }
            let next=Arc::new(c);
            self.write_chat(slug,&next,next.clone()).ok()?;
            next
        };
        self.emit(slug, &next);
        Some(next)
    }

    pub(crate) fn emit(&self, slug: &str, c: &Map<String, Value>) {
        // No list or floating face of that board shows a trip: its line changes with the chat it was sent from.
        if c.contains_key("trip") {
            return;
        }
        self.bus.emit_json(json!({ "type": "chat.updated", "profile": slug, "id": s(c, "id"), "chat": self.view(slug, c) }));
    }

    fn emit_activity(&self, slug: &str, id: &str, activity: Option<&str>) {
        if trip::is_trip(id) {
            return self.emit_trip(slug, id, activity);
        }
        self.bus.emit_json(json!({ "type": "chat.activity", "profile": slug, "id": id, "activity": activity }));
    }

    fn emit_draft(&self, run: &ActiveChat, text: &str, finished: Option<&str>) {
        // Most wakes end without a word for the user: theirs shows when it is written.
        if run.wake.is_some() || trip::is_trip(&run.id) {
            return;
        }
        let mut e = json!({ "type": "chat.draft", "profile": run.slug, "id": run.id, "text": text });
        if let Some((face, _)) = &run.recipient {
            e["chatFace"] = json!(face);
        }
        if let Some(f) = finished.filter(|f| !f.is_empty()) {
            e["final"] = Value::String(f.to_string());
        }
        self.bus.emit_json(e);
    }

    /// Who wrote a message the chat gets: only the board's own page can say the user typed it.
    pub(super) fn writer_of(&self, page: bool, text: &str, body: Option<&Value>) -> Writer {
        match body.and_then(Value::as_object) {
            Some(b) if page => Writer::of_page(text, b, &crate::tickets::files::list_snippets(&self.dir.root, None)),
            _ => Writer::default(),
        }
    }

    /// `send`: a message in a new chat (id None), to a reply in progress, or as a new reply in the same conversation.
    /// Blocking (file reads and writes).
    pub fn send(&self, slug: &str, id: Option<&str>, text_in: &str) -> Result<Value, ChatError> {
        let fields = if id.is_none() { Some(self.new_chat_fields(slug, None)?) } else { None };
        self.send_with(slug, id, text_in, fields, false, false, None, Writer::default())
    }

    /// A new chat with the AI or teammate `fields` names (`fields_for`), starting with its first message.
    pub fn send_new_on(&self, slug: &str, text_in: &str, fields: Map<String, Value>, writer: Writer) -> Result<Value, ChatError> {
        self.send_with(slug, None, text_in, Some(fields), false, false, None, writer)
    }

    /// `send` to an existing chat for a new run: a reply in progress doesn't read it, the run after it does (a key
    /// box's or Connect box's answer: a key saved or a tool connected now reaches only runs that start afterwards).
    pub(crate) fn send_next_run(&self, slug: &str, id: &str, text_in: &str) -> Result<Value, ChatError> {
        self.send_with(slug, Some(id), text_in, None, true, false, None, By::Board.into())
    }

    /// `with`: who a new chat is with (none uses the board default).
    pub fn board_command(&self, slug: &str, id: Option<&str>, text: &str, ai: Option<&str>, expected: Option<&Value>) -> Result<Value, ChatError> {
        let fields = if id.is_none() { Some(self.new_chat_fields(slug, ai)?) } else { None };
        self.send_with(slug, id, text, fields, false, true, expected, Writer::default())
    }

    /// `writer`: who wrote the message; a caller that doesn't know leaves it at the default, which is not the user.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn send_with(&self, slug: &str, id: Option<&str>, text_in: &str, mut with: Option<Map<String, Value>>, next_run: bool, command: bool, expected: Option<&Value>, mut writer: Writer) -> Result<Value, ChatError> {
        let Some(profile) = self.profile(slug) else { return fail(404, format!("board {slug} not found")) };
        let retry = with.as_ref().and_then(|m| s(m,"homeRetry")).map(str::to_owned);
        let answers = with.as_mut().and_then(|m| m.shift_remove("homeAnswers"));
        let question = with.as_mut().and_then(|m| m.shift_remove("homeQuestion"));
        let mut msg = js::trim(text_in).to_string();
        if msg.is_empty() {
            return fail(400, "message is empty");
        }
        if js::len16(&msg) > MESSAGE_MAX {
            return fail(413, "message is too long");
        }
        let at = now();
        let _w = self.writes.lock();
        // The deterministic home id and creation share the normal send lock.
        let home_id=with.as_ref().filter(|m|m.contains_key("botId")).and_then(|m|s(m,"id")).map(str::to_owned);
        let id=id.or_else(||home_id.as_deref().filter(|key|self.file(slug,key).exists()));
        // Under this lock, so of two taps in the same moment only one finds its question still open.
        if let Some(a) = &answers && !id.is_some_and(|id| self.answerable(slug, id, a)) {
            return fail(409, page::CHANGED);
        }
        let mut c: Map<String, Value> = match id {
            None => {
                let v = json!({
                    "id": new_id(), "sessionId": text::random_uuid(), "title": null, "titleState": "opening", "firstMessage": msg, "createdAt": at,
                    "updatedAt": at, "started": false, "ticketId": null, "error": null,
                });
                let mut m = v.as_object().cloned().unwrap_or_default();
                m.extend(with.unwrap_or_default());
                // fields_for already resolved the opener's AI, including a teammate's provider.
                // Bind the initial session even if the first reply never reaches "started".
                if let Some(ai) = m.get("ai").cloned() {
                    m.insert("provider".into(), ai);
                }
                if let Some(name) = m.get("teammate").cloned() {
                    m.insert("conversationWith".into(), name);
                }
                m
            }
            Some(id) => {
                let c = self.get_or_404(slug, id)?;
                self.check_face(slug, &c, expected)?;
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
                // A board command doesn't retry or replace the unsent message.
                if !command {
                    c.insert("error".into(), Value::Null);
                    if !next_run && !js::truthy(c.get("accountBlock"))
                        && let Some(Value::Array(held)) = c.get_mut("held")
                        && held.first().is_some_and(|item| item["prompt"] == msg)
                    {
                        // "Try again": still whose it was, also when nobody kept that (`By::Old`).
                        if let Some(w) = held.remove(0).as_object().map(Writer::of) {
                            writer = w;
                        }
                        if held.is_empty() { c.shift_remove("held"); }
                    }
                    if let Some(b) = c.shift_remove("accountBlock").filter(|b| b["unsent"] == msg)
                        && let Some(w) = b.as_object().map(Writer::of)
                    {
                        writer = w;
                    }
                }
                c
            }
        };
        let cid = s(&c, "id").unwrap_or("").to_string();
        let run = self.runs.lock().get(&key(slug, &cid)).cloned();
        if let Some(bot) = s(&c, "botId") {
            let busy = run.is_some() || needs_recovery(&c);
            // On the Chat page a message waits its turn: behind a reply, and behind what waits already.
            if retry.is_none() && !next_run && !command && self.on_page(slug)
                && let Some(saved) = self.line_up(slug, &cid, text_in, &writer, busy, question.as_ref())?
            {
                if let Some(run) = &run {
                    self.yield_wake(run);
                }
                drop(_w);
                if !busy {
                    self.page_next(slug, &cid, true);
                }
                let saved = self.get(slug, &cid).unwrap_or(saved);
                self.emit(slug, &saved);
                return Ok(self.view(slug, &saved));
            }
            if let (Some(token), Some(run)) = (&retry, &run)
                && self.on_page(slug)
                && self.retry_after_wake(slug, &cid, run, token)?
            {
                drop(_w);
                let saved = self.get_or_404(slug, &cid)?;
                self.emit(slug, &saved);
                return Ok(self.view(slug, &saved));
            }
            if busy {
                return fail(409, "Wait for this home reply to finish");
            }
            let conflict = |e: std::io::Error| ChatError { status: 409, message: e.to_string() };
            let at = self.works_at(slug, &cid);
            let roster = crate::team::bots::Store::new(&self.dir.root).list(Some(&at.slug)).map_err(conflict)?;
            let b = roster.select(bot).map_err(conflict)?;
            if cid != format!("home{bot}") {
                return fail(409, "Unknown teammate home");
            }
            c.insert("homeBot".into(), json!(b));
            c.insert("ai".into(), json!(b.profile.agent.provider));
            // A key or connection card's generated answer is never an owner source.
            if next_run || command {
                if next_run {
                    self.archive_question(slug, &cid, &mut c).map_err(conflict)?;
                    c.insert("homeSourceMs".into(), json!(0));
                }
            } else {
                if js::len16(text_in) > MESSAGE_MAX {
                    return fail(413, "message is too long");
                }
                msg = text_in.to_owned();
                self.begin_question(slug, &cid, &mut c, &msg, retry.as_deref()).map_err(conflict)?;
                if retry.is_none() && let Some(p) = c.get_mut("homePending").and_then(Value::as_object_mut) {
                    writer.mark(p);
                    if let Some(q) = question {
                        p.insert(page::ANSWERED.into(), q);
                    }
                }
            }
        }
        let mut next_run = next_run;
        let recipient = if let Some(w) = self.who(slug).filter(|w| w.personal) {
            let talk = ai::talk(&c, Some(&w));
            if talk.row.is_none() && !c.contains_key("botId") {
                return fail(409, "Choose an available teammate before continuing.");
            }
            let recipient = (talk.face, talk.ai);
            // A handoff or agent change during a reply must not steer the previous recipient.
            if let Some(active) = &run {
                next_run |= active.recipient.as_ref() != Some(&recipient);
            }
            Some(recipient)
        } else { None };
        let queued = |msg: String| {
            let mut m = obj(json!({ "prompt": msg }));
            if let Some((id, _)) = &recipient {
                m.insert("face".into(), json!(id));
            }
            writer.mark(&mut m);
            Value::Object(m)
        };
        let saved = if command {
            self.save(slug, c)
        } else if self.shutting_down.load(Ordering::SeqCst) {
            let mut pending = c.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
            pending.push(queued(msg));
            c.insert("pending".into(), Value::Array(pending));
            let saved = Arc::new(c);
            self.write_chat(slug, &saved, saved.clone())?;
            saved
        } else if let Some(run) = run {
            // Claude is replying: it reads the message at its next step. Once its input has closed, the next run takes it.
            let local = text::localize_attachments(&msg, &self.attachments_dir());
            let mut st = run.state.lock();
            st.sent.steer(&local, writer.clone());
            let sent = !next_run && !st.stop_requested && st.handle.as_ref().is_some_and(|h| h.send(&local, false));
            if !sent {
                st.sent.not_sent(&local);
                st.later.push(queued(msg));
            }
            drop(st);
            self.save(slug, c)
        } else {
            let saved=Arc::new(c);
            self.write_chat(slug,&saved,saved.clone())?;
            self.start(slug, profile, saved.clone(), msg, recipient, writer);
            saved
        };
        drop(_w);
        let saved = if command {
            self.get(slug, &cid).ok_or(ChatError { status: 500, message: "Could not save the chat. Nothing queued.".into() })?
        } else {
            self.get(slug, &cid).unwrap_or(saved)
        };
        self.emit(slug, &saved);
        Ok(self.view(slug, &saved))
    }

    fn start(&self, slug: &str, profile: Map<String, Value>, c: Chat, prompt: String, recipient: Option<(String, &'static str)>, writer: Writer) {
        self.start_run(slug, profile, c, prompt, recipient, writer, None, None);
    }

    #[allow(clippy::too_many_arguments)]
    fn start_run(&self, slug: &str, profile: Map<String, Value>, c: Chat, prompt: String, recipient: Option<(String, &'static str)>, writer: Writer, wake: Option<wake::Wake>, was_at: Option<WorksAt>) {
        let id = s(&c, "id").unwrap_or("").to_string();
        let prompt = match crate::runloop::restart_asked::told(&self.dir.root, &format!("{slug}/{id}"), "quick") {
            Some(note) => format!("{prompt}\n\n{}", crate::prompts::chat::restart_done_note(&note)),
            None => prompt,
        };
        // A reply that goes on after a restart stays on the board it began on (`was_at`), while that board exists.
        let mut at = was_at.filter(|a| self.profile(&a.slug).is_some()).unwrap_or_else(|| self.works_at(slug, &id));
        let profile = match (at.slug != slug).then(|| self.profile(&at.slug)) {
            None => profile,
            Some(Some(p)) => p,
            // Deleted in this very moment.
            Some(None) => {
                at = WorksAt { slug: slug.into(), home: false };
                profile
            }
        };
        let (done, _) = watch::channel(false);
        let run = Arc::new(ActiveChat {
            reply: text::random_uuid(),
            recipient,
            home_cursor: c.contains_key("botId").then(|| home::count(&c)),
            slug: slug.to_string(),
            id: id.clone(),
            at,
            writer,
            question: page::question_of(&c, &prompt).filter(|_| wake.is_none()),
            prompt,
            began: now_ms(),
            wake,
            state: Mutex::new(RunState {
                sent: Sent::default(),
                handle: None,
                started: false,
                later: Vec::new(),
                activity: Some("Starting…".into()),
                stop_requested: false,
                browser_lease: None,
                draft: DraftTracker::default(),
                draft_gen: 0,
                draft_timer: false,
                last_activity: 0.0,
                wake_again: false,
                wake_done: false,
                redo: false,
                acted: false,
                made_way: false,
                stop_next: None,
                after: None,
                cards: Vec::new(),
            }),
            done,
        });
        self.runs.lock().insert(key(slug, &id), run.clone());
        let me = self.arc();
        self.rt.spawn(async move {
            if let Err(e) = me.clone().execute(run.clone(), profile, c, Again::default()).await {
                eprintln!("[board] quick chat {}/{}: {e}", run.slug, run.id);
                // The user asked nothing of a wake: the board's line about the ticket stands there already.
                if run.wake.is_none() {
                    let (m, r) = (me.clone(), run.clone());
                    let _ = tokio::task::spawn_blocking(move || m.patch(&r.slug, &r.id, obj(json!({ "error": e })))).await;
                }
            }
            let (m, r) = (me.clone(), run.clone());
            let _ = tokio::task::spawn_blocking(move || m.finished(&r)).await;
            let _ = run.done.send(true);
        });
    }

    fn session_owner<'a>(c: &'a Map<String, Value>, talk: &'a Talk, personal: bool) -> Option<&'a str> {
        if personal && !c.contains_key("botId") {
            talk.face.strip_prefix(ckanban_core::floating_ais::TEAMMATE_PREFIX)
        } else {
            s(c, "teammate").filter(|x| !x.is_empty())
        }
    }

    fn compatible_session(c: &Map<String, Value>, ai: &str, owner: Option<&str>) -> bool {
        s(c, "provider").filter(|x| !x.is_empty()).unwrap_or(crate::provider::CLAUDE) == ai
            && s(c, "conversationWith").filter(|x| !x.is_empty()) == owner
    }

    pub(crate) fn check_conversion(&self, slug: &str, c: &Map<String, Value>, talk: &Talk) -> Result<(), ChatError> {
        let owner = Self::session_owner(c, talk, self.who(slug).is_some_and(|w| w.personal));
        if talk.missing_owner() {
            return fail(409, "Choose an available teammate before making a ticket.");
        }
        if needs_recovery(c) || !Self::compatible_session(c, talk.ai, owner) {
            return fail(409, "Get a reply from the current teammate before making a ticket.");
        }
        Ok(())
    }

    fn execute(self: Arc<Self>, run: Arc<ActiveChat>, profile: Map<String, Value>, c: Chat, again: Again) -> futures_util::future::BoxFuture<'static, Result<(), String>> {
        Box::pin(async move {
            // `slug`: where the chat is saved. `work`: the board this reply works on.
            let (slug, id, work) = (run.slug.clone(), run.id.clone(), run.at.slug.clone());
            let prompt_in = run.prompt.clone();
            // If a queued reply cannot start, the chat
            // keeps the route's 409 words in `error` and the whole answer (and the message not sent) in `accountBlock`.
            let me = self.clone();
            let (sl, cid, c0, unsent) = (slug.clone(), id.clone(), c.clone(), prompt_in.clone());
            let recipient = run.recipient.clone();
            let run3 = run.clone();
            let got = tokio::task::spawn_blocking(move || {
                let run = run3;
                let talk = me.talk(&run.at.slug, &c0);
                if recipient.is_some_and(|(face, _)| face != talk.face) {
                    if run.wake.is_none() {
                        me.hold(&sl, &cid, Map::new(), ai::block(&talk.face, "owner-missing", "This chat changed teammates.".into(), None), &unsent, &run.writer);
                    }
                    return None;
                }
                match me.ready(&talk) {
                    Ok(()) => Some(talk),
                    // Nothing of the user's waits here: it is tried again once the AI can work.
                    Err(_) if run.wake.is_some() => {
                        run.state.lock().wake_again = true;
                        None
                    }
                    Err(mut block) => {
                        // `ready` names an end only when the AI's own numbers do.
                        let ends = block["until"].is_string();
                        block["provider"] = json!(talk.ai);
                        me.hold_till(&run, Map::new(), block, &unsent, &run.writer, ends);
                        None
                    }
                }
            })
            .await
            .map_err(|e| e.to_string())?;
            let Some(talk) = got else { return Ok(()) };
            let ai = talk.ai;
            let mut c = c;
            let mut home_memory=None;
            let mut page_note=None;
            if let Some(bot)=s(&c,"botId").map(str::to_owned) {
                let (me,sl,at,cid,c0,asked)=(self.clone(),slug.clone(),run.at.clone(),id.clone(),c.clone(),run.question.is_some());
                let (saved,memory,note)=tokio::task::spawn_blocking(move || {
                    me.prepare_home(&sl,&at,&cid,&bot,&c0).map(|(c,memory,note)| {
                        let note=note.map(|n| if asked { n + &me.message_note(&sl,&bot,&c) } else { n });
                        (c,memory,note)
                    })
                }).await.map_err(|e|e.to_string())?.map_err(|e|e.to_string())?;
                c=saved;
                home_memory=Some(memory);
                page_note=note.map(|n| if run.question.is_some() && page::acted(&c) { format!("{n}\n\n{}", page::sent_again()) } else { n });
            }
            // A chat whose conversation is on another AI, or with another teammate, than it is with now carries on in a
            // new conversation and keeps the old one listed in `earlierSessions`, so it still shows above a "Fresh chat
            // from here." note. `conversationWith`: the teammate (as the chat names it) the conversation is with.
            let teammate = Self::session_owner(&c, &talk, run.recipient.is_some());
            if !Self::compatible_session(&c, ai, teammate) {
                let me = self.clone();
                let (sl, cid) = (slug.clone(), id.clone());
                let mut fresh = obj(json!({ "sessionId": text::random_uuid(), "started": false, "provider": if ai == crate::provider::CLAUDE { Value::Null } else { ai.into() } }));
                // Someone else goes on from here, in a new conversation: an ordinary chat that no longer knows the ticket's.
                if c.contains_key("side") {
                    fresh.insert("sideRun".into(), Value::Null);
                    let mut side = side::with_note(&c, false).unwrap_or_default();
                    side["over"] = json!(true);
                    fresh.insert("side".into(), side);
                }
                if teammate.is_some() || c.contains_key("conversationWith") {
                    fresh.insert("conversationWith".into(), json!(teammate));
                }
                // The AI it runs on, for when the teammate is deleted later.
                if teammate.is_some() && talk.gone.is_none() {
                    fresh.insert("ai".into(), if ai == crate::provider::CLAUDE { json!("claude:default") } else { json!(ai) });
                }
                if js::truthy(c.get("started")) && let Some(old) = s(&c, "sessionId").filter(|x| !x.is_empty()) {
                    let mut earlier = c.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
                    let mut prior = json!({ "sessionId": old, "endedAt": now(), "provider": s(&c, "provider").unwrap_or(crate::provider::CLAUDE) });
                    if let Some(owner) = s(&c, "conversationWith") {
                        prior["conversationWith"] = json!(owner);
                    }
                    earlier.push(prior);
                    fresh.insert("earlierSessions".into(), Value::Array(earlier));
                    fresh.insert("carryChat".into(), Value::Null);
                }
                let Some(next) = tokio::task::spawn_blocking(move || me.patch(&sl, &cid, fresh)).await.map_err(|e| e.to_string())? else {
                    return Ok(());
                };
                c = next;
            }
            let provider = match self.providers.get(ai) {
                Some(provider) => provider,
                None if ai == crate::provider::CLAUDE => self.provider.clone(),
                None => return Err("This teammate’s agent is unavailable.".into()),
            };
            // Claude's file for a conversation that already started is gone (Claude Code deletes old ones): carry on in a
            // new conversation that gets the old chat as text, before trying a resume that can only fail.
            if !again.healed && ai == crate::provider::CLAUDE && js::truthy(c.get("started")) {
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
            // A side question whose ticket's folder is gone goes on in the board's.
            if side::seed(&c).is_some() {
                let (me, sl, cid, c0) = (self.clone(), slug.clone(), id.clone(), c.clone());
                c = tokio::task::spawn_blocking(move || me.settle_side(&sl, &cid, c0, false)).await.map_err(|e| e.to_string())??;
            }
            let sid = s(&c, "sessionId").unwrap_or("").to_string();
            let me = self.clone();
            let sid2 = sid.clone();
            let started_flag = js::truthy(c.get("started"));
            let resume = started_flag
                || tokio::task::spawn_blocking(move || if ai == crate::provider::CLAUDE { me.session_exists(&sid2) } else { crate::provider::transcript(ai, &sid2).is_some() }).await.unwrap_or(false);
            {
                let st = run.state.lock();
                if st.stop_requested || self.shutting_down.load(Ordering::SeqCst) {
                    return Ok(());
                }
            }
            let mut setup = {
                let me = self.clone();
                let (sl, wk, p, c0, t) = (slug.clone(), work.clone(), profile.clone(), c.clone(), talk.clone());
                tokio::task::spawn_blocking(move || me.run_setup(&sl, &wk, &p, &c0, &t, resume)).await.map_err(|e| e.to_string())??
            };
            let live_pass = crate::runloop::live_pass::LivePass::issue(&mut setup.identity, None);
            setup.cwd = PathBuf::from(Self::chat_cwd(&c, &profile));
            // The chat gets the ckanban connections on for its AI and board, under a claim that ends with this reply's run.
            let conn_key = format!("chat:{slug}/{id}");
            if let Some(conns) = self.connections.get().cloned() {
                let (sl, k) = (work.clone(), conn_key.clone());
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
            if let Some(bot) = trip::actor(&c).map(str::to_owned) {
                let (me, sl) = (self.clone(), slug.clone());
                home_memory = Some(if resume { String::new() } else { tokio::task::spawn_blocking(move || me.trip_memory(&sl, &bot, ai)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())? });
            }
            // What this AI remembers, once: with the first message of its conversation. A slash command must stay the
            // whole message, so then it goes with the run's instructions.
            let memory = if let Some(memory)=home_memory {memory} else if resume {
                String::new()
            } else {
                let (root, sl) = (self.dir.root.clone(), slug.clone());
                tokio::task::spawn_blocking(move || crate::team::memory::for_run(&DataDir::new(root), &sl, ai, None, true)).await.unwrap_or_default()
            };
            let prompt = match carried {
                Some(t) => format!("{prompt_in}\n\n{}", crate::prompts::chat::quick_lost_block(&t.text)),
                None => prompt_in.clone(),
            };
            let prompt = if memory.is_empty() {
                prompt
            } else if prompt_in.trim_start().starts_with('/') {
                setup.instructions = Some(format!("{}\n\n{memory}", setup.instructions.unwrap_or_default()));
                prompt
            } else {
                format!("{prompt}\n\n{}", crate::prompts::chat::memory_block(&memory))
            };
            let side_note = side::note(&c);
            let prompt = match &side_note {
                Some(note) => format!("{prompt}\n\n{note}"),
                None => prompt,
            };
            let on_page = page_note.is_some();
            setup.prompt = Some(match &page_note {
                // The links stay as the user sent them, so they reach a ticket made from the message.
                Some(note) => format!("{}\n\n{note}", text::name_attachments(&prompt, &self.attachments_dir())),
                None => text::localize_attachments(&prompt, &self.attachments_dir()),
            });
            run.state.lock().sent.start(run.writer.clone());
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
            let _work = {
                let name = s(&c, "botId").or_else(|| talk.row.as_ref().and_then(|row| s(row, "name")));
                crate::activity::start_by(crate::activity::Kind::Floating, &slug, None, s(&c, "title"), name, Some(&id))
            };
            // Each attempt owns a fresh grant, never a ticket's.
            let on_trip = c.contains_key("trip");
            let lease = format!("{}:{slug}/{id}/{}", if on_trip { "trip" } else { "chat" }, text::random_uuid());
            let runs = self.browser_runs.get().and_then(Weak::upgrade);
            if let Some(board) = &runs {
                let out = self.chats_dir(&slug).join(&id).join("outputs");
                // A side question gets its ticket's browsers, and none of the notes: its instructions stay the ticket's.
                let aside = side::seed(&c).and_then(|_| side::ticket(&c));
                let browsers = board.browsers_picked_by(&work, &id, &lease, &out, ai, aside).await;
                // Only the daemon creates chat output folders. A screenshot finishing after
                // deletion must never recreate one. Serialize with deletion and check the chat still exists.
                if !browsers.servers.is_empty() {
                    let me = self.arc();
                    let file = self.file(&slug, &id);
                    let _ = tokio::task::spawn_blocking(move || {
                        let _w = me.writes.lock();
                        if file.is_file() {
                            let _ = std::fs::create_dir_all(out);
                        }
                    }).await;
                }
                if aside.is_none() {
                    setup.features.chrome &= !browsers.no_chrome;
                }
                if let Some(tools) = setup.tools.as_mut() {
                    tools.servers.extend(browsers.servers);
                }
                if let Some(note) = browsers.note.filter(|_| aside.is_none()) {
                    setup.instructions = Some(format!("{}\n\n{note}", setup.instructions.unwrap_or_default()));
                }
            }
            let handle = {
                let mut st = run.state.lock();
                if st.stop_requested || self.shutting_down.load(Ordering::SeqCst) {
                    None
                } else {
                    let h = provider.start(setup, RunWatch { on_event, on_waiting: None, on_tasks: None, stall_ms: 0, on_stall: None });
                    st.browser_lease = Some(lease.clone());
                    st.handle = Some(h.clone());
                    Some(h)
                }
            };
            // Launch independently once the original recipient has accepted the run.
            if handle.is_some() && s(&c, "titleState") == Some("opening") && provider.id() == ai
                && !js::truthy(c.get("started"))
            {
                let (me, sl, cid, pv) = (self.clone(), slug.clone(), id.clone(), provider.clone());
                tokio::task::spawn_blocking(move || me.start_title(&sl, &cid, pv));
            }
            let result = match handle {
                Some(h) => Some((h.wait().await, h)),
                None => None,
            };
            drop(live_pass);
            if let Some(b) = runs.and_then(|r| r.browsers.clone()) {
                let _ = tokio::task::spawn_blocking(move || b.release_lease(&lease)).await;
            }
            if let Some(conns) = self.connections.get() {
                conns.release(&conn_key);
            }
            let Some((out, handle)) = result else { return Ok(()) };
            let draft = {
                let mut st = run.state.lock();
                st.draft_gen += 1;
                st.draft_timer = false;
                std::mem::take(&mut st.draft.text)
            };
            if !draft.is_empty() {
                self.emit_draft(&run, "", Some(&draft));
            }
            if self.shutting_down.load(Ordering::SeqCst) {
                return Ok(());
            }
            let me = self.clone();
            let (run2, out2, handle2, c2, pv) = (run.clone(), out.clone(), handle.clone(), c.clone(), provider.clone());
            let healed = again.healed;
            let next = tokio::task::spawn_blocking(move || -> Option<(Chat, Again)> {
                let started = resume || run2.state.lock().started || me.session_exists(&sid);
                let mut patch = obj(json!({ "started": started, "updatedAt": now() }));
                // The AI has the side question's note once it took the message.
                if side_note.is_some() && run2.state.lock().started
                    && let Some(side) = me.get(&run2.slug, &run2.id).and_then(|c| side::with_note(&c, false))
                {
                    patch.insert("side".into(), side);
                }
                if started && js::truthy(c2.get("carryChat")) {
                    patch.insert("carryChat".into(), Value::Null);
                    // The divider after the lost conversation says its messages were sent as text.
                    if did_carry
                        && let Some(list) = me.get(&run2.slug, &run2.id).and_then(|c| crate::sessions::carry::mark_carried(c.get("earlierSessions")))
                    {
                        patch.insert("earlierSessions".into(), list);
                    }
                }
                // Before anything below says how the question stands. A finished reply takes the mark away with it.
                if run2.state.lock().acted {
                    me.mark_acted(&run2);
                }
                let limit = if out2.code != 0 && !handle2.stopped() { pv.limit(&out2.events, &out2.stderr) } else { None };
                if let Some(hit) = limit {
                    let said = hit.resets_at_ms.or_else(|| crate::runloop::limit::said_reset(&hit.message, now_ms()));
                    let reset = said.unwrap_or_else(|| crate::runloop::limit::next_full_hour(now_ms()));
                    // A trip goes on by itself: a reset that is over already must not send it again at once, over and over.
                    let reset = if on_trip { reset.max(now_ms() + 60_000.0) } else { reset };
                    if run2.wake.is_some() {
                        run2.state.lock().wake_again = true;
                        patch.insert("homeWakeAfter".into(), json!(reset.max(now_ms() + 60_000.0)));
                        me.patch(&run2.slug, &run2.id, patch)?;
                        return None;
                    }
                    // Known to be full before it started: Claude never got the message, so it waits whole.
                    let unread = crate::provider::claude::accounts::never_started(&out2.events);
                    let (text, writer) = if started && !unread { (limit_resume(), By::Board.into()) } else { (prompt_in.clone(), run2.writer.clone()) };
                    let mut block = me.other_out(&talk, Some(reset), &|at| crate::runloop::limit::clock_time(at, now_ms()));
                    block["provider"] = json!(talk.ai);
                    me.hold_till(&run2, patch, block, &text, &writer, said.is_some_and(|t| t > now_ms()));
                    return None;
                }
                if out2.code != 0 && !handle2.stopped() {
                    let result = out2.events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result"));
                    let from_result = result.and_then(|r| r.get("result")).and_then(Value::as_str).map(|t| js::trim(t).to_string()).unwrap_or_default();
                    let stderr = js::trim(&out2.stderr).to_string();
                    let error = if !stderr.is_empty() {
                        stderr
                    } else if !from_result.is_empty() {
                        from_result.clone()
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
                            return Some((f, Again { healed: true,  }));
                        }
                    }
                    // Signed out or not installed: no message is used up on it (`page::press_block`). Only the reason counts,
                    // which stands last: the AI's log above it can hold a tool server's own sign-in fault.
                    let hint = Some(pv.as_ref()).filter(|_| on_page || on_trip).and_then(|p| p.setup_hint(&from_result).or_else(|| p.setup_hint(&text::error_line(&error))));
                    if let Some(hint) = hint {
                        // The page says "signed in again" only after a check newer than this failure.
                        if talk.ai == crate::provider::CLAUDE && let Some(login) = me.claude_login.get() {
                            login.check_soon();
                        }
                        if run2.wake.is_some() {
                            run2.state.lock().wake_again = true;
                            patch.insert("homeWakeAfter".into(), json!(now_ms() + wake::SIGNED_OUT_REST_MS));
                        } else if on_trip {
                            let why = page::press_block(&talk, hint)["error"].as_str().unwrap_or("Its AI can't work now.").to_string();
                            trip::end(&mut patch, Err(why));
                            me.patch(&run2.slug, &run2.id, patch)?;
                            return None;
                        } else if me.get(&run2.slug, &run2.id).is_some_and(|c| page::own_question(&c, &run2.writer, &prompt_in).is_some()) {
                            me.hold_till(&run2, patch, page::press_block(&talk, hint), &prompt_in, &run2.writer, false);
                            return None;
                        }
                    }
                    if run2.wake.is_some() {
                        eprintln!("[board] waking {}/{}: {}", run2.slug, run2.id, text::error_line(&error));
                    } else if on_trip {
                        trip::end(&mut patch, Err(text::error_line(&error)));
                    } else {
                        patch.insert("error".into(), Value::String(text::error_line(&error)));
                    }
                }
                let (mut replied, mut recorded) = (false, false);
                if c2.contains_key("botId") {
                    let result = out2.events.iter().rev().find(|e| e["type"]=="result");
                    let reply = result.and_then(|e| e["result"].as_str()).unwrap_or(&draft);
                    let shown = if on_page { std::mem::take(&mut run2.state.lock().cards) } else { Vec::new() };
                    let has_cards = !shown.is_empty();
                    if out2.code == 0 && !handle2.stopped() && !run2.state.lock().stop_requested
                        && result.is_some_and(|e| !js::truthy(e.get("is_error")) && e["subtype"]=="success")
                        && (!reply.trim().is_empty() || has_cards)
                    {
                        let beside = if on_page {
                            let session = me.get(&run2.slug, &run2.id).and_then(|c| s(&c, "sessionId").map(str::to_string)).unwrap_or_default();
                            cards::beside(&out2.events, shown, reply, &session)
                        } else {
                            Value::Null
                        };
                        if let Some(w) = run2.wake {
                            let mut done = true;
                            if wake::to_say(reply) || has_cards || w.trips.is_some() {
                                match me.record_wake(&run2.slug, &run2.id, w, reply, beside) {
                                    Ok(p) => patch.extend(p),
                                    Err(e) => {
                                        done = w.trips.is_none();
                                        eprintln!("[board] waking {}/{}: {e}", run2.slug, run2.id);
                                    }
                                }
                            }
                            run2.state.lock().wake_done = done;
                        } else {
                            let mut row = (*c2).clone();
                            row.insert("homeRowBeside".into(), beside);
                            if let Err(e) = me.record_turn(&run2.slug, &run2.id, &Arc::new(row), reply, &mut patch) {
                                patch.insert("error".into(),json!(e.to_string()));
                            } else if on_page {
                                patch.insert("homePageTurns".into(), json!(home::page_turns(&c2) + 1));
                                patch.insert("homeTripsTold".into(), c2.get("homeSourceMs").cloned().unwrap_or_default());
                            }
                        }
                        replied = on_page;
                        recorded = on_page && has_cards;
                    }
                    if on_page {
                        patch.insert("homeSize".into(), page::size_after(&c2, &out2.events));
                    }
                }
                if on_trip && out2.code == 0 && !handle2.stopped() && !run2.state.lock().stop_requested {
                    let result = out2.events.iter().rev().find(|e| e["type"] == "result");
                    let report = result.and_then(|e| e["result"].as_str()).unwrap_or(&draft);
                    let wordless = result.is_some_and(|e| js::truthy(e.get("is_error"))) || report.trim().is_empty();
                    trip::end(&mut patch, if wordless { Err("It came back without a word.".into()) } else { Ok(report) });
                    if !wordless {
                        trip::heard(&c2, &mut patch);
                    }
                }
                let after = me.patch(&run2.slug, &run2.id, patch)?;
                if let Some(bot) = run2.id.strip_prefix("home") {
                    if replied {
                        me.told(&run2.slug, bot, run2.began);
                    }
                    // Its forms get their row under Needs you.
                    if recorded && let Some(h) = me.page.get() {
                        (h.shown)(&run2.slug, bot, home::rows(&after));
                    }
                }
                None
            })
            .await
            .unwrap_or(None);
            if let Some((c, again)) = next {
                let stopped = {
                    let st = run.state.lock();
                    st.stop_requested || self.shutting_down.load(Ordering::SeqCst)
                };
                if !stopped {
                    return self.execute(run, profile, c, again).await;
                }
            }
            Ok(())
        })
    }

    /// The reply can't start, or stopped at a limit: the chat says why and until when
    /// (`error`), and keeps the whole answer with the message that would go on (`accountBlock`). `patch`: what else the
    /// run changed, in the same write: a stop in between would leave the question without its block, and the next
    /// message would go out past it. Blocking.
    fn hold(&self, slug: &str, id: &str, mut patch: Map<String, Value>, mut block: Value, unsent: &str, writer: &Writer) {
        let error = block.get("error").cloned().unwrap_or(Value::Null);
        block["unsent"] = json!(unsent);
        if let Some(m) = block.as_object_mut() {
            writer.mark(m);
        }
        patch.insert("error".into(), error);
        patch.insert("accountBlock".into(), block);
        self.patch(slug, id, patch);
    }

    /// `hold` for what this run answers. `ends`: the limit's end is known and not a guess, so a question of the user goes
    /// on by itself then (`page::goes_on`). Blocking.
    fn hold_till(&self, run: &ActiveChat, patch: Map<String, Value>, mut block: Value, unsent: &str, writer: &Writer, ends: bool) {
        if ends && let Some(token) = self.get(&run.slug, &run.id).and_then(|c| page::own_question(&c, &run.writer, &run.prompt)) {
            block["question"] = token;
        }
        // Which AI stopped it, for when the teammate runs on another one later (`page::moved`): the Chat page's alone.
        if !run.id.starts_with("home") || !self.on_page(&run.slug) {
            block.as_object_mut().map(|b| b.shift_remove("provider"));
        }
        self.hold(&run.slug, &run.id, patch, block, unsent, writer);
    }

    /// The line a chat shows when its reply went on with another Claude account (`accountSwaps`), off the run's task.
    fn account_line(&self, slug: &str, id: &str, at: String, text: String) {
        let (me, slug, id) = (self.arc(), slug.to_string(), id.to_string());
        self.rt.spawn_blocking(move || {
            let Some(chat) = me.get(&slug, &id) else { return };
            let mut swaps = chat.get("accountSwaps").and_then(Value::as_array).cloned().unwrap_or_default();
            swaps.push(json!({ "at": at, "text": text }));
            let from = swaps.len().saturating_sub(50);
            let _ = me.patch(&slug, &id, obj(json!({ "accountSwaps": swaps[from..].to_vec() })));
        });
    }

    /// One event of a chat's run: drafts, the run log, the activity line. Runs on the run's task: no waiting.
    fn on_event(&self, run: &Arc<ActiveChat>, ev: &Value) {
        let (slug, id) = (&run.slug, &run.id);
        let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
        let mut st = run.state.lock();
        match st.draft.feed(ev) {
            Draft::Cleared => {
                st.draft_gen += 1;
                st.draft_timer = false;
                let finished = st.draft.finished.clone();
                drop(st);
                self.emit_draft(run, "", Some(&finished));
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
                    me.emit_draft(&r, &text, None);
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
        // Saved at once, so that it also holds after a crash.
        if run.question.is_some() && !st.acted && used_tool(std::slice::from_ref(ev)) {
            st.acted = true;
            let (me, r) = (self.arc(), run.clone());
            self.rt.spawn_blocking(move || me.mark_acted(&r));
        }
        // Every event, like a ticket's run log: result lines carry the cost today's spend adds up, the rest is the chat
        // as the board keeps it, shown when Claude's own file is gone (`sessions::log_chat`).
        let by = st.sent.read(ev);
        self.append_log_by(slug, id, ev, by);
        if let Some((at, text)) = crate::runloop::account_note::line_of(ev) {
            self.account_line(slug, id, at, text);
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
    /// Err when the chat can't run (one an older ckanban's Telegram front desk made). Blocking.
    pub fn context_spec(&self, slug: &str, id: &str) -> Result<Option<crate::chat::context::ContextSpec>, String> {
        let work = self.works_at(slug, id).slug;
        let (Some(c), Some(profile)) = (self.get(slug, id), self.profile(&work)) else { return Ok(None) };
        // Claude's own `/context` only reads a Claude conversation.
        let talk = self.talk(&work, &c);
        if talk.ai != crate::provider::CLAUDE || talk.missing_owner() {
            return Ok(None);
        }
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        if !self.session_exists(&sid) {
            return Ok(None);
        }
        let mut setup = self.run_setup(slug, &work, &profile, &c, &talk, true)?;
        let cwd = Self::chat_cwd(&c, &profile);
        setup.cwd = cwd.clone().into();
        // Claude-only: the Context panel runs Claude's own `/context` with the chat's command line (`Capabilities::context_panel`).
        let (args, mut env) = crate::provider::claude::launch_options(&setup);
        crate::provider::claude::runner::artifact_env(&mut env, setup.features.artifacts);
        Ok(Some(crate::chat::context::ContextSpec { session_id: sid, cwd, args, env, reported: None }))
    }

    /// The run a message of the chat starts (`runSetup`), without its folder and message: as the teammate it is with
    /// (`talk`: its instructions, model and effort). `slug`: where the chat is saved; `work` and its `profile`: the board
    /// it works on. Blocking.
    #[allow(clippy::too_many_arguments)]
    fn run_setup(&self, slug: &str, work: &str, profile: &Map<String, Value>, c: &Map<String, Value>, talk: &Talk, resume: bool) -> Result<RunSetup, String> {
        // A chat an older ckanban's Telegram front desk made took outside text: it never runs with a chat's rights.
        if js::truthy(c.get("frontDesk")) {
            return Err(FRONT_DESK_GONE.into());
        }
        // The board's saved keys first (read for each run, so a key saved meanwhile reaches the next reply); the board's
        // own variables and the chat's fixed ones win.
        let mut env = match self.key_env.get() {
            Some(f) => f(work),
            None => BTreeMap::new(),
        };
        let key_names: Vec<String> = env.keys().cloned().collect();
        env.extend(self.opts.env.clone());
        let tools = match &self.opts.mcp {
            Some(f) => f(work),
            None => self.tool_set(work),
        };
        let effort = match profile.get("effort").and_then(Value::as_str) {
            Some("ultracode") => Some("xhigh".to_string()),
            Some(e) if !e.is_empty() => Some(e.to_string()),
            _ => None,
        };
        let (name, path) = (profile.get("name").unwrap_or(&Value::Null), profile.get("path").unwrap_or(&Value::Null));
        let mut note = if c.get("trip").is_some_and(|t| t["to"].is_string()) {
            talk::note(&c["trip"], name, slug, path, &self.chats_dir(slug).join(s(c, "id").unwrap_or("")).join("outputs"), &key_names)
        } else if c.contains_key("trip") {
            trip::note(name, slug, path, &self.chats_dir(slug).join(s(c, "id").unwrap_or("")).join("outputs"), &key_names)
        } else {
            format!("{} {}", text::quick_chat_note(name, work, path), text::quick_chat_keys_note(&key_names))
        };
        let row = talk.row.as_ref();
        if let Some(p) = row.and_then(crate::team::presets::own_prompt) {
            note = format!("{note}\n\n{}", text::teammate_note(row.and_then(|r| s(r, "name")).unwrap_or(talk.ai), p));
        }
        let on = row.map(|r| {
            let ais = self.team.get().map(|t| t.ais()).unwrap_or_default();
            run_on(talk.ai, &saved_for(Some(r), &ais), Some(profile), &ais, &talk.name).0
        });
        let sid = s(c, "sessionId").unwrap_or("").to_string();
        let mut setup = RunSetup {
            conversation: Some(if resume { Conversation::Resume(sid) } else { Conversation::New(sid) }),
            instructions: Some(note),
            model: profile.get("model").and_then(Value::as_str).map(str::to_string),
            effort,
            tools: Some(tools),
            identity: Identity { quick_chat: Some(format!("{slug}/{}", s(c, "id").unwrap_or(""))), chat_board: (work != slug).then(|| work.to_string()), ..Default::default() },
            env,
            board: profile.clone(),
            features: Features { chrome: self.chrome_on.get().is_none_or(|f| f(work)), artifacts: crate::provider::artifacts_on(Some(profile)), ultracode: false },
            ..Default::default()
        };
        fit_to_ai(&mut setup, profile, talk.ai, on.as_ref());
        // A side question runs as its ticket's run was launched, under its own identity.
        if let Some(seed) = side::seed(c) {
            seed.apply(&mut setup);
        }
        Ok(setup)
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
        let exe = ckanban_core::this_program_text();
        BoardTools { servers, ckanban: vec![exe, "mcp".into()] }
    }

    /// A run ended: messages that came meanwhile get their own reply, then the chat goes out again. Blocking.
    fn finished(&self, run: &Arc<ActiveChat>) {
        let k = key(&run.slug, &run.id);
        self.trips_unanswered(run);
        let gate = self.gate.lock().clone();
        let pending_restart = (gate.pending)();
        {
            // No gap for another send, handoff or conversion between removal and dispatch.
            let _w = self.writes.lock();
            let mut runs = self.runs.lock();
            if !runs.get(&k).is_some_and(|r| Arc::ptr_eq(r, run)) { return; }
            runs.remove(&k);
            drop(runs);
            self.wake_back(run);
            if !self.shutting_down.load(Ordering::SeqCst) {
                self.trips_dropped(run);
            }
            if !self.shutting_down.load(Ordering::SeqCst) {
                let later = std::mem::take(&mut run.state.lock().later);
                if !later.is_empty() && let Some(c) = self.get(&run.slug, &run.id) {
                    let mut next = (*c).clone();
                    let mut pending = next.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
                    pending.extend(later);
                    next.insert("pending".into(), Value::Array(pending));
                    if !pending_restart && let Some(profile) = self.profile(&run.slug) {
                        self.dispatch(&run.slug, next, profile);
                    } else {
                        self.save(&run.slug, next);
                    }
                }
                // Never past a usage limit from here: that waits for its time (`page_tick`) or the user.
                self.page_next_locked(&run.slug, &run.id, false);
                let (made_way, stop_next) = { let st = run.state.lock(); (st.made_way, st.stop_next) };
                let next = self.runs.lock().get(&k).filter(|_| made_way).cloned();
                if let Some(next) = next {
                    next.state.lock().after = Some(run.reply.clone());
                    if stop_next == Some(true) {
                        self.stop(&run.slug, &run.id);
                    }
                }
            }
        }
        (gate.work_changed)();
        if self.shutting_down.load(Ordering::SeqCst) { return; }
        self.trips_over(&run.slug, &run.id);
        if let Some(bot) = run.id.strip_prefix("home") {
            self.sends_after(&run.slug, bot);
            self.tell_now(&run.slug, bot);
        }
        let hooks: Vec<_> = self.run_ended.lock().clone();
        for f in hooks {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&run.slug, &run.id)));
        }
        if let Some(c) = self.get(&run.slug, &run.id) { self.emit(&run.slug, &c); }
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
        let lease = st.browser_lease.take();
        drop(st);
        if let Some(lease) = lease
            && let Some(board) = self.browser_runs.get().and_then(Weak::upgrade)
            && let Some(b) = &board.browsers
        {
            b.release_lease(&lease);
        }
        self.emit_activity(slug, id, Some("Stopping…"));
    }

    /// `rename`. Blocking.
    pub fn rename(&self, slug: &str, id: &str, title: Option<&str>) -> Result<Value, ChatError> {
        let t = title.map(|t| js::slice16(js::trim(&js::squash_spaces(t)), 0, Some(TITLE_MAX)).to_string()).unwrap_or_default();
        let next = {
            let _w = self.writes.lock();
            if self.making.lock().contains(&key(slug, id)) {
                return fail(409, "This chat is being made into a ticket.");
            }
            let mut c = (*self.get_or_404(slug, id)?).clone();
            c.shift_remove("titleState");
            c.insert("title".into(), if t.is_empty() { Value::Null } else { Value::String(t) });
            self.save(slug, c)
        };
        self.emit(slug, &next);
        Ok(self.view(slug, &next))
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
        tokio::task::spawn_blocking(move || {
            let _w = me.writes.lock();
            if me.making.lock().contains(&key(&s1, &i1)) {
                return fail(409, "This chat is being made into a ticket.");
            }
            let file = me.file(&s1, &i1);
            let dir = me.chats_dir(&s1).join(&i1);
            // Transcripts contain absolute screenshot paths. Keep those paths valid after conversion.
            let chat = me.get_or_404(&s1, &i1)?;
            let linked = s(&chat, "ticketId").is_some_and(|tid| me.ticket_on_board(&s1, tid));
            if !linked && dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                let outputs = dir.join("outputs");
                if let Err(e) = std::fs::remove_dir_all(outputs)
                    && e.kind() != std::io::ErrorKind::NotFound
                {
                    return fail(500, "could not delete the chat screenshots");
                }
                // Preserve any unrelated files alongside outputs.
                let _ = std::fs::remove_dir(dir);
            }
            me.index.wrote(&s1, &i1, || std::fs::remove_file(&file), None).ok();
            for f in [me.chats_dir(&s1).join(format!("{i1}.restarts.json")), me.sent_ids_path(&s1, &i1), me.activity_path(&s1, &i1), me.simplified_path(&s1, &i1), me.side_spend_path(&s1, &i1), me.context_path(&s1, &i1)] {
                let _ = std::fs::remove_file(f);
            }
            Ok(())
        })
        .await.unwrap_or_else(|_| fail(500, "chat deletion failed"))?;
        self.bus.emit_json(json!({ "type": "chat.updated", "profile": slug, "id": id, "chat": null }));
        Ok(())
    }

    /// Board mode stopping: replies in progress are marked so `recover` continues them; every run is stopped. Blocking
    /// (one small file write per reply in progress); it doesn't wait for the runs to end.
    pub fn shutdown(&self) {
        let runs: Vec<Arc<ActiveChat>> = {
            let _w = self.writes.lock();
            self.shutting_down.store(true, Ordering::SeqCst);
            self.runs.lock().values().cloned().collect()
        };
        for run in runs {
            // Same lock order as `send`: the chat's file first, then the run's state.
            let _w = self.writes.lock();
            let mut st = run.state.lock();
            if st.stop_requested {
                continue;
            }
            if run.wake.is_some() {
                // Not carried on: after the start its news are looked at afresh.
                st.wake_again = !st.wake_done;
                drop(st);
                self.wake_back(&run);
                st = run.state.lock();
            } else {
                if let Some(c) = self.get(&run.slug, &run.id) {
                    if let Some(cursor) = run.home_cursor
                        && (home::count(&c) != cursor || js::truthy(c.get("error")))
                    {
                        continue;
                    }
                    let mut c = (*c).clone();
                    let mut pending = c.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
                    pending.extend(st.later.iter().cloned());
                    let mut interrupted = if st.started && !c.contains_key("botId") { json!({}) } else { json!({ "prompt": run.prompt }) };
                    if interrupted.get("prompt").is_some() && let Some(m) = interrupted.as_object_mut() {
                        run.writer.mark(m);
                    }
                    if let Some((face, _)) = &run.recipient {
                        interrupted["face"] = json!(face);
                    }
                    if c.contains_key("botId") {
                        interrupted["worksAt"] = json!({ "board": run.at.slug, "home": run.at.home });
                    }
                    c.insert("interrupted".into(), interrupted);
                    if st.acted {
                        page::set_acted(&mut c, run.question.as_ref());
                    }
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
        self.recover_chats();
        self.recover_homes();
    }

    /// The chats of the list; the teammates' home chats come later (`recover_homes`).
    pub fn recover_chats(&self) {
        self.recover_some(false);
    }

    /// The teammates' home chats: once the Chat page is there (`set_page`), so a reply that goes on gets the page's
    /// texts, and what waits in line goes out.
    pub fn recover_homes(&self) {
        self.drop_lost_homes();
        self.recover_some(true);
        self.page_tick();
    }

    fn recover_some(&self, home: bool) {
        let Ok(profiles) = self.dir.list_profiles() else { return };
        for p in profiles {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            let all = self.index.all(&slug);
            let homes = if home { self.index.interrupted_homes(&slug) } else { Vec::new() };
            for candidate in all.iter().filter(|_| !home).chain(&homes) {
                if !needs_recovery(candidate) {
                    continue;
                }
                let Some(id) = s(candidate, "id") else { continue };
                // Like send, claim and register under the same writer lock. A save
                // since the walk may have changed the prompt or finished the reply.
                let _w = self.writes.lock();
                let Some(c) = self.index.current(&slug, id) else { continue };
                if !needs_recovery(&c) || self.is_running(&slug, id) || self.shutting_down.load(Ordering::SeqCst) {
                    continue;
                }
                if self.making.lock().contains(&key(&slug, id)) { continue; }
                self.dispatch(&slug, (*c).clone(), p.record.0.clone());
            }
        }
    }

    // Caller holds writes through registration. Only deterministic bot homes and
    // rollback boards can safely replay the old unaddressed string format.
    fn dispatch(&self, slug: &str, mut next: Map<String, Value>, profile: Map<String, Value>) {
        if js::truthy(next.get("ticketId")) { return; }
        let talk = self.who(slug).filter(|w| w.personal).map(|w| ai::talk(&next, Some(&w)));
        let available = talk.as_ref().is_none_or(|t| !t.missing_owner());
        let recipient = talk.map(|t| (t.face, t.ai));
        let home = next.contains_key("botId");
        let interrupted = js::truthy(next.get("interrupted"));
        let cut = next.shift_remove("interrupted").filter(|_| interrupted);
        let generated = cut.as_ref().is_some_and(|v| v["prompt"].is_null());
        let was_at = cut.as_ref().and_then(|v| Some(WorksAt { slug: v["worksAt"]["board"].as_str()?.into(), home: v["worksAt"]["home"] == true }));
        let pending = next.shift_remove("pending").unwrap_or_default();
        let mut texts: Vec<(String, Writer)> = Vec::new();
        for item in cut.iter().chain(pending.as_array().into_iter().flatten()) {
            let prompt = item.as_str().or_else(|| item["prompt"].as_str()).unwrap_or(CONTINUE_TEXT);
            let writer = if item.is_object() && item["prompt"].is_null() { By::Board.into() } else { item.as_object().map_or(By::Old.into(), Writer::of) };
            let face = item.get("face").and_then(Value::as_str);
            let matches = match &recipient {
                Some((id, _)) => available && !id.is_empty() && (face == Some(id.as_str()) || home && face.is_none()),
                None => face.is_none(),
            };
            if matches {
                texts.push((prompt.to_owned(), writer));
            } else {
                let held = next.entry("held").or_insert_with(|| json!([]));
                let Some(held) = held.as_array_mut() else { return };
                let mut m = obj(json!({"face":face, "prompt":prompt}));
                writer.mark(&mut m);
                held.push(Value::Object(m));
            }
        }
        if next.contains_key("botId") && !js::truthy(next.get("homePending")) {
            // Older shutdown records have only the queued input. Never
            // promote a generated continuation to an owner message.
            let user = texts.iter().skip(usize::from(generated))
                .map(|(t, _)| t).filter(|t| crate::sessions::markers::user_text(&json!(t)).is_some())
                .cloned().collect::<Vec<_>>().join("\n\n");
            if !user.is_empty() {
                next.insert("homePending".into(), json!({"user":user,"at":now(),"token":text::random_uuid()}));
            }
            next.entry("homeSourceMs").or_insert(json!(0));
        }
        let next = Arc::new(next);
        if let Err(e) = self.write_chat(slug, &next, next.clone()) {
            eprintln!("[board] quick chat {slug}: {}", e.message);
            return;
        }
        if !texts.is_empty() {
            let writer = Writer::join(&texts);
            let prompt = texts.into_iter().map(|(t, _)| t).collect::<Vec<_>>().join("\n\n");
            self.start_run(slug, profile, next, prompt, recipient, writer, None, was_at);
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

    pub(super) const SLUG: &str = "kb";
    const SECRET: &str = "sk_test_VALUE_9f8e7d6c";

    pub(super) fn test_bot(store: &crate::team::bots::Store) -> std::io::Result<String> {
        use crate::team::bots::{Agent, Profile};
        store.initialize()?;
        store.put(store.list(None)?.revision, None, Profile {
            name: "pip".into(), label: "Pip".into(), does: String::new(),
            agent: Agent { provider: "claude".into(), model: None, effort: None },
        }, &[])
    }

    pub(super) fn chats(dir: &Path) -> Arc<QuickChats> {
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
        c
    }

    pub(super) fn chat(c: &QuickChats, id: &str, desk: bool) {
        let mut m = json!({ "id": id, "sessionId": "s-1", "title": null, "firstMessage": "hi", "createdAt": "x", "updatedAt": "x", "started": true, "ticketId": null, "error": null })
            .as_object()
            .cloned()
            .unwrap();
        if desk {
            m.insert("frontDesk".into(), json!({ "chatId": 1 }));
        }
        c.save(SLUG, m);
    }

    fn conversion_board(root: &Path) -> (Arc<QuickChats>, Arc<crate::tickets::writer::Tickets>) {
        use crate::{api::StandIn, core::{Core, Services}, families::Families, git::{landing::Git, ops::mem::MemBoard},
            runloop::board::{RunLoop, RunLoopDeps, RunLoopOptions}, tickets::routes::Writes};
        let c = chats(root);
        let core = Core::new(root, Services::stand_ins());
        let tickets = core.tickets.clone();
        let runs = RunLoop::new(RunLoopDeps {
            root: root.into(), tickets: tickets.clone(), bus: core.bus.clone(),
            families: Families::new(tickets.clone(), core.reads.clone()),
            git: Git::new(root, Arc::new(MemBoard::default())),
            sessions: Arc::new(StandIn), huddles: Arc::new(StandIn), browsers: None,
            devices: Arc::new(StandIn), satellite: Arc::new(StandIn), opts: RunLoopOptions::new("claude"),
        });
        let writes = Writes::new(tickets.clone(), core.reads.clone(), Arc::new(StandIn), Arc::new(|_, _| Ok(vec![])));
        c.set_make_ticket(crate::chat::quick::make_ticket_hook(runs, Arc::new(writes)));
        (c, tickets)
    }

    fn conversion_source(c: &QuickChats) -> String {
        chat(c, "a1", false);
        let m = c.patch(SLUG, "a1", obj(json!({"sessionId": text::random_uuid()}))).unwrap();
        c.append_log(SLUG, "a1", &json!({
            "type": "user", "session_id": m["sessionId"], "uuid": text::random_uuid(), "timestamp": now(),
            "isReplay": true, "parent_tool_use_id": null,
            "message": { "role": "user", "content": [{"type": "text", "text": "hi"}] }
        }));
        QuickChats::ticket_revision(&m)
    }

    #[tokio::test]
    async fn conversion_of_unlinked_history_needs_a_new_reply_after_assignment() {
        let d = tempfile::tempdir().unwrap();
        let (c, tickets) = conversion_board(d.path());
        let id = test_bot(&crate::team::bots::Store::new(d.path())).unwrap();
        c.set_team(Arc::new(crate::team::Team::new(d.path())));
        conversion_source(&c);
        assert_eq!(c.make_ticket(SLUG, "a1", None).unwrap_err().status, 409);
        let face = format!("teammate:{id}");
        let assigned = c.set_ai(SLUG, "a1", &face, Some(&json!(""))).unwrap();
        assert_eq!(assigned["face"], face);
        assert_eq!(c.make_ticket(SLUG, "a1", None).unwrap_err().status, 409);
        assert!(tickets.list(SLUG).tickets.is_empty());
    }

    #[test]
    fn conversion_unwritable_chat_retries_once() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let (c, tickets) = conversion_board(d.path());
        let rev = conversion_source(&c);
        let confirm = || c.confirm_ticket(SLUG, "a1", None, Some(("Edited", "Body", &rev)));
        c.list(SLUG);
        let dir = c.chats_dir(SLUG);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = confirm();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result.err().map(|e| e.status), Some(500));
        assert!(tickets.list(SLUG).tickets.is_empty());
        assert!(c.list(SLUG)[0]["ticketId"].is_null());
        let (ticket, linked) = confirm().unwrap();
        assert_eq!(ticket["id"], linked["ticketId"]);
        assert_eq!(confirm().unwrap_err().status, 409);
        assert_eq!(tickets.list(SLUG).tickets.len(), 1);
    }

    #[test]
    fn conversion_ticket_write_failure_restores_revision() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        let d = tempfile::tempdir().unwrap();
        let (c, tickets) = conversion_board(d.path());
        let rev = conversion_source(&c);
        let target = d.path().join("profiles/kb/tickets");
        std::fs::write(&target, "not a directory").unwrap();
        let edits = Some(("Edited", "Body", rev.as_str()));
        assert_eq!(c.confirm_ticket(SLUG, "a1", None, edits).unwrap_err().status, 500);
        std::fs::remove_file(target).unwrap();
        assert_eq!(QuickChats::ticket_revision(&c.get(SLUG, "a1").unwrap()), rev);
        c.confirm_ticket(SLUG, "a1", None, edits).unwrap();
        assert_eq!(tickets.list(SLUG).tickets.len(), 1);
    }

    #[test]
    fn conversion_refused_after_history_copy() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        let d = tempfile::tempdir().unwrap();
        let (c, tickets) = conversion_board(d.path());
        let rev = conversion_source(&c);
        let source = c.activity_path(SLUG, "a1");
        let log = std::fs::read(&source).unwrap();
        let dir = d.path().join("profiles/kb/tickets");
        struct Refuse(std::path::PathBuf);
        impl crate::tickets::hooks::BoardHooks for Refuse {
            fn place_in_feature(&self, _: &str, _: &mut Map<String, Value>) -> Result<(), String> {
                let staged = std::fs::read_dir(&self.0).unwrap().next().unwrap().unwrap().path();
                assert!(staged.join("activity.jsonl").is_file());
                assert!(!staged.join("ticket.md").exists());
                Err("Feature removed".into())
            }
        }
        tickets.set_hooks(Arc::new(Refuse(dir.clone())));
        let edits = Some(("Edited", "Body", rev.as_str()));
        let err = c.confirm_ticket(SLUG, "a1", Some("t_20260101_abcd"), edits).unwrap_err();
        assert_eq!(err.message, "Feature removed");
        assert!(std::fs::read_dir(dir).unwrap().next().is_none());
        assert_eq!(std::fs::read(source).unwrap(), log);
        assert_eq!(QuickChats::ticket_revision(&c.get(SLUG, "a1").unwrap()), rev);
    }

    #[test]
    fn conversion_link_failure_keeps_paste() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        let d = tempfile::tempdir().unwrap();
        let (c, tickets) = conversion_board(d.path());
        chat(&c, "a1", false); // invalid session
        let name = format!("{}.png", "a".repeat(32));
        let path = d.path().join("attachments").join(&name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"paste").unwrap();
        let body = format!("/api/attachments/{name}");
        let source = c.patch(SLUG, "a1", obj(json!({"firstMessage": body}))).unwrap();
        c.append_log(SLUG, "a1", &json!({
            "type": "user", "session_id": source["sessionId"], "uuid": text::random_uuid(), "timestamp": now(),
            "isReplay": true, "parent_tool_use_id": null,
            "message": { "role": "user", "content": [{"type": "text", "text": body}] }
        }));
        let rev = QuickChats::ticket_revision(&source);
        assert_eq!(c.confirm_ticket(SLUG, "a1", None, Some(("Edited", &body, &rev))).unwrap_err().status, 400);
        assert!(path.is_file());
        assert!(tickets.list(SLUG).tickets.is_empty());
        assert!(c.get(SLUG, "a1").unwrap()["ticketId"].is_null());
    }

    #[test]
    fn conversion_restart_at_publication() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        let d = tempfile::tempdir().unwrap();
        let (c, tickets) = conversion_board(d.path());
        let rev = conversion_source(&c);
        use std::os::unix::fs::PermissionsExt;
        let make = c.make_ticket.lock().clone().unwrap();
        let dir = c.chats_dir(SLUG);
        let path = dir.clone();
        c.set_make_ticket(Arc::new(move |slug, tid, title, body, part, session, fields| {
            let ticket = make(slug, tid, title, body, part, session, fields)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o500)).unwrap();
            Ok(ticket)
        }));
        let edits = Some(("Edited", "Body", rev.as_str()));
        let result = c.confirm_ticket(SLUG, "a1", None, edits);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result.unwrap_err().status, 500);
        let ticket = tickets.list(SLUG).tickets[0].clone();
        assert_eq!(ticket.s("sessionId"), s(&c.get(SLUG, "a1").unwrap(), "sessionId"));
        let (restarted, board) = conversion_board(d.path());
        assert_eq!(restarted.get(SLUG, "a1").unwrap()["ticketId"], ticket.id);
        assert_eq!(restarted.list(SLUG)[0]["ticketId"], ticket.id);
        assert_eq!(restarted.confirm_ticket(SLUG, "a1", None, edits).unwrap_err().status, 409);
        assert_eq!(restarted.make_ticket(SLUG, "a1", None).unwrap_err().status, 409);
        assert_eq!(board.list(SLUG).tickets.len(), 1);
    }

    #[test]
    fn conversion_restart_before_publication() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _guard = rt.enter();
        let d = tempfile::tempdir().unwrap();
        let (c, _) = conversion_board(d.path());
        let rev = conversion_source(&c);
        // Simulate process exit after intent, before ticket.md.
        c.patch(SLUG, "a1", obj(json!({"pendingTicketId": "t_20260101_abcd"}))).unwrap();
        let (restarted, tickets) = conversion_board(d.path());
        let edits = Some(("Edited", "Body", rev.as_str()));
        assert_eq!(QuickChats::ticket_revision(&restarted.get(SLUG, "a1").unwrap()), rev);
        let (ticket, linked) = restarted.confirm_ticket(SLUG, "a1", None, edits).unwrap();
        assert_eq!(ticket["id"], linked["ticketId"]);
        assert_eq!(tickets.list(SLUG).tickets.len(), 1);
    }

    #[tokio::test]
    async fn full_stored_title() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path());
        let line = format!("{} ending", "😀".repeat(85));
        let old = obj(json!({"id":"c_old", "firstMessage":format!("## {line}\nbody"),"title":null}));
        assert_eq!(c.view(SLUG, &old)["title"], line);
    }

    fn note_of(args: &[String]) -> String {
        let i = args.iter().position(|a| a == "--append-system-prompt").expect("a note");
        args[i + 1].clone()
    }

    #[tokio::test]
    async fn a_chat_gets_the_saved_keys_and_their_names_and_an_old_front_desk_chat_never_runs() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path());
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
        // A chat saved by an older ckanban's Telegram front desk still loads, and never runs.
        assert!(c.get(SLUG, "d1").is_some());
        assert_eq!(c.context_spec(SLUG, "d1").unwrap_err(), FRONT_DESK_GONE);
    }

    #[test]
    fn a_chat_on_any_ai_gets_full_access() {
        let profile = json!({ "geminiModel": "gemini-x", "codexModel": "gpt-y", "codexEffort": "low" }).as_object().cloned().unwrap();
        // On Codex: the same access a Claude chat has, on the board's Codex model.
        let mut s = RunSetup::default();
        fit_to_ai(&mut s, &profile, crate::provider::CODEX, None);
        assert!(!s.no_commands);
        assert_eq!((s.model.as_deref(), s.effort.as_deref()), (Some("gpt-y"), Some("low")));
        // As a teammate: its model, and the board's effort where it has none.
        let mut s = RunSetup::default();
        let on = RunOn { ai: crate::provider::CODEX, model: Some("gpt-z".into()), effort: None };
        fit_to_ai(&mut s, &profile, crate::provider::CODEX, Some(&on));
        assert_eq!((s.model.as_deref(), s.effort.as_deref()), (Some("gpt-z"), Some("low")));
    }

    /// The board's teammates: Claude's own ("Momo"), and `rex`, once called `qa`, on account B.
    fn with_team(dir: &Path, c: &QuickChats) {
        let rows = json!([
            { "name": "claude", "prompt": crate::team::presets::AI_PROMPT, "label": "Momo", "provider": "claude", "aiOf": "claude", "effort": "low" },
            { "name": "rex", "prompt": "Check every sum twice.", "label": "Rex", "provider": "claude", "model": "opus", "effort": "high", "account": "b", "renamedFrom": [{ "name": "qa", "at": "2026-12-10T00:00:00.000Z" }] },
        ]);
        std::fs::write(dir.join("huddle-presets.json"), rows.to_string()).unwrap();
        std::fs::write(dir.join(crate::team::moving::MOVED_FILE), json!({ "at": "x" }).to_string()).unwrap();
        let registry = dir.join("bots-v1/active");
        std::fs::create_dir_all(&registry).unwrap();
        std::fs::write(registry.join("index.json"), json!({"version":1,"revision":1,"enabled":false,"upgraded":false,"bots":[]}).to_string()).unwrap();
        c.set_team(Arc::new(crate::team::Team::new(dir)));
    }


    #[tokio::test]
    async fn chats_of_both_accounts_are_one_list_newest_first_and_a_deleted_teammates_chats_stay() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path());
        with_team(dir.path(), &c);
        for (i, f) in [
            json!({}),
            json!({ "ai": "claude:default" }),
            json!({ "ai": "claude:b" }),
            json!({ "ai": "claude:gone" }),
            json!({ "ai": "codex" }),
            json!({ "teammate": "qa", "teammateAt": "2026-12-09T00:00:00.000Z", "teammateLabel": "QA" }),
            json!({ "teammate": "old", "teammateAt": "2026-12-09T00:00:00.000Z", "teammateLabel": "Old friend" }),
        ]
        .into_iter()
        .enumerate()
        {
            let id = format!("c{i}");
            chat(&c, &id, false);
            c.patch(SLUG, &id, obj(f));
            c.patch(SLUG, &id, obj(json!({ "updatedAt": format!("2026-12-1{i}T00:00:00.000Z") })));
        }
        let ids = |face: &str| c.list_on(SLUG, Some(face)).iter().map(|c| s(c, "id").unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids("claude"), ["c6", "c3", "c2", "c1", "c0"]);
        assert_eq!(ids("claude:b"), ids("claude"), "an id of an older page");
        assert_eq!(ids("codex"), ["c4"]);
        assert_eq!(ids("teammate:rex"), ["c5"], "renamed since");
        assert_eq!(ids("teammate:qa"), ["c5"]);
        // A page at a time.
        let (page, next) = c.page_on(SLUG, 2.0, None, Some("claude"));
        assert_eq!(page.len(), 2);
        let (page, _) = c.page_on(SLUG, 2.0, next.as_deref(), Some("claude"));
        assert_eq!(page.iter().map(|c| s(c, "id").unwrap()).collect::<Vec<_>>(), ["c2", "c1"]);
        let v = c.view(SLUG, &c.get(SLUG, "c6").unwrap());
        assert_eq!((&v["face"], &v["goneTeammate"]), (&json!("claude"), &json!("Old friend")));
        assert_eq!(c.view(SLUG, &c.get(SLUG, "c5").unwrap())["face"], "teammate:rex");
    }

    #[tokio::test]
    async fn a_chat_with_a_teammate_runs_with_its_words_model_effort_and_memory() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path());
        with_team(dir.path(), &c);
        chat(&c, "a1", false);
        c.patch(SLUG, "a1", obj(json!({ "teammate": "rex", "teammateAt": "2026-12-12T00:00:00.000Z", "teammateLabel": "Rex" })));
        let spec = c.context_spec(SLUG, "a1").unwrap().unwrap();
        let after = |flag: &str| spec.args.iter().position(|a| a == flag).map(|i| spec.args[i + 1].clone());
        assert!(note_of(&spec.args).contains("Check every sum twice."));
        assert_eq!((after("--model").as_deref(), after("--effort").as_deref()), (Some("opus"), Some("high")));
        // Claude's own chat has no words of another teammate.
        chat(&c, "a2", false);
        let spec = c.context_spec(SLUG, "a2").unwrap().unwrap();
        assert!(!note_of(&spec.args).contains("Check every sum twice."));
        let effort = spec.args.iter().position(|a| a == "--effort").map(|i| spec.args[i + 1].clone());
        assert_eq!(effort.as_deref(), Some("low"));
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
        let c = chats(dir.path());
        chat(&c, "a1", false);
        chat(&c, "d1", true);
        // Hold the resume message as a restart would, so no run starts in the test.
        c.shutting_down.store(true, Ordering::SeqCst);
        let e = entries();
        let keys = json!({ "keys": { "SENTRY_AUTH_TOKEN": "v-123", "NOT_ASKED": "zzz" } });
        assert_eq!(c.answer_key_box(SLUG, "d1", "tu_keys", &keys, &e).unwrap_err().status, 403, "never an old front desk chat");
        assert_eq!(c.answer_key_box(SLUG, "nope", "tu_keys", &keys, &e).unwrap_err().status, 404);
        assert_eq!(c.answer_key_box(SLUG, "a1", "tu_none", &keys, &e).unwrap_err().status, 404);
        assert_eq!(c.answer_key_box(SLUG, "a1", "", &keys, &e).unwrap_err().status, 400);
        assert_eq!(c.answer_key_box(SLUG, "a1", "tu_keys", &json!({ "keys": { "SENTRY_AUTH_TOKEN": " " } }), &e).unwrap_err().status, 400);
        let v = c.answer_key_box(SLUG, "a1", "tu_keys", &keys, &e).unwrap();
        assert_eq!(v["keyCards"]["tu_keys"]["saved"], json!(["SENTRY_AUTH_TOKEN"]), "only the names the box asked for");
        assert!(!v.to_string().contains("v-123"));
        assert_eq!(c.answer_key_box(SLUG, "a1", "tu_keys", &keys, &e).unwrap_err().status, 409, "answered once");
        let held = c.get(SLUG, "a1").unwrap();
        let msg = held["pending"][0]["prompt"].as_str().unwrap();
        assert_eq!(held["pending"][0]["by"], "board");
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
        assert!(held["pending"][1]["prompt"].as_str().unwrap().contains("\nI skipped connecting Gmail."));
        // "I'll do it myself" saves nothing and still resumes.
        chat(&c, "a2", false);
        let v = c.answer_key_box(SLUG, "a2", "tu_keys", &json!({ "self": true }), &e).unwrap();
        assert_eq!(v["keyCards"]["tu_keys"]["self"], true);
        // Every resume message is the board's, hidden from the chat (and from all that counts the user's messages).
        for m in c.get(SLUG, "a1").unwrap()["pending"].as_array().unwrap().iter().chain(c.get(SLUG, "a2").unwrap()["pending"].as_array().unwrap()) {
            let m = m["prompt"].as_str().unwrap();
            assert!(m.contains(r#"hidden="resume""#), "{m}");
            assert_eq!(crate::sessions::markers::user_text(&json!(m)), None, "{m}");
        }
    }

    #[tokio::test]
    async fn a_box_answer_when_claude_is_out_starts_no_run_and_says_until_when() {
        let dir = tempfile::tempdir().unwrap();
        let soon = now_ms() + 3_600_000.0;
        std::fs::write(dir.path().join("usage-last.json"), json!({"last":{"windows":[{"percent":100,"resetsAt":iso(soon)}]}}).to_string()).unwrap();
        let c = chats(dir.path());
        with_team(dir.path(), &c);
        let e = entries();
        chat(&c, "a1", false);
        // Made when A had its own face.
        c.patch(SLUG, "a1", obj(json!({ "ai": "claude:default" })));
        c.answer_key_box(SLUG, "a1", "tu_keys", &json!({ "self": true }), &e).unwrap();
        c.idle().await;
        let got = c.get(SLUG, "a1").unwrap();
        let block = got.get("accountBlock").unwrap_or_else(|| panic!("a run started anyway, error: {:?}", got.get("error")));
        assert_eq!((&block["code"], &block["ai"], &block["until"]), (&json!("account-out"), &json!("claude"), &json!(iso(soon))));
        assert!(got["error"].as_str().unwrap().starts_with("Momo is resting: it is out of usage until "), "{}", got["error"]);
        assert_eq!(got["error"], block["error"]);
        assert!(block["unsent"].as_str().unwrap().contains(r#"hidden="resume""#), "the message not sent");
        // The next message clears it.
        c.shutting_down.store(true, Ordering::SeqCst);
        c.send(SLUG, Some("a1"), "again").unwrap();
        let got = c.get(SLUG, "a1").unwrap();
        assert!(got.get("accountBlock").is_none() && got["error"].is_null());
        // "Try again" on one from before writers were kept: nobody knows whose it was, so its line gets no mark.
        chat(&c, "o1", false);
        c.patch(SLUG, "o1", obj(json!({ "accountBlock": { "code": "account-out", "unsent": "old words" } })));
        c.send_with(SLUG, Some("o1"), "old words", None, false, false, None, By::Button.into()).unwrap();
        assert_eq!(c.get(SLUG, "o1").unwrap()["pending"][0].get("by"), None);
        std::fs::remove_file(dir.path().join("usage-last.json")).unwrap();
        chat(&c, "r1", false);
        c.patch(SLUG, "r1", obj(json!({ "teammate": "rex", "teammateAt": "2026-12-12T00:00:00.000Z" })));
        assert!(c.chat_block(SLUG, &c.get(SLUG, "a1").unwrap()).is_none());
        assert!(c.chat_block(SLUG, &c.get(SLUG, "r1").unwrap()).is_none());
    }

    #[tokio::test]
    async fn a_message_while_the_connect_box_waits_closes_it_and_a_late_answer_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let c = chats(dir.path());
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

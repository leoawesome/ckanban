//! `Board`'s run loop (`src/board/board.ts`): `chat`, `start`, `begin`, `execute`, `drainQueue`, `endStatus`,
//! `executeOnce`, `dropRun`, the end of a run. The other parts of the loop are `impl RunLoop` blocks in the files
//! next to this one, named like Bun's (`queue.rs` is `board-queue.ts`, ...).
//!
//! Threads and locks (plan 2.1): `decide` is held while a choice is made and acted on (Bun's run-to-completion
//! between awaits: "is it running? then start it"), on the caller's thread; ticket writes happen under it, but never a
//! wait for a run's end, `Tickets::update`/`create` (their hooks call back in) or an await. `state` and each run's
//! `st` are held only for a few field reads or writes, never across a ticket write: a write sends `ticket.updated`,
//! whose view asks `is_running` and `holds_slot`. The calls here are blocking (file writes): async code calls them
//! through `spawn_blocking`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};

use futures_util::future::BoxFuture;
use parking_lot::{Mutex, ReentrantMutex};
use serde_json::{Map, Value, json};
use tokio::sync::watch;

use super::rules::{self, ONE_SESSION_MOVED, ONE_SESSION_STOPPED, THINKING_LINE};
use super::types::{Chat, ChatOptions};
use crate::api::{DeviceInfo, HuddleInfo, Satellite, SessionInfo};
use crate::browsers::Browsers;
use crate::bus::Bus;
use crate::families::Families;
use crate::git::landing::Git;
use crate::index::ticket::Tk;
use crate::provider::{Provider, RunHandle};
use crate::tickets::writer::{RUN_SETTINGS, Refusal, TextMask, Tickets};

/// What went wrong for the caller: Bun's `ConflictError` is 409, `StillRefused` 410 (never sent),
/// any other `Error` 500 unless a route says otherwise.
#[derive(Debug, Clone, PartialEq)]
pub struct RunError {
    pub status: u16,
    pub message: String,
}

impl RunError {
    pub fn conflict(m: impl Into<String>) -> Self {
        RunError { status: 409, message: m.into() }
    }
    pub fn other(m: impl Into<String>) -> Self {
        RunError { status: 500, message: m.into() }
    }
    pub fn still() -> Self {
        RunError { status: 410, message: "not taking this message any more".into() }
    }
    pub fn is_conflict(&self) -> bool {
        self.status == 409
    }
}

impl From<Refusal> for RunError {
    fn from((status, message): Refusal) -> Self {
        RunError { status, message }
    }
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// What a run spent: its own messages plus its workflows' helper agents (`RunSpend`).
#[derive(Default)]
pub struct RunSpend {
    pub main: HashMap<String, f64>,
    pub main_order: Vec<String>,
    pub workflow_dirs: Vec<String>,
    pub files: HashMap<PathBuf, (String, f64)>,
}

/// What a run said at its end, for Look around's activity (`look.rs`).
#[derive(Clone, Debug, Default)]
pub struct RunEnd {
    pub summary: String,
    pub acted: Vec<String>,
    pub cost: f64,
}

/// A run's state that changes while it runs (`ActiveRun` fields other than the board and ticket).
#[derive(Default)]
pub struct RunSt {
    pub handle: Option<Arc<RunHandle>>,
    /// The ticket's AI settings (`RUN_SETTINGS`) as this turn started with them. They can be saved while it works;
    /// everything the turn starts (its process, a second try, its done check's fix) reads these (`run_ticket`), and
    /// the next turn takes what is saved then (`keep_settings`). None: not taken yet.
    pub settings: Option<Map<String, Value>>,
    /// Status to land on when the run ends because the user moved the card.
    pub target_status: Option<String>,
    /// The run asked to move its card once the reply is over.
    pub self_move: Option<String>,
    pub start_request: Value,
    /// A queued user turn supersedes earlier permission even before delivery.
    pub latest_user_turn: Option<String>,
    /// A quiet schedule's run found nothing: (summary, cost) once it is over.
    pub quiet_end: Option<(String, f64)>,
    /// Kept only for a ticket of Look around.
    pub end: Option<RunEnd>,
    /// Its last turn with a result ended asking the user something.
    pub asked: bool,
    /// Its card was in Done when the run ended (`after_run`), before the user could move it there after the run, or the
    /// run's own move put it there (`apply_self_move`).
    pub ended_in_done: bool,
    pub stop_requested: bool,
    /// Its ticket is being deleted: its end doesn't wait for room on a full disk (`room.rs`).
    pub deleting: bool,
    /// Its task runs (`execute`): the task's end unregisters it.
    pub started: bool,
    pub chat: Option<Chat>,
    pub retried: bool,
    pub spend: Option<Arc<Mutex<RunSpend>>>,
    pub restart_requested: bool,
    pub user_steered: bool,
    /// The user asked for what this turn does: it answers their message, or carries on a run that did (`note_asked`).
    pub user_asked: bool,
    pub steer_starts_work: bool,
    /// Queued messages written to this claude process (id, the text it was given), in order.
    pub in_flight: Vec<(String, String)>,
    /// What this claude process was given and hasn't read yet, with who wrote it.
    pub sent: super::writer::Sent,
    pub prompt_msg_id: Option<String>,
    /// Chat guests' answers sent to this process and not read yet: the message that carries them (None: the prompt)
    /// and their turn ids (`guest.rs`). Marked as delivered once the AI read that message; dropped with the process.
    pub guest_notes: Vec<(Option<String>, Vec<String>)>,
    /// Reply text streaming in right now.
    pub draft: String,
    pub status_eligible: bool,
    pub nudged: bool,
    /// A turn of this run hit the usage limit and waits for its reset: no queued message or status nudge follows it
    /// on the same out-of-usage account (each would hit the limit again).
    pub limit_hit: bool,
    /// The run failed because its AI still held the conversation elsewhere (`Provider::held_elsewhere`): its queued
    /// messages stay queued, so they go out with the next run.
    pub keep_queued: bool,
    /// Its end put its board in `State::ending` (taken out again once the end is over, even if the end panicked).
    pub ending: bool,
    /// The done check running now: notified to stop it (Stop on the ticket, shutdown).
    pub check_abort: Option<Arc<tokio::sync::Notify>>,
    /// The attempt that just ended changed files (worked out before `finish`, only on boards with a done check).
    pub check_changed: bool,
    /// When this run's turn began (ms), for a chat guest's "changed this turn" list (`guest.rs`); 0: not yet.
    pub turn_started_ms: f64,
    /// HEAD when this run's turn began (None: a plain folder, or no commit yet).
    pub head_at_start: Option<String>,
    /// How its process was launched, for a side question (`aside.rs`). None: not launched yet.
    pub side_seed: Option<super::aside::SideSeed>,
}

pub struct ActiveRun {
    pub slug: String,
    pub id: String,
    /// A main ticket's run: it can't edit files, holds no slot, never waits on the folder.
    pub no_edit: bool,
    pub st: Mutex<RunSt>,
    pub done: watch::Sender<bool>,
}

impl ActiveRun {
    /// Waits until the run's task has ended (`run.promise`).
    pub async fn finished(&self) {
        let mut rx = self.done.subscribe();
        let _ = rx.wait_for(|d| *d).await;
    }
    pub fn chat(&self) -> Option<Chat> {
        self.st.lock().chat.clone()
    }
}

/// `t` with these AI settings in place of its own (one that isn't in `kept` wasn't set).
pub(super) fn with_settings(t: Arc<Tk>, kept: Option<&Map<String, Value>>) -> Arc<Tk> {
    let Some(kept) = kept.filter(|k| RUN_SETTINGS.iter().any(|x| k.get(*x) != t.get(x))) else { return t };
    let mut json = t.json.clone();
    for k in RUN_SETTINGS {
        match kept.get(k) {
            Some(v) => json.insert(k.into(), v.clone()),
            None => json.shift_remove(k),
        };
    }
    Arc::new(Tk { json, ..(*t).clone() })
}

/// A wanted restart: asked for at `since_ms`; past `hold_at_ms` without a quiet moment it holds new work.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RestartWant {
    pub since_ms: f64,
    pub hold_at_ms: f64,
}

/// The board's state the loop keeps (`Board` fields).
#[derive(Default)]
pub struct State {
    pub runs: HashMap<String, Arc<ActiveRun>>,
    /// Ready tickets whose Look around permission is being checked outside the decision lock.
    checking_design: HashSet<String>,
    pub shutting_down: bool,
    /// The restart holds new work (the backstop, or Restart now): nothing new starts except replies to the user.
    pub restart_pending: bool,
    /// A restart is wanted (`POST /api/restart`): when it was asked for, and when its quiet wait ends.
    pub restart_want: Option<RestartWant>,
    /// Restart now went ahead: a quiet wait still going stops.
    pub restart_fired: bool,
    /// Boards of runs taken out of `runs` whose end (`after_run`: move on done, dispatch, plan wakes) is still going:
    /// a restart counts them as active, so it can't cut that end short.
    pub ending: Vec<String>,
    /// Per ticket: the last form answer taken and when (`recentAnswers`).
    pub recent_answers: HashMap<String, (String, f64)>,
    /// Latest live progress of each workflow by "slug/id/toolUseId" (`workflowLive`).
    pub workflow_live: HashMap<String, Value>,
    /// Tickets with a rewind, undo or fork under way (R7b fills it).
    pub rewinding: HashSet<String>,
    /// Folders (by path) where version history is being turned on: no ticket starts editing them in place meanwhile.
    pub switching: HashSet<String>,
    /// Runs editing a folder without version history in place, with a snapshot to undo them, by folder (`undo.rs`).
    pub undo_live: HashMap<String, Vec<super::undo::UndoLive>>,
    /// Snapshots being undone or redone now (never pruned meanwhile).
    pub undo_busy: HashSet<String>,
}

/// The board's saved keys as a run's environment.
pub type KeyEnv = Arc<dyn Fn(&str) -> BTreeMap<String, String> + Send + Sync>;
/// Lists the board of each piece of other work a restart waits for.
pub type BusyList = Arc<dyn Fn() -> Vec<String> + Send + Sync>;
/// Lists other work going on now, in the form of `RunLoop::active_list`.
pub type WorkList = Arc<dyn Fn() -> Vec<Value> + Send + Sync>;
/// What an ask_ticket fork tells its asker when a restart cuts it off.
pub type CutOff = Arc<dyn Fn() + Send + Sync>;

/// What the loop is built with (`BoardOptions` and the board's services).
#[derive(Clone)]
pub struct RunLoopOptions {
    pub claude_bin: String,
    /// Pause before the one automatic retry after a passing API error.
    pub retry_delay_ms: u64,
    /// How often a run that ends on a full disk looks for room again (`room.rs`).
    pub room_wait_ms: u64,
    /// How often a schedule's ticket tries again while the online copy can't be reached (`online_wait.rs`).
    pub online_retry_ms: f64,
    /// Stall watchdog time, overriding the board's stallMinutes (tests).
    pub stall_ms: Option<u64>,
    /// How long ask_ticket waits for an answer.
    pub ask_timeout_ms: u64,
    /// The board's saved keys as a run's environment (`boardKeyEnv`).
    pub key_env: KeyEnv,
    /// `maskSaved` (plain text).
    pub mask: TextMask,
    /// `maskSavedJson` (JSON text).
    pub mask_json: TextMask,
    /// The clock for limits and follow-ups (ms since the epoch).
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
    /// GitHub, for the pull requests follow-ups wait for (tests give their own).
    pub gh: Arc<dyn crate::git::pr::Gh>,
    /// The command a run's MCP config starts the board's tools with (this program's `mcp`).
    pub mcp_argv: Vec<String>,
    /// The board tools' fingerprint (`toolsVersion`); None: unknown, nothing noted.
    pub tools_version: Option<String>,
    /// The ckanban connection list for runs (claims and the server's offer; none until the server sets it).
    pub connections: Arc<crate::runs::connections::Connections>,
}

impl RunLoopOptions {
    pub fn new(claude_bin: impl Into<String>) -> Self {
        let exe = ckanban_core::this_program_text();
        RunLoopOptions {
            claude_bin: claude_bin.into(),
            retry_delay_ms: crate::runs::retry::RETRY_DELAY_MS,
            room_wait_ms: super::room::ROOM_WAIT_MS,
            online_retry_ms: super::online_wait::RETRY_MS,
            stall_ms: None,
            ask_timeout_ms: 5 * 60_000,
            key_env: Arc::new(|_| BTreeMap::new()),
            mask: Arc::new(|s: &str| s.to_string()),
            mask_json: Arc::new(|s: &str| s.to_string()),
            now: Arc::new(|| ckanban_core::time::now_ms() as f64),
            gh: Arc::new(crate::git::pr::GhCli),
            mcp_argv: vec![exe, "mcp".into()],
            tools_version: None,
            connections: crate::runs::connections::Connections::new(),
        }
    }

    /// From the environment, as the daemon reads it: `CKANBAN_CLAUDE_BIN` (else `claude`), `CKANBAN_ONLINE_RETRY_MS`
    /// (tests).
    pub fn from_env() -> Self {
        let mut o = RunLoopOptions::new(std::env::var("CKANBAN_CLAUDE_BIN").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "claude".into()));
        if let Some(ms) = std::env::var("CKANBAN_ONLINE_RETRY_MS").ok().and_then(|v| v.parse::<f64>().ok()).filter(|n| *n > 0.0) {
            o.online_retry_ms = ms;
        }
        o
    }
}

/// The services the loop calls.
pub struct RunLoopDeps {
    pub root: PathBuf,
    pub tickets: Arc<Tickets>,
    pub bus: Arc<Bus>,
    pub families: Arc<Families>,
    pub git: Arc<Git>,
    pub sessions: Arc<dyn SessionInfo>,
    pub huddles: Arc<dyn HuddleInfo>,
    pub browsers: Option<Arc<Browsers>>,
    pub devices: Arc<dyn DeviceInfo>,
    pub satellite: Arc<dyn Satellite>,
    pub opts: RunLoopOptions,
}

/// Called after each run of a ticket ends (`onRunEnd`).
pub type RunEnded = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct RunLoop {
    pub(super) me: Weak<RunLoop>,
    /// When this board started (ms): a follow-up that waits for a restart is over once this is later than its start.
    pub(super) started_ms: f64,
    /// When a look at the pull request each ticket's follow-up waits for last answered (ms), by ticket key; only recent
    /// ones are kept.
    pub(super) pr_looks: Mutex<HashMap<String, f64>>,
    pub root: PathBuf,
    pub tickets: Arc<Tickets>,
    pub bus: Arc<Bus>,
    pub families: Arc<Families>,
    pub git: Arc<Git>,
    pub sessions: Arc<dyn SessionInfo>,
    pub huddles: Arc<dyn HuddleInfo>,
    pub browsers: Option<Arc<Browsers>>,
    pub devices: Arc<dyn DeviceInfo>,
    pub satellite: Arc<dyn Satellite>,
    pub opts: RunLoopOptions,
    /// Claude Code (as `opts.claude_bin`): the AI of every run that stays Claude (ask_ticket, huddle helpers) and of
    /// the board's checks that don't belong to one ticket.
    pub provider: Arc<dyn Provider>,
    /// The AIs ticket runs can use, by id: each run takes the one its ticket resolves to (`run_provider`).
    pub providers: crate::provider::Providers,
    pub(crate) rt: tokio::runtime::Handle,
    pub(crate) state: Mutex<State>,
    pub(crate) decide: ReentrantMutex<()>,
    /// Other work a restart waits for (huddle agents mid-turn, quick chats), by board, repeats included.
    pub(super) restart_busy: Mutex<Vec<BusyList>>,
    /// The quick chats and huddle teammates that work now, as `active_list` gives them.
    pub(super) working: Mutex<Vec<WorkList>>,
    pub(super) run_ended: Mutex<Vec<RunEnded>>,
    /// The features working now or a moment ago (`feature_time.rs`).
    pub(super) features_seen: Mutex<super::feature_time::Seen>,
    /// Running ask_ticket forks with what to tell their asker if a restart cuts them off.
    pub(super) asks: Mutex<Vec<(Arc<RunHandle>, CutOff, Option<(String, String)>)>>,
    /// Runs as each attempt's activity log number (`runCount + 1` at the start of a work run).
    pub(super) versions: crate::runs::model_versions::ModelVersions,
    /// The size at which chats really get summarised, for the Context panel.
    pub(crate) compact_sizes: Arc<crate::runs::compact_size::CompactSizes>,
    pub(super) digests: Arc<crate::runs::activity_digest::ActivityDigests>,
    /// R6's view of the board, for the PR routes.
    pub(super) ops: std::sync::OnceLock<Arc<dyn crate::git::ops::BoardOps>>,
    /// R12's "What we did before" block for a ticket's first prompt (recall, learned rules, project lessons).
    pub(super) recall: std::sync::OnceLock<Recall>,
    /// What the AI of a ticket shared by link is told about its colleagues, set by board mode.
    pub(super) share_hint: std::sync::OnceLock<ShareHint>,
    /// R10: a schedule's ticket's prompt context and a quiet run's history line.
    pub(super) schedules: std::sync::OnceLock<Arc<dyn ScheduleHooks>>,
    /// P1b: a Mac-only notice (title, body, the link a click opens), set by board mode once the helper's channels
    /// exist (a plan done).
    pub(super) mac_only: std::sync::OnceLock<MacOnly>,
    /// Told each time the user sends a ticket message themselves (the helper's "were they awake"), set by board mode.
    pub(super) user_typed: std::sync::OnceLock<Arc<dyn Fn() + Send + Sync>>,
    /// `/api/providers`' kept probe (each AI installed and signed in), for the hand-off (set by board mode).
    pub(super) catalog: std::sync::OnceLock<Arc<crate::provider::catalog::Catalog>>,
    /// The board's teammates, for chat guests (`@reviewer`); set by board mode.
    pub(super) team: std::sync::OnceLock<Arc<crate::team::Team>>,
    /// Who can work now, as last worked out (`teammate.rs`).
    pub(super) work_now: Mutex<Option<(super::teammate::WorkKey, Arc<super::teammate::WorkNow>)>>,
    /// Chat guests working or waiting, by `<board>/<ticket>/<guest>` (`guest.rs`).
    pub(super) guest_jobs: Mutex<HashMap<String, super::guest::Slot>>,
    /// The boards being deleted now (`closing.rs`): nothing starts there.
    pub(super) closing: Mutex<std::collections::HashSet<String>>,
    /// The latest try of each ticket that waits for the online copy, by "slug/id" (`online_wait.rs`).
    pub(super) online_tries: Mutex<HashMap<String, super::online_wait::Try>>,
    /// The tickets with an approved message on its way to their AI (`send_cards.rs`).
    pub(super) send_due: super::send_cards::Due,
}

/// A notice only on this Mac: (title, body, board, ticket a click opens).
pub type MacOnly = Arc<dyn Fn(&str, &str, &str, &str) + Send + Sync>;

/// R12's recall: the block a run's first prompt gets for a ticket of a board ("" for none). The flag is false for a run
/// nobody talks to (an unattended tool ticket), which gets less of it; the last is the AI it runs on. Blocking.
pub type Recall = Arc<dyn Fn(&str, &Map<String, Value>, bool, &str) -> String + Send + Sync>;

/// The line for a run on a ticket (board, id) that colleagues read along on; None when it isn't shared.
pub type ShareHint = Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;

/// What runs need from the scheduler (R10). Blocking.
pub trait ScheduleHooks: Send + Sync {
    /// `scheduleContext`: which schedule a schedule's ticket comes from, and for a quiet one what it raised that is
    /// still open.
    fn context(&self, slug: &str, t: &Tk) -> Option<crate::prompts::types::ScheduleRef>;
    /// A quiet run's ticket was removed (`endQuietly`): its history line and its cost in today's spend.
    fn quiet_ended(&self, slug: &str, schedule_id: &str, ticket_id: &str, summary: &str, cost_usd: f64);
}

/// A JSON object from `json!({...})`.
pub fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

pub fn now_iso() -> String {
    crate::tickets::writer::now()
}

/// `crypto.randomUUID()`.
pub fn uuid() -> String {
    crate::git::landing::random_uuid()
}

/// A field as text.
pub fn ts<'a>(t: &'a Tk, k: &str) -> Option<&'a str> {
    t.s(k).filter(|s| !s.is_empty())
}

/// `t.error?.startsWith("corrupt")`.
pub fn corrupt(t: &Tk) -> bool {
    t.corrupt || t.s("error").is_some_and(|e| e.starts_with("corrupt"))
}

/// The ticket's queued messages (`queued ?? []`).
pub fn queued_of(t: &Tk) -> Vec<Map<String, Value>> {
    t.get("queued").and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.as_object().cloned()).collect()).unwrap_or_default()
}

pub fn msg_id(m: &Map<String, Value>) -> &str {
    m.get("id").and_then(Value::as_str).unwrap_or("")
}

pub fn msg_state(m: &Map<String, Value>) -> &str {
    m.get("state").and_then(Value::as_str).unwrap_or("")
}

impl RunSt {
    pub(super) fn withdraw_start(&mut self) -> Value {
        if self.self_move.as_deref() == Some("ready") {
            self.self_move = None;
        }
        self.steer_starts_work = false;
        self.start_request.take()
    }
}

impl RunLoop {
    pub fn new(d: RunLoopDeps) -> Arc<RunLoop> {
        let versions = crate::runs::model_versions::ModelVersions::new(Some(d.root.join("model-versions.json")));
        let compact_sizes = Arc::new(crate::runs::compact_size::CompactSizes::new(Some(d.root.join("compact-sizes.json"))));
        let providers = crate::provider::Providers::new(d.opts.claude_bin.clone());
        let provider: Arc<dyn Provider> = providers.claude();
        Arc::new_cyclic(|me| RunLoop {
            me: me.clone(),
            started_ms: (d.opts.now)(),
            pr_looks: Default::default(),
            root: d.root,
            tickets: d.tickets,
            bus: d.bus,
            families: d.families,
            git: d.git,
            sessions: d.sessions,
            huddles: d.huddles,
            browsers: d.browsers,
            devices: d.devices,
            satellite: d.satellite,
            opts: d.opts,
            provider,
            providers,
            rt: tokio::runtime::Handle::current(),
            state: Mutex::new(State::default()),
            decide: ReentrantMutex::new(()),
            restart_busy: Mutex::new(Vec::new()),
            working: Mutex::new(Vec::new()),
            run_ended: Mutex::new(Vec::new()),
            features_seen: Mutex::new(None),
            asks: Mutex::new(Vec::new()),
            versions,
            compact_sizes,
            digests: crate::runs::activity_digest::ActivityDigests::new(),
            ops: std::sync::OnceLock::new(),
            recall: std::sync::OnceLock::new(),
            share_hint: std::sync::OnceLock::new(),
            schedules: std::sync::OnceLock::new(),
            mac_only: std::sync::OnceLock::new(),
            user_typed: std::sync::OnceLock::new(),
            catalog: std::sync::OnceLock::new(),
            team: std::sync::OnceLock::new(),
            guest_jobs: Mutex::new(HashMap::new()),
            closing: Mutex::default(),
            online_tries: Mutex::new(HashMap::new()),
            send_due: Default::default(),
            work_now: Mutex::new(None),
        })
    }

    /// The AI a run of ticket `id` uses: its conversation's, else its own, else what it inherits
    /// (`Tickets::provider_of`). Err: plain words for the card (an AI the board doesn't have yet). Blocking.
    pub fn run_provider(&self, slug: &str, id: &str) -> Result<Arc<dyn Provider>, String> {
        let Some(t) = self.get(slug, id) else { return Ok(self.provider.clone()) };
        let profile = self.profile(slug);
        self.check_owner(slug, &t, profile.as_ref())?;
        self.providers.for_run(&self.tickets.provider_of(slug, &t, profile.as_ref()))
    }

    /// Takes the ticket's AI settings for the turn that begins. Called under `decide`, as a save of them is, so each
    /// save counts either for this whole turn or from the next one.
    fn keep_settings(&self, run: &ActiveRun) {
        let Some(t) = self.get(&run.slug, &run.id) else { return };
        // A teammate whose AI changed brings its new settings with its first conversation (`desk_mark`).
        let change = self.who(&run.slug).and_then(|w| crate::index::desk::agent_change(&t, &w)).unwrap_or_default();
        let kept = RUN_SETTINGS.iter().filter_map(|k| change.get(*k).or_else(|| t.get(k)).map(|v| (k.to_string(), v.clone()))).collect();
        run.st.lock().settings = Some(kept);
    }

    /// The ticket as its working turn sees it: the file as it is now, with the AI settings the turn started with.
    pub(super) fn run_ticket(&self, run: &ActiveRun) -> Option<Arc<Tk>> {
        let t = self.get(&run.slug, &run.id)?;
        Some(with_settings(t, run.st.lock().settings.as_ref()))
    }

    fn check_owner(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> Result<(), String> {
        if let Some(w) = self.who(slug).filter(|w| w.personal) {
            let owner = self.tickets.at_desk(slug, t, profile, &w).and_then(|s| s.row);
            self.check_agent(t, &w, crate::index::desk::existing_agent(t))?;
            if owner.is_none() {
                return Err(nobody_here(t, &w));
            }
        }
        Ok(())
    }

    pub(super) fn check_agent(&self, t: &Tk, w: &crate::team::who::Who, ai: Option<&str>) -> Result<(), String> {
        if t.s("teammate").is_some_and(crate::team::memory::personal_id) {
            let row = crate::index::desk::personal_agent(t, w).ok_or_else(|| nobody_here(t, w))?;
            if ai.is_some_and(|a| row["provider"] != a) {
                return Err("This teammate changed agents. Hand over the ticket at the desk to continue in a new conversation.".into());
            }
        }
        Ok(())
    }

    /// The `conversationProvider` to save in the same patch that marks a conversation as started (`refineStarted`):
    /// the AI ticket `t` (as it is before that mark) resolves to. Without it, a started mark with no saved AI reads
    /// as an old Claude chat (`provider::conversation_provider`), so a Codex ticket's Planning chat ran on Claude.
    /// Nothing when the ticket already has a saved AI. Blocking.
    pub(super) fn conversation_mark(&self, slug: &str, t: &Tk) -> Map<String, Value> {
        let mut m = Map::new();
        if t.s("conversationProvider").is_none_or(str::is_empty) {
            let profile = self.profile(slug);
            let ai = self.tickets.provider_of(slug, t, profile.as_ref());
            m.extend(self.desk_mark(slug, t, &ai));
            m.insert("conversationProvider".into(), Value::String(ai));
        }
        m
    }

    pub(super) fn arc(&self) -> Arc<RunLoop> {
        self.me.upgrade().expect("the run loop is alive")
    }

    /// R6's view of the board (the ticket writes), for the PR routes; set by board mode.
    pub fn set_ops(&self, ops: Arc<dyn crate::git::ops::BoardOps>) {
        let _ = self.ops.set(ops);
    }
    /// The board's teammates, set by board mode: a chat message naming one (`@reviewer`) asks it as a guest.
    pub fn set_team(&self, t: Arc<crate::team::Team>) {
        let _ = self.team.set(t);
    }
    /// R12's recall, set by board mode once the extras exist.
    pub fn set_recall(&self, f: Recall) {
        let _ = self.recall.set(f);
    }

    pub fn set_share_hint(&self, f: ShareHint) {
        let _ = self.share_hint.set(f);
    }

    /// R10's scheduler, set by board mode once it exists.
    pub fn set_schedules(&self, h: Arc<dyn ScheduleHooks>) {
        let _ = self.schedules.set(h);
    }
    /// P1b: the helper's Mac-only notice.
    pub fn set_mac_only(&self, f: MacOnly) {
        let _ = self.mac_only.set(f);
    }
    /// Called each time the user sends a ticket message themselves, on any board.
    pub fn set_user_typed(&self, f: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.user_typed.set(f);
    }
    pub(super) fn note_user_typed(&self) {
        if let Some(f) = self.user_typed.get() {
            f();
        }
    }

    pub fn ops(&self) -> Arc<dyn crate::git::ops::BoardOps> {
        self.ops.get().cloned().expect("board mode sets the run loop's ops")
    }

    pub fn key(slug: &str, id: &str) -> String {
        format!("{slug}/{id}")
    }

    pub fn now(&self) -> f64 {
        (self.opts.now)()
    }

    pub(crate) fn get(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.tickets.get(slug, id)
    }

    pub fn run_of(&self, slug: &str, id: &str) -> Option<Arc<ActiveRun>> {
        self.state.lock().runs.get(&Self::key(slug, id)).cloned()
    }

    pub fn shutting_down(&self) -> bool {
        self.state.lock().shutting_down
    }

    /// The restart holds new work (backstop or Restart now). A quiet wait holds nothing.
    pub fn restart_pending(&self) -> bool {
        self.state.lock().restart_pending
    }

    /// A restart is wanted, quiet or holding.
    pub fn restart_wanted(&self) -> bool {
        self.state.lock().restart_want.is_some()
    }

    /// When the wanted restart's quiet wait ends and it holds new work (epoch ms); None when no restart is wanted.
    pub fn restart_hold_at(&self) -> Option<f64> {
        self.state.lock().restart_want.map(|w| w.hold_at_ms)
    }

    pub fn profile(&self, slug: &str) -> Option<Map<String, Value>> {
        ckanban_core::DataDir::new(self.root.clone()).work_profile(slug).map(|p| p.record.0)
    }

    /// `emitTicket`.
    pub fn emit_ticket(&self, slug: &str, id: &str) {
        if let Some(t) = self.get(slug, id) {
            self.tickets.emit(slug, &t);
        }
    }

    /// `Board.patch`: written and sent; Done drops the rewind copies (R7b).
    pub fn patch(&self, slug: &str, id: &str, mut patch: Map<String, Value>) -> Result<Arc<Tk>, RunError> {
        super::followup_waits::mark_bad_end(&mut patch, self.now());
        let done = patch.get("status").and_then(Value::as_str) == Some("done");
        let t = self.tickets.patch(slug, id, patch)?;
        if done {
            self.drop_rewind_copies(slug, &t.json);
        }
        Ok(t)
    }

    /// A patch whose failure is only logged (Bun's `try { this.patch(...) } catch {}` places and patches that
    /// can't fail in practice).
    pub(super) fn patch_quiet(&self, slug: &str, id: &str, mut patch: Map<String, Value>) -> Option<Arc<Tk>> {
        super::followup_waits::mark_bad_end(&mut patch, self.now());
        let done = patch.get("status").and_then(Value::as_str) == Some("done");
        match self.tickets.patch(slug, id, patch) {
            Ok(t) => {
                // A run that ends Done: its rewind copies go, as with `patch` (Bun's finishRun uses `this.patch`).
                if done {
                    self.drop_rewind_copies(slug, &t.json);
                }
                Some(t)
            }
            Err((_, e)) => {
                eprintln!("[board] {slug}/{id}: {e}");
                None
            }
        }
    }

    /// `store.addComment(slug, id, "ai", text)`.
    pub fn note(&self, slug: &str, id: &str, text: &str) {
        self.tickets.note(slug, id, text);
    }

    // ---- Bun's Board.chat ----

    /// `chat`: send a message. It resumes the ticket's session right away; while Claude works it steers the run
    /// instead. Blocking.
    pub fn chat(&self, slug: &str, id: &str, text: &str, opts: ChatOptions) -> Result<Arc<Tk>, RunError> {
        self.chat_from(slug, id, text, opts, None)
    }

    pub(super) fn chat_from(&self, slug: &str, id: &str, text: &str, opts: ChatOptions, owner: Option<Option<Value>>) -> Result<Arc<Tk>, RunError> {
        if self.state.lock().rewinding.contains(&Self::key(slug, id)) {
            return Err(RunError::conflict(rules::REWINDING));
        }
        // A command's list is read from disk (cached 30 s) before the board's choice is taken, not under it.
        if crate::runs::js::trim(text).starts_with('/') && !opts.peer && opts.slash.is_none() {
            let _ = self.commands(slug, id);
        }
        // Only when Claude is idle: a message sent while it works steers the run and can't be rewound to anyway. One that
        // waits for a resting teammate gets its copy when it is read (`snap_for_go_on`).
        if !opts.peer && !opts.host_wake && !opts.follow_up && !crate::runs::js::trim(text).is_empty() && self.run_of(slug, id).is_none() && !self.get(slug, id).is_some_and(|t| self.holds(slug, &t, &opts)) {
            self.snapshot_before(slug, id, text);
        }
        let _g = self.decide.lock();
        let steering = self.is_running(slug, id);
        // Look around's permission is written before the run starts: its first prompt reads it.
        if !steering && let Some(Some(by)) = &owner && by.get(crate::team::look::MARK).is_some() {
            let before = self.get(slug, id).and_then(|t| t.get("startedBy").cloned());
            self.tickets.mark_started_by(slug, id, Some(by.clone()));
            return self.chat_now(slug, id, text, opts).inspect_err(|_| {
                let back = obj(json!({ "startedBy": before }));
                if let Err((_, e)) = self.tickets.patch(slug, id, back) {
                    eprintln!("[board] startedBy on {slug}/{id}: {e}");
                }
            });
        }
        // Somebody without that permission writes into work that has it, while it runs: it ends before they are heard.
        if steering
            && let Some(Some(by)) = &owner
            && by.get(crate::team::look::MARK).is_none_or(|m| m[crate::team::look::OVER] == true)
            && self.get(slug, id).is_some_and(|t| crate::tickets::look::own_mark(&t).is_some_and(|(m, _)| m[crate::team::look::OVER] != true))
        {
            self.tickets.look_end(slug, id);
            self.chat_now(slug, id, crate::prompts::look::WRITTEN_MESSAGE, super::look::ended_opts())?;
        }
        let result = self.chat_now(slug, id, text, opts)?;
        if let Some(by) = owner && !steering {
            self.tickets.mark_started_by(slug, id, by);
        }
        Ok(result)
    }

    /// Rewind needs the folder as it is right before a message: saved quietly, the user's own history untouched.
    pub(super) fn snapshot_before(&self, slug: &str, id: &str, text: &str) {
        if let Some(dir) = self.rewind_dir(slug, id) {
            let _ = crate::tickets::writer::block(crate::chat::rewind::take_snapshot(&dir, id, text, crate::chat::rewind::now_ms(), crate::chat::rewind::snapshot_limit_ms()));
        }
    }

    fn queued_msg(&self, text: &str, opts: &ChatOptions) -> Map<String, Value> {
        let mid = opts.msg_id.clone().unwrap_or_else(uuid);
        let mut m = obj(json!({ "id": mid, "text": text, "at": now_iso(), "state": "queued" }));
        // A colleague's messages the user passed on: the page draws those instead of this one.
        let share = crate::sessions::markers::share_ids(text);
        if !share.is_empty() {
            m.insert("share".into(), json!({ "ids": share }));
        }
        m.extend(opts.flags());
        m
    }

    /// Adds a message to the ticket's queue, read and written under the board's write lock (a message delivered
    /// meanwhile can't come back), with `extra` fields in the same write. One that waited for a resting teammate is in
    /// the queue already: it keeps its place and time.
    fn append_queued(&self, slug: &str, id: &str, msg: Map<String, Value>, mut extra: Map<String, Value>) -> Result<Arc<Tk>, RunError> {
        if extra.contains_key("lastActivity") && !extra.contains_key("lastActivityAt") {
            let at = if crate::runs::js::truthy(extra.get("lastActivity")) { Value::from(now_iso()) } else { Value::Null };
            extra.insert("lastActivityAt".into(), at);
        }
        // Save withdrawal with the message, even if the provider cannot take a steer yet.
        let turn = super::queue::start_turn(&msg).map(|start| (msg_id(&msg).to_owned(), start));
        let withdraw = matches!(turn, Some((_, false)));
        let saved = self.tickets.update_with(slug, id, move |meta| {
            if withdraw && crate::runs::js::truthy(meta.get("startRequested")) {
                extra.insert("startRequested".into(), Value::Null);
            }
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            match q.iter_mut().find(|m| m.get("id").and_then(Value::as_str) == Some(msg_id(&msg))) {
                Some(Value::Object(old)) => {
                    let at = old.get("at").cloned();
                    *old = msg;
                    if let Some(at) = at {
                        old.insert("at".into(), at);
                    }
                }
                _ => q.push(Value::Object(msg)),
            }
            let mut p = obj(json!({ "queued": q }));
            p.extend(extra);
            Ok(p)
        })?;
        if let Some((mid, start)) = turn && let Some(run) = self.run_of(slug, id) {
            let mut st = run.st.lock();
            if st.prompt_msg_id.as_deref() != Some(&mid) {
                st.latest_user_turn = Some(mid);
                st.steer_starts_work = false;
                if !start { st.withdraw_start(); }
            }
        }
        Ok(saved)
    }

    /// `chat` under the board's choice. A form answer it refuses isn't remembered as sent (`repeated_answer`), so the same
    /// one can be sent again at once.
    pub(super) fn chat_now(&self, slug: &str, id: &str, text: &str, opts: ChatOptions) -> Result<Arc<Tk>, RunError> {
        let _g = self.decide.lock();
        let key = Self::key(slug, id);
        let before = self.state.lock().recent_answers.get(&key).cloned();
        let sent = self.chat_step(slug, id, text, opts);
        if sent.is_err() {
            let mut st = self.state.lock();
            match before {
                Some(b) => st.recent_answers.insert(key, b),
                None => st.recent_answers.remove(&key),
            };
        }
        sent
    }

    fn chat_step(&self, slug: &str, id: &str, text_in: &str, opts: ChatOptions) -> Result<Arc<Tk>, RunError> {
        if self.state.lock().rewinding.contains(&Self::key(slug, id)) {
            return Err(RunError::conflict(rules::REWINDING));
        }
        if let Some(still) = &opts.still
            && !still()
        {
            return Err(RunError::still());
        }
        let mut text = text_in.to_string();
        let mut t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if crate::runs::js::trim(&text).is_empty() {
            return Err(RunError::other("message is empty"));
        }
        if corrupt(&t) {
            return Err(RunError::other("ticket file is corrupt"));
        }
        // Check under the same decision lock as queueing, even on the first message.
        self.check_owner(slug, &t, self.profile(slug).as_ref()).map_err(RunError::conflict)?;
        let active = self.run_of(slug, id);
        if opts.fresh {
            if active.is_some() {
                return Err(RunError::conflict("A teammate is working on this ticket; send it once they are done"));
            }
            t = self.start_fresh_chat(slug, id, false)?;
        }
        let mut opts = opts;
        if !opts.peer && opts.slash.is_none() && !opts.host_wake && !opts.follow_up {
            if let Some((name, _)) = crate::chat::commands::parse_slash(&text)
                && crate::chat::commands::is_refused(&name)
            {
                return Err(RunError::other(format!("/{name} isn't available here: start a new ticket for a fresh conversation.")));
            }
            if let Some((command, args, sent)) = crate::chat::commands::slash_message(&text, &self.commands(slug, id)) {
                if crate::chat::commands::is_board_command(&command.name) {
                    return self.board_command(slug, id, &command.name, &args);
                }
                text = sent;
                opts.slash = Some(if command.local { "local" } else { "prompt" }.to_string());
            }
        }
        if !opts.wake && self.repeated_answer(slug, id, &t, &text, &opts) {
            return Ok(t);
        }
        let local = opts.slash.as_deref() == Some("local");
        // The user's next message: who carries on is settled, so Undo is no longer offered.
        if opts.from_user() && !opts.wake && t.is(crate::index::desk::UNDO) {
            t = self.patch(slug, id, obj(json!({ "deskUndo": null })))?;
        }
        // A message to a resting teammate waits: nothing starts, and what it would change (a parked main ticket, a
        // Backlog card) changes when it is read.
        if opts.from_user() && !opts.wake && !local && crate::index::desk::rest(&t).is_some() {
            if self.holds(slug, &t, &opts) {
                let mut msg = self.queued_msg(&text, &opts);
                if opts.keep {
                    msg.insert("keep".into(), Value::Bool(true));
                }
                return self.hold(slug, id, msg);
            }
            if crate::index::desk::held(&t.json) > 0 {
                // The limit has reset and older messages wait: this one goes right after them.
                let msg = self.queued_msg(&text, &opts);
                self.hold(slug, id, msg)?;
                return self.go_on(slug, id, None);
            }
            opts.after_limit = true;
        }
        let user = !opts.ticket_resume && !opts.peer && !opts.from_planner && !opts.host_wake;
        // A successful reply normally clears some stuck reasons. Keep the plan
        // held across later dispatch passes until chat or plan Resume takes it up.
        if opts.ticket_resume && t.main && t.plan_state() == Some("stuck") {
            t = self.tickets.update_with(slug, id, |meta| {
                let Some(mut plan) = meta.get("plan").and_then(Value::as_object).cloned() else { return Ok(Map::new()) };
                if plan.get("state").and_then(Value::as_str) != Some("stuck") {
                    return Ok(Map::new());
                }
                plan.insert("ticketOnly".into(), true.into());
                Ok(obj(json!({ "plan": plan })))
            })?;
        }
        // A main ticket parked in Done (or Backlog after its family started): the user wants more from it.
        // The user took a main ticket woken from Done in hand: it stays where it is after this.
        if t.main && user && !local && t.is(crate::families::plan::WOKE_FROM_DONE) {
            let mut p = Map::new();
            p.insert(crate::families::plan::WOKE_FROM_DONE.into(), Value::Null);
            t = self.patch(slug, id, p)?;
        }
        if t.main && user && !local {
            let unparked = if !opts.follow_up {
                self.families.unpark_main(slug, id, "you wrote in its chat", true)
            } else {
                self.families.open_steps(slug, id) && self.families.unpark_main(slug, id, "its follow-up came while its steps are still at work", false)
            };
            if unparked {
                t = self.get(slug, id).unwrap_or(t);
                if t.is("plan") {
                    self.families.advance_plans(slug);
                }
            }
        }
        // The user chats on a Backlog card, there or through the Chat page: it is being shaped now, so it shows in
        // Planning, where its questions are heard. A parked main ticket whose work had started isn't shaped again: only
        // the user's own message takes it up (`unpark_main` above). A task stays whoever writes: its feature starts what
        // is in Backlog, and would never take it from Planning.
        let shaped = !t.tool && (user || (opts.chat_page && !(t.main && t.is("plan"))));
        let parent_active = t.parent_id.as_deref().and_then(|p| self.get(slug, p)).is_some_and(|p| crate::index::attention::plan_active(&p));
        if t.status == "backlog" && shaped && !opts.follow_up && !local && !parent_active {
            let mut p = obj(json!({ "status": "planning", "refineStarted": true }));
            p.extend(self.conversation_mark(slug, &t));
            t = self.patch(slug, id, p)?;
        }
        // The user (or the board's automatic continue) picks it up again: the limit wait is over. A local command
        // (/compact) does no work: the wait stays.
        if t.is("limit") && !local && !opts.peer && !opts.host_wake && !opts.follow_up {
            t = self.patch(slug, id, obj(json!({ "limit": null })))?;
        }
        if t.main && t.plan_state() == Some("stuck") && user && !opts.follow_up {
            let mut plan = t.get("plan").and_then(Value::as_object).cloned().unwrap_or_default();
            plan.remove("ticketOnly");
            for (k, v) in [("state", json!("running")), ("reason", Value::Null), ("awaiting", Value::Null), ("noProgress", json!(0))] {
                plan.insert(k.into(), v);
            }
            t = self.patch(slug, id, obj(json!({ "plan": plan })))?;
        }
        // The user's own message answers what it asked in its reply.
        if t.is(crate::families::plan::ASKED_IN_WORDS) && opts.from_user() && !opts.carries_on && !opts.board_resume && !local {
            t = self.patch(slug, id, obj(json!({ crate::families::plan::ASKED_IN_WORDS: null })))?;
        }
        // So it does what a check asked in Planning: no run there clears that outcome.
        if t.status == "planning" && t.outcome_is("needs_input") && opts.from_user() && !opts.carries_on && !opts.board_resume && !local {
            t = self.patch(slug, id, obj(json!({ "outcome": null })))?;
        }
        if t.main && t.plan_state() == Some("paused") && user && !opts.follow_up && !local && self.families.resume_stopped_plan(slug, id, "you wrote in its chat") {
            t = self.get(slug, id).unwrap_or(t);
        }
        // Kept with the message: which form it answers is known now, not when it is read.
        // The Chat page's answer names the form itself (`chat_answer.rs`).
        opts.closes_form = self.form_answered_by(slug, &t, opts.from.as_ref()).or(opts.closes_form.take());
        if let Some(active) = active {
            let stopping = active.st.lock().stop_requested;
            if stopping || self.shutting_down() {
                return Err(RunError::conflict("Your teammate is stopping; send your message once it has stopped"));
            }
            // Saved on the ticket until Claude reads it, so closing the chat, Stop or a restart can't lose it.
            let msg = self.queued_msg(&text, &opts);
            self.append_queued(slug, id, msg.clone(), Map::new())?;
            if !opts.next_run {
                self.steer(&active, &msg);
            }
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        let from_user = opts.from_user();
        if self.restart_pending() && !from_user {
            let msg = self.queued_msg(&text, &opts);
            return self.append_queued(slug, id, msg, Map::new());
        }
        // Its work never reached Claude: the message alone wouldn't say what the ticket is about.
        if from_user && !local && super::resting::starts_whole(&t) {
            let msg = self.queued_msg(&text, &opts);
            self.append_queued(slug, id, msg, Map::new())?;
            return self.start_whole(slug, id, &t);
        }
        // A fresh chat would lose the open form another ticket's message must leave open.
        if !opts.peer && !opts.fresh && !opts.keep && opts.automation.is_none() && self.form_open_note(slug, &t, &text).is_empty() {
            t = self.auto_fresh(slug, t, opts.follow_up);
        }
        let mut m = obj(json!({ "text": text }));
        m.extend(opts.flags());
        let chat = rules::chat_for(&t.json, &m);
        let folder_busy = chat.act() && self.folder_busy(slug, &t);
        let slot = rules::takes_slot(Some(&chat), t.main);
        let waits = t.is("slotWait");
        if !slot && (folder_busy || waits) {
            let msg = self.queued_msg(&text, &opts);
            let slot_wait = t.get("slotWait").filter(|v| crate::runs::js::truthy(Some(v))).cloned().unwrap_or_else(|| {
                json!({ "at": now_iso(), "from": { "status": t.status, "outcome": t.get("outcome").cloned().unwrap_or(Value::Null) } })
            });
            self.append_queued(slug, id, msg, obj(json!({ "lastActivity": rules::FOLDER_WAIT, "slotWait": slot_wait })))?;
            self.dispatch(slug);
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        if slot && (waits || folder_busy) {
            let msg = self.queued_msg(&text, &opts);
            self.append_queued(slug, id, msg, Map::new())?;
            self.wait_for_slot(slug, id)?;
            self.dispatch(slug);
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        if opts.peer || opts.host_wake || opts.follow_up {
            // A paused folder reply is already in the queue. Consume its id
            // just as dispatch would, even when the folder is now free.
            let queued = if opts.ticket_resume { opts.msg_id } else { None };
            if let Some(e) = self.start(slug, id, Some(chat), queued) {
                return Err(RunError::other(e));
            }
        } else {
            let msg = self.queued_msg(&text, &opts);
            let msg_id = msg_id(&msg).to_string();
            let failed = self.start(slug, id, Some(chat), Some(msg_id));
            // Added once the run is registered, so the chat never shows it as waiting with no run behind it.
            let r = self.append_queued(slug, id, msg, Map::new());
            if let Some(e) = failed {
                return Err(RunError::other(e));
            }
            r?;
        }
        self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))
    }

    // ---- start, begin, execute ----

    /// `start`: registers and starts the ticket's run. Returns the error when it couldn't even start (the run is not
    /// registered then, and the card shows the error).
    pub fn start(&self, slug: &str, id: &str, chat: Option<Chat>, prompt_msg_id: Option<String>) -> Option<String> {
        self.start_checked(slug, id, chat, prompt_msg_id, None)
    }

    fn start_checked(&self, slug: &str, id: &str, chat: Option<Chat>, prompt_msg_id: Option<String>, checked: Option<bool>) -> Option<String> {
        let _g = self.decide.lock();
        // Bun's callers check first in one go; here two threads may both decide to start (a plan wake and a chat
        // message): the second one is refused, so one session never has two claude processes.
        if self.is_running(slug, id) {
            return Some("A teammate is already working on this ticket".into());
        }
        if self.closing(slug) {
            return Some(super::closing::CLOSING.into());
        }
        let ticket = self.get(slug, id);
        if let Some(t) = &ticket {
            if !t.tool && matches!(t.status.as_str(), "planning" | "backlog") && chat.is_none() {
                return Some(crate::tickets::start::NEED_START.into());
            }
            let task = if t.tool || chat.is_none() { self.tickets.check_start_task(slug, t) } else { Ok(()) };
            let design = if !t.tool && chat.is_none() && t.status == "ready" && checked != Some(true) {
                self.tickets.design_required(slug, t)
            } else {
                Ok(())
            };
            // Dispatch may already hold decide. Only a design refusal needs a permission
            // lookup. Read settings off the lock, then validate the same ticket and slot.
            if design.is_err() && checked.is_none() && crate::tickets::look::own_mark(t).is_some_and(|(m, _)| m[crate::team::look::OVER] != true) {
                let key = Self::key(slug, id);
                if self.state.lock().checking_design.insert(key.clone()) {
                    let (me, slug, t) = (self.arc(), slug.to_string(), t.clone());
                    self.rt.spawn_blocking(move || {
                        let allowed = me.tickets.look_permit(&slug, &t).is_some();
                        let _g = me.decide.lock();
                        me.state.lock().checking_design.remove(&key);
                        if me.shutting_down() || me.restart_pending() || me.closing(&slug) || me.is_running(&slug, &t.id) {
                            return;
                        }
                        if !me.get(&slug, &t.id).is_some_and(|now| Arc::ptr_eq(&now, &t)) {
                            me.dispatch(&slug);
                        } else if !me.folder_busy(&slug, &t) {
                            me.start_checked(&slug, &t.id, None, None, Some(allowed));
                        }
                    });
                }
                return None;
            }
            if let Err(reason) = task.and(design.clone()) {
                // The plan or chosen mockup could have changed while waiting in Ready.
                // A queued task stays queued until its main ticket has started.
                if !t.tool && t.status == "ready" {
                    if let Err(why) = design && self.settle_design(slug, t, &why) {
                        return None;
                    }
                    let _ = self.tickets.update_with_file(slug, id, |file| {
                        if file.meta.get("status") != t.get("status") || file.meta.get("title") != t.get("title") || file.body != t.body {
                            return Ok(Map::new());
                        }
                        Ok(obj(json!({"status":"planning", "error":reason})))
                    });
                    self.note(slug, id, &format!("Could not start: {reason}"));
                }
                return Some(reason);
            }
        }
        let no_edit = ticket.is_some_and(|t| t.main);
        // Version history is being turned on for the folder this run would edit in place: not now (dispatch and
        // queued replies wait through `folder_busy`; this catches the direct starts).
        if let Some(t) = self.get(slug, id)
            && self.held_by_switch(slug, &t)
            && chat.as_ref().is_none_or(|c| c.act() || t.tool)
        {
            return Some(super::history::SWITCHING.into());
        }
        let (done, _) = watch::channel(false);
        let run = Arc::new(ActiveRun {
            slug: slug.to_string(),
            id: id.to_string(),
            no_edit,
            st: Mutex::new(RunSt { chat, prompt_msg_id, ..Default::default() }),
            done,
        });
        self.state.lock().runs.insert(Self::key(slug, id), run.clone());
        if let Err(e) = self.begin(&run) {
            let msg = if e.message.contains("No space left") { "Couldn't start: no space left on the disk".to_string() } else { e.message.clone() };
            eprintln!("[board] run {slug}/{id} could not start: {}", e.message);
            let mut p = self.end_status(&run);
            p.extend(obj(json!({ "outcome": "failed", "error": msg, "lastActivity": null, "runStartedAt": null })));
            self.drop_run(&run, p);
            self.note(slug, id, &format!("Could not start: {msg}"));
            return Some(msg);
        }
        self.keep_settings(&run);
        // Stopped while it was starting (dropped from the runs): nothing more starts.
        if !self.state.lock().runs.get(&Self::key(slug, id)).is_some_and(|x| Arc::ptr_eq(x, &run)) {
            return None;
        }
        run.st.lock().started = true;
        // Other cards in the folder may share it now: their pill appears or counts one more.
        self.share_changed(slug, id);
        let me = self.arc();
        let r = run.clone();
        self.rt.spawn(async move {
            let out = tokio::spawn(me.clone().execute(r.clone())).await;
            if let Err(e) = out {
                eprintln!("[board] run {}/{} crashed: {e}", r.slug, r.id);
                let (m, r2) = (me.clone(), r.clone());
                let _ = tokio::task::spawn_blocking(move || {
                    let stopped = m.wait_for_room(&r2);
                    let mut p = m.end_status(&r2);
                    p.extend(if stopped { obj(json!({ "outcome": "stopped", "error": null })) } else { obj(json!({ "outcome": "failed", "error": e.to_string() })) });
                    m.end_patch(&r2.slug, &r2.id, p);
                    if !stopped {
                        m.note(&r2.slug, &r2.id, &format!("Run failed: the board hit an error ({e})."));
                    }
                })
                .await;
            }
            // Its own task: a panic in the end still takes the board out of `ending`, so a quiet restart isn't left
            // waiting for an end that is over.
            if let Err(e) = tokio::spawn(me.clone().after_run(r.clone())).await {
                eprintln!("[board] the end of run {}/{} crashed: {e}", r.slug, r.id);
            }
            // The run's copy, on its own task once nothing uses it: a task's clone whose work is merged into the
            // feature copy goes (`git/feature_clone.rs`), else build output is freed in task clones and tickets
            // outside a feature (`git/build_free.rs`). Not for a board that is being deleted: its copies stay as they are.
            if !me.shutting_down() && !me.closing(&r.slug) {
                me.git.tidy_copy_after_run(&r.slug, &r.id);
            }
            me.end_ending(&r);
            me.restart_work_changed();
            let _ = r.done.send(true);
        });
        None
    }

    /// Takes the run's board out of `State::ending` once its end is over (or crashed), if its end put it there.
    pub(crate) fn end_ending(&self, r: &ActiveRun) {
        if std::mem::take(&mut r.st.lock().ending) {
            let mut st = self.state.lock();
            if let Some(i) = st.ending.iter().position(|s| *s == r.slug) {
                st.ending.swap_remove(i);
            }
        }
    }

    /// The end of a run (`start`'s `finally`).
    async fn after_run(self: Arc<Self>, run: Arc<ActiveRun>) {
        let me = self.clone();
        let r = run.clone();
        let quiet_end = tokio::task::spawn_blocking(move || {
            // Read while the run still counts as running: a user's move now stops it and sets `target_status` instead.
            r.st.lock().ended_in_done = me.get(&r.slug, &r.id).is_some_and(|t| t.status == "done");
            {
                let _decision = me.decide.lock();
                let mut st = me.state.lock();
                if st.runs.get(&Self::key(&r.slug, &r.id)).is_some_and(|x| Arc::ptr_eq(x, &r)) {
                    st.runs.remove(&Self::key(&r.slug, &r.id));
                }
                // Still active for a restart until this end is over (the caller takes it out).
                st.ending.push(r.slug.clone());
            }
            r.st.lock().ending = true;
            // The run may have changed the folder's history: ask git again next time.
            if let Some(path) = me.profile(&r.slug).and_then(|p| p.get("path").and_then(Value::as_str).map(PathBuf::from)) {
                crate::git::repo::forget_repo_kind(Some(&path));
            }
            me.devices.release_all(&r.slug, &r.id);
            me.opts.connections.release(&Self::key(&r.slug, &r.id));
            // The cards that shared the folder with it count one fewer, or lose the pill.
            me.share_changed(&r.slug, &r.id);
            // Its copy may change other files now: the "same files" warning looks again soon.
            crate::git::overlap::kick();
            // A move may have arrived after the quiet result, before unregistering the run.
            let st = r.st.lock();
            if st.self_move.is_some() || st.target_status.is_some() { None } else { st.quiet_end.clone() }
        })
        .await
        .unwrap_or(None);
        if let Some(end) = quiet_end
            && !self.shutting_down()
            && self.end_quietly(&run.slug, &run.id, &end).await
        {
            let me = self.clone();
            let slug = run.slug.clone();
            let _ = tokio::task::spawn_blocking(move || {
                me.restart_work_changed();
                // A request to turn version history on goes first once the folder is free (then Ready tickets wait).
                if let Some(path) = me.board_path(&slug) {
                    me.turn_on_when_free(&path);
                }
                me.dispatch(&slug);
            })
            .await;
            return;
        }
        self.apply_self_move(&run).await;
        self.apply_one_session(&run).await;
        let me = self.clone();
        let r = run.clone();
        let _ = tokio::task::spawn_blocking(move || {
            // Under decide like Bun's one-step run end; advance_plans may check git here, which briefly holds up
            // other decisions (chat sends), as chat_now's own advance_plans call does.
            let _g = me.decide.lock();
            me.restart_work_changed();
            let down = me.shutting_down();
            // A new run of the ticket that started meanwhile owns these fields now.
            let again = me.is_running(&r.slug, &r.id);
            // Its last turn was a follow-up's: read before the mark goes below.
            let woken = me.get(&r.slug, &r.id).is_some_and(|t| t.is("followUpRun"));
            // Its follow-up woke it, or no run started it (`startedBy` keeps the chain of runs that did).
            let fresh = woken || me.get(&r.slug, &r.id).is_some_and(|t| t.get("startedBy").and_then(|b| b.get("chain")).is_none());
            if let Some(now) = me.get(&r.slug, &r.id)
                && !down
                && !again
            {
                if ["runStartedAt", "interrupted", "waitingOn", "stalled", "followUpRun"].iter().any(|k| now.is(k)) {
                    me.patch_quiet(&r.slug, &r.id, obj(json!({ "runStartedAt": null, "interrupted": null, "waitingOn": null, "stalled": null, "followUpRun": null })));
                } else {
                    me.tickets.emit(&r.slug, &now);
                }
            }
            if down {
                return;
            }
            // A request to turn version history on goes first once the folder is free (then Ready tickets wait).
            if let Some(path) = me.board_path(&r.slug) {
                me.turn_on_when_free(&path);
            }
            let target = r.st.lock().target_status.clone();
            if target.is_none() {
                me.dispatch(&r.slug);
            }
            me.families.advance_after_run(&r.slug, &r.id, fresh);
            // A schedule's or automation's task that needs the user wakes its main ticket parked in Done (the plan
            // pass above does it too while the plan runs); a main ticket woken that way goes back to Done when
            // nothing is left for the user.
            if !again {
                me.families.after_run_end(&r.slug, &r.id);
                // A run that left its card in Done (a quiet chat, a main ticket's run, its own move there) while it asks
                // the user a question: back to Review, where "Your turn" shows. Only now: a ticket that still runs asks
                // nothing. Not one the user moved or stopped, nor one closed since the run ended.
                let (asked, in_done) = {
                    let st = r.st.lock();
                    (st.asked, st.ended_in_done && st.target_status.is_none() && !st.stop_requested)
                };
                if asked && in_done && me.get(&r.slug, &r.id).is_some_and(|t| t.s("outcome") == Some("needs_input")) {
                    me.families.unpark_asking(&r.slug, &r.id);
                }
                // So does one whose follow-up failed or couldn't start ("blocked": the online copy was out of reach):
                // the check it was set for didn't happen. Not at a usage limit ("limit"): that follow-up comes again
                // by itself (`limit_hit`).
                if woken && in_done && me.get(&r.slug, &r.id).is_some_and(|t| matches!(t.s("outcome"), Some("failed" | "blocked"))) {
                    me.families.unpark_failed(&r.slug, &r.id);
                }
            }
            me.look_ended(&r);
            let hooks: Vec<RunEnded> = me.run_ended.lock().clone();
            for f in hooks {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&r.slug, &r.id)));
            }
        })
        .await;
    }

    /// `dropRun`: unregisters a run that has no task behind it and puts what it shows on the card.
    pub(super) fn drop_run(&self, run: &Arc<ActiveRun>, patch: Map<String, Value>) {
        let (slug, id) = (&run.slug, &run.id);
        {
            let mut st = self.state.lock();
            if st.runs.get(&Self::key(slug, id)).is_some_and(|x| Arc::ptr_eq(x, run)) {
                st.runs.remove(&Self::key(slug, id));
            }
        }
        self.devices.release_all(slug, id);
        self.opts.connections.release(&Self::key(slug, id));
        self.share_changed(slug, id);
        if self.get(slug, id).is_some()
            && let Err((_, e)) = self.tickets.patch(slug, id, patch)
        {
            eprintln!("[board] couldn't record the end of run {slug}/{id}: {e}");
        }
        self.restart_work_changed();
        let _ = run.done.send(true);
    }

    /// The design of a ticket that should start isn't settled (or not where the board looks): its teammate is told in
    /// Planning, settles it and asks for the start again, instead of a run that shows as failed. That start is checked
    /// while it is asked for, so this comes back only when the plan changes once more. False: nothing to settle, or the
    /// teammate couldn't be told (the ticket then stays as it was).
    pub fn fix_design(&self, slug: &str, id: &str) -> bool {
        let Some(t) = self.get(slug, id).filter(|t| !t.tool && t.status != "in_progress") else { return false };
        let Err(why) = self.tickets.check_design(slug, &t) else { return false };
        let _g = self.decide.lock();
        self.get(slug, id).is_some_and(|now| Arc::ptr_eq(&now, &t)) && self.settle_design(slug, &t, &why)
    }

    fn settle_design(&self, slug: &str, t: &Tk, why: &str) -> bool {
        let id = &t.id;
        let mut p = crate::index::desk::leave_online(&t.json);
        p.extend(obj(json!({ "status": "planning", "error": null, "refineStarted": true })));
        if t.status != "planning" && self.patch(slug, id, p).is_err() {
            return false;
        }
        let why = why.strip_prefix("Still in Planning: ").unwrap_or(why);
        let opts = ChatOptions { from_planner: true, writer: super::writer::By::Board.into(), ..Default::default() };
        match self.chat_now(slug, id, &crate::prompts::chat::design_missing_prompt(why), opts) {
            Ok(_) => {
                self.note(slug, id, &format!("Could not start yet: {why} The teammate looks at it."));
                true
            }
            Err(e) => {
                eprintln!("[board] couldn't ask {slug}/{id} to settle its design: {}", e.message);
                if t.status != "planning" {
                    let _ = self.patch(slug, id, obj(json!({ "status": t.status })));
                }
                false
            }
        }
    }

    // A newer reply may already own a different request.
    pub(super) fn clear_start(&self, slug: &str, id: &str, token: &Value) {
        if token.is_null() { return; }
        if let Err((_, e)) = self.tickets.update_with_file(slug, id, |file| {
            Ok(if file.meta.get("startRequested") == Some(token) {
                obj(json!({"startRequested":null}))
            } else { Map::new() })
        }) {
            eprintln!("[board] couldn't clear start for {slug}/{id}: {e}");
        }
    }

    /// The move the run requested, now that its reply is over (`applySelfMove`).
    async fn apply_self_move(self: &Arc<Self>, run: &Arc<ActiveRun>) {
        let (status, token, stopped, target) = {
            let st = run.st.lock();
            (st.self_move.clone(), st.start_request.clone(), st.stop_requested, st.target_status.clone())
        };
        let Some(status) = status else { return };
        if (stopped || target.is_some()) && !self.shutting_down() && status == "ready" {
            self.clear_start(&run.slug, &run.id, &token);
        }
        if stopped || target.is_some() || self.shutting_down() || self.is_running(&run.slug, &run.id) {
            return;
        }
        let me = self.clone();
        let r = run.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let Some(t) = me.get(&r.slug, &r.id) else { return };
            if status == "ready" && t.get("startRequested").unwrap_or(&Value::Null) != &token {
                return;
            }
            if t.status == status {
                return;
            }
            // Starting the work: a finished huddle is closed first; one that still holds the start keeps the card.
            if status == "ready"
                && !matches!(t.status.as_str(), "ready" | "in_progress")
                && let Some(h) = crate::tickets::huddle_gate::start_gate(&*me.tickets.hooks(), &r.slug, &r.id, true)
            {
                me.clear_start(&r.slug, &r.id, &token);
                let why = crate::tickets::huddle_gate::user_message(&h);
                me.note(&r.slug, &r.id, &format!("Couldn't move it to ready: {why} Close huddle {} (or let it finish), then start the work.", h.id));
                return;
            }
            let result = if status == "ready" {
                me.tickets.start_from_chat(&r.slug, &r.id, &token)
            } else {
                me.tickets.update(&r.slug, &r.id, &obj(json!({ "status": status })), false)
            };
            match result {
                Ok(_) => {
                    // As a card already there when the run ended: a question it asks brings it back (`after_run`).
                    r.st.lock().ended_in_done |= status == "done";
                    me.note(&r.slug, &r.id, &format!("Moved it to {status} by its own run."));
                }
                Err((_, e)) => {
                    if status == "ready" {
                        me.clear_start(&r.slug, &r.id, &token);
                    }
                    // It has told the user that it goes on.
                    if status != "ready" || !me.fix_design(&r.slug, &r.id) {
                        me.note(&r.slug, &r.id, &format!("Couldn't move it to {status}: {e}"));
                    }
                }
            }
        })
        .await;
    }

    /// The one-session switch a main ticket's run asked for (`oneSessionAsked` on the ticket), now that the run is over:
    /// the ticket becomes plain and a work run continues the same session (through Ready, so it waits for a slot like
    /// any work run). Kept for recovery when the daemon is shutting down, and for the end of a newer run of the ticket.
    async fn apply_one_session(self: &Arc<Self>, run: &Arc<ActiveRun>) {
        let (stopped, target) = {
            let st = run.st.lock();
            (st.stop_requested, st.target_status.clone())
        };
        if self.shutting_down() || self.is_running(&run.slug, &run.id) {
            return;
        }
        let me = self.clone();
        let r = run.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let Some(t) = me.get(&r.slug, &r.id) else { return };
            if !t.is("oneSessionAsked") {
                return;
            }
            let dropped = if target.is_some() {
                Some(ONE_SESSION_MOVED)
            } else if stopped {
                Some(ONE_SESSION_STOPPED)
            } else {
                None
            };
            if let Some(why) = dropped {
                me.patch_quiet(&r.slug, &r.id, obj(json!({ "oneSessionAsked": null })));
                me.note(&r.slug, &r.id, why);
                return;
            }
            if me.switch_to_one_session(&r.slug, &t) {
                let patch = obj(json!({ "status": "ready" }));
                if let Err((_, e)) = me.tickets.update(&r.slug, &r.id, &patch, false) {
                    if !me.fix_design(&r.slug, &r.id) {
                        me.note(&r.slug, &r.id, &format!("Couldn't start the work as one session: {e}"));
                    }
                }
            }
        })
        .await;
    }

    /// Blocking. Switches a ticket that asked for one session (`oneSessionAsked`); true when it switched and its work
    /// should start. Moved to Done meanwhile: the request just goes. Refused: the request goes with a note saying why.
    pub(super) fn switch_to_one_session(&self, slug: &str, t: &Tk) -> bool {
        if t.status == "done" {
            self.patch_quiet(slug, &t.id, obj(json!({ "oneSessionAsked": null })));
            return false;
        }
        match self.families.make_one_session(slug, &t.id) {
            Ok(_) => true,
            Err(e) => {
                self.patch_quiet(slug, &t.id, obj(json!({ "oneSessionAsked": null })));
                self.note(slug, &t.id, &format!("Couldn't run it as one session: {e}"));
                false
            }
        }
    }

    /// Whether the user asked for what this turn does. A text the board sent to carry on keeps the answer of the run
    /// before it, which a link or picture ticket remembers (`from_link::asked`), also through a restart.
    fn note_asked(&self, run: &ActiveRun, chat: Option<&Chat>, t: Option<&Tk>) {
        use crate::tickets::from_link;
        let before = t.is_some_and(|t| from_link::asked(&t.json));
        let asked = match chat {
            Some(c) if c.carries_on => before,
            Some(c) => c.user && c.slash.is_none(),
            None => false,
        };
        run.st.lock().user_asked = asked;
        if asked != before {
            self.save_asked(&run.slug, &run.id, asked);
        }
    }

    /// Remembers it for the run that carries on after this one. Other tickets don't need it.
    pub(super) fn save_asked(&self, slug: &str, id: &str, asked: bool) {
        if !self.get(slug, id).is_some_and(|t| crate::tickets::from_link::set_asked(&t.json, asked).is_some()) {
            return;
        }
        let _ = self.tickets.update_with(slug, id, move |meta| {
            Ok(crate::tickets::from_link::set_asked(meta, asked).map(|l| obj(json!({ "fromLink": l }))).unwrap_or_default())
        });
    }

    /// `begin`: the card shows the run starting.
    pub(super) fn begin(&self, run: &Arc<ActiveRun>) -> Result<(), RunError> {
        let (slug, id) = (&run.slug, &run.id);
        let chat = {
            let mut st = run.st.lock();
            if let Some(c) = &st.chat
                && !c.quiet
                && (!c.refine() || !crate::runs::js::trim(&c.text).is_empty())
            {
                st.status_eligible = true;
            }
            st.chat.clone()
        };
        let t = self.get(slug, id);
        self.note_asked(run, chat.as_ref(), t.as_deref());
        let follow_up_run = chat.as_ref().filter(|c| c.follow_up).and_then(|c| c.return_to.clone()).map(|r| {
            let mut m = json!({ "returnTo": r });
            // What woke it (none: its time came), for the card's activity line.
            let woke = t.as_ref().and_then(|t| t.get("followUpLog")).and_then(Value::as_array).and_then(|l| l.iter().rev().find(|e| e["kind"] == "woke"));
            if let Some(e) = woke.and_then(|e| e.get("event")).filter(|e| e.is_string()) {
                m["event"] = e.clone();
            }
            m
        });
        if follow_up_run.is_some() || t.as_ref().is_some_and(|t| t.is("followUpRun")) {
            self.patch(slug, id, obj(json!({ "followUpRun": follow_up_run.unwrap_or(Value::Null) })))?;
        }
        let now = now_iso();
        // A reply's live line names the ticket's AI (only looked up for a reply: a work run says "Starting…").
        let thinking = || match &t {
            Some(t) if chat.is_some() => rules::thinking_line(&self.tickets.provider_of(slug, t, self.profile(slug).as_ref())),
            _ => THINKING_LINE.to_string(),
        };
        let p = match &chat {
            Some(c) if c.quiet || (run.no_edit && c.act() && !c.host_wake) => {
                json!({ "error": null, "lastActivity": thinking(), "runStartedAt": now, "waitingOn": null, "stalled": null })
            }
            Some(c) if c.refine() => {
                json!({ "error": null, "lastActivity": thinking(), "refineStarted": true, "runStartedAt": now, "waitingOn": null, "stalled": null })
            }
            _ => json!({ "status": "in_progress", "outcome": null, "error": null, "limit": null, "lastActivity": "Starting…", "runStartedAt": now, "waitingOn": null, "stalled": null }),
        };
        let mut p = obj(p);
        // A reply to an active build question resumes work as soon as the message is taken.
        if chat.as_ref().is_some_and(|c| c.user && c.act() && !c.quiet)
            && t.as_ref().is_some_and(|t| t.main && t.status == "review" && t.plan_state() == Some("running"))
            && self.tickets.list(slug).direct_tasks(id).any(|k| crate::families::board::Families::build_task(k))
        {
            p.extend(obj(json!({"status": "in_progress", "outcome": null})));
        }
        // A resume ends the stop even when a reply keeps its column.
        if t.as_ref().is_some_and(|t| t.s("outcome") == Some("stopped")) && chat.as_ref().is_some_and(|c| !c.quiet) {
            p.insert("outcome".into(), Value::Null);
        }
        // What the AI said about closing at a merge was before this work or reply.
        if t.as_ref().is_some_and(|t| t.get(crate::git::pr::CLOSE_ON_MERGE).is_some_and(|v| !v.is_null()))
            && takes_answer_back(chat.as_ref())
        {
            p.insert(crate::git::pr::CLOSE_ON_MERGE.into(), Value::Null);
        }
        if p.contains_key("refineStarted")
            && let Some(t) = &t
        {
            p.extend(self.conversation_mark(slug, t));
        }
        // When it will probably be finished (`finish_time.rs`).
        if let Some(t) = &t {
            let finish = self.finish_time(slug, t, chat.as_ref(), self.now());
            if !finish.is_null() || t.is("finishTime") {
                p.insert("finishTime".into(), finish);
            }
        }
        // A message starts it: the ticket no longer waits for the online copy by itself.
        if chat.as_ref().is_some_and(|c| !c.quiet)
            && let Some(t) = &t
        {
            for (k, v) in crate::index::desk::leave_online(&t.json) {
                p.entry(k).or_insert(v);
            }
        }
        // Whatever starts the ticket's work again takes the messages that waited for the teammate along.
        let takes_held = chat.as_ref().is_none_or(|c| !c.quiet) && t.as_ref().is_some_and(|t| crate::index::desk::held(&t.json) > 0);
        if takes_held {
            self.requeue_held(slug, id, crate::index::desk::HELD, "queued");
        }
        self.patch(slug, id, p)?;
        Ok(())
    }

    /// `execute`: one claude run, then a chat reply for each message that came in too late for it.
    fn execute(self: Arc<Self>, run: Arc<ActiveRun>) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let started_at = now_iso();
            self.clone().execute_once(run.clone(), false, None).await;
            self.clone().keep_time(&run).await;
            if run.chat().is_some_and(|c| c.follow_up) {
                self.follow_up_cost(&run.slug, &run.id).await;
            }
            self.clone().drain_queue(run.clone()).await;
            if self.clone().nudge_status(run.clone(), started_at).await {
                self.clone().drain_queue(run).await;
            }
        })
    }

    /// `drainQueue`: a chat reply for each message that came in too late for the run's last turn.
    async fn drain_queue(self: Arc<Self>, run: Arc<ActiveRun>) {
        loop {
            let me = self.clone();
            let r = run.clone();
            let next = tokio::task::spawn_blocking(move || me.next_turn(&r)).await.unwrap_or(false);
            if !next {
                return;
            }
            self.clone().execute_once(run.clone(), false, None).await;
            self.clone().keep_time(&run).await;
            if run.chat().is_some_and(|c| c.follow_up) {
                self.follow_up_cost(&run.slug, &run.id).await;
            }
        }
    }

    /// The finish time of the turn that just ended goes, and how long it took is kept (`finish_time.rs`).
    async fn keep_time(self: Arc<Self>, run: &Arc<ActiveRun>) {
        let r = run.clone();
        let _ = tokio::task::spawn_blocking(move || self.turn_ended(&r.slug, &r.id)).await;
    }

    /// One step of `drainQueue` before its run: true when a next turn begins.
    fn next_turn(&self, run: &Arc<ActiveRun>) -> bool {
        let _g = self.decide.lock();
        if self.shutting_down() || self.restart_pending() || self.closing(&run.slug) {
            return false;
        }
        let Some(t) = self.get(&run.slug, &run.id) else { return false };
        let Some(next) = self.waiting(&run.slug, &run.id).into_iter().next() else { return false };
        let (stopped, prompt_id, cur) = {
            let st = run.st.lock();
            (st.stop_requested, st.prompt_msg_id.clone(), st.chat.clone())
        };
        // The last turn hit the usage limit: the messages stay queued and go out after the limit's continue.
        let held = {
            let st = run.st.lock();
            st.limit_hit || st.keep_queued
        };
        if held {
            return false;
        }
        // Stopped, or the last reply could not even start: keep them for the user to send or discard.
        if stopped || prompt_id.as_deref() == Some(msg_id(&next)) {
            let _ = self.tickets.update_with(&run.slug, &run.id, |meta| {
                let q: Vec<Value> = meta
                    .get("queued")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|mut m| {
                        if m.get("state").and_then(Value::as_str) == Some("queued") {
                            m["state"] = "unsent".into();
                        }
                        m
                    })
                    .collect();
                Ok(obj(json!({ "queued": q })))
            });
            return false;
        }
        let chat = rules::chat_for(&t.json, &next);
        if rules::takes_slot(Some(&chat), run.no_edit) && !rules::takes_slot(cur.as_ref(), run.no_edit) && chat.act() && self.folder_busy(&run.slug, &t) {
            let _ = self.wait_for_slot(&run.slug, &run.id);
            return false;
        }
        {
            let mut st = run.st.lock();
            st.chat = Some(chat);
            st.quiet_end = None;
            st.end = None;
            st.retried = false;
            st.restart_requested = false;
            st.user_steered = false;
            st.latest_user_turn = None;
            if super::queue::start_turn(&next) == Some(true) && t.get("startRequested") != Some(&st.start_request) {
                st.withdraw_start();
            }
            st.prompt_msg_id = Some(msg_id(&next).to_string());
            st.in_flight.clear();
            st.handle = None;
        }
        if let Err(e) = self.begin(run) {
            eprintln!("[board] {}/{}: {e}", run.slug, run.id);
            return false;
        }
        self.keep_settings(run);
        true
    }

    /// `endStatus`: where the card lands after a run; refine chats and replies to other tickets never move it.
    pub(super) fn end_status(&self, run: &ActiveRun) -> Map<String, Value> {
        let (chat, target) = {
            let st = run.st.lock();
            (st.chat.clone(), st.target_status.clone())
        };
        let keep = |target: Option<String>| match target {
            Some(s) => obj(json!({ "status": s })),
            None => Map::new(),
        };
        if let Some(c) = &chat {
            if c.refine() || c.quiet {
                return keep(target);
            }
            if run.no_edit && !c.host_wake {
                return keep(target);
            }
        }
        let status = target.clone().or_else(|| chat.as_ref().and_then(|c| c.return_to.clone())).unwrap_or_else(|| "review".into());
        let status = if status == "done" && target.is_none() && self.huddle_open(&run.slug, &run.id) { "review".to_string() } else { status };
        obj(json!({ "status": status }))
    }

    /// The ticket hosts a huddle that isn't closed.
    pub(super) fn huddle_open(&self, slug: &str, id: &str) -> bool {
        self.huddles.host_states(slug).contains_key(id)
    }

    /// `onRunEnd`.
    pub fn on_run_end(&self, f: RunEnded) {
        self.run_ended.lock().push(f);
    }
}

/// Whether a run that starts takes back what the AI said about closing at a merge (`closeOnMerge`). A local command
/// (/compact) and the short turn that only updates the status file end without a new answer, so the last one stays.
fn takes_answer_back(chat: Option<&Chat>) -> bool {
    chat.is_none_or(|c| c.slash.as_deref() != Some("local") && !c.nudge)
}

/// Why nothing starts on a ticket whose teammate can't work any more: a deleted one stays on its finished tickets.
fn nobody_here(t: &Tk, w: &crate::team::who::Who) -> String {
    let gone = t.s("teammate").filter(|id| w.is_deleted(id)).and_then(|id| w.known(id));
    let name = gone.and_then(|r| r.get("handle").or_else(|| r.get("name"))).and_then(Value::as_str);
    format!("{} Switch this ticket to another teammate first.", name.map_or("Its teammate isn't on the team any more.".to_string(), |n| format!("@{n} was deleted.")))
}

#[cfg(test)]
mod self_move_tests {
    use super::*;

    #[test]
    fn only_work_and_replies_take_the_merge_answer_back() {
        assert!(takes_answer_back(None));
        assert!(takes_answer_back(Some(&Chat::default())));
        assert!(!takes_answer_back(Some(&Chat { nudge: true, quiet: true, raw: true, ..Default::default() })));
        assert!(!takes_answer_back(Some(&Chat { slash: Some("local".into()), ..Default::default() })));
    }
    use crate::api::StandIn;
    use crate::core::{Core, Services};
    use crate::git::ops::mem::MemBoard;

    struct Board {
        _d: tempfile::TempDir,
        core: Arc<Core>,
        runs: Arc<RunLoop>,
    }

    fn board() -> Board {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let mem = MemBoard::default();
        mem.profiles.lock().push(profile);
        let core = Core::new(d.path(), Services::stand_ins());
        let git = Git::new(d.path(), Arc::new(mem));
        let runs = RunLoop::new(RunLoopDeps {
            root: d.path().to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git,
            sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("/nonexistent/claude-for-tests"),
        });
        Board { _d: d, core, runs }
    }

    /// A ticket as its run's end left it, and that (ended) run with its stored own move.
    fn ended(b: &Board, fields: Value) -> (String, Arc<ActiveRun>) {
        let mut m = Map::new();
        m.insert("title".into(), "T".into());
        m.insert("body".into(), "".into());
        let id = b.core.tickets.create("b", m).unwrap().id.clone();
        b.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
        let st = RunSt { self_move: Some("done".into()), ..Default::default() };
        let run = Arc::new(ActiveRun { slug: "b".into(), id: id.clone(), no_edit: false, st: Mutex::new(st), done: watch::channel(false).0 });
        (id, run)
    }

    fn status(b: &Board, id: &str) -> String {
        b.core.tickets.get("b", id).unwrap().status.clone()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_run_that_ended_done_moves_its_card_to_done() {
        let b = board();
        let (id, run) = ended(&b, json!({ "status": "review", "outcome": "done" }));
        b.runs.apply_self_move(&run).await;
        assert_eq!(status(&b, &id), "done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_requested_move_is_independent_of_the_run_result() {
        let b = board();
        let (id, run) = ended(&b, json!({ "status": "review", "outcome": "blocked" }));
        b.runs.apply_self_move(&run).await;
        assert_eq!(status(&b, &id), "done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stopped_run_never_moves_its_card() {
        let b = board();
        let (id, run) = ended(&b, json!({ "status": "review", "outcome": "done" }));
        run.st.lock().stop_requested = true;
        b.runs.apply_self_move(&run).await;
        assert_eq!(status(&b, &id), "review");
    }

    fn notes(b: &Board, id: &str) -> Vec<String> {
        b.core.tickets.comments("b", id).iter().filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string)).collect()
    }

    /// One live huddle on every ticket; a close takes it away.
    struct OneHuddle(Mutex<Option<crate::tickets::huddle_gate::LiveHuddle>>);
    impl crate::tickets::hooks::BoardHooks for OneHuddle {
        fn live_huddles(&self, _slug: &str, _id: &str) -> Vec<crate::tickets::huddle_gate::LiveHuddle> {
            self.0.lock().clone().into_iter().collect()
        }
        fn close_huddle(&self, _slug: &str, _hid: &str, _why: Option<&str>) -> Result<(), String> {
            *self.0.lock() = None;
            Ok(())
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_runs_own_move_to_ready_closes_a_finished_huddle_and_waits_for_a_working_one() {
        use crate::tickets::huddle_gate::{CLOSE_REQUESTED, LiveHuddle, WORKING};
        for (state, wait, moved) in [(CLOSE_REQUESTED, false, true), (CLOSE_REQUESTED, true, false), (WORKING, false, false)] {
            let b = board();
            let hooks = Arc::new(OneHuddle(Mutex::new(Some(LiveHuddle { id: "h1".into(), state, hand_in_waiting: wait, why: "" }))));
            b.core.tickets.set_hooks(hooks.clone());
            let (id, run) = ended(&b, json!({ "status": "planning" }));
            let token = b.core.tickets.save_chat_start("b", &b.core.tickets.get("b", &id).unwrap()).unwrap();
            run.st.lock().start_request = token;
            run.st.lock().self_move = Some("ready".into());
            b.runs.apply_self_move(&run).await;
            assert_eq!(status(&b, &id), if moved { "ready" } else { "planning" }, "{state} {wait}");
            assert_eq!(hooks.0.lock().is_none(), moved, "closed only when finished");
            if !moved {
                assert!(notes(&b, &id).iter().any(|n| n.starts_with("Couldn't move it to ready") && n.contains("huddle h1")), "{:?}", notes(&b, &id));
            }
        }
    }

    fn active(b: &Board, fields: Value) -> (String, Arc<ActiveRun>, super::super::wiring::RunHooks) {
        let (id, run) = ended(b, fields);
        run.st.lock().self_move = None;
        b.runs.state.lock().runs.insert(RunLoop::key("b", &id), run.clone());
        (id, run, super::super::wiring::RunHooks { runs: b.runs.clone() })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn regression_quiet_move() {
        for column in ["review", "backlog"] {
            let b = board();
            let (id, run, hooks) = active(&b, json!({"status":"done","scheduleId":"quiet"}));
            // Quiet was already accepted when the final move arrived.
            run.st.lock().quiet_end = Some(("Nothing new".into(), 0.0));
            assert_eq!(hooks.request_self_move("b", &id, column), crate::tickets::hooks::SelfMove::Asked);
            b.runs.clone().after_run(run).await;
            assert_eq!(status(&b, &id), column);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn regression_review_actor() {
        let b = board();
        let (id, run, hooks) = active(&b, json!({"status":"backlog","deskUndo":{"id":"saved"}}));
        hooks.request_self_move("b", &id, "review");
        b.runs.clone().after_run(run).await;
        let t = b.runs.get("b", &id).unwrap();
        assert_eq!(t.status, "review");
        assert!(!t.is(crate::git::pr::USER_HELD_REVIEW) && t.is("deskUndo"));
        tokio::task::block_in_place(|| {
            b.core.tickets.update("b", &id, &obj(json!({"status":"backlog"})), true).unwrap();
            let t = b.core.tickets.update("b", &id, &obj(json!({"status":"review"})), true).unwrap();
            assert!(t.is(crate::git::pr::USER_HELD_REVIEW) && !t.is("deskUndo"));
        });
    }

    /// A run that moved its own card to Done and ended asking the user something, up to its end.
    async fn closed_itself_asking(fields: Value, before_end: impl Fn(&Board, &str, &ActiveRun)) -> (Board, String) {
        let b = board();
        let mut f = json!({ "status": "in_progress", "outcome": "needs_input", "sessionId": "s-1" });
        f.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        let (id, run, hooks) = active(&b, f);
        run.st.lock().asked = true;
        assert_eq!(hooks.request_self_move("b", &id, "done"), crate::tickets::hooks::SelfMove::Asked);
        before_end(&b, &id, &run);
        b.runs.clone().after_run(run).await;
        (b, id)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_run_that_closes_its_ticket_and_asks_in_the_same_reply_brings_it_back() {
        let (b, id) = closed_itself_asking(json!({}), |_, _, _| {}).await;
        assert_eq!(status(&b, &id), "review");
        // Also on Tracking only: what it asks shows.
        let tracked = json!({ "runEndedAt": "2026-12-02T00:00:00.000Z", "tracking": { "on": true, "since": "2026-12-01T00:00:00.000Z" } });
        let (b2, id2) = closed_itself_asking(tracked, |_, _, _| {}).await;
        assert_eq!(status(&b2, &id2), "review");
        assert!(notes(&b, &id).iter().any(|n| n == crate::families::board::UNPARKED_ASKING), "{:?}", notes(&b, &id));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ticket_that_closed_itself_stays_done_when_the_user_moved_or_stopped_it_or_it_was_blocked() {
        for (what, fields) in [("blocked", json!({ "outcome": "blocked" })), ("done", json!({ "outcome": "done" })), ("a task", json!({ "tool": true, "partOf": "t_0" }))] {
            let (b, id) = closed_itself_asking(fields, |_, _, _| {}).await;
            assert_eq!(status(&b, &id), "done", "{what}");
        }
        // Its own move is dropped then: the card stays where the user's move or stop put it.
        let (b, id) = closed_itself_asking(json!({}), |b, id, run| {
            run.st.lock().target_status = Some("done".into());
            b.core.tickets.patch("b", id, obj(json!({ "status": "done" }))).unwrap();
        })
        .await;
        assert_eq!(status(&b, &id), "done", "moved by the user");
        let (b, id) = closed_itself_asking(json!({ "status": "review" }), |_, _, run| run.st.lock().stop_requested = true).await;
        assert_eq!(status(&b, &id), "review", "stopped");
        assert!(!notes(&b, &id).iter().any(|n| n == crate::families::board::UNPARKED_ASKING));
    }

    /// A follow-up's run on a Done card, up to its end with `outcome`.
    async fn follow_up_ended(outcome: &str, fields: Value, before_end: impl Fn(&Board, &str, &ActiveRun)) -> (Board, String) {
        let b = board();
        let mut f = json!({ "status": "done", "outcome": outcome, "sessionId": "s-1", "followUpRun": { "returnTo": "done" } });
        f.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        let (id, run, _) = active(&b, f);
        before_end(&b, &id, &run);
        b.runs.clone().after_run(run).await;
        (b, id)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_follow_up_that_failed_or_could_not_start_brings_its_ticket_back_from_done() {
        for (outcome, fields) in [("failed", json!({})), ("blocked", json!({})), ("failed", json!({ "main": true })), ("failed", json!({ "main": true, "runEndedAt": "2026-12-02T00:00:00.000Z", "tracking": { "on": true, "since": "2026-12-01T00:00:00.000Z" } }))] {
            let (b, id) = follow_up_ended(outcome, fields.clone(), |_, _, _| {}).await;
            assert_eq!(status(&b, &id), "review", "{outcome} {fields}");
            assert_eq!(notes(&b, &id), [crate::families::board::UNPARKED_FAILED], "{outcome} {fields}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_run_stays_in_done_without_a_follow_up_or_when_the_user_or_the_limit_ended_it() {
        for (what, outcome, fields, column) in [
            ("no follow-up", "failed", json!({ "followUpRun": null }), "done"),
            ("limit", "limit", json!({}), "done"),
            ("stopped", "stopped", json!({}), "done"),
            ("ended well", "done", json!({}), "done"),
            ("a task", "failed", json!({ "tool": true, "partOf": "t_0" }), "done"),
            ("backlog", "failed", json!({ "status": "backlog", "followUpRun": { "returnTo": "backlog" } }), "backlog"),
        ] {
            let (b, id) = follow_up_ended(outcome, fields, |_, _, _| {}).await;
            assert_eq!(status(&b, &id), column, "{what}");
            assert!(notes(&b, &id).is_empty(), "{what}");
        }
        // The user's stop or move counts, also when the process failed at that moment.
        let (b, id) = follow_up_ended("failed", json!({}), |_, _, run| run.st.lock().stop_requested = true).await;
        assert_eq!(status(&b, &id), "done", "stopped as it failed");
        let (b, id) = follow_up_ended("failed", json!({}), |_, _, run| run.st.lock().target_status = Some("done".into())).await;
        assert_eq!(status(&b, &id), "done", "moved by the user");
    }

    struct PlanHook(Weak<Families>);
    impl crate::tickets::hooks::BoardHooks for PlanHook {
        fn after_update(&self, slug: &str, id: &str, status: Option<&str>, user: bool, _: bool) -> futures_util::future::BoxFuture<'_, ()> {
            if user && status == Some("ready") {
                self.0.upgrade().unwrap().resume_stopped_plan(slug, id, "manual start");
            }
            Box::pin(async {})
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn regression_ready_actor() {
        let b = board();
        b.core.tickets.set_hooks(Arc::new(PlanHook(Arc::downgrade(&b.runs.families))));
        let (id, run, hooks) = active(&b, json!({"status":"planning","main":true,"plan":{"state":"paused"},"deskUndo":true}));
        ended(&b, json!({"parentId":id,"tool":true,"kind":"build","status":"backlog"}));
        hooks.request_self_move("b", &id, "ready");
        b.runs.state.lock().runs.clear();
        b.runs.apply_self_move(&run).await;
        let t = b.runs.get("b", &id).unwrap();
        assert_eq!(t.status, "ready");
        assert_eq!(t.plan_state(), Some("paused"));
        assert!(t.is("deskUndo"));
        tokio::task::block_in_place(|| {
            b.core.tickets.update("b", &id, &obj(json!({"status":"review"})), true).unwrap();
            b.core.tickets.update("b", &id, &obj(json!({"status":"ready"})), true).unwrap();
            assert_ne!(b.runs.get("b", &id).unwrap().plan_state(), Some("paused"));
        });
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn regression_one_session() {
        for planning in [false, true] {
            let b = board();
            let (id, run, hooks) = active(&b, json!({"main":true,"status":if planning {"planning"} else {"review"}}));
            if planning {
                run.st.lock().chat = Some(Chat { mode:"refine".into(), ..Default::default() });
            }
            hooks.request_one_session("b", &id).unwrap();
            b.runs.state.lock().runs.clear();
            b.runs.apply_one_session(&run).await;
            let t = b.runs.get("b", &id).unwrap();
            assert!(!t.main && t.is("oneSessionStart") && !t.is("oneSessionAsked"));
            assert_eq!(t.status, "ready");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn regression_later_move() {
        let b = board();
        let (id, run, hooks) = active(&b, json!({"main":true,"status":"review"}));
        hooks.request_one_session("b", &id).unwrap();
        hooks.request_self_move("b", &id, "backlog");
        b.runs.clone().after_run(run).await;
        let t = b.runs.get("b", &id).unwrap();
        assert_eq!(t.status, "backlog");
        assert!(t.main && !t.is("oneSessionAsked"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn regression_later_conversion() {
        let b = board();
        let (id, run, hooks) = active(&b, json!({"main":true,"status":"planning"}));
        hooks.request_self_move("b", &id, "ready");
        hooks.request_one_session("b", &id).unwrap();
        assert!(!b.runs.get("b", &id).unwrap().is("startRequested"));
        assert!(run.st.lock().self_move.is_none());
        b.runs.state.lock().runs.clear();
        b.runs.apply_one_session(&run).await;
        assert!(!b.runs.get("b", &id).unwrap().main);
    }

    /// A main ticket whose run asked for one session (saved on the ticket, as `request_one_session` does).
    fn asked(b: &Board) -> (String, Arc<ActiveRun>) {
        let (id, run) = ended(b, json!({ "main": true, "status": "review", "outcome": "done", "sessionId": "s-1", "oneSessionAsked": true }));
        run.st.lock().self_move = None;
        (id, run)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_one_session_request_saved_on_the_ticket_switches_it_when_the_run_ends() {
        let b = board();
        let (id, run) = asked(&b);
        // Nothing in memory: the run's state carries no request, the ticket does.
        b.runs.apply_one_session(&run).await;
        let t = b.core.tickets.get("b", &id).unwrap();
        assert!(!t.main && !t.is("oneSessionAsked") && t.is("oneSessionStart"));
        assert_eq!((t.status.as_str(), t.s("sessionId")), ("ready", Some("s-1")));
        assert!(notes(&b, &id).iter().any(|n| n == crate::families::board::ONE_SESSION_NOTE));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stopped_or_moved_run_drops_the_request_with_a_note() {
        for (stop, target, note) in [(true, None, ONE_SESSION_STOPPED), (true, Some("backlog"), ONE_SESSION_MOVED)] {
            let b = board();
            let (id, run) = asked(&b);
            {
                let mut st = run.st.lock();
                st.stop_requested = stop;
                st.target_status = target.map(str::to_string);
            }
            b.runs.apply_one_session(&run).await;
            let t = b.core.tickets.get("b", &id).unwrap();
            assert!(t.main && !t.is("oneSessionAsked") && !t.is("oneSessionStart"), "{note}");
            assert_eq!(t.status, "review");
            assert!(notes(&b, &id).iter().any(|n| n == note), "{:?}", notes(&b, &id));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_switch_clears_the_request_and_says_why() {
        let b = board();
        let (id, run) = asked(&b);
        let mut m = Map::new();
        m.insert("title".into(), "Task".into());
        m.insert("body".into(), "".into());
        let task = b.core.tickets.create("b", m).unwrap().id.clone();
        b.core.tickets.patch("b", &task, obj(json!({ "tool": true, "kind": "build", "parentId": id, "status": "ready" }))).unwrap();
        b.runs.apply_one_session(&run).await;
        let t = b.core.tickets.get("b", &id).unwrap();
        assert!(t.main && !t.is("oneSessionAsked"));
        assert_eq!(t.status, "review");
        assert!(notes(&b, &id).iter().any(|n| n.starts_with("Couldn't run it as one session:") && n.contains("already has tickets in its family")));
    }

    struct ReplaceStart(Weak<RunLoop>);
    impl crate::tickets::hooks::BoardHooks for ReplaceStart {
        fn fresh_for_work(&self, slug: &str, id: &str, _: Option<bool>) {
            self.0.upgrade().unwrap().tickets.patch(slug, id, obj(json!({"startRequested":"newer"}))).unwrap();
        }
    }

    async fn pending_start(change: &str, restart: bool) {
        use super::super::wiring::RunHooks;
        use crate::tickets::hooks::SelfMove;
        let b = board();
        let (id, run) = ended(&b, json!({"main":true,"status":"planning"}));
        run.st.lock().chat = Some(Chat { user:true, mode:"refine".into(), text:"Start building".into(), ..Default::default() });
        b.runs.state.lock().runs.insert(RunLoop::key("b", &id), run.clone());
        let hooks = RunHooks { runs: b.runs.clone() };
        assert_eq!(hooks.request_self_move("b", &id, "ready"), SelfMove::Asked);
        if change == "cancel" {
            b.runs.chat_now("b", &id, "Hold off, stay in Planning", ChatOptions::default()).unwrap();
            assert!(!b.core.tickets.get("b", &id).unwrap().is("startRequested"));
        } else if change == "stop" {
            run.st.lock().started = true;
            b.runs.stop_run(&run);
            assert!(!b.core.tickets.get("b", &id).unwrap().is("startRequested"));
        } else if change == "legacy" {
            b.core.tickets.patch("b", &id, obj(json!({"startRequested":true}))).unwrap();
        } else if change == "edit" {
            b.core.tickets.patch("b", &id, obj(json!({"body":"A different plan"}))).unwrap();
        } else if change == "retry" {
            b.core.tickets.patch("b", &id, obj(json!({"title":"A different plan"}))).unwrap();
            assert_eq!(hooks.request_self_move("b", &id, "ready"), SelfMove::NeedsStart);
        } else if change == "steer" {
            let msg = obj(json!({"id":"withdraw","text":"Hold off, stay in Planning","state":"queued"}));
            b.runs.steer(&run, &msg);
            assert!(run.st.lock().self_move.is_none());
        } else if change == "replace" {
            b.core.tickets.set_hooks(Arc::new(ReplaceStart(Arc::downgrade(&b.runs))));
        }
        b.runs.state.lock().runs.clear();
        if restart {
            std::fs::remove_dir_all(b.runs.board_path("b").unwrap()).unwrap();
            let runs = b.runs.clone();
            tokio::task::spawn_blocking(move || runs.recover()).await.unwrap();
        } else {
            b.runs.apply_self_move(&run).await;
        }
        assert_eq!(status(&b, &id), if change == "unchanged" { "ready" } else { "planning" });
        let t = b.core.tickets.get("b", &id).unwrap();
        if change == "replace" {
            assert_eq!(t.s("startRequested"), Some("newer"));
        } else {
            assert!(!t.is("startRequested"));
        }
        if change == "cancel" {
            assert!(run.st.lock().self_move.is_none());
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_replaced_during_commit() { pending_start("replace", false).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_replaced_during_restart() { pending_start("replace", true).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_unchanged() { pending_start("unchanged", false).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_cancelled() { pending_start("cancel", false).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_cancelled_restart() { pending_start("cancel", true).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_retry_after_edit() { pending_start("retry", false).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_steer_before_provider_ready() { pending_start("steer", false).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_stop_before_restart() { pending_start("stop", true).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_unbound_legacy_request() { pending_start("legacy", true).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_edited() { pending_start("edit", false).await; }
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_start_edited_restart() { pending_start("edit", true).await; }

    fn could_not_start(b: &Board, id: &str) -> Vec<String> {
        let p = b.core.tickets.ticket_dir("b", id).join("comments.jsonl");
        std::fs::read_to_string(p).unwrap_or_default().lines().filter(|l| l.contains("\"Could not start")).map(str::to_owned).collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn planning_blocks_direct_dispatch_and_recovers_a_chat_start() {
        use super::super::wiring::RunHooks;
        use crate::tickets::hooks::SelfMove;
        let b = board();
        let (main, run) = ended(&b, json!({"main":true,"status":"planning"}));
        let (task, _) = ended(&b, json!({"tool":true,"parentId":main,"kind":"build","status":"ready"}));
        assert!(b.runs.start("b", &task, None, None).unwrap().contains("Planning"));
        assert!(!b.runs.is_running("b", &task));
        assert!(b.runs.requeue("b", &task).is_err());
        assert!(b.runs.start("b", &main, None, None).is_some());
        // Its design went while it waited in Ready: no failed run, its teammate settles it in Planning.
        let (ui, _) = ended(&b, json!({"title":"Improve UI", "status":"ready"}));
        assert_eq!(b.runs.start("b", &ui, None, None), None);
        let t = b.core.tickets.get("b", &ui).unwrap();
        assert_eq!((t.status.as_str(), t.is("error"), t.is("outcome")), ("planning", false, false));
        assert!(b.runs.is_running("b", &ui));
        let told = b.runs.run_of("b", &ui).unwrap().chat().unwrap();
        assert!(told.text.contains("Target design") && told.refine() && !told.user, "{}", told.text);
        // The told run itself fails in this bare setup, in the background: its own line may be there already.
        let lines = could_not_start(&b, &ui);
        assert_eq!(lines.iter().filter(|l| l.contains("Could not start yet: ")).count(), 1, "{lines:?}");
        let hooks = RunHooks { runs: b.runs.clone() };
        run.st.lock().chat = Some(Chat { user:true, mode:"refine".into(), text:"go ahead with the design".into(), ..Default::default() });
        b.runs.state.lock().runs.insert(RunLoop::key("b", &main), run.clone());
        assert_eq!(hooks.request_self_move("b", &main, "ready"), SelfMove::Asked);
        assert!(b.core.tickets.get("b", &main).unwrap().is("startRequested"));
        b.runs.state.lock().runs.clear();
        std::fs::remove_dir_all(b.runs.board_path("b").unwrap()).unwrap();
        let runs = b.runs.clone();
        tokio::task::spawn_blocking(move || runs.recover()).await.unwrap();
        let t = b.core.tickets.get("b", &main).unwrap();
        assert_eq!(t.status, "ready");
        assert!(!t.is("startRequested"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_build_reply_resumes_when_the_user_answers() {
        let b = board();
        let (id, mut run) = ended(&b, json!({"main":true, "status":"review", "outcome":"needs_input", "plan":{"state":"running"}}));
        ended(&b, json!({"tool":true, "kind":"build", "parentId":id, "status":"ready"}));
        Arc::get_mut(&mut run).unwrap().no_edit = true;
        run.st.lock().chat = Some(Chat { mode:"act".into(), user:true, ..Default::default() });
        b.runs.begin(&run).unwrap();
        let t = b.core.tickets.get("b", &id).unwrap();
        assert_eq!(t.status, "in_progress");
        assert!(!t.is("outcome"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn legacy_planning_restart_requires_an_interrupted_build_to_resume() {
        let b = board();
        let family = |status: &str| {
            let (id, _) = ended(&b, json!({"main":true,"status":"planning","plan":{"state":"running"}}));
            ended(&b, json!({"tool":true,"parentId":id,"kind":"build","status":"done","runCount":1}));
            let (task, _) = ended(&b, json!({"tool":true,"parentId":id,"kind":"build","status":status}));
            (id, task)
        };
        let (paused, queued) = family("ready");
        let (active, interrupted) = family("in_progress");
        // Leave recovered work in Ready without starting a provider.
        std::fs::remove_dir_all(b.runs.board_path("b").unwrap()).unwrap();
        let runs = b.runs.clone();
        tokio::task::spawn_blocking(move || runs.recover()).await.unwrap();
        assert_eq!(status(&b, &paused), "planning");
        assert!(!b.runs.is_running("b", &queued));
        assert!(b.runs.start("b", &queued, None, None).unwrap().contains("Planning"));
        assert_eq!(status(&b, &active), "in_progress");
        assert_eq!(status(&b, &interrupted), "ready");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restart_after_plan_close_does_not_wake_the_finished_build() {
        let b = board();
        let (id, _) = ended(&b, json!({"main":true, "status":"in_progress", "plan":{"state":"done"}}));
        ended(&b, json!({"tool":true, "kind":"build", "parentId":id, "status":"done"}));
        std::fs::remove_dir_all(b.runs.board_path("b").unwrap()).unwrap();
        let runs = b.runs.clone();
        tokio::task::spawn_blocking(move || runs.recover()).await.unwrap();
        let t = b.core.tickets.get("b", &id).unwrap();
        assert_eq!(t.status, "review");
        assert_eq!(t.plan_state(), Some("done"));
        assert!(!notes(&b, &id).iter().any(|n| n.contains("waking it again")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_shutdown_keeps_the_request_and_recovery_applies_it_after_the_restart() {
        let b = board();
        let (id, run) = asked(&b);
        // The daemon went down while the run was going: the card was left In Progress and the request kept.
        b.core.tickets.patch("b", &id, obj(json!({ "status": "in_progress", "outcome": null, "runStartedAt": "2026-12-04T00:00:00.000Z" }))).unwrap();
        b.runs.state.lock().shutting_down = true;
        b.runs.apply_one_session(&run).await;
        assert!(b.core.tickets.get("b", &id).unwrap().is("oneSessionAsked"));
        // The next daemon (no project folder here, so nothing is dispatched and the card stays where recovery put it).
        b.runs.state.lock().shutting_down = false;
        let project = b.runs.board_path("b").unwrap();
        std::fs::remove_dir_all(&project).unwrap();
        let runs = b.runs.clone();
        tokio::task::spawn_blocking(move || runs.recover()).await.unwrap();
        let t = b.core.tickets.get("b", &id).unwrap();
        assert!(!t.main && !t.is("oneSessionAsked") && t.is("oneSessionStart") && !t.is("plan") && !t.is("runStartedAt"));
        assert_eq!((t.status.as_str(), t.s("sessionId")), ("ready", Some("s-1")));
        let n = notes(&b, &id);
        assert!(n.iter().any(|n| n == rules::ONE_SESSION_RECOVERED) && n.iter().any(|n| n == crate::families::board::ONE_SESSION_NOTE), "{n:?}");
        assert!(!n.iter().any(|n| n.starts_with("Interrupted by daemon restart")), "{n:?}");
    }
}

#[cfg(test)]
mod keep_tests {
    use super::*;
    use crate::api::{SessionInfo, StandIn};
    use crate::core::{Core, Services};
    use crate::git::ops::mem::MemBoard;

    /// A session whose cache went cold two hours ago with 200k tokens in it (over the 150k default).
    struct ColdBig;
    impl SessionInfo for ColdBig {
        fn summary(&self, _: &str) -> Option<Value> {
            Some(json!({ "cache": { "at": "2026-01-01T00:00:00.000Z", "ttl": "1h", "tokens": 200_000, "coldTokens": 200_000 } }))
        }
        fn version(&self, _: &str) -> Option<String> {
            None
        }
        fn entries(&self, _: &str) -> Vec<Value> {
            Vec::new()
        }
    }

    fn board() -> (tempfile::TempDir, Arc<Core>, Arc<RunLoop>) {
        board_with(Arc::new(ColdBig))
    }

    fn board_with(sessions: Arc<dyn SessionInfo>) -> (tempfile::TempDir, Arc<Core>, Arc<RunLoop>) {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let mem = MemBoard::default();
        mem.profiles.lock().push(profile);
        let core = Core::new(d.path(), Services::stand_ins());
        let git = Git::new(d.path(), Arc::new(mem));
        let runs = RunLoop::new(RunLoopDeps {
            root: d.path().to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git,
            sessions,
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("/nonexistent/claude-for-tests"),
        });
        (d, core, runs)
    }

    /// A main ticket in Review with an old, big chat.
    fn main_ticket(core: &Core) -> String {
        let mut m = Map::new();
        m.insert("title".into(), "Feature".into());
        m.insert("body".into(), "".into());
        m.insert("main".into(), Value::Bool(true));
        let id = core.tickets.create("b", m).unwrap().id.clone();
        core.tickets.patch("b", &id, obj(json!({ "status": "review", "sessionId": "s-old" }))).unwrap();
        id
    }

    fn started_fresh(core: &Core, id: &str) -> bool {
        core.tickets.get("b", id).unwrap().is("freshAuto")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_anyway_keeps_an_old_big_main_chat() {
        let (_d, core, runs) = board();
        let id = main_ticket(&core);
        let _ = runs.chat("b", &id, "carry on", ChatOptions { keep: true, ..Default::default() });
        assert!(!started_fresh(&core, &id), "a kept message must not start a fresh chat");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_plain_message_on_an_old_big_main_chat_still_starts_fresh() {
        let (_d, core, runs) = board();
        let id = main_ticket(&core);
        let _ = runs.chat("b", &id, "carry on", ChatOptions::default());
        assert!(started_fresh(&core, &id), "without keep the cold, big chat starts fresh as before");
    }

    /// Right after a start the board hasn't looked at any session yet: the wake reads the size itself (t_20261226_5bmk).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_wake_right_after_a_restart_knows_the_chats_size() {
        struct NotReadYet;
        impl SessionInfo for NotReadYet {
            fn summary(&self, _: &str) -> Option<Value> {
                None
            }
            fn summary_now(&self, id: &str) -> Option<Value> {
                ColdBig.summary(id)
            }
            fn version(&self, _: &str) -> Option<String> {
                None
            }
            fn entries(&self, _: &str) -> Vec<Value> {
                Vec::new()
            }
        }
        let (_d, core, runs) = board_with(Arc::new(NotReadYet));
        for main in [true, false] {
            let id = main_ticket(&core);
            let wait = json!({ "dueAt": "2099-01-01T00:00:00.000Z", "note": "check it live", "setAt": "2026-01-01T00:00:00.000Z", "wait": { "kind": "restart" } });
            core.tickets.patch("b", &id, obj(json!({ "main": main, "outcome": "done", "followUp": wait }))).unwrap();
            let _ = runs.wake_follow_up("b", &id, false);
            assert!(started_fresh(&core, &id), "main: {main}");
        }
    }

    /// The check after a late restart: a plain ticket's cold, big chat isn't reread in full for it (t_20261226_5bmk).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_check_after_a_late_restart_starts_fresh_on_a_plain_ticket() {
        let (_d, core, runs) = board();
        let plain = |tool: bool, waited: &str| {
            let mut m = Map::new();
            m.insert("title".into(), "Small".into());
            m.insert("body".into(), "Change one line.".into());
            let id = core.tickets.create("b", m).unwrap().id.clone();
            let log = json!([{ "at": "2026-01-01T03:00:00.000Z", "kind": "woke", "waited": waited, "event": "The board restarted" }]);
            core.tickets.patch("b", &id, obj(json!({ "status": "review", "outcome": "done", "sessionId": "s-old", "tool": tool, "followUpLog": log }))).unwrap();
            id
        };
        let wake = || ChatOptions { follow_up: true, ..Default::default() };
        let id = plain(false, "restart");
        let _ = runs.chat("b", &id, "check it live", wake());
        assert!(started_fresh(&core, &id));
        // The user's own message, another wait and a task keep their chat, as before.
        let id = plain(false, "restart");
        let _ = runs.chat("b", &id, "and the colour?", ChatOptions::default());
        assert!(!started_fresh(&core, &id), "a message");
        let id = plain(false, "ticket");
        let _ = runs.chat("b", &id, "check it", wake());
        assert!(!started_fresh(&core, &id), "another wait");
        let id = plain(true, "restart");
        let _ = runs.chat("b", &id, "check it", wake());
        assert!(!started_fresh(&core, &id), "a task");
    }
}

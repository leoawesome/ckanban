//! Board mode in the server (`docs/rust-port-board-plan.md` 3.1): decides at start whether the Rust board
//! (`ckanban-board`, `rust/board/`) owns the board this time, and holds it while it does. Off by default: without
//! `CKANBAN_RUST_BOARD=1` or `<data>/rust-board` holding `on`, nothing here runs and `ckanban-rs dev` is the front
//! server it was.
//!
//! On: take `<data>/board.lock`, start the Rust core, then start Bun as the satellite (`CKANBAN_SATELLITE=1`). If the
//! lock is held or the core can't start, or board mode ended uncleanly three times in 10 minutes, Bun runs the whole
//! board instead (full mode, as with board mode off) and the reason goes to this process's output (`daemon.log`
//! under launchd) and `<data>/rust-board-status.json`.
//!
//! Every request in board mode goes through `handle` (R13), in Bun's order (`route()` and `api()` in
//! `src/api/server.ts`): the satellite's own calls (`/api/internal/...` with the edge header,
//! `ckanban_board::gate::edge`); the request gate (`requestRefusal`: Host, the Origin of a change; on the phone access
//! listener phone access on, the tailnet host and the owner's login), a plain-text 403 as Bun sends it; the system
//! routes (R13: `health`, `version`, `claude/*`, `pick-folder`, `cron/preview`, `debug/profile`), each after the
//! JSON-only rule; then the other tasks' routes below; on
//! this Mac's listener the front's native routes (usage, spend, passes, agents), then Bun; on the phone access
//! listener Bun, told it is a phone request. Bun checks the gate again on its side.
//!
//! Routes the Rust board answers itself (more with each task): `GET /api/events`; R1's reads from the ticket index
//! (`GET /api/profiles`, `/api/profiles/:p`, `/api/profiles/:p/tickets`, `/api/profiles/:p/tickets/:id`,
//! `/api/tickets`, `/api/inbox`); the session routes (R5: a ticket's conversation, tool, agent and workflow details,
//! chat search and read, the board folder's sessions); a ticket's outputs, the files its chat mentions, its Changes
//! tab, the board's Files panel, `detect-setup` and `/api/version-history` (R6, `ckanban_board::git::routes`); the browsers,
//! devices and terminal routes (R9, `ckanban_board::browsers::routes`); the team routes (R11b:
//! `/api/profiles/:p/huddle-presets`, `/huddle-templates`, `POST /squads`, `/memory`, after the same Host,
//! Origin and JSON type checks Bun makes); the quick chat routes (R8: `/api/profiles/:p/chats...`; quick chats
//! replying when board mode stops are continued at the next start); the ticket and board writes (R2a,
//! `ckanban_board::tickets::routes`: create, change, delete, move, comments, snooze, seen, the chat's cards, boards
//! POST/PATCH/DELETE, attachments, avatars, snippets); the huddle rooms (R11a, `ckanban_board::huddles::routes`:
//! `/api/profiles/:p/huddles...`, after the team routes' gate).
//! The outside services (P2, `crate::outside`): `/api/mcp*`, `/api/agents*`, `/api/remote`, `/api/passes*` and
//! `/api/bug-report*`, on both listeners, right after the system routes.
//! Everything else goes on to the usage, spend, passes and agents routes, then to Bun, as in front mode.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use ckanban_board::browsers::{self, Browsers, FileLookup};
use ckanban_board::core::{Core, Services};
use ckanban_board::history::History;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use ckanban_board::events::{self, EventHooks};
use ckanban_board::gate::remote::RemoteFile;
use ckanban_board::gate::request::{self, LISTENER_HEADER, Listener, Seen};
use ckanban_board::gate::{housekeeping, system, update::UpdateChecker};
use ckanban_board::runs::model_versions::ModelVersions;
use ckanban_board::schedules::cron;
use ckanban_board::team::own_board;
use ckanban_board::git::{self, routes::GitRoutes};
pub use ckanban_board::git::routes::Next;
use ckanban_board::lock::{self, BoardLock};
use ckanban_board::mode;
use ckanban_board::quickchat::routes::{self as chat_routes, ChatReq, UserCheck};
use ckanban_board::quickchat::{QuickChatOptions, QuickChats};
use ckanban_board::sessions::routes::{self as session_routes, HUDDLE_HEADER, RUN_HEADER};
use ckanban_board::sessions::service::Sessions;
use ckanban_board::huddles::{self as huddle_mod, AgentOptions, Agents, Huddles};
use ckanban_board::team::{self, Team};
use ckanban_board::teammates;
use ckanban_board::runloop::live_pass::Live;
use ckanban_board::runloop::restart_asked;
use crate::identify::{live_of, proven_of};
use ckanban_board::tickets::routes::{self as write_routes, Reply, Writes};
use ckanban_board::tickets::wiring::{TicketOps, Wired};
use ckanban_board::runloop::wiring::RunHooks;
use ckanban_board::runloop::{RunLoop, RunLoopDeps, RunLoopOptions};
use ckanban_core::time::{iso, now_ms};
use serde_json::{Value, json};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HOST, HeaderMap, HeaderValue, ORIGIN};
use hyper::{Method, Request, Response, StatusCode};

use crate::guard;
use crate::mask;
use crate::passes;
use crate::web::{Body, Web, plain, wants_upgrade};
use crate::routes::{Native, json_type, local_host, local_origin, query_param};

/// The largest quick chat request body Rust reads (a message is at most 100,000 characters; Bun takes up to 128 MB).
const CHAT_BODY_LIMIT: usize = 8 << 20;

pub(crate) const QUICK_CHAT_HEADER: &str = "x-ckanban-quick-chat";
use ckanban_board::runloop::ask::ASK_HEADER;
/// How long board mode waits for the data lock (an owner that is stopping lets go in a moment).
const LOCK_WAIT: Duration = Duration::from_secs(5);
/// The largest request body the board's own routes read (a squad with every field full is well under 1 MB).
const MAX_BODY: usize = 8 << 20;

/// The slug of a teammate's own board that a request sends something to, below the board itself (`/api/profiles/<slug>/...`).
fn own_board_of(path: &str) -> Option<String> {
    let (slug, _) = path.strip_prefix("/api/profiles/")?.split_once('/')?;
    own_board::bot_of(slug).map(|_| slug.to_string())
}

pub struct BoardMode {
    history: Shared<BoxFuture<'static, Arc<History>>>,
    pub core: Arc<Core>,
    /// Teammates, squads and role notes (R11b).
    pub team: Arc<Team>,
    /// Who does which job, where each one is, and deleting one with a hand-over.
    mates: Arc<teammates::Teammates>,
    legacy_setup: bool,
    /// Huddle rooms (R11a).
    pub huddles: Arc<Huddles>,
    /// What runs for the huddles (R11c).
    pub agents: Arc<Agents>,
    /// Lessons, links finder, recall, ticket and team usage (R12).
    pub extras: Arc<ckanban_board::extras::Extras>,
    pub dreaming: Arc<ckanban_board::dreaming::Dreaming>,
    /// The Chat page.
    pub chatpage: Arc<ckanban_board::chatpage::ChatPage>,
    /// Schedules, one-time jobs and automations, and their timers (R10).
    pub schedules: Arc<ckanban_board::schedules::Schedules>,
    /// R9: devices, board browsers, named Chromes and the terminal.
    pub(crate) browsers: Arc<Browsers>,
    browser_routes: browsers::routes::RouteCtx,
    /// The same for a phone request: `userOnly` lets the owner's phone in after the header checks (Bun's
    /// `listener === "remote"`; the phone listener's gate already checked the login).
    phone_routes: browsers::routes::RouteCtx,
    /// The same for the Cloudflare gate port: its login was checked before any route (`guard::cloudflare_user`).
    cf_routes: browsers::routes::RouteCtx,
    pub(crate) sessions: Arc<Sessions>,
    chats: Arc<QuickChats>,
    pub(crate) hooks: Arc<EventHooks>,
    pub(crate) git: Arc<GitRoutes>,
    /// R6: ticket copies; Free up space (`/api/disk/free-up`).
    landing: Arc<git::landing::Git>,
    /// Free space on the disk of the ticket folders (`GET /api/disk`, the low-disk banner).
    disk: Arc<git::disk::DiskSpace>,
    /// Full Disk Access on a Mac (disk_access.rs): the popup's notice and the settings row.
    disk_access: Arc<crate::disk_access::DiskAccess>,
    /// R2a: the ticket and board writes.
    pub(crate) writes: Arc<Writes>,
    /// R7a: the run loop.
    pub runs: Arc<RunLoop>,
    /// Notified when a requested restart may go ahead (no work left, or 2 minutes passed): `dev()` then stops.
    pub exit: Arc<tokio::sync::Notify>,
    /// Keep-awake while boards with "Keep this Mac awake" have work going (`GET /api/awake`).
    awake: Arc<ckanban_board::runs::awake::StayAwake>,
    /// The pass store, for key cards (`connect_passes`).
    passes: Arc<std::sync::OnceLock<Arc<passes::Passes>>>,
    public_port: u16,
    remote_port: u16,
    root: PathBuf,
    remote: RemoteFile,
    /// Remote agents' keys and logs (`crate::remote_agents`), shared with the Cloudflare gate port's `/mcp`.
    pub remote_agents: Arc<crate::remote_agents::Store>,
    /// How much of each open upload is here.
    pub arrivals: Arc<crate::arrivals::Arrivals>,
    /// `cloudflare.json`, shared with the Cloudflare gate port (`cf_gate`).
    pub cf: Arc<crate::outside::cloudflare::settings::SettingsFile>,
    /// The Cloudflare gate port (set by `dev()`); the setup calls `sync()` on it after it saves `cloudflare.json`.
    pub cf_gate: OnceLock<Arc<crate::cf_gate::CfGate>>,
    /// Tickets shared with colleagues by link (`crate::share`).
    pub shares: Arc<crate::share::Shares>,
    speech: Arc<crate::speech::Speech>,
    updates: UpdateChecker,
    /// Update now (`POST /api/update`): one update at a time, its progress in `install` of `/api/version`.
    installer: Arc<crate::self_update::Installer>,
    /// `learnedVersions` for `claude/defaults` (`<data>/model-versions.json`; R7a's runs will share one).
    versions: Arc<ModelVersions>,
    /// `GET /api/providers`: each AI's setup, probed off the request path and kept.
    catalog: Arc<ckanban_board::provider::catalog::Catalog>,
    /// `GET /api/ai-tools`: the AI tools' versions, and updating one.
    ai_tools: Arc<ckanban_board::provider::tools::AiTools>,
    /// Claude's plan usage as last kept (no request to Anthropic), for `/api/providers`; set by `start_plan`.
    plan_kept: OnceLock<Arc<dyn Fn() -> Value + Send + Sync>>,
    /// P2: the outside services (MCP servers, passes and sign-ins, phone access, agents, bug reports), once the server
    /// starts them (`connect_outside`).
    pub(crate) outside: OnceLock<Arc<crate::outside::routes::Outside>>,
    outside_sat: Arc<crate::outside::edge::OutsideSatellite>,
    /// The ckanban connection list for runs: run claims, and the offer the sign-ins plug in (`connect_outside`).
    connections: Arc<ckanban_board::runs::connections::Connections>,
    publish_run: Arc<OnceLock<ckanban_board::git::publish::PublishRun>>,
    /// P1a, P1b: the helper (what waits on the user, its messages and decisions, and sending them).
    pub helper: Arc<ckanban_board::helper::Helper>,
    _lock: BoardLock,
}

/// The board for this start: the data folder's lock, the core and everything that runs on it. Err: it can't start
/// (the lock is held by another daemon, a folder it can't read); the server exits with the reason and launchd tries
/// again.
pub async fn prepare(root: &Path, public_port: u16, remote_port: u16) -> Result<Arc<BoardMode>, String> {
    let crashes = mode::recent_crashes(mode::read_status(root).as_ref(), now_ms());
    let r = root.to_path_buf();
    let taken = tokio::task::spawn_blocking(move || lock::take(&r, LOCK_WAIT)).await.unwrap_or_else(|e| Err(e.to_string()));
    let lock = taken?;
    let sessions = Sessions::new(root, text_masker(root));
    let mut services = Services::stand_ins();
    services.sessions = sessions.clone();
    // R7a: the run loop, made once the ticket writes and families exist; services made before it ask it through this.
    let late_runs = ckanban_board::runloop::wiring::LateRuns::new();
    services.runs = late_runs.clone();
    let browsers = Browsers::new(root, Arc::new(FileLookup::new(root)), services.sessions.clone());
    services.devices = browsers.clone();
    // P2: pass calls and publishing are the board's own (`connect_outside`); nothing goes to Bun since P4.
    let outside_sat = crate::outside::edge::OutsideSatellite::new(Arc::new(ckanban_board::api::StandIn));
    services.satellite = outside_sat.clone();
    // R11a: huddle rooms (their live state goes into every ticket view).
    let team = Arc::new(Team::for_daemon(root));
    // First: an older version of the board may have saved the teammates since (`team::kept`).
    let t = team.clone();
    let _ = tokio::task::spawn_blocking(move || t.restore_kept()).await;
    let t = team.clone();
    if let Ok(Err(e)) = tokio::task::spawn_blocking(move || ckanban_board::team::moving::mark_new_folder(&t)).await {
        eprintln!("ckanban-rs: couldn't mark the new data folder: {e}");
    }
    // A board's own Notes for all move into its board file, once, before anything runs (`team::memory`).
    let t = team.clone();
    let _ = tokio::task::spawn_blocking(move || team::memory::move_all(t.data_dir())).await;
    let huddles = Huddles::new(root, team.clone());
    huddles.files.set_mask(masker(root));
    services.huddles = huddles.clone();
    let core = Core::new(root, services);
    browsers.attach(core.bus.clone());
    // A board's settings and its teammates follow each other (`team::ai_rows`): the settings page hears of a change
    // the teammates made, and an AI's plain name is the same in both places.
    core.tickets.set_team(team.clone());
    let bus = core.bus.clone();
    team.set_board_saved(Arc::new(move |slug: &str, p: &serde_json::Map<String, Value>| bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": p }))));
    let r = root.to_path_buf();
    team.set_label_saved(Arc::new(move |ai: &str, name: &str| {
        use ckanban_board::tickets::files;
        let _guard = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
        let saved = files::list_avatars(&r).and_then(|m| files::with_bot_name(&m, ai, Some(&Value::from(name)))).and_then(|m| files::save_avatars(&r, &m));
        if let Err((_, e)) = saved {
            eprintln!("[team] {ai}: its name isn't saved for the older screens: {e}");
        }
    }));
    browsers.set_linked(browsers::linked_from_index(core.index.clone(), browsers.lookup.clone()));
    if let Err(e) = core.start(Core::steps()).await {
        drop(lock);
        return Err(e);
    }
    // The session watcher and the projects folder feed (R5): `session.updated` on the board's event stream.
    sessions.start(&core);
    // Quick chats (R8): replies a stop cut off are continued and held messages sent (`quickChats.recover`); at the
    // stop, replies in progress are marked for the next start.
    let chats = QuickChats::new(root, core.bus.clone(), QuickChatOptions::from_env());
    chats.set_team(team.clone());
    let c = chats.clone();
    let _ = tokio::task::spawn_blocking(move || c.recover_chats()).await;
    let c = chats.clone();
    core.on_stop("quick chats", move || c.shutdown());
    if let Err(e) = mode::record_board(root, crashes) {
        eprintln!("ckanban-rs: can't write {}: {e}", mode::status_path(root).display());
    }
    eprintln!("ckanban-rs: the board owns this data folder");
    // Start-up clean-ups, report-only (plan 5.3).
    let r = root.to_path_buf();
    tokio::spawn(async move { housekeeping::at_start(&r).await });
    // Board browsers adopted (Bun's Chromes included), their upkeep and the terminal watcher, in the background.
    browsers.start(&core);
    let mask = masker(root);
    let hooks = Arc::new(EventHooks { views: core.services.views.clone(), cut: core.services.cut.clone(), mask: mask.clone() });
    let browser_routes = browsers::routes::RouteCtx {
        public_port,
        mask: mask.clone(),
        user_only: Arc::new(|h, peer| Box::pin(async move { crate::guard::user_only(&h, peer).await })),
        user_reads: Arc::new(|h, peer| Box::pin(async move { crate::guard::user_reads(Listener::Local, &h, peer, 0).await })),
    };
    let phone_routes = browsers::routes::RouteCtx {
        public_port,
        mask: mask.clone(),
        user_only: Arc::new(move |h, peer| Box::pin(async move { crate::guard::phone_user(&h, peer, remote_port).await })),
        user_reads: Arc::new(move |h, peer| Box::pin(async move { crate::guard::user_reads(Listener::Remote, &h, peer, remote_port).await })),
    };
    let cf_routes = browsers::routes::RouteCtx {
        public_port,
        mask: mask.clone(),
        user_only: Arc::new(|h, peer| Box::pin(async move { crate::guard::cloudflare_user(&h, peer).await })),
        user_reads: Arc::new(|h, peer| Box::pin(async move { crate::guard::user_reads(Listener::Cloudflare, &h, peer, 0).await })),
    };
    // P2: the Share menu's Publish; the helper command is known once the server has its Bun (`connect_outside`).
    let publish_run: Arc<OnceLock<ckanban_board::git::publish::PublishRun>> = Arc::new(OnceLock::new());
    let pr = publish_run.clone();
    let publisher = ckanban_board::git::publish::Publisher::new(
        core.tickets.clone(),
        Arc::new(move |ask: Value| match pr.get() {
            Some(run) => run(ask),
            None => Box::pin(async { json!({ "ok": false, "error": "the board is still starting; try again in a moment" }) }),
        }),
    );
    let _ = outside_sat.publisher.set(publisher.clone());
    let git = GitRoutes::new(root, public_port, mask, core.services.runs.clone()).with_publisher(publisher);
    git::start_jobs(&core);
    // Cards whose copies change the same files ("Same files as N tickets"): once a minute and after each run.
    git::overlap::start(&core);
    // R2a: ticket writes, with comments masked as they are saved and the steps already in Rust plugged in.
    core.tickets.set_mask(text_masker(root));
    core.tickets.set_ticket_mask(ticket_masker(root));
    let s = sessions.clone();
    core.tickets.on_written(move |slug, id| s.ticket_changed(slug, id));
    let _ = sessions.board.set(core.tickets.clone());
    let ops = Arc::new(TicketOps { tickets: core.tickets.clone(), families: Default::default(), runs: Default::default() });
    let landing = git::landing::Git::new(root, ops.clone());
    // Update now: its progress goes out as `update.updated` (the state's fields, as `restart.updated` does).
    // Run in the foreground (`ckanban dev` in a terminal, not the launchd job): nobody starts it again after it exits,
    // so Update now doesn't restart it; the page says to restart it yourself.
    // On Linux something always starts it again: the systemd service, or the board itself when started by hand
    // (main.rs).
    let under_launchd = std::env::var("XPC_SERVICE_NAME").is_ok_and(|v| v == crate::cli::launchd::LABEL) || crate::cli::LINUX;
    let installer = crate::self_update::Installer::for_daemon(root, ckanban_board::gate::update::VERSION, under_launchd);
    let bus = core.bus.clone();
    installer.on_change(move |st| {
        let mut e = serde_json::Map::new();
        e.insert("type".into(), json!("update.updated"));
        if let Value::Object(o) = st {
            e.extend(o.clone());
        }
        bus.emit_json(Value::Object(e));
    });
    // Free space for the low-disk banner: read again every minute (sent only when it moves) and when Free up space ends.
    let disk = Arc::new(git::disk::DiskSpace::new(root));
    let (bus, d) = (core.bus.clone(), disk.clone());
    landing.on_free_up(move |st| {
        bus.emit_json(json!({ "type": "disk.freeup", "status": st }));
        if st["state"] == "done" {
            let (bus, d) = (bus.clone(), d.clone());
            tokio::task::spawn_blocking(move || {
                if let Some(space) = d.refresh_changed() {
                    bus.emit_json(json!({ "type": "disk.space", "space": space }));
                }
            });
        }
    });
    let (bus, d) = (core.bus.clone(), disk.clone());
    let disk_timer = tokio::spawn(async move {
        let mut tick = tokio::time::interval(git::disk::KEEP);
        loop {
            tick.tick().await;
            let d = d.clone();
            if let Ok(Some(space)) = tokio::task::spawn_blocking(move || d.refresh_changed()).await {
                bus.emit_json(json!({ "type": "disk.space", "space": space }));
            }
        }
    });
    core.on_stop("disk-space", move || disk_timer.abort());
    let bus = core.bus.clone();
    let disk_access = Arc::new(crate::disk_access::DiskAccess::new(root, Box::new(move |e| bus.emit_json(e))));
    let access_watch = tokio::spawn(disk_access.clone().run());
    core.on_stop("disk-access", move || access_watch.abort());
    // R2b: families, plans and the feature status; what needs a run waits for the run loop (R7a).
    let families = ckanban_board::families::Families::new(core.tickets.clone(), core.reads.clone());
    let _ = ops.families.set(families.clone());
    families.set_landing(landing.clone());
    let f = families.clone();
    core.on_stop("plans", move || f.shutdown());
    // R7a: the run loop (chat, runs, queue, slots, limits, follow-ups, stop, the restart gate, recovery).
    let mut opts = RunLoopOptions::from_env();
    // The user's Claude accounts, before anything can start a run (`provider/claude/accounts.rs`).
    let words = ckanban_core::claude_accounts::Words { reset: ckanban_board::runloop::limit::parse_reset, clock: ckanban_board::runloop::limit::clock_time };
    ckanban_core::claude_accounts::install(ckanban_core::claude_accounts::Pool::open(root, opts.claude_bin.clone(), words));
    let key_root = root.to_path_buf();
    opts.key_env = Arc::new(move |slug: &str| passes::board_key_env(&key_root, slug));
    opts.mask = text_masker(root);
    let json_mask = masker(root);
    opts.mask_json = Arc::new(move |t: &str| json_mask(t));
    opts.tools_version = crate::mcp::tools_version();
    // Runs (tickets, huddle helpers, quick chats) get the connections on for their AI and board under a claim.
    let connections = ckanban_board::runs::connections::Connections::new();
    opts.connections = connections.clone();
    // R7b: Claude Code's bundled skills (learned from a run's init event) are kept in Bun's file.
    ckanban_board::chat::commands::use_bundled_file(Some(root.join("claude-commands.json")));
    let runs = RunLoop::new(RunLoopDeps {
        root: root.to_path_buf(),
        tickets: core.tickets.clone(),
        bus: core.bus.clone(),
        families: families.clone(),
        git: landing.clone(),
        sessions: sessions.clone(),
        huddles: core.services.huddles.clone(),
        browsers: Some(browsers.clone()),
        devices: browsers.clone(),
        satellite: core.services.satellite.clone(),
        opts,
    });
    runs.set_team(team.clone());
    late_runs.set(runs.clone());
    let _ = ops.runs.set(runs.clone());
    runs.set_ops(ops.clone());
    families.set_runs(runs.clone());
    // R10: schedules, one-time jobs and automations; their timers start once the runs are recovered (below).
    let pass_secrets = secrets_of(root);
    let schedules = ckanban_board::schedules::Schedules::new(ckanban_board::schedules::Deps {
        root: root.to_path_buf(),
        tickets: core.tickets.clone(),
        bus: core.bus.clone(),
        families: families.clone(),
        runs: runs.clone(),
        satellite: core.services.satellite.clone(),
        side: ckanban_board::extras::side_caller(Some(team.clone())),
        passes: ckanban_board::schedules::passbook::PassBook::new(root, Arc::new(move |t: &str| mask::mask_text(t, &pass_secrets()[..]))),
        port: public_port,
    });
    runs.set_schedules(schedules.clone());
    // Schedules that run as a teammate: they read the team, and a teammate's rename rewrites them.
    schedules.set_team(team.clone());
    {
        let weak = Arc::downgrade(&schedules);
        let rooms = Arc::downgrade(&huddles);
        let bus = core.bus.clone();
        team.set_rename_hook(Arc::new(move |old: &str, new: &str, boards: &[String]| {
            bus.emit_json(json!({ "type": "core-agent.updated" }));
            if let Some(h) = rooms.upgrade() {
                h.teammate_renamed(old, new, boards);
            }
            weak.upgrade().map(|s| s.rename_teammate(old, new, boards)).unwrap_or_default()
        }));
    }
    let helper_runner: Arc<OnceLock<Arc<ckanban_board::helper::runner::HelperRunner>>> = Arc::new(OnceLock::new());
    core.tickets.set_hooks(Arc::new(Wired {
        git: Some(landing.clone()),
        families: Some(families.clone()),
        browsers: Some(browsers.clone()),
        huddles: Some(huddles.clone()),
        root: root.to_path_buf(),
        runs: Some(Arc::new(RunHooks { runs: runs.clone() })),
        schedules: Some(schedules.clone()),
        helper: helper_runner.clone(),
        chats: Some(chats.clone()),
    }));
    // Once per start, in the background: cards a plain ticket's own run made as part of itself before such cards
    // became its tasks turn into tasks (`own_cards_to_tasks`). Later starts find none left.
    let (ix, f) = (core.index.clone(), families.clone());
    tokio::task::spawn_blocking(move || {
        ix.wait_loaded(Duration::from_secs(600));
        for slug in ix.board_slugs() {
            let moved = f.own_cards_to_tasks(&slug);
            if !moved.is_empty() {
                eprintln!("[board] {slug}: {} cards made by their ticket's run became its tasks: {}", moved.len(), moved.join(", "));
            }
        }
    });
    // R11c: what runs for a huddle (helpers' runs, ticket sessions' replies, auto huddles, the session viewer), set
    // before recover() so helpers cut off by the last stop carry on.
    let agents = Agents::new(&huddles, runs.clone(), Some(sessions.clone()), AgentOptions::from_env());
    huddles.set_runner(agents.clone());
    // R11a: huddles see ticket changes (a host moved to Done closes its huddles), wakes owed from before the start are
    // delivered, and the idle watchdog looks at the live ones every 30 s, off the runtime.
    huddles.attach(core.tickets.clone(), sessions.clone());
    team.set_learning_cards(huddles.clone());
    let h = huddles.clone();
    let watchdog = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(ckanban_board::huddles::model::IDLE_SWEEP_MS));
        tick.tick().await;
        loop {
            tick.tick().await;
            let h = h.clone();
            let _ = tokio::task::spawn_blocking(move || h.idle_sweep()).await;
        }
    });
    core.on_stop("huddle idle sweep", move || watchdog.abort());
    // A helper's session changed: `huddle.session` tells an open session viewer to refetch (every 2 s, off the runtime).
    let (h, s) = (huddles.clone(), sessions.clone());
    let viewer = tokio::spawn(async move {
        let state = Arc::new(std::sync::Mutex::new((std::collections::HashMap::new(), true)));
        let mut tick = tokio::time::interval(ckanban_board::sessions::service::WATCH_EVERY);
        loop {
            tick.tick().await;
            let (h, s, state) = (h.clone(), s.clone(), state.clone());
            let _ = tokio::task::spawn_blocking(move || {
                let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                let first = st.1;
                let version = |sid: &str| s.cache.version(sid);
                ckanban_board::huddles::session::poll_sessions(&h, &version, &mut st.0, first, ckanban_core::time::now_ms());
                st.1 = false;
            })
            .await;
        }
    });
    core.on_stop("huddle session watcher", move || viewer.abort());
    let h = huddles.clone();
    core.on_stop("huddles", move || h.shutting_down.store(true, std::sync::atomic::Ordering::Relaxed));
    let passes: Arc<std::sync::OnceLock<Arc<passes::Passes>>> = Arc::new(std::sync::OnceLock::new());
    let p = passes.clone();
    let save_keys: write_routes::SaveKeys = Arc::new(move |slug, keys| match p.get() {
        Some(p) => p.save_board_keys(slug, keys),
        None => Err((503, "the board is still starting; try again in a moment".into())),
    });
    // Quick chats get the board's saved keys like ticket runs, and their key boxes save there.
    let chat_key_root = root.to_path_buf();
    chats.set_keys(Arc::new(move |slug: &str| passes::board_key_env(&chat_key_root, slug)), save_keys.clone());
    chats.set_browser_runs(&runs);
    chats.set_connections(connections.clone());
    // A board's quick chats get Claude in Chrome only when its browser list has one of the user's own Chromes.
    let chat_browsers = browsers.clone();
    chats.set_chrome_allowed(Arc::new(move |slug: &str| chat_browsers.allowed(slug).any_own_chrome()));
    // Their run log keeps the whole chat now, saved keys hidden like a ticket's.
    let chat_mask = masker(root);
    chats.set_mask(Arc::new(move |t: &str| chat_mask(t)), text_masker(root));
    let writes = Arc::new(Writes::new(core.tickets.clone(), core.reads.clone(), sessions.clone(), save_keys));
    writes.set_families(families);
    writes.set_runs(runs.clone());
    // R7b: Say it simpler and the Context panel (tickets and quick chats); a Context check runs
    // in the background after each run.
    let chat_extras = ckanban_board::chat::extras::ChatExtras::new(
        core.tickets.clone(),
        sessions.clone(),
        chats.clone(),
        core.bus.clone(),
        ckanban_board::extras::side_caller(Some(team.clone())),
    );
    chat_extras.set_runs(runs.clone());
    writes.set_chat_extras(chat_extras.clone());
    // Quick chats hold their messages while a restart waits, and the restart waits for their replies.
    let (r1, r2) = (runs.clone(), runs.clone());
    chats.set_gate(ckanban_board::quickchat::service::RestartGate { pending: Arc::new(move || r1.restart_pending()), work_changed: Arc::new(move || r2.restart_work_changed()) });
    // R7b: Make ticket from a quick chat goes through the ticket writes and the run loop's link-session.
    chats.set_make_ticket(ckanban_board::chat::quick::make_ticket_hook(runs.clone(), writes.clone()));
    let c = chats.clone();
    runs.on_restart_busy(Arc::new(move || c.restart_busy()));
    let h = core.services.huddles.clone();
    runs.on_restart_busy(Arc::new(move || h.restart_busy()));
    // What a restart cuts off beside the tickets' runs, by name.
    let c = chats.clone();
    runs.on_working(Arc::new(move || c.working()));
    let h = huddles.clone();
    runs.on_working(Arc::new(move || h.working_now()));
    // A sign-in window open in a board browser, or closing: at most 30 minutes each.
    let bb = browsers.board_browsers.clone();
    runs.on_restart_busy(Arc::new(move || bb.restart_busy()));
    // recover(): what the last daemon left (Bun's or Rust's), once every board's tickets are loaded.
    let mates = teammates::Teammates::new(core.clone(), team.clone(), runs.clone(), schedules.clone());
    let m = mates.clone();
    let r = runs.clone();
    let index = core.index.clone();
    let folder = root.to_owned();
    let (legacy_setup, desks) = tokio::task::spawn_blocking(move || {
        use ckanban_board::team::{bots::Store, moving};
        index.wait_loaded(Duration::from_secs(600));
        // Publish after any interrupted handover, before recovered runs, due
        // schedules or the first request can choose an owner.
        let (ready, desks) = m.recover_changes();
        let store = Store::new(&folder);
        let rollback = matches!(store.status(), Ok((_, false)));
        if !ready {
            eprintln!("ckanban-rs: personal bot setup deferred until next start: teammate recovery unfinished");
        } else if !rollback && let Err(e) = store.initialize() {
            eprintln!("ckanban-rs: personal bots unavailable until next start: {e}");
        }
        r.recover();
        r.recover_sends();
        (ready && rollback && !moving::done(&folder), desks)
    })
    .await.map_err(|e| e.to_string())?;
    // Snapshots for undoing runs older than 14 days or beyond the last 10 per folder.
    runs.prune_all_snapshots();
    // Then the huddles' (Bun's order): helpers cut off carry on, wakes owed are delivered, the auto-huddle slot.
    let h = huddles.clone();
    let _ = tokio::task::spawn_blocking(move || h.op(|h| h.recover())).await;
    let awake = start_run_timers(&core, &runs, ops.clone(), root, helper_runner.clone());
    // `GET /api/providers`: each AI's setup, probed now in the background and kept.
    let catalog = ckanban_board::provider::catalog::Catalog::new(runs.providers.clone());
    catalog.set_new_models(Arc::new(ckanban_board::provider::new_models::NewModels::new(root.join("ai-models-seen.json"))));
    // The AI tools' versions and updates, and Claude's own model list (the kept one is read here, before the probe).
    let ai_tools = ckanban_board::provider::tools::AiTools::new(root, catalog.clone());
    let bus = core.bus.clone();
    ai_tools.on_change(move |tools| bus.emit_json(json!({ "type": "ai-tools.updated", "tools": tools })));
    let t = ai_tools.clone();
    runs.on_restart_busy(Arc::new(move || t.updating()));
    catalog.warm();
    ai_tools.watch();
    // The hand-off's buttons and checks read the same kept probe.
    runs.set_catalog(catalog.clone());
    // Codex's plan usage: kept from its runs, and asked in the background every few minutes while it is signed in.
    runs.providers.watch_usage();
    // The worktree sweep, after recover() like Bun's (which starts it once recover has begun).
    git::sweep_after_recover(&core, landing.clone());
    // After recover(): a missed run's ticket must not be mistaken for an interrupted one. Only this owner of the
    // board fires schedules, jobs and automations (the satellite starts none of its timers).
    let _ = schedules.routines.set(chats.routine_timer(core.index.clone()));
    chats.set_look_rounds(schedules.clone());
    let stop = schedules.start();
    core.on_stop("schedules", stop);
    team.set_ticket_cards(Arc::new(ckanban_board::tickets::wiring::SquadCards { tickets: core.tickets.clone() }));
    // Teammates and the gallery: which AI can run, and each AI's models and efforts, from the hand-off's readiness.
    team.set_ais(runs.clone());
    // R12: the learner watches tickets settle; new tickets get a parent suggestion.
    let extras = ckanban_board::extras::Extras::new(&core, ckanban_board::extras::side_caller(Some(team.clone())), Some(team.clone()));
    extras.start();
    let x = extras.clone();
    runs.set_recall(Arc::new(move |slug: &str, t: &serde_json::Map<String, Value>, with_user: bool, who: &str| x.recall(slug, t, with_user, who)));
    // A huddle agent's lessons go to the learner's pile (Bun's `learn` option of Huddles).
    let learner = extras.learner.clone();
    huddles.set_learn(Arc::new(move |slug, h, p, lessons| {
        let text = |v: &serde_json::Value, k: &str| v.get(k).and_then(serde_json::Value::as_str).unwrap_or("").to_string();
        let lessons: Vec<ckanban_board::team::notes::Lesson> = lessons
            .iter()
            .map(|l| ckanban_board::team::notes::Lesson {
                text: text(l, "text"),
                evidence: text(l, "evidence"),
                scope: if l.get("scope").and_then(serde_json::Value::as_str) == Some("repo") { "repo" } else { "general" },
            })
            .collect();
        let get = |o: &serde_json::Map<String, serde_json::Value>, k: &str| o.get(k).and_then(serde_json::Value::as_str).unwrap_or("").to_string();
        let (l, slug, hid, host, handle) = (learner.clone(), slug.to_string(), get(h, "id"), get(h, "hostTicket"), get(p, "handle"));
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                l.add_huddle_lessons(&slug, &hid, &host, &handle, lessons).await;
            });
        }
    }));
    // P1a, P1b: the helper. It owns waits.json, messages.json, helper-state.json, helper.json and push.json and is
    // notify.json's only writer. The board sends itself (the Mac banner, phone push, ntfy or a JSON address).
    let helper_board = Arc::new(ckanban_board::helper::wired::BoardSide { tickets: core.tickets.clone(), reads: core.reads.clone(), sessions: sessions.clone(), root: root.to_path_buf(), port: public_port, remote: RemoteFile::new(root) });
    let clock: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(ckanban_core::time::now_ms);
    let http: Arc<dyn ckanban_board::helper::push::Http> = Arc::new(ckanban_board::helper::push::ReqwestHttp::new());
    let push = ckanban_board::helper::push::PushService::new(root, http.clone(), clock.clone());
    let hb = helper_board.clone();
    let channels = ckanban_board::helper::channels::Channels::new(
        root,
        push,
        http,
        ckanban_board::helper::channels::mac_banner(),
        Arc::new(move || ckanban_board::helper::board::HelperBoard::base_url(&*hb)),
        clock,
    );
    let helper = ckanban_board::helper::Helper::new(root, helper_board, Arc::new(channels.clone()), ckanban_board::extras::side_caller(Some(team.clone())), core.bus.clone(), None);
    let notify = ckanban_board::helper::notify::Notify::new(helper.core.clone(), channels.clone());
    let _ = helper.notify.set(notify);
    // A plan done: only on this Mac.
    let (mc, hc) = (channels.clone(), helper.core.clone());
    runs.set_mac_only(Arc::new(move |title: &str, body: &str, slug: &str, id: &str| mc.mac_only(title, body, &hc.link(slug, Some(id)))));
    // A deleted ticket's failed command job: told like a failed run (phone push, the Mac...). The job's
    // command finishes on a plain thread, so the send goes to this runtime by its handle.
    let (w, rt) = (helper.watch.clone(), tokio::runtime::Handle::current());
    schedules.set_alert(Arc::new(move |title: &str, body: &str, slug: &str| {
        let (w, title, body, slug) = (w.clone(), title.to_string(), body.to_string(), slug.to_string());
        rt.spawn(async move {
            if let Some(e) = w.job_failed(&slug, &title, &body).await {
                eprintln!("[schedules] {slug}: job failure notice: {e}");
            }
        });
    }));
    let (w, hc, rt) = (helper.watch.clone(), helper.core.clone(), tokio::runtime::Handle::current());
    schedules.set_loop_alert(Arc::new(move |slug: &str, id: &str, name: &str, news: ckanban_board::schedules::LoopNews| {
        use ckanban_board::schedules::LoopNews::*;
        if news == Over {
            return hc.automation_over(slug, id);
        }
        let (w, slug, id, name) = (w.clone(), slug.to_string(), id.to_string(), name.to_string());
        rt.spawn(async move {
            let e = match news {
                NoTicket(why) => w.automation_no_ticket(&slug, &id, &name, &why).await,
                Failing { count, error } => w.automation_failing(&slug, &id, &name, count, &error).await,
                Over => None,
            };
            if let Some(e) = e {
                eprintln!("[schedules] {slug}: automation {id}: notice: {e}");
            }
        });
    }));
    let _ = helper_runner.set(helper.runner.clone());
    let hc = helper.core.clone();
    browsers.board_browsers.set_on_signed_in(Arc::new(move |bid: &str, site: &str| {
        // Off this thread: it may write the messages file.
        let (hc, bid, site) = (hc.clone(), bid.to_string(), browsers::sign_in::site_name(Some(site)));
        tokio::task::spawn_blocking(move || hc.browser_signed_in(&bid, &site));
    }));
    let (w, broot) = (helper.watch.clone(), root.to_path_buf());
    browsers.board_browsers.set_on_logged_out(Arc::new(move |bid: &str, name: &str, site: Option<&str>| {
        let (w, bid, name, site) = (w.clone(), bid.to_string(), name.to_string(), browsers::sign_in::site_name(site));
        let root = broot.clone();
        let using: Vec<(String, String)> = {
            let dd = ckanban_core::DataDir::new(root);
            let mut slugs = boards(&dd.root);
            slugs.sort();
            slugs
                .into_iter()
                .filter_map(|slug| dd.profile(&slug).map(|p| (slug, p.record.0)))
                .filter(|(_, p)| browsers::chromes::own_picks(Some(&Value::Object(p.clone()))).unwrap_or_default().iter().any(|x| x.kind == "board" && x.id.as_deref() == Some(bid.as_str())))
                .map(|(slug, p)| {
                    let n = p.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(&slug).to_string();
                    (slug, n)
                })
                .collect()
        };
        tokio::spawn(async move {
            let names: Vec<String> = using.iter().map(|(_, n)| n.clone()).collect();
            let err = w.browser_logged_out(&bid, &name, &site, using.first().map(|(s, _)| s.as_str()), &names).await;
            eprintln!("[browsers] {name} ({bid}): logged-out alert sent{}", if err.is_some() { " (one channel failed; see Settings, Notifications)" } else { "" });
        });
    }));
    // Sign-in pause (browsers/sign_in_pause.rs): after 2 minutes the user is told; a run still paused after the 30
    // minutes and the grace time is stopped, with a note on its ticket saying why.
    {
        let bb = &browsers.board_browsers;
        let mut hooks = bb.pause_hooks();
        let w = helper.watch.clone();
        let (hc, weak) = (helper.core.clone(), Arc::downgrade(bb));
        // After a crash one could stand there for good.
        hc.trip_sign_ins_over();
        let waits_still = move |weak: &std::sync::Weak<browsers::board_browsers::BoardBrowsers>, slug: &str, id: &str, bid: Option<&str>| weak.upgrade().is_some_and(|bb| bb.sign_in_waits(slug, id, bid));
        let weak2 = weak.clone();
        let trips = Arc::downgrade(&chats);
        hooks.waiting = Some(Arc::new(move |p: &browsers::board_browsers::Pause| {
            let trip = (p.holder.kind == "trip").then(|| trips.upgrade()).flatten();
            let (w, weak, slug, id, bid, name, site) = (w.clone(), weak2.clone(), p.holder.slug.clone(), p.holder.id.clone(), p.browser.clone(), p.browser_name.clone(), p.site_name());
            tokio::spawn(async move {
                // Sent only while the pause still waits, and settled at once if it ended meanwhile.
                let still = || waits_still(&weak, &slug, &id, Some(&bid));
                if let Some(chats) = trip {
                    let of = { let (s, i) = (slug.clone(), id.clone()); tokio::task::spawn_blocking(move || chats.trip_of(&s, &i)).await.ok().flatten() };
                    if let Some((_, bot)) = of && let Some(e) = w.trip_sign_in_waiting(&bot, &slug, &id, &bid, &name, &site, &still).await {
                        eprintln!("[browsers] sign-in reminder for {slug}/{id}: one channel failed: {e}");
                    }
                    return;
                }
                if let Some(e) = w.sign_in_waiting(&slug, &id, &bid, &name, &site, &still).await {
                    eprintln!("[browsers] sign-in reminder for {slug}/{id}: one channel failed: {e}");
                }
            });
        }));
        // The pause ended (the user signed in; the 30-minute stop; its run ended): its sign-in alert moves to Handled, and
        // once the ticket waits on no browser, any older alert of it too. Weak: the hook lives inside the browsers it asks.
        let before = hooks.changed.take();
        hooks.changed = Some(Arc::new(move |p: &browsers::board_browsers::Pause| {
            if let Some(f) = &before {
                f(p);
            }
            let (slug, id) = (p.holder.slug.as_str(), p.holder.id.as_str());
            if weak.upgrade().is_none() {
                return;
            }
            if p.holder.kind == "trip" {
                if !waits_still(&weak, slug, id, Some(&p.browser)) {
                    hc.trip_sign_in_ended(slug, id, Some(&p.browser));
                }
                return;
            }
            if !waits_still(&weak, slug, id, Some(&p.browser)) {
                hc.sign_in_ended(slug, id, Some(&p.browser));
            }
            if !waits_still(&weak, slug, id, None) {
                hc.sign_in_ended(slug, id, None);
            }
        }));
        let r = runs.clone();
        let trips = Arc::downgrade(&chats);
        hooks.expired = Some(Arc::new(move |p: &browsers::board_browsers::Pause| {
            if p.holder.kind == "trip" {
                if let Some(c) = trips.upgrade() {
                    let (slug, id) = (p.holder.slug.clone(), p.holder.id.clone());
                    let why = format!("Nobody signed in to {} in the board browser \"{}\" within 30 minutes.", p.site_name(), p.browser_name);
                    tokio::task::spawn_blocking(move || c.trip_fail(&slug, &id, &why));
                }
                return;
            }
            if p.holder.kind != "task" {
                return;
            }
            let (slug, id) = (p.holder.slug.as_str(), p.holder.id.as_str());
            r.note(slug, id, &format!("Stopped: waited 30 minutes for a sign-in to {} in the board browser \"{}\". Sign in there (Browsers, Sign in to a site), then run it again.", p.site_name(), p.browser_name));
            r.stop(slug, id);
        }));
        bb.set_pause_hooks(hooks);
    }
    let index = core.index.clone();
    let stop = helper.start(core.bus.clone(), ckanban_board::helper::Timing::default(), Arc::new(move || {
        index.wait_loaded(Duration::from_secs(600));
    }));
    core.on_stop("helper", stop);
    let hc = helper.core.clone();
    writes.set_opened(Arc::new(move |slug: &str, id: &str, auto: bool| hc.opened_how(slug, id, auto)));
    let watch = helper.watch.clone();
    writes.set_urgent(Arc::new(move |slug: &str, id: &str| watch.urgent_now(slug, id)));
    let hc = helper.core.clone();
    runs.set_user_typed(Arc::new(move || hc.user_typed()));
    let h = helper.clone();
    let a = agents.clone();
    mates.on_ai_removed(Arc::new(move |ai| a.ai_removed(ai)));
    mates.on_alerts_job(Arc::new(move |by, off| h.set_alerts_job(by, off)));
    start_teammates(&core, &mates, desks);
    let dreaming = ckanban_board::dreaming::Dreaming::new(ckanban_board::dreaming::Deps {
        core: core.clone(),
        team: team.clone(),
        extras: extras.clone(),
        schedules: schedules.clone(),
        helper: helper.clone(),
        runs: runs.clone(),
        side: ckanban_board::extras::side_caller(Some(team.clone())),
        mask: {
            let secrets = secrets_of(root);
            Arc::new(move |t: &str| crate::outside::bugreport::mask_tokens(&mask::mask_text(t, &secrets()[..])))
        },
        mask_files: {
            let (secrets, own) = (secrets_of(root), crate::share::keys::OwnKeys::new(root));
            Arc::new(move |t: &str| crate::outside::bugreport::mask_tokens(&mask::ShareMask::new(own.with(secrets())).text(t)))
        },
    });
    dreaming.start();
    let chatpage = ckanban_board::chatpage::ChatPage::new(ckanban_board::chatpage::Deps {
        core: core.clone(),
        team: team.clone(),
        chats: chats.clone(),
        schedules: schedules.clone(),
        helper: helper.clone(),
        runs: runs.clone(),
    });
    // What the page adds to a home chat's reply. Weak: the page holds the chats.
    {
        let of = |p: &Arc<ckanban_board::chatpage::ChatPage>| Arc::downgrade(p);
        let (on, since, rules) = (of(&chatpage), of(&chatpage), of(&chatpage));
        let (home, open, asked, line, questions) = (of(&chatpage), of(&chatpage), of(&chatpage), of(&chatpage), of(&chatpage));
        let shown = of(&chatpage);
        chats.set_page(ckanban_board::quickchat::service::page::PageHooks {
            on: Arc::new(move |slug: &str| on.upgrade().and_then(|p| p.home()).is_some_and(|h| h == slug)),
            since: Arc::new(move |home: &str, bot: &str| since.upgrade().map(|p| p.since_last_reply(home, bot)).unwrap_or_default()),
            rules: Arc::new(move |home: &str, bot: &str| rules.upgrade().map(|p| p.rules_text(home, bot)).unwrap_or_default()),
            home: Arc::new(move || home.upgrade().and_then(|p| p.home())),
            open: Arc::new(move |home: &str, bot: &str| open.upgrade().map(|p| p.open_text(home, bot)).unwrap_or_default()),
            asked: Arc::new(move |home: &str, bot: &str| asked.upgrade().map(|p| p.asked_text(home, bot)).unwrap_or_default()),
            questions: Arc::new(move |home: &str, bot: &str, remind: bool| questions.upgrade().map(|p| p.questions_text(home, bot, remind)).unwrap_or_default()),
            shown: Arc::new(move |home: &str, bot: &str, row: u64| {
                if let Some(p) = shown.upgrade() {
                    p.cards_shown(home, bot, row);
                }
            }),
        });
        // One teammate wrote to another: the quiet line in the other one's chat.
        chats.set_asked(Arc::new(move |a| {
            if let Some(p) = line.upgrade() {
                p.asked(a);
            }
        }));
        // Home replies a stop cut off, and messages that waited their turn: only now, so they get the page's texts.
        let c = chats.clone();
        tokio::task::spawn_blocking(move || c.recover_homes());
    }
    // A trip's sign-in started, went on or ended: its line on the page shows it.
    {
        let bb = &browsers.board_browsers;
        let mut hooks = bb.pause_hooks();
        let (before, page) = (hooks.changed.take(), Arc::downgrade(&chatpage));
        hooks.changed = Some(Arc::new(move |p: &browsers::board_browsers::Pause| {
            if let Some(f) = &before {
                f(p);
            }
            if p.holder.kind == "trip" && let Some(page) = page.upgrade() {
                let (slug, id) = (p.holder.slug.clone(), p.holder.id.clone());
                // Off this thread: it reads the trip's file.
                tokio::task::spawn_blocking(move || page.trip_changed(&slug, &id));
            }
        }));
        bb.set_pause_hooks(hooks);
    }
    // A one-time reminder: which chat may set one, and its line and alert when it is due. The line is written here and
    // now; the alert goes out on the runtime, since the timer calls this from a thread of its own.
    {
        let (of, page) = (Arc::downgrade(&chatpage), Arc::downgrade(&chatpage));
        let (hc, rt) = (helper.core.clone(), tokio::runtime::Handle::current());
        let held = Arc::downgrade(&chatpage);
        let _ = hc.skip_held_reminder.set(Arc::new(move |alert| held.upgrade().is_some_and(|page| page.skip_held_reminder(alert))));
        schedules.set_reminders(ckanban_board::schedules::reminders::Reminders {
            chat: Arc::new(move |board: &str, id: &str| of.upgrade()?.chat_of(board, id)),
            held: {
                let hc = helper.core.clone();
                Arc::new(move |ms: f64| hc.night_hold_at(&hc.settings(), ms))
            },
            tell: Arc::new(move |d: &ckanban_board::schedules::reminders::Due| {
                let page = page.upgrade().ok_or("the board is stopping")?;
                let at = page.seen_place(d.home, d.bot);
                let line = page.reminder_line(&at, d.job, d.text, d.words);
                let (hc, mut alert) = (hc.clone(), ckanban_board::helper::reminders::reminder(&at.home, &at.bot, d.job, d.text));
                if let Ok(row) = &line {
                    alert["uuid"] = row["uuid"].clone();
                }
                rt.spawn(async move {
                    if let Some(e) = hc.remind(alert).await {
                        eprintln!("[jobs] reminder: its phone alert: {e}");
                    }
                });
                line.map(|_| ())
            }),
        });
    }
    // An alert about a question that stands in the chat of the teammate who works on the ticket opens it there.
    {
        let page = Arc::downgrade(&chatpage);
        let _ = helper.core.asks_in.set(Arc::new(move |board: &str, id: &str| page.upgrade()?.asks_apart(board, id)));
    }
    // A question a teammate decides on is held back from the user meanwhile, wherever a ticket's state is shown.
    {
        let page = Arc::downgrade(&chatpage);
        let _ = ckanban_board::index::view::WITH_TEAMMATE.set(Box::new(move |board: &str, id: &str| page.upgrade().is_some_and(|p| p.held(board, id))));
    }
    // Which tickets a chat hands out is told by the ticket writes and the run loop.
    let _ = core.tickets.chat_page.set(ckanban_board::chatpage::handed::Ear::new(&chatpage));
    chatpage.start();
    {
        let page = Arc::downgrade(&chatpage);
        schedules.set_look_fallback(Arc::new(move || page.upgrade()?.home()));
    }
    let cf = Arc::new(crate::outside::cloudflare::settings::SettingsFile::new(root));
    let shares = crate::share::Shares::new(root, cf.clone(), core.bus.clone(), Arc::new(secrets_of(root)), Some(ckanban_board::extras::side_caller(Some(team.clone()))));
    let reads = core.reads.clone();
    let warm = tokio::task::spawn_blocking(move || {
        let history = History::default();
        history.warm(&reads);
        Arc::new(history)
    });
    let history = async move { warm.await.unwrap_or_default() }.boxed().shared();
    Ok(Arc::new(BoardMode {
        history,
        core,
        mates,
        legacy_setup,
        team,
        huddles,
        agents,
        extras,
        dreaming,
        chatpage,
        schedules,
        sessions,
        chats,
        browsers,
        browser_routes,
        phone_routes,
        cf_routes,
        hooks,
        git,
        landing,
        disk,
        disk_access,
        writes,
        runs,
        exit: Arc::new(tokio::sync::Notify::new()),
        awake,
        passes,
        public_port,
        remote_port,
        root: root.to_path_buf(),
        remote: RemoteFile::new(root),
        remote_agents: crate::remote_agents::Store::load(root),
        arrivals: Default::default(),
        cf,
        shares,
        speech: crate::speech::Speech::new(root).await,
        cf_gate: OnceLock::new(),
        updates: UpdateChecker::new(),
        installer,
        versions: Arc::new(ModelVersions::new(Some(root.join("model-versions.json")))),
        catalog,
        ai_tools,
        plan_kept: OnceLock::new(),
        helper,
        outside: OnceLock::new(),
        outside_sat,
        connections,
        publish_run,
        _lock: lock,
    }))
}

/// The teammates' own timers: a deletion the last stop cut off is finished first; who tells the user what needs them is
/// looked at again every 15 seconds (an AI signed in or out, a teammate edited); deletions of over 30 days ago go daily.
fn start_teammates(core: &Arc<Core>, mates: &Arc<teammates::Teammates>, desks: Vec<String>) {
    let m = mates.clone();
    let task = tokio::spawn(async move {
        let f = m.clone();
        let _ = tokio::task::spawn_blocking(move || f.resume_desks(desks)).await;
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut cleaned: Option<std::time::Instant> = None;
        loop {
            tick.tick().await;
            let clean = cleaned.is_none_or(|t| t.elapsed() > Duration::from_secs(86_400));
            if clean {
                cleaned = Some(std::time::Instant::now());
            }
            let f = m.clone();
            let done = tokio::task::spawn_blocking(move || {
                f.look_at_alerts();
                if clean {
                    f.clean_up(ckanban_core::time::now_ms(), housekeeping::deletes_on());
                }
            });
            if done.await.is_err() {
                eprintln!("[board] teammates tick failed");
            }
        }
    });
    core.on_stop("teammates", move || task.abort());
}

/// The run loop's timers (Bun's `startDaemon` after `recover()`): automatic continues after a usage limit, due
/// follow-ups (`CKANBAN_TICK_MS` shortens their period for tests), the PR poller, keep-awake. Each stops with the core.
fn start_run_timers(core: &Arc<Core>, runs: &Arc<RunLoop>, ops: Arc<TicketOps>, root: &Path, helper: Arc<OnceLock<Arc<ckanban_board::helper::runner::HelperRunner>>>) -> Arc<ckanban_board::runs::awake::StayAwake> {
    let every = |name: &'static str, ms: u64, f: Arc<dyn Fn() + Send + Sync>| {
        let task = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(ms.max(10)));
            loop {
                tick.tick().await;
                let f = f.clone();
                if tokio::task::spawn_blocking(move || f()).await.is_err() {
                    eprintln!("[board] {name} tick failed");
                }
            }
        });
        core.on_stop(name, move || task.abort());
    };
    let tick_ms = std::env::var("CKANBAN_TICK_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0);
    let r = runs.clone();
    every("limit-watcher", tick_ms.unwrap_or(30_000), Arc::new(move || r.limit_tick()));
    let r = runs.clone();
    every("followups", tick_ms.unwrap_or(30_000), Arc::new(move || r.follow_up_tick()));
    // The pull requests follow-ups wait for. Its own task: a slow `gh` never holds up the timers above.
    let r = runs.clone();
    let looks = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(tick_ms.unwrap_or(ckanban_board::runloop::PR_LOOK_MS)));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            r.clone().pr_look_round().await;
        }
    });
    core.on_stop("follow-up-looks", move || looks.abort());
    // The user's Send on a message, once its Undo is over: looks only at the tickets that have one on its way.
    let r = runs.clone();
    every("send-cards", tick_ms.unwrap_or(500).min(500), Arc::new(move || r.sends_tick()));
    // Runs past their late point get their one note, and features at work their time.
    let r = runs.clone();
    every("late-runs", tick_ms.unwrap_or(30_000), Arc::new(move || {
        r.late_runs_tick();
        r.feature_times_tick();
    }));
    // How long past runs and features took, from the saved tickets: once per board, in the background.
    let r = runs.clone();
    tokio::task::spawn_blocking(move || r.fill_run_times());
    let minutes = std::fs::read_to_string(root.join("config.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("prPollMinutes").and_then(Value::as_f64))
        .unwrap_or(5.0);
    let poller = ckanban_board::git::pr::start_poller(ops, Arc::new(ckanban_board::git::pr::GhCli), minutes.max(0.0) as u64);
    core.on_stop("pr-poller", move || poller.abort());
    // What teammates deleted over 30 days ago had learned is removed for good: now and then once a day.
    let dir = ckanban_core::DataDir::new(root.to_path_buf());
    every("memory-clean-up", 86_400_000, Arc::new(move || {
        team::memory::drop_old_asides(&dir, ckanban_core::time::now_ms(), housekeeping::deletes_on());
    }));
    // Run logs of tickets Done for over 30 days are compressed a few at a time (report-only with
    // CKANBAN_RUST_DELETE=0, plan 5.3).
    let compressor = ckanban_board::runs::run_log_compress::RunLogCompressor::new(root, runs.clone(), Default::default());
    let stop = compressor.start();
    core.on_stop("run-log-compress", stop);
    let (r, root2, bus) = (runs.clone(), root.to_path_buf(), core.bus.clone());
    let awake = ckanban_board::runs::awake::StayAwake::new(ckanban_board::runs::awake::StayAwakeOptions {
        wanted: Box::new(move || {
            r.busy_boards().iter().any(|slug| {
                let p = ckanban_core::DataDir::new(root2.clone()).profile(slug).map(|p| p.record.0);
                p.and_then(|p| p.get("keepAwake").cloned()) != Some(Value::Bool(false))
            }) || helper.get().is_some_and(|h| h.wants_awake())
        }),
        on_change: Some(Box::new(move |held| bus.emit_json(json!({ "type": "awake.updated", "held": held })))),
        platform: None,
        pid: None,
        spawn: None,
        interval_ms: None,
    });
    let stop = awake.start();
    core.on_stop("keep-awake", stop);
    awake
}

/// The pass store's secrets, read again only when the passes file changes.
pub(crate) fn secrets_of(root: &Path) -> impl Fn() -> Arc<Vec<String>> + Send + Sync + 'static {
    let file = root.join(passes::PASSES_FILE);
    let root = root.to_path_buf();
    let cache: Mutex<Option<((Option<SystemTime>, u64), Arc<Vec<String>>)>> = Mutex::new(None);
    move || {
        let stamp = std::fs::metadata(&file).map(|m| (m.modified().ok(), m.len())).unwrap_or((None, 0));
        let mut c = cache.lock().unwrap_or_else(|p| p.into_inner());
        match &*c {
            Some((s, v)) if *s == stamp => v.clone(),
            _ => {
                let v = Arc::new(passes::current_secrets(&root));
                *c = Some((stamp, v.clone()));
                v
            }
        }
    }
}

/// `maskSaved` (plain text, a stored chat preview) with the pass store's secrets.
fn text_masker(root: &Path) -> Arc<dyn Fn(&str) -> String + Send + Sync> {
    let secrets = secrets_of(root);
    Arc::new(move |text: &str| {
        let mut out = text.to_string();
        for s in secrets().iter() {
            if out.contains(s.as_str()) {
                out = out.replace(s.as_str(), "***");
            }
        }
        out
    })
}

/// `maskTicketText`: for the title and body a ticket keeps in `ticket.md`. A key saved for this board becomes
/// `${NAME}`, the variable every run on the board gets it under (`boardKeyEnv`), so a run that reads the ticket still
/// uses the real key from its environment; any other saved secret (another board's key, an automation key, a sign-in
/// token) becomes `***`. One pass, longest value first, so a value that holds another one is replaced whole; `${NAME}`
/// so the text right after it can't change which variable it names.
fn ticket_masker(root: &Path) -> ckanban_board::tickets::writer::BoardTextMask {
    let secrets = secrets_of(root);
    let root = root.to_path_buf();
    Arc::new(move |slug: &str, text: &str| {
        let secrets = secrets();
        if !secrets.iter().any(|s| text.contains(s.as_str())) {
            return text.to_string();
        }
        // The board's keys are read only when the text holds a saved value (rare).
        let mut own: Vec<(String, String)> = Vec::new();
        for (name, secret) in passes::board_key_env(&root, slug) {
            if !own.iter().any(|(s, _)| *s == secret) {
                own.push((secret, name));
            }
        }
        mask_ticket_text(&secrets, &own, text)
    })
}

/// The masking of `ticket_masker`: `secrets` longest first, `own` (value, variable name) the board's keys.
fn mask_ticket_text(secrets: &[String], own: &[(String, String)], text: &str) -> String {
    let mut out = text.to_string();
    for s in secrets {
        if out.contains(s.as_str()) {
            let with = own.iter().find(|(v, _)| v == s).map_or_else(|| "***".to_string(), |(_, n)| format!("${{{n}}}"));
            out = out.replace(s.as_str(), &with);
        }
    }
    out
}

/// `maskSavedJson` with the pass store's secrets, read again only when the passes file changes.
fn masker(root: &Path) -> events::Mask {
    let secrets = secrets_of(root);
    Arc::new(move |text: &str| mask::mask_saved_json(&secrets(), text))
}

/// A route the Rust board answers itself (Bun's conditions on the decoded path parts, `src/api/system.ts`).
#[derive(Debug, Clone, PartialEq)]
pub enum Own {
    Events,
    Health,
    Version,
    Profile,
    CronPreview,
    ClaudeProjects,
    ClaudeDefaults,
    /// `GET /api/providers`: the AIs tickets can run on.
    Providers,
    /// `POST /api/providers/refresh`: Check again (probes every AI now).
    ProvidersRefresh,
    /// `GET`/`PUT /api/floating-ais`: the AIs on this Mac and which float as chats (the user only, app wide).
    FloatingAis,
    PickFolder,
    /// `GET`/`POST /api/restart` (R7a: the restart gate; POST restarts once no run is active).
    Restart,
    /// `POST /api/restart/now`: Restart now, the user only.
    RestartNow,
    /// `GET /api/awake`.
    Awake,
    /// `GET`/`POST /api/disk/free-up`: Free up space (the low-disk banner), its progress and result.
    FreeUp,
    /// `GET /api/disk`: free space (kept a minute) for the low-disk banner.
    Disk,
    /// `POST /api/update`: Update now, the user only.
    Update,
    /// `GET /api/ai-tools`: each AI tool's version and whether a newer one is out.
    AiTools,
    /// `POST /api/ai-tools/:id/update` and `/open`: update an AI tool, or open the app it is part of; the user only.
    AiToolUpdate(String),
    AiToolOpen(String),
}


/// On a request, the runs its connection was already looked up against and isn't one of (`guard::Cleared`): set by the
/// listeners, one per connection, so a page pays for the lookup once and not on every read.
pub type Cleared = Arc<parking_lot::Mutex<Vec<u32>>>;

/// Which own route a request is, if any.
pub fn own_route(method: &Method, path: &str) -> Option<Own> {
    let parts = api_parts(path.strip_prefix("/api/")?)?;
    let p = |i: usize| parts.get(i).map(String::as_str);
    let get = *method == Method::GET;
    let post = *method == Method::POST;
    Some(match (p(0)?, p(1)) {
        ("health", _) if get => Own::Health,
        ("debug", Some("profile")) if post => Own::Profile,
        ("events", _) if get => Own::Events,
        ("version", _) if get => Own::Version,
        ("update", None) if post && parts.len() == 1 => Own::Update,
        ("cron", Some("preview")) if get && parts.len() == 2 => Own::CronPreview,
        ("claude", Some("projects")) if get => Own::ClaudeProjects,
        ("claude", Some("defaults")) if get => Own::ClaudeDefaults,
        ("providers", None) if get && parts.len() == 1 => Own::Providers,
        ("providers", Some("refresh")) if post && parts.len() == 2 => Own::ProvidersRefresh,
        ("ai-tools", None) if get && parts.len() == 1 => Own::AiTools,
        ("ai-tools", Some(id)) if post && parts.len() == 3 && p(2) == Some("update") => Own::AiToolUpdate(id.to_string()),
        ("ai-tools", Some(id)) if post && parts.len() == 3 && p(2) == Some("open") => Own::AiToolOpen(id.to_string()),
        ("floating-ais", None) if (get || *method == Method::PUT) && parts.len() == 1 => Own::FloatingAis,
        ("pick-folder", _) if post => Own::PickFolder,
        ("restart", None) if (get || post) && parts.len() == 1 => Own::Restart,
        ("restart", Some("now")) if post && parts.len() == 2 => Own::RestartNow,
        ("awake", None) if get && parts.len() == 1 => Own::Awake,
        ("disk", None) if get && parts.len() == 1 => Own::Disk,
        ("disk", Some("free-up")) if (get || post) && parts.len() == 2 => Own::FreeUp,
        _ => return None,
    })
}

/// `URLSearchParams.get(name)` of a query.
fn query_value(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

/// Shows a phone request that passed the gate to the routes that check this Mac's Host and Origin: Host
/// `127.0.0.1:<port>`, and an Origin (when it sent one) of the board's page here.
fn as_local(h: &mut HeaderMap, port: u16) {
    let had_origin = h.get_all(ORIGIN).iter().any(|o| !o.is_empty());
    h.remove(HOST);
    h.remove(ORIGIN);
    if let Ok(v) = HeaderValue::from_str(&format!("127.0.0.1:{port}")) {
        h.insert(HOST, v.clone());
        if had_origin && let Ok(o) = HeaderValue::from_str(&format!("http://127.0.0.1:{port}")) {
            h.insert(ORIGIN, o);
        }
    }
}

/// A body read whole, up to `MAX_BODY`.
async fn read_body(body: Body) -> Result<Bytes, String> {
    Limited::new(body, MAX_BODY).collect().await.map(|c| c.to_bytes()).map_err(|e| format!("can't read the request body: {e}"))
}

/// A program outside the board may pause Look around without the user's browser.
fn pauses_only(b: Option<&Value>) -> bool {
    let b = b.unwrap_or(&Value::Null);
    match b["action"].as_str() {
        None => b.get("action").is_none_or(Value::is_null),
        Some("view" | "activity") => true,
        Some("set") => b["job"] == "look" && b["settings"] == json!({ "enabled": false }),
        _ => false,
    }
}

fn refused(text: &str) -> Response<Body> {
    plain(StatusCode::FORBIDDEN, text)
}

impl BoardMode {
    /// Asks the daemon to restart once no run is active on any board, holding nothing meanwhile (after
    /// `RESTART_QUIET_MAX_MS`, or `CKANBAN_RESTART_QUIET_MAX_MS`, it holds new work and restarts within
    /// `RESTART_MAX_WAIT_MS`). Requests while one waits merge into it. (runs active now, a restart was already wanted).
    /// `POST /api/restart` and the in-process update flow call this.
    pub fn restart_when_quiet(&self) -> (usize, bool) {
        let exit = self.exit.clone();
        self.runs.request_restart(Arc::new(move || exit.notify_one()), ckanban_board::runloop::rules::restart_quiet_max_ms(), ckanban_board::runloop::rules::RESTART_MAX_WAIT_MS)
    }

    /// The user's own browser on this Mac or their phone through phone access (the owner-only rule of Restart now and
    /// Update now); never a request with no peer port (0), a run, a script or another program.
    async fn is_owner(&self, h: &HeaderMap, via: Listener, peer_port: u16) -> bool {
        peer_port != 0 && guard::user_on(via, h, peer_port, self.remote_port).await
    }

    /// Restarts at once (a moment after, so the answer goes out), winning over a quiet wait. Runs cut off carry on
    /// after the restart. The runs active now.
    pub fn restart_now(&self) -> usize {
        let exit = self.exit.clone();
        self.runs.restart_now(Arc::new(move || exit.notify_one()))
    }

    /// Writes what an AI changed outside its own ticket into its ticket's history (a quick chat's: `ai-changes.jsonl`).
    async fn log_ai(&self, live: Option<&Live>, what: Option<String>) {
        let (Some(live), Some(what)) = (live.cloned(), what) else { return };
        let tickets = self.core.tickets.clone();
        let _ = tokio::task::spawn_blocking(move || tickets.log_change(Some(&live), &what)).await;
    }

    /// The answer when the Rust board answers this request itself; None: it goes on (Rust's other routes, then Bun).
    /// The event stream, and the board's read routes (R1: boards, ticket lists and scopes, one ticket, the command
    /// bar's rows, the Inbox), worked out on the blocking pool.
    pub async fn answer(&self, req: &Request<Incoming>) -> Option<Response<Body>> {
        let h = req.headers();
        if wants_upgrade(h) || h.get_all(HOST).iter().count() > 1 {
            return None;
        }
        if req.method() != Method::GET {
            return None;
        }
        let path = req.uri().path().to_string();
        let query = req.uri().query().unwrap_or("").to_string();
        let events = path == "/api/events";
        if !events && !is_read_route(&path) {
            return None;
        }
        if !local_host(h, self.public_port) {
            return Some(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        if events {
            return Some(events::stream(&self.core.bus, self.hooks.clone(), events::PING_EVERY));
        }
        let reads = self.core.reads.clone();
        let (status, body) = if path == "/api/activity/history" {
            let history = self.history.clone().await;
            tokio::task::spawn_blocking(move || history.answer(&reads, &query)).await.ok()?
        } else {
            tokio::task::spawn_blocking(move || reads.answer(&path, &query)).await.ok()??
        };
        let text = (self.hooks.mask)(&serde_json::to_string(&body).unwrap_or_else(|_| "null".into()));
        Some(json_text(status, text))
    }

    /// The session routes (R5), answered from Claude's transcripts; None: the request goes on (to Bun).
    pub async fn answer_sessions(&self, req: &Request<Incoming>) -> Option<Response<Body>> {
        let h = req.headers();
        let path = req.uri().path();
        if !session_routes::wanted(req.method().as_str(), path) {
            return None;
        }
        // Anything Bun's gate treats specially (odd Host headers) stays with Bun.
        if wants_upgrade(h) || h.get_all(HOST).iter().count() > 1 || !local_host(h, self.public_port) {
            return None;
        }
        let r = session_routes::Req {
            method: req.method().as_str().to_string(),
            path: path.to_string(),
            query: req.uri().query().map(str::to_string),
            // Every line of the header, as Bun's `headers.get` reads it.
            run: request::header_text(h, RUN_HEADER),
            huddle: request::has(h, HUDDLE_HEADER),
            ask: request::header_text(h, ASK_HEADER),
            live: live_of(req).is_some(),
        };
        let reply = self.sessions.answer(r).await?;
        let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        Some(passes::json_answer(status, &reply.body, &passes::current_secrets(&self.root)))
    }

    /// The quick chat routes (R8); Err hands the request on (to Rust's other routes, then Bun).
    pub async fn answer_chats(&self, req: Request<Incoming>, peer_port: u16, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        let path = req.uri().path().to_string();
        if !chat_routes::wanted(&path) {
            return Err(req);
        }
        let h = req.headers();
        // Anything Bun's gate treats specially (odd or doubled headers) stays with Bun, whose
        // gate answers it before any route.
        if wants_upgrade(h)
            || [HOST, hyper::header::ORIGIN, hyper::header::CONTENT_TYPE].iter().any(|n| h.get_all(n).iter().count() > 1)
            || !local_host(h, self.public_port)
        {
            return Err(req);
        }
        let secrets = passes::current_secrets(&self.root);
        let method = req.method().as_str().to_string();
        let mutation = method != "GET" && method != "HEAD";
        if mutation && !local_origin(h, self.public_port) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        if matches!(method.as_str(), "POST" | "PATCH" | "PUT") && !json_type(h) {
            return Ok(passes::json_answer(StatusCode::UNSUPPORTED_MEDIA_TYPE, &serde_json::json!({ "error": "content-type must be application/json" }), &secrets));
        }
        let headers = h.clone();
        // The owner's phone (its gate passed) is the user when it really came through Tailscale from another device.
        let remote_port = self.remote_port;
        let indirect = h.get(write_routes::SOURCE_HEADER).is_none_or(|source| source != "ui")
            || h.contains_key("x-ckanban-quick-chat") || h.contains_key(write_routes::AGENT_HEADER);
        if method == "GET" && chat_routes::parts_of(&path).is_some_and(|p|p[2]=="chats" && p.get(3).is_some_and(|id|id.starts_with("home") && id.len()==36 || ckanban_board::quickchat::service::trip::is_trip(id)))
            && !guard::user_reads(via,h,peer_port,remote_port).await
            && !(chat_routes::parts_of(&path).is_some_and(|p| chat_routes::to_look_at(&method, &p)) && guard::looks_on(via, h, peer_port, &self.browsers.board_browsers.pids()).await) {
            return Ok(self.error(StatusCode::FORBIDDEN, &guard::refusal("Private home chat")));
        }
        let routine = chat_routes::parts_of(&path).is_some_and(|p| p.len()==5 && p[2]=="bot-homes" && p[4]=="routines");
        // On this port a caller without browser headers can pass from_user only
        // through outside_board. Keep that distinction for the change history.
        let actor = if !routine {
            None
        } else if let Some(live) = proven_of(&req) {
            Some(chat_routes::RoutineActor::Board { live, tickets: self.core.tickets.clone() })
        } else if matches!(via, Listener::Local) && !guard::headers_allow(h) {
            Some(chat_routes::RoutineActor::Outside)
        } else {
            None
        };
        // A live run or chat may do what the user does with quick chats, but for what stays the user's: key and connect
        // boxes, and the private home chats.
        let live = proven_of(&req).filter(|_| {
            chat_routes::parts_of(&path).is_some_and(|p| {
                p[2] == "chats" && !p.get(3).is_some_and(|id| id.starts_with("home") || ckanban_board::quickchat::service::trip::is_trip(id)) && !p.get(4).is_some_and(|a| a == "key-cards" || a == "connect-cards")
            })
        });
        let page = headers.clone();
        let user: UserCheck = match via {
            _ if live.is_some() => Box::new(|| Box::pin(async { true })),
            Listener::Local if routine && !headers.contains_key(QUICK_CHAT_HEADER) && !headers.contains_key(write_routes::AGENT_HEADER) =>
                Box::new(move || Box::pin(async move { guard::from_user(via,&headers,peer_port,remote_port).await })),
            Listener::Remote => Box::new(move || Box::pin(async move { guard::phone_user(&headers, peer_port, remote_port).await })),
            Listener::Cloudflare => Box::new(move || Box::pin(async move { guard::cloudflare_user(&headers, peer_port).await })),
            Listener::Local => Box::new(move || Box::pin(async move { guard::user_only(&headers, peer_port).await })),
            Listener::Share => Box::new(|| Box::pin(async { false })),
        };
        let query = req.uri().query().map(str::to_string);
        let body = if chat_routes::reads_body(&method) {
            match Limited::new(req.into_body(), CHAT_BODY_LIMIT).collect().await {
                Ok(b) => {
                    let bytes: Bytes = b.to_bytes();
                    match std::str::from_utf8(&bytes).ok().and_then(ckanban_board::runs::js::parse) {
                        Some(v) => Ok(Some(ckanban_core::jsnum::normalize(v))),
                        None => Err(()),
                    }
                }
                Err(_) => return Ok(passes::json_answer(StatusCode::PAYLOAD_TOO_LARGE, &serde_json::json!({ "error": "message is too long" }), &secrets)),
            }
        } else {
            Ok(None)
        };
        let user: UserCheck = if matches!(actor, Some(chat_routes::RoutineActor::Board { .. })) {
            Box::new(|| Box::pin(async { true }))
        } else if routine && matches!(via, Listener::Local) && body.as_ref().is_ok_and(|b| b.as_ref().is_some_and(|b| b["action"] == "set") && !pauses_only(b.as_ref())) {
            // A local program without a pass still needs the user's browser for other settings.
            Box::new(move || Box::pin(async move { guard::user_only(&page, peer_port).await }))
        } else {
            user
        };
        if method == "POST"
            && let Some(parts) = chat_routes::parts_of(&path)
            && parts[2] == "chats" && (parts.len() == 3 || (parts.len() == 5 && parts[4] == "messages"))
            && let Some(command) = body.as_ref().ok().and_then(Option::as_ref).and_then(crate::chat_restart::Command::parse)
        {
            if indirect || !user().await { return Ok(self.error(StatusCode::FORBIDDEN, &guard::refusal("Restart now"))); }
            let (chats, root, huddles, runs, exit) = (self.chats.clone(), self.root.clone(), self.huddles.clone(), self.runs.clone(), self.exit.clone());
            let result = tokio::task::spawn_blocking(move || {
                let slug = &parts[1];
                let id = parts.get(3).map(String::as_str);
                if !crate::chat_restart::component(slug) { return Err((400, "Invalid board".into())); }
                let view = command.execute(&root, &huddles, &runs, exit, || {
                    let expected = body.as_ref().ok().and_then(Option::as_ref).and_then(|b| b.get("expectedFace"));
                    let view = chats.board_command(slug, id, &command.text, command.ai.as_deref(), expected).map_err(|e| (e.status, e.message))?;
                    let cid = view["id"].as_str().ok_or((500, "Missing chat".to_string()))?;
                    let path = chats.chats_dir(slug).join(format!("{cid}.restarts.json"));
                    Ok((path, view))
                })?;
                Ok::<_, (u16, String)>((if id.is_none() { 201 } else { 200 }, view))
            }).await;
            return Ok(match result {
                Ok(Ok((status, view))) => self.json(status, &view, true),
                Ok(Err((status, why))) => self.json(status, &json!({"error":why}), false),
                Err(_) => self.error(StatusCode::INTERNAL_SERVER_ERROR, "Restart failed"),
            });
        }
        // A message starts a reply there: the guard against runs that start each other forever counts it like a ticket's.
        if method == "POST" && let Some(p) = chat_routes::parts_of(&path) && p[2] == "chats" && p.len() == 5 && p[4] == "messages" {
            let who = ckanban_board::tickets::rights::Who { tickets: &self.core.tickets, hooks: self.core.tickets.hooks() };
            if let Err((status, why)) = who.chat_starting(live.as_ref(), &p[1], &p[3]) {
                return Ok(self.json(status, &json!({ "error": why }), false));
            }
        }
        // An AI's words are never taken for the user's.
        let body = match (&live, body) {
            (Some(l), Ok(Some(mut b))) => {
                if let Some(text) = b.get("text").and_then(Value::as_str).map(str::to_string) {
                    b["text"] = json!(format!("Message sent {} (not typed by the user):\n\n{text}", l.by()));
                    b["typed"] = json!(false);
                }
                Ok(Some(b))
            }
            (_, b) => b,
        };
        let what = live.as_ref().filter(|_| mutation).map(|_| format!("Changed a quick chat ({method} {path})"));
        let reply = self.chats.answer(&self.sessions, ChatReq { method, path, query, body, page: !indirect && live.is_none() }, user, actor).await;
        if reply.status < 400 {
            self.log_ai(live.as_ref(), what).await;
        }
        let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        Ok(match reply.body {
            Some(v) => passes::json_answer(status, &v, &secrets),
            None => {
                let mut r = Response::new(Full::new(Bytes::new()).map_err(|never| match never {}).boxed());
                *r.status_mut() = status;
                r
            }
        })
    }

    /// Whether a change comes from the user, whatever its headers say: their browser or phone, or a program on this Mac
    /// that the board didn't start (their own terminal). Nothing the board started passes: no run, job or check script.
    async fn from_user(&self, h: &HeaderMap, peer: SocketAddr, via: Listener) -> bool {
        guard::from_user(via, h, peer.port(), self.remote_port).await
    }

    /// The team routes (`ckanban_board::team::routes`), or the request back when they don't take it. Bun's gate
    /// first, as `src/api/server.ts` runs it: the Host (403), the Origin of a change (403), then a JSON body type for
    /// POST, PATCH and PUT (415). Headers sent twice are joined, as Bun's `headers.get` does.
    #[allow(clippy::result_large_err)] // the request goes back whole, as `Native::answer` does
    pub async fn answer_team(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        let h = req.headers();
        if wants_upgrade(h) {
            return Err(req);
        }
        let path = req.uri().path();
        // A path Bun can't decode gets its "malformed URL" answer from Bun.
        let Some(parts) = path.strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        let method = req.method().as_str().to_string();
        // Jobs, right now and deleting need the run loop, schedules and meetings too (`ckanban_board::teammates`).
        let of_mates = teammates::claims(&method, &parts);
        let ui = h.get(write_routes::SOURCE_HEADER).is_some_and(|source| source == "ui");
        if !of_mates && !team::routes::claims(&method, &parts) {
            return Err(req);
        }
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ["localhost", "127.0.0.1"].iter().any(|l| host == format!("{l}:{}", self.public_port)));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = match joined(h, ORIGIN.as_str()) {
            None => true,
            Some(o) if o.is_empty() => true,
            Some(o) => ["localhost", "127.0.0.1"].iter().any(|l| o == format!("http://{l}:{}", self.public_port)),
        };
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        let wants_body = matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT);
        let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
        if wants_body && crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
            return Ok(self.json(415, &serde_json::json!({ "error": "content-type must be application/json" }), false));
        }
        let has = |n: &str| request::has(h, n);
        let live = live_of(&req);
        // Keyed clients have already passed remote_agents::board_gate, which names the routes their tools use.
        let agent_team = method == "POST" && parts.len() == 4 && parts[2] == "teammates" && matches!(parts[3].as_str(), "create" | "manage") && has(write_routes::AGENT_HEADER);
        let of_memory = parts.get(2).is_some_and(|p| p == "memory");
        // The teammates and what they remember go into every later run: the user, or a run or chat that proved it works
        // now (`identify`). A program the board started can't pass by leaving its header out (`from_user`).
        if mutation && live.is_none() && !agent_team && (crate::identify::names_someone(h) || !self.from_user(h, peer, via).await) {
            let what = if of_memory { "Changing what the teammates know" } else { "Changing the teammates" };
            return Ok(self.json(403, &json!({ "error": write_routes::stranger_refusal(what).1 }), false));
        }
        let by_ai = live.is_some() || crate::identify::names_someone(h) || [ASK_HEADER, write_routes::AGENT_HEADER].iter().any(|n| has(n));
        let ticket = live.as_ref().and_then(|l| l.ticket()).map(str::to_string);
        let by = match &live {
            Some(l) => Some(format!("{} on {}", l.by(), l.board)),
            None => (by_ai || h.get(write_routes::SOURCE_HEADER).is_some_and(|s| s == "mcp")).then(|| "by an AI outside the board".to_string()),
        };
        let scope = query_param(req.uri().query().unwrap_or(""), "scope");
        let body: Bytes = if wants_body {
            match Limited::new(req.into_body(), MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => {
                    return Ok(self.json(413, &serde_json::json!({ "error": "request body too large" }), false));
                }
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        let (t, mates, tickets) = (self.team.clone(), self.mates.clone(), self.core.tickets.clone());
        let board = parts.get(1).cloned();
        let answer = tokio::task::spawn_blocking(move || {
            // Old tabs can submit a different selection. Proposal edits have a separate
            // explicit rename marker and save via POST rather than Edit's PUT.
            if ui && !by_ai && let Ok(v) = serde_json::from_slice::<serde_json::Value>(&body)
                && match (method.as_str(), parts.len(), parts.get(2).map(String::as_str)) {
                    ("POST", 5, Some("teammates")) if parts[4] == "delete" => !v["scope"].as_str().is_some_and(|s| s.starts_with("checked-")),
                    ("POST", 5, Some("huddle-presets")) if parts[4] == "rename" => v["scope"] != "edit" && v["proposal"] != true,
                    ("PUT", 4, Some("huddle-presets")) => !matches!(v["scope"].as_str(), Some("edit-board" | "edit-global"))
                        && !(v.get("prompt").is_none() && v["scope"].as_str().is_some_and(|s| s.starts_with("checked-"))),
                    _ => false,
                }
            {
                return team::routes::Answer {
                    status: 409, success: false, value: serde_json::json!({ "error": "Refresh this page before changing a teammate." }),
                };
            }
            let call = team::routes::Call { method: &method, parts: &parts, scope, by_ai, ticket, by, body: &body };
            let a = if of_mates { mates.answer(&call) } else { team::routes::answer(&t, &call) };
            if a.success && mutation && let Some(l) = &live {
                let words = team_words(&method, &parts, &body, &a.value);
                if !words.is_empty() {
                    tickets.log_change(Some(l), &words);
                }
            }
            a
        })
        .await;
        if of_memory && mutation && answer.as_ref().is_ok_and(|a| a.success) {
            // Every open Memory page loads again.
            self.core.bus.emit_json(serde_json::json!({ "type": "learned.updated", "profile": board }));
        }
        Ok(match answer {
            Ok(a) => self.json(a.status, &a.value, a.success),
            Err(e) => self.json(500, &serde_json::json!({ "error": e.to_string() }), false),
        })
    }

    /// The huddle routes (R11a, `ckanban_board::huddles::routes`), after the same gate as the team routes: the Host
    /// (403), the Origin of a change (403), a JSON body type for POST, PATCH and PUT (415).
    #[allow(clippy::result_large_err)]
    pub async fn answer_huddles(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        let h = req.headers();
        if wants_upgrade(h) {
            return Err(req);
        }
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        if !huddle_mod::routes::claims(&parts) {
            return Err(req);
        }
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ["localhost", "127.0.0.1"].iter().any(|l| host == format!("{l}:{}", self.public_port)));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = match joined(h, ORIGIN.as_str()) {
            None => true,
            Some(o) if o.is_empty() => true,
            Some(o) => ["localhost", "127.0.0.1"].iter().any(|l| o == format!("http://{l}:{}", self.public_port)),
        };
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        let wants_body = matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT);
        let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
        if wants_body && crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
            return Ok(self.json(415, &serde_json::json!({ "error": "content-type must be application/json" }), false));
        }
        // A remote agent never takes part in a huddle: anything it sent would count as the user's (@you).
        if h.contains_key(write_routes::AGENT_HEADER) {
            return Ok(self.json(403, &serde_json::json!({ "error": "remote agents can't use huddles" }), false));
        }
        let text = |n: &str| request::header_text(h, n).filter(|v| !v.is_empty());
        let (run, agent, source) = (text(RUN_HEADER), text(HUDDLE_HEADER), text(write_routes::SOURCE_HEADER));
        let live = live_of(&req);
        // Saving a huddle's learning saves a teammate, a squad or a note: the same caller check as the team routes, so a
        // program the board started can't by leaving its header out.
        if mutation && run.is_none() && agent.is_none() && parts.get(4).is_some_and(|p| p == "learnings") && !self.from_user(h, peer, via).await {
            return Ok(self.json(403, &json!({ "error": guard::refusal("Saving, editing or discarding learnings") }), false));
        }
        let headers = h.clone();
        let method = req.method().as_str().to_string();
        let query = req.uri().query().unwrap_or("").to_string();
        let body: Bytes = if wants_body {
            match Limited::new(req.into_body(), MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => {
                    return Ok(self.json(413, &serde_json::json!({ "error": "request body too large" }), false));
                }
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        let hs = self.huddles.clone();
        // On the phone port a user-only huddle route also needs the request to come through Tailscale from another device.
        // Changes run under the huddles lock (`Huddles::op`), so for them the check (netstat, ps, tailscale) runs here,
        // before it; reads take no lock and ask only when a route needs it.
        let (port, remote_port, phone) = (peer.port(), self.remote_port, via.is_phone());
        let checked = if phone && method != "GET" { Some(crate::guard::user_on(via, &headers, port, remote_port).await) } else { None };
        let conn = guard::conn();
        let answer = tokio::task::spawn_blocking(move || {
            let phone_user = move || checked.unwrap_or_else(|| ckanban_board::tickets::writer::block(guard::in_conn(conn.clone(), guard::user_on(via, &headers, port, remote_port))));
            let user: Option<&(dyn Fn() -> bool + Sync)> = if phone { Some(&phone_user) } else { None };
            let r = huddle_mod::routes::Req { method: &method, parts: &parts, query: &query, run, agent, source, body: &body, user, live };
            huddle_mod::routes::answer(&hs, &r)
        })
        .await;
        Ok(match answer {
            Ok((status, v)) => self.json(status, &v, status < 400),
            Err(e) => self.json(500, &serde_json::json!({ "error": e.to_string() }), false),
        })
    }

    /// The R12 routes (`ckanban_board::extras::routes`): learned, find-links, a ticket's usage, team usage. Bun's gate
    /// first, as for the team routes; find-links is the user's only (on the phone listener, the owner's phone that
    /// passed the gate, as Bun lets it in).
    #[allow(clippy::result_large_err)]
    pub async fn answer_extras(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener, native: &Native) -> Result<Response<Body>, Request<Incoming>> {
        use ckanban_board::extras::routes as xr;
        let h = req.headers();
        if wants_upgrade(h) {
            return Err(req);
        }
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        let method = req.method().as_str().to_string();
        if !xr::claims(&method, &parts) {
            return Err(req);
        }
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ["localhost", "127.0.0.1"].iter().any(|l| host == format!("{l}:{}", self.public_port)));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = match joined(h, ORIGIN.as_str()) {
            None => true,
            Some(o) if o.is_empty() => true,
            Some(o) => ["localhost", "127.0.0.1"].iter().any(|l| o == format!("http://{l}:{}", self.public_port)),
        };
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT) {
            let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
            if crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
                return Ok(self.json(415, &json!({ "error": "content-type must be application/json" }), false));
            }
        }
        let has = |n: &str| request::has(h, n);
        let live = live_of(&req);
        // Cleaning up or undoing a change (opening the page, `seen`, changes none): as the memory itself.
        if mutation && live.is_none() && parts.get(2).is_some_and(|p| p == "learned") && parts.get(3).is_none_or(|p| p != "seen") && ([RUN_HEADER, HUDDLE_HEADER].iter().any(|n| has(n)) || !self.from_user(h, peer, via).await) {
            return Ok(self.json(403, &json!({ "error": write_routes::stranger_refusal("Changing what the teammates know").1 }), false));
        }
        // Marking the changes seen is about what the user has looked at.
        if mutation && parts.get(2).is_some_and(|p| p == "learned") && parts.get(3).is_some_and(|p| p == "seen") && (live.is_some() || [RUN_HEADER, HUDDLE_HEADER].iter().any(|n| has(n))) {
            return Ok(self.json(403, &json!({ "error": "only the user's board marks what the teammates learned as seen" }), false));
        }
        let count_only = query_param(req.uri().query().unwrap_or(""), "count").as_deref() == Some("1");
        let headers = h.clone();
        let remote_port = self.remote_port;
        let proven = live.as_ref().is_some_and(Live::proven);
        let user = move || -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>> {
            let headers = headers.clone();
            Box::pin(async move { proven || crate::guard::user_on(via, &headers, peer.port(), remote_port).await })
        };
        // Only a ticket's Usage tab and `GET /api/plan` read the plan's numbers: the cached answer, never a call to
        // Anthropic (the header and the plan job ask).
        let wants_plan = (parts.get(2).map(String::as_str) == Some("tickets") && parts.get(4).map(String::as_str) == Some("usage")) || parts.first().map(String::as_str) == Some("plan");
        let plan_value = if wants_plan { native.plan_cached() } else { Value::Null };
        let plan = move || -> std::pin::Pin<Box<dyn std::future::Future<Output = Value> + Send>> {
            let v = plan_value.clone();
            Box::pin(async move { v })
        };
        let before = query_value(req.uri().query(), "before");
        let ask = |k: &str| query_value(req.uri().query(), k);
        let query = ckanban_board::extras::plan_use::Query {
            session: ask("session").filter(|x| !x.is_empty()),
            offset: ask("offset").and_then(|x| x.parse().ok()).unwrap_or(0),
            limit: ask("limit").and_then(|x| x.parse().ok()),
        };
        let chats = self.chats.clone();
        let chat_running: Arc<dyn Fn(&str, &str) -> bool + Send + Sync> = Arc::new(move |slug, id| chats.is_running(slug, id));
        let sessions = Some(xr::Sessions { query, fresh: ask("fresh").as_deref() == Some("1"), chat_running });
        let call = xr::Call { method: &method, parts: &parts, count_only, before, user: &user, plan: &plan, sessions };
        let a = xr::answer(&self.extras, &call).await;
        if mutation && a.status < 400 {
            let what = match parts.get(3).map(String::as_str) {
                Some("clean") => format!("Cleaned up the memory of board {}", parts[1]),
                Some("changes") => format!("Took a memory change back or put it in again on board {}", parts[1]),
                _ => format!("Looked for links between the tickets of board {}", parts[1]),
            };
            self.log_ai(live.as_ref(), Some(what)).await;
        }
        Ok(self.json(a.status, &a.value, a.status < 400))
    }

    /// Dreaming (`ckanban_board::dreaming::routes`). The board's gate first, as for the team routes; a change follows the
    /// rule of the memory's: the user, or a live run or chat with its pass.
    #[allow(clippy::result_large_err)]
    pub async fn answer_dreaming(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        use ckanban_board::dreaming::routes as dr;
        let h = req.headers();
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        if !dr::claims(&parts) || wants_upgrade(h) {
            return Err(req);
        }
        let ours = |scheme: &str, v: &str| ["localhost", "127.0.0.1"].iter().any(|l| v == format!("{scheme}{l}:{}", self.public_port));
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ours("", &host));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = joined(h, ORIGIN.as_str()).is_none_or(|o| o.is_empty() || ours("http://", &o));
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT) {
            let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
            if crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
                return Ok(self.json(415, &json!({ "error": "content-type must be application/json" }), false));
            }
        }
        let live = live_of(&req);
        if mutation && live.is_none() && ([RUN_HEADER, HUDDLE_HEADER].iter().any(|n| request::has(h, n)) || !self.from_user(h, peer, via).await) {
            return Ok(self.json(403, &json!({ "error": write_routes::stranger_refusal("Changing Dreaming").1 }), false));
        }
        let method = req.method().as_str().to_string();
        let body = if mutation {
            match Limited::new(req.into_body(), MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => return Ok(self.json(413, &json!({ "error": "request body too large" }), false)),
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        let (status, v) = dr::answer(&self.dreaming, &method, &parts, &body).await;
        if mutation && status < 400 {
            let what = match (parts.get(1).map(String::as_str), parts.get(3).map(String::as_str)) {
                (Some("run"), _) => "Started a night of Dreaming".to_string(),
                (Some("changes"), Some(act)) => format!("Dreaming: {act} of the change \"{}\"", v["title"].as_str().unwrap_or("")),
                (Some("suggestions"), id) if parts.get(4).is_some_and(|a| a == "start") => format!("Started the suggestion {} as {}", id.unwrap_or(""), v["ticketId"].as_str().unwrap_or("")),
                (Some("suggestions"), id) => format!("Suggested work: {} on {}", if parts.get(4).is_some_and(|a| a == "undo") { "undid the answer" } else { "said not now" }, id.unwrap_or("")),
                _ => "Changed the settings of Dreaming".to_string(),
            };
            self.log_ai(live.as_ref(), Some(what)).await;
        }
        Ok(self.json(status, &v, status < 400))
    }

    /// Whether a request to the Chat page comes from the user themselves, as its chats need it.
    async fn chatpage_user(&self, h: &HeaderMap, peer: SocketAddr, via: Listener, mutation: bool) -> bool {
        if h.contains_key(QUICK_CHAT_HEADER) || h.contains_key(write_routes::AGENT_HEADER) {
            return false;
        }
        if !mutation {
            return guard::user_reads(via, h, peer.port(), self.remote_port).await;
        }
        guard::user_on(via, h, peer.port(), self.remote_port).await
    }

    /// The Chat page (`ckanban_board::chatpage::routes`). The board's gate first, as for the team routes. A chat is read
    /// and written by the user alone, as the private home chats are: no run, chat or script speaks for them. Only
    /// `.../answer`, `.../send-file`, `.../questions` and `.../trips` are the teammate's own, from its reply in that chat (its pass), and `/ask` any
    /// teammate's from a reply on the page or a chat that began there. The settings follow Dreaming's rule.
    #[allow(clippy::result_large_err)]
    pub async fn answer_chatpage(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        use ckanban_board::chatpage::routes as cr;
        let h = req.headers();
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        if !cr::claims(&parts) || wants_upgrade(h) {
            return Err(req);
        }
        let ours = |scheme: &str, v: &str| ["localhost", "127.0.0.1"].iter().any(|l| v == format!("{scheme}{l}:{}", self.public_port));
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ours("", &host));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = joined(h, ORIGIN.as_str()).is_none_or(|o| o.is_empty() || ours("http://", &o));
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT) {
            let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
            if crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
                return Ok(self.json(415, &json!({ "error": "content-type must be application/json" }), false));
            }
        }
        let live = live_of(&req);
        // The reply that asks runs in this very chat.
        let own = || {
            live.as_ref().is_some_and(|l| {
                l.seat == ckanban_board::runloop::live_pass::Seat::Quick
                    && parts.get(2).is_some_and(|bot| l.id == ckanban_board::quickchat::service::page::home_id(bot))
                    && self.chatpage.home().is_some_and(|home| l.board == home)
            })
        };
        // A teammate that looks at the page in a board browser: it sees the chats, as the user does.
        let looks = cr::to_look_at(req.method().as_str(), &parts)
            && !self.chatpage_user(h, peer, via, false).await
            && guard::looks_on(via, h, peer.port(), &self.browsers.board_browsers.pids()).await;
        let mut asker = None;
        if cr::asks(req.method().as_str(), &parts) {
            let (page, by) = (self.chatpage.clone(), live.clone());
            asker = tokio::task::spawn_blocking(move || page.asker(by.as_ref())).await.ok().flatten();
            if asker.is_none() {
                return Ok(self.json(403, &json!({ "error": "Only a teammate's own reply on the Chat page can write to a teammate here." }), false));
            }
        } else if cr::from_reply(&parts) {
            if !own() {
                return Ok(self.json(403, &json!({ "error": "Only the teammate's own reply in this chat can pass on an answer, save a question, give a file or go to a board here." }), false));
            }
        } else if cr::private(&parts) && !(cr::also_from_reply(req.method().as_str(), &parts) && own()) {
            let is_user = looks || self.chatpage_user(h, peer, via, mutation).await;
            if !is_user {
                return Ok(self.json(403, &json!({ "error": guard::refusal("The Chat page") }), false));
            }
        } else if mutation && live.is_none() && ([RUN_HEADER, HUDDLE_HEADER].iter().any(|n| request::has(h, n)) || !self.from_user(h, peer, via).await) {
            return Ok(self.json(403, &json!({ "error": write_routes::stranger_refusal("Changing the Chat page").1 }), false));
        }
        // The settings are for whoever reads the boards; what was said last in each chat only for the user, also in the
        // answer to a change.
        let words = looks || parts.len() > 1 || self.chatpage_user(h, peer, via, mutation).await;
        let method = req.method().as_str().to_string();
        let query = req.uri().query().unwrap_or("").to_string();
        let body = if mutation {
            match Limited::new(req.into_body(), MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => return Ok(self.json(413, &json!({ "error": "request body too large" }), false)),
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        let (status, mut v) = cr::answer(&self.chatpage, &method, &parts, &query, &body, asker, looks).await;
        if !words {
            ckanban_board::chatpage::ChatPage::hide_words(&mut v);
        }
        if mutation && status < 400 && parts.len() == 1 {
            self.log_ai(live.as_ref(), Some("Changed the settings of the Chat page".to_string())).await;
        }
        Ok(self.json(status, &v, status < 400))
    }

    /// The schedules, one-time jobs and automations routes and `POST /api/automation-call` (R10,
    /// `ckanban_board::schedules::routes`). Bun's gate first, as for the team routes.
    #[allow(clippy::result_large_err)]
    pub async fn answer_schedules(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        use ckanban_board::schedules::routes as sr;
        let h = req.headers();
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        if !sr::claims(&parts) {
            return Err(req);
        }
        // These routes are the board owner's alone: an upgrade request on them never goes on to the satellite.
        if wants_upgrade(h) {
            return Ok(self.json(400, &json!({ "error": "not a WebSocket route" }), false));
        }
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ["localhost", "127.0.0.1"].iter().any(|l| host == format!("{l}:{}", self.public_port)));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = match joined(h, ORIGIN.as_str()) {
            None => true,
            Some(o) if o.is_empty() => true,
            Some(o) => ["localhost", "127.0.0.1"].iter().any(|l| o == format!("http://{l}:{}", self.public_port)),
        };
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        let method = req.method().as_str().to_string();
        let run = request::header_text(h, RUN_HEADER).filter(|v| !v.is_empty());
        if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT) {
            let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
            if crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
                return Ok(self.json(415, &json!({ "error": "content-type must be application/json" }), false));
            }
        }
        let (live, huddle) = (live_of(&req), request::has(h, HUDDLE_HEADER));
        let origin = request::has(h, "origin");
        let headers = h.clone();
        let query = req.uri().query().unwrap_or("").to_string();
        let body: Bytes = if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT | Method::DELETE) {
            match Limited::new(req.into_body(), MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => return Ok(self.json(413, &json!({ "error": "request body too large" }), false)),
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        // `userOnly` and `isOutsideBoard` look at the caller (the phone that passed its gate is the user).
        let (port, phone, remote_port) = (peer.port(), via.is_phone(), self.remote_port);
        let (uh, oh) = (headers.clone(), headers);
        let (uc, oc) = (guard::conn(), guard::conn());
        let user = move |what: &str| -> Result<(), (u16, String)> {
            let allowed = ckanban_board::tickets::writer::block(guard::in_conn(uc.clone(), crate::guard::user_on(via, &uh, port, remote_port)));
            if allowed { Ok(()) } else { Err((403, crate::guard::refusal(what))) }
        };
        let outside = move || !phone && !request::has(&oh, "origin") && ckanban_board::tickets::writer::block(guard::in_conn(oc.clone(), crate::guard::outside_board(port, std::process::id())));
        let (s, writes) = (self.schedules.clone(), self.writes.clone());
        let answer = tokio::task::spawn_blocking(move || {
            let view = |slug: &str, id: &str| writes.view_now_pub(slug, id);
            let r = sr::Req { method: &method, parts: &parts, query: &query, run, huddle, live, confirmed: false, phone, origin, body: &body, user: &user, outside: &outside, view: &view };
            sr::answer(&s, &r)
        })
        .await;
        Ok(match answer {
            Ok(Some((status, Some(v)))) => self.json(status, &v, status < 400),
            Ok(Some((status, None))) => {
                let mut r = Response::new(Full::new(Bytes::new()).map_err(|never| match never {}).boxed());
                *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::NO_CONTENT);
                r
            }
            Ok(None) => plain(StatusCode::NOT_FOUND, "not found"),
            Err(e) => self.json(500, &json!({ "error": e.to_string() }), false),
        })
    }

    /// The helper's routes (P1a): `/api/messages...`, `/api/helper...`, a ticket's `POST .../notify`, after Bun's Host,
    /// Origin and JSON type checks (as the schedules routes). Err gives the request back.
    pub async fn answer_helper(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        use ckanban_board::helper::routes as hr;
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        if !hr::claims(&parts) {
            return Err(req);
        }
        let h = req.headers();
        if wants_upgrade(h) {
            return Ok(self.json(400, &json!({ "error": "not a WebSocket route" }), false));
        }
        let host_ok = joined(h, HOST.as_str()).is_some_and(|host| ["localhost", "127.0.0.1"].iter().any(|l| host == format!("{l}:{}", self.public_port)));
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let origin_ok = match joined(h, ORIGIN.as_str()) {
            None => true,
            Some(o) if o.is_empty() => true,
            Some(o) => ["localhost", "127.0.0.1"].iter().any(|l| o == format!("http://{l}:{}", self.public_port)),
        };
        if !host_ok || (mutation && !origin_ok) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        let method = req.method().as_str().to_string();
        let (run, huddle) = (request::header_text(h, RUN_HEADER).filter(|v| !v.is_empty()), request::has(h, HUDDLE_HEADER));
        if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT) {
            let ctype = joined(h, CONTENT_TYPE.as_str()).unwrap_or_default();
            if crate::js::trim(ctype.split(';').next().unwrap_or("")).to_lowercase() != "application/json" {
                return Ok(self.json(415, &json!({ "error": "content-type must be application/json" }), false));
            }
        }
        let headers = h.clone();
        let live = live_of(&req);
        let query = req.uri().query().unwrap_or("").to_string();
        let body: Bytes = if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT | Method::DELETE) {
            match Limited::new(req.into_body(), MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => return Ok(self.json(413, &json!({ "error": "request body too large" }), false)),
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        let (port, phone, remote_port) = (peer.port(), via.is_phone(), self.remote_port);
        let user: hr::UserCheck = Arc::new(move |what: String| {
            let headers = headers.clone();
            Box::pin(async move {
                let allowed = crate::guard::user_on(via, &headers, port, remote_port).await;
                if allowed { Ok(()) } else { Err((403, crate::guard::refusal(&what))) }
            })
        });
        let r = hr::Req { method, parts, query, run, huddle, live, body: body.to_vec(), local: !phone, user };
        Ok(match hr::answer(&self.helper, &r).await {
            Some(Ok(v)) => self.json(200, &v, true),
            Some(Err((status, e))) => self.json(status, &json!({ "error": e }), false),
            None => plain(StatusCode::NOT_FOUND, "not found"),
        })
    }

    /// A JSON answer as Bun writes it (`JSON.stringify`); a success is masked with the saved keys (`ctx.json`).
    fn json(&self, status: u16, v: &serde_json::Value, success: bool) -> Response<Body> {
        let text = ckanban_core::datafile::to_text(v, ckanban_core::datafile::Layout::Compact);
        let text = if success { mask::mask_saved_json(&passes::current_secrets(&self.root), &text) } else { text };
        let mut r = Response::new(Full::new(Bytes::from(text)).map_err(|never| match never {}).boxed());
        *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        r.headers_mut().insert(CONTENT_TYPE, hyper::header::HeaderValue::from_static("application/json"));
        r
    }

    /// The routes the Rust board answers that need the request itself (its body, an upgrade, the caller): the
    /// browsers, devices and terminal routes (R9). Err gives the request back: it goes on (Rust's other routes, then
    /// Bun).
    #[allow(clippy::result_large_err)]
    pub async fn answer_request(&self, req: Request<Incoming>, peer: std::net::SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        if browsers::routes::owns(req.method(), req.uri().path(), req.headers()) {
            let ctx = match via {
                Listener::Local => &self.browser_routes,
                Listener::Remote => &self.phone_routes,
                Listener::Cloudflare => &self.cf_routes,
                // `route` never lets it here.
                Listener::Share => return Ok(plain(StatusCode::NOT_FOUND, "not found")),
            };
            let what = (req.method() != Method::GET && !req.uri().path().starts_with("/api/profiles/") && !req.uri().path().ends_with("/sign-in-pause"))
                .then(|| format!("Changed the board's devices or browsers ({} {})", req.method(), req.uri().path()));
            let live = live_of(&req).filter(|_| what.is_some());
            let r = self.browsers.answer(req, peer.port(), ctx).await;
            if r.status().is_success() {
                self.log_ai(live.as_ref(), what).await;
            }
            return Ok(r);
        }
        if write_routes::wanted(req.method().as_str(), req.uri().path()) || crate::arrivals::asked(req.method().as_str(), req.uri().path()).is_some() {
            return self.answer_write(req, peer, via).await;
        }
        Err(req)
    }

    /// The ticket and board writes (R2a). Bun's gate first (Host, the Origin of a change, a JSON body for POST, PATCH
    /// and PUT except uploads), then the route on the blocking pool; the answer masked like every JSON answer.
    #[allow(clippy::result_large_err)]
    async fn answer_write(&self, req: Request<Incoming>, peer: std::net::SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        use http_body_util::{BodyExt, Limited};
        use hyper::header::{CONTENT_TYPE, ORIGIN};
        let h = req.headers();
        if wants_upgrade(h) || [HOST, ORIGIN, CONTENT_TYPE].iter().any(|n| h.get_all(n).iter().count() > 1) {
            return Err(req);
        }
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        if !local_host(h, self.public_port) || (mutation && !crate::routes::local_origin(h, self.public_port)) {
            return Ok(plain(StatusCode::FORBIDDEN, "forbidden"));
        }
        let path = req.uri().path().to_string();
        if let Some(id) = crate::arrivals::asked(req.method().as_str(), &path) {
            return Ok(self.json(200, &json!({ "bytes": self.arrivals.arrived(id) }), false));
        }
        let upload = req.method() == Method::POST && path == "/api/attachments";
        if matches!(*req.method(), Method::POST | Method::PATCH | Method::PUT) && !upload && !crate::routes::json_type(h) {
            return Ok(passes::json_answer(StatusCode::UNSUPPORTED_MEDIA_TYPE, &serde_json::json!({ "error": "content-type must be application/json" }), &passes::current_secrets(&self.root)));
        }
        let header = |n: &str| h.get(n).map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).filter(|v| !v.is_empty());
        let content_type = header("content-type").map(|t| t.split(';').next().unwrap_or("").trim().to_lowercase()).unwrap_or_default();
        let file_name = header("x-file-name").and_then(|n| ckanban_board::tickets::files::decode_uri_component(&n));
        let live = live_of(&req);
        let (run, source) = (header(RUN_HEADER), header(write_routes::SOURCE_HEADER));
        let huddle = header(HUDDLE_HEADER).is_some() || live.as_ref().is_some_and(Live::beside);
        // Who works at a desk, its limit wait and its waiting messages: a caller that names a run gets the route's own
        // answer, anything else the board started this one.
        if mutation && live.is_none() && run.is_none() && !huddle && users_desk(&path) && !self.from_user(h, peer, via).await {
            return Ok(self.json(403, &json!({ "error": guard::refusal("Changing who works at a ticket, its usage limit wait or a waiting message") }), false));
        }
        // A remote agent's name (only the daemon's own /mcp endpoint sets it; it names, it grants nothing).
        let agent_id = header(crate::remote_agents::ID_HEADER);
        let agent = header(write_routes::AGENT_HEADER).map(|n| percent_encoding::percent_decode_str(&n).decode_utf8_lossy().into_owned()).filter(|n| !n.trim().is_empty());
        let headers = h.clone();
        let part_headers: hyper::HeaderMap = [hyper::header::RANGE, hyper::header::IF_RANGE].into_iter().filter_map(|n| h.get(&n).cloned().map(|v| (n, v))).collect();
        let method = req.method().as_str().to_string();
        let query = req.uri().query().unwrap_or("").to_string();
        // Uploads may be 25 MB; anything bigger is refused by the route (413) without reading it all.
        let limit = if upload { ckanban_board::tickets::files::MAX_ATTACHMENT_BYTES + 1 } else { 16 << 20 };
        // Counted until the answer is ready, so the page can tell a slow upload from one that stopped.
        let mut arrival = header(crate::arrivals::UPLOAD_ID_HEADER).filter(|_| upload).and_then(|id| self.arrivals.begin(&id));
        if let Some(a) = &mut arrival {
            let bus = self.core.bus.clone();
            a.tell(move |v| bus.emit_json(v));
        }
        let counter = arrival.as_ref().map(crate::arrivals::Arrival::counter);
        let counted = req.into_body().map_frame(move |f| {
            if let (Some(n), Some(d)) = (&counter, f.data_ref()) {
                n.fetch_add(d.len() as u64, std::sync::atomic::Ordering::Relaxed);
            }
            f
        });
        let body = match Limited::new(counted, limit).collect().await {
            Ok(b) => b.to_bytes().to_vec(),
            Err(_) if upload => vec![0; limit],
            Err(_) => return Ok(passes::json_answer(StatusCode::PAYLOAD_TOO_LARGE, &serde_json::json!({ "error": "request body too large" }), &passes::current_secrets(&self.root))),
        };
        let (port, remote_port) = (peer.port(), self.remote_port);
        // The owner's phone (its gate passed on the phone listener) is the user when it really came through Tailscale
        // from another device (`guard::phone_user`).
        let conn = guard::conn();
        let indirect = headers.contains_key("x-ckanban-quick-chat");
        let (c, fh) = (conn.clone(), headers.clone());
        let user: Arc<dyn Fn() -> bool + Send + Sync> = match via {
            Listener::Remote => Arc::new(move || ckanban_board::tickets::writer::block(guard::in_conn(c.clone(), crate::guard::phone_user(&headers, port, remote_port)))),
            Listener::Cloudflare => Arc::new(move || ckanban_board::tickets::writer::block(guard::in_conn(c.clone(), crate::guard::cloudflare_user(&headers, port)))),
            Listener::Local => Arc::new(move || ckanban_board::tickets::writer::block(guard::in_conn(c.clone(), crate::guard::user_only(&headers, port)))),
            Listener::Share => Arc::new(|| false),
        };
        let from_user: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || ckanban_board::tickets::writer::block(guard::in_conn(conn.clone(), guard::from_user(via, &fh, port, remote_port))));
        let agents = self.remote_agents.clone();
        let r = write_routes::Req { live, agent_id, method, path, query, run, huddle, source, agent, content_type, file_name, body, user, from_user };
        let writes = self.writes.clone();
        let shares = self.shares.clone();
        let (root, huddles, runs, exit) = (self.root.clone(), self.huddles.clone(), self.runs.clone(), self.exit.clone());
        let reply = match tokio::task::spawn_blocking(move || {
            if r.method == "POST" && r.path.ends_with("/chat")
                && let Some(parts) = ckanban_board::index::routes::path_parts(&r.path)
                && parts.len() == 5 && parts[0] == "profiles" && parts[2] == "tickets" && parts[4] == "chat"
                && let Ok(body) = serde_json::from_slice(&r.body)
                && let Some(command) = crate::chat_restart::Command::parse(&body)
            {
                if indirect || r.run.is_some() || r.huddle || r.source.as_deref() != Some("ui") || r.agent.is_some() || !(r.user)() {
                    return Some(Reply::Json(403, json!({"error":guard::refusal("Restart now")})));
                }
                let (slug, id) = (&parts[1], &parts[3]);
                if !crate::chat_restart::component(slug) || !crate::chat_restart::component(id) {
                    return Some(Reply::Json(400, json!({"error":"Invalid chat"})));
                }
                let view = writes.view_now_pub(slug, id);
                if view.is_null() { return Some(Reply::Json(404, json!({"error":"ticket not found"}))); }
                let path = ckanban_core::DataDir::new(root.clone()).ticket_dir(slug, id).join("restart-receipts.json");
                return Some(match command.execute(&root, &huddles, &runs, exit, || Ok((path, view))) {
                    Ok(view) => Reply::Json(202, view),
                    Err((status, why)) => Reply::Json(status, json!({"error":why})),
                });
            }
            // The user's message that starts with a colleague's name is for that person: no AI gets it.
            if r.method == "POST" && r.path.ends_with("/chat") && r.live.is_none() && r.run.is_none() && !r.huddle && r.agent.is_none() && !indirect
                && let Some(parts) = ckanban_board::index::routes::path_parts(&r.path)
                && let [p, slug, t, id, _] = parts.as_slice()
                && p == "profiles" && t == "tickets" && shares.store.is_shared(slug, id)
                && let Ok(body) = serde_json::from_slice::<Value>(&r.body)
                && let Some(text) = body.get("text").and_then(Value::as_str).filter(|t| t.trim_start().starts_with('@'))
                && (r.user)()
                && let Some(sent) = shares.owner_writes(slug, id, text, body.get("requestId").and_then(Value::as_str))
            {
                return Some(match sent {
                    Ok(m) => {
                        let mut view = writes.view_now_pub(slug, id);
                        view["shareMessage"] = json!(m.id);
                        Reply::Json(202, view)
                    }
                    Err((status, v)) => Reply::Json(status, v),
                });
            }
            let _admission = if let Some(name) = &r.agent {
                let Some(permit) = agents.admit(r.agent_id.as_deref().unwrap_or_default(), name) else {
                    return Some(Reply::Json(403, json!({"error":"Remote agent revoked"})));
                };
                Some(permit)
            } else {
                None
            };
            writes.answer(&r)
        }).await {
            Ok(Some(reply)) => reply,
            Ok(None) => return Ok(plain(StatusCode::NOT_FOUND, "not found")),
            Err(e) => {
                eprintln!("ckanban-rs: a write route failed: {e}");
                Reply::Json(500, serde_json::json!({ "error": "internal error" }))
            }
        };
        Ok(match reply {
            Reply::Json(status, v) => {
                let text = (self.hooks.mask)(&serde_json::to_string(&v).unwrap_or_else(|_| "null".into()));
                json_text(status, text)
            }
            Reply::Empty(status) => {
                use http_body_util::Full;
                let mut r = Response::new(Full::new(bytes::Bytes::new()).map_err(|never| match never {}).boxed());
                *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::NO_CONTENT);
                r
            }
            Reply::File(file, headers) => match crate::ranges::file(&file, &part_headers).await {
                Ok(mut r) => {
                    for (k, v) in headers {
                        if let (Ok(k), Ok(v)) = (hyper::header::HeaderName::from_bytes(k.as_bytes()), hyper::header::HeaderValue::from_str(&v)) {
                            r.headers_mut().insert(k, v);
                        }
                    }
                    r
                }
                Err(_) => json_text(404, r#"{"error":"attachment not found"}"#.into()),
            },
        })
    }

    /// The routes the Rust board answers that need a request's body or slow work (R6's files, outputs and Changes
    /// routes): the answer, or the request for the next routes (as it came) or for Bun (its body already read).
    pub async fn answer_async(&self, req: Request<Incoming>) -> Result<Response<Body>, Next> {
        self.git.answer(req).await
    }

    fn secrets(&self) -> Vec<String> {
        passes::current_secrets(&self.root)
    }

    pub(crate) fn json_at(&self, status: StatusCode, v: &Value) -> Response<Body> {
        passes::json_answer(status, v, &self.secrets())
    }

    pub fn error(&self, status: StatusCode, msg: &str) -> Response<Body> {
        self.json_at(status, &json!({ "error": msg }))
    }

    /// What phone access lets in now: its host and login, None while it is off (a look at the file's date per call).
    pub fn phone_access(&self) -> Option<(String, String)> {
        self.remote.active().map(|c| (c.host, c.allowed_login.to_lowercase()))
    }

    pub(crate) fn phone_port(&self) -> u16 {
        self.remote_port
    }

    /// The board's own port (this Mac's listener), which remote agents' tool calls go to.
    pub fn board_port(&self) -> u16 {
        self.public_port
    }

    /// Sharing a ticket by link, the user's side (`share/owner.rs`): only the user, whatever live pass comes along.
    async fn answer_shares(&self, route: crate::share::owner::Route, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Response<Body> {
        let live = live_of(&req).is_some();
        let (head, body) = req.into_parts();
        let h = &head.headers;
        let read = head.method == Method::GET;
        let other = live
            || [RUN_HEADER, HUDDLE_HEADER, QUICK_CHAT_HEADER, ASK_HEADER, write_routes::AGENT_HEADER, crate::identify::PASS_HEADER].iter().any(|n| h.contains_key(*n));
        let user = !other
            && if read {
                guard::user_reads(via, h, peer.port(), self.remote_port).await
            } else {
                guard::user_on(via, h, peer.port(), self.remote_port).await
            };
        if !user {
            return self.error(StatusCode::FORBIDDEN, &guard::refusal("Sharing a ticket"));
        }
        let mut v = Value::Null;
        if !read {
            let Ok(bytes) = Limited::new(body, 256 * 1024).collect().await else {
                return self.error(StatusCode::PAYLOAD_TOO_LARGE, "request body too large");
            };
            let bytes = bytes.to_bytes();
            if head.method != Method::DELETE && !json_type(h) {
                return self.error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content-type must be application/json");
            }
            if !bytes.is_empty() {
                match serde_json::from_slice(&bytes) {
                    Ok(b) => v = b,
                    Err(_) => return self.error(StatusCode::BAD_REQUEST, "invalid JSON body"),
                }
            }
        }
        let (status, v) = self.shares.owner_answer(route, head.method.as_str(), query_value(head.uri.query(), "before"), v).await;
        self.json_at(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &v)
    }

    /// The remote agents' key routes (`crate::remote_agents::api`), user only.
    async fn answer_remote_agents(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Response<Body> {
        let (head, body) = req.into_parts();
        let h = &head.headers;
        let bytes = match Limited::new(body, 64 * 1024).collect().await {
            Ok(b) => b.to_bytes(),
            Err(_) => return self.error(StatusCode::PAYLOAD_TOO_LARGE, "request body too large"),
        };
        let from_run = request::has(h, RUN_HEADER)
            || request::has(h, HUDDLE_HEADER)
            || request::has(h, QUICK_CHAT_HEADER)
            || request::has(h, ASK_HEADER)
            || h.contains_key(write_routes::AGENT_HEADER);
        let cf = self.cf.ready().ok();
        let call = crate::remote_agents::api::Call {
            method: head.method.as_str(),
            path: head.uri.path(),
            query: head.uri.query().unwrap_or(""),
            body: &bytes,
            from_run,
            json: crate::routes::json_type(h),
            host: cf.as_ref().map(|s| s.hostname.clone()).filter(|h| !h.is_empty()),
            mcp_made: cf.as_ref().is_some_and(|s| !s.mcp_app_id.is_empty()),
            mcp_error: cf.map(|s| s.mcp_error).unwrap_or_default(),
        };
        // The list and a log are reads the board's page makes with a plain GET, which carries no Origin in a browser:
        // only the caller is checked for them. Making and revoking keys also need the board's Origin.
        let read = head.method == Method::GET;
        let user = async {
            if read {
                return crate::guard::user_reads(via, h, peer.port(), self.remote_port).await;
            }
            crate::guard::user_on(via, h, peer.port(), self.remote_port).await
        };
        let runs = self.runs.clone();
        let stop: crate::remote_agents::api::Stopper = Box::new(move |id, name, tickets| crate::remote_agents::stop::stop_runs(&runs, id, name, tickets));
        let (status, v) = crate::remote_agents::api::answer(&self.remote_agents, &call, user, stop).await;
        // An agent added or revoked: Cloudflare's `/mcp` rule follows (made for the first active agent, removed after
        // the last). The answer waits for it, in its own task so a closed request can't cut it off half way; its
        // failure keeps the agent and shows in the list (`addressError`), and the next start or add tries again.
        if (head.method == Method::POST && status == 201) || (head.method == Method::DELETE && status == 200) {
            if let Some(o) = self.outside.get() {
                let setup = o.cloudflare.clone();
                let _ = tokio::spawn(async move { setup.sync_mcp_bypass().await }).await;
            }
        }
        self.json_at(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &v)
    }

    /// Every request in board mode, from this Mac's listener (`via` Local) or the phone access listener (Remote).
    pub async fn handle(self: &Arc<Self>, req: Request<Incoming>, peer: SocketAddr, via: Listener, native: &Native, web: &Web) -> Response<Body> {
        // The page in the user's browser: find out who holds this connection now, so their first click doesn't wait.
        if via == Listener::Local && guard::looks_like_browser(req.headers()) {
            guard::warm(peer.port());
        }
        let mut res = self.route(req, peer, via, native, web).await;
        if via == Listener::Remote {
            res.headers_mut().insert(LISTENER_HEADER, HeaderValue::from_static("remote"));
        }
        res
    }

    /// Whether a request without a pass comes from an ask_ticket answer (which must use its pass), such as
    /// `curl` in its shell: it would count as the user, and even a read would show it other tickets. The same for a
    /// change from a visiting teammate's program that leaves its live pass out. Costs a
    /// process lookup, so only while such a run works, and once per connection and run.
    async fn called_by_answer(&self, req: &Request<Incoming>, peer: SocketAddr, via: Listener) -> bool {
        let changes = !matches!(*req.method(), Method::GET | Method::HEAD) && !req.headers().contains_key(crate::identify::PASS_HEADER);
        let runs = self.runs.ask_pids(changes);
        if runs.is_empty() {
            return false;
        }
        let cleared = req.extensions().get::<Cleared>();
        if let Some(c) = cleared {
            let c = c.lock();
            if runs.iter().all(|r| c.contains(r)) {
                return false;
            }
        }
        if crate::guard::from_guest(peer.port(), runs.clone(), via == Listener::Local).await || (via == Listener::Remote && crate::guard::from_this_mac(req.headers())) {
            return true;
        }
        if let Some(c) = cleared {
            *c.lock() = runs;
        }
        false
    }

    async fn route(self: &Arc<Self>, req: Request<Incoming>, peer: SocketAddr, via: Listener, native: &Native, web: &Web) -> Response<Body> {
        // The share port has its own routes (`share/gate.rs`) and never calls this.
        if via == Listener::Share {
            return plain(StatusCode::NOT_FOUND, "not found");
        }
        // 2. The gate.
        let remote = self.remote.active();
        let seen = Seen::of(req.method().as_str(), req.headers());
        if via == Listener::Cloudflare {
            // Its login token already passed (`cf_gate`); the board's Cloudflare address as Host, its page as the Origin
            // of a change and of a socket.
            let host = self.cf.ready().map(|s| s.hostname).unwrap_or_default();
            if let Some(why) = request::cloudflare_refusal(&seen, &host) {
                return refused(why);
            }
            if wants_upgrade(req.headers()) && !request::cloudflare_socket_allowed(&seen, &host) {
                return refused(request::FORBIDDEN);
            }
        } else if let Some(why) = request::refusal(&seen, self.public_port, remote.as_ref(), via) {
            return refused(why);
        }
        // A WebSocket upgrade (a GET, so no Origin check above) also needs the board's own page as its Origin
        // (`isAllowedSocket`); on this Mac the route checks it, on the phone it must be checked before `as_local`
        // gives the request this Mac's Origin.
        if via == Listener::Remote && wants_upgrade(req.headers()) && !request::socket_allowed(&seen, self.public_port, remote.as_ref(), via) {
            return refused(request::FORBIDDEN);
        }
        if via == Listener::Remote {
            self.note_visit();
        }
        // 2a. An ask_ticket answer's pass: only reads of its one ticket, and nothing else it might claim to be.
        if req.headers().contains_key(ASK_HEADER) {
            let h = req.headers();
            let other = [RUN_HEADER, HUDDLE_HEADER, QUICK_CHAT_HEADER].iter().any(|n| h.contains_key(*n)) || h.get_all(ASK_HEADER).iter().count() > 1 || wants_upgrade(h);
            let pass = request::header_text(h, ASK_HEADER).unwrap_or_default();
            if let Err(why) = ckanban_board::runloop::ask::ask_gate(req.method().as_str(), req.uri().path(), &pass, other) {
                return self.error(StatusCode::FORBIDDEN, &why);
            }
        } else if self.called_by_answer(&req, peer, via).await {
            return self.error(StatusCode::FORBIDDEN, "an ask_ticket answer or a visiting teammate can't use the board this way: use the ckanban tools or command, which say who is calling");
        }
        // 2a'. A remote agent's tool calls (the daemon's own `/mcp` endpoint, `crate::remote_agents`): its name is taken
        // only with this daemon's pass on this Mac's port, and only for the routes its allowed tools use.
        if req.headers().contains_key(write_routes::AGENT_HEADER) || req.headers().contains_key(crate::remote_agents::PASS_HEADER) {
            if let Err(why) = crate::remote_agents::board_gate(via == Listener::Local, req.method().as_str(), req.uri().path(), req.headers()) {
                return self.error(StatusCode::FORBIDDEN, why);
            }
        }
        // 2a''. A page in a board browser only looks: no change and no WebSocket, on any route.
        if (!matches!(*req.method(), Method::GET | Method::HEAD) || wants_upgrade(req.headers()))
            && let Some(why) = guard::press_refused(via, req.headers(), peer.port(), &self.browsers.board_browsers.live_pids()).await
        {
            return self.error(StatusCode::FORBIDDEN, why);
        }
        // 2b. Which run or chat this is, proven once for every route below (`crate::identify`).
        let mut req = req;
        if let Err(why) = self.identify(&mut req, peer, via).await {
            return self.error(StatusCode::FORBIDDEN, &why);
        }
        // Bun's `api()` decodes every path part first (`decodeURIComponent`): a bad escape is its URIError, 400.
        if let Some(rest) = req.uri().path().strip_prefix("/api/")
            && !rest.split('/').all(js_decodable)
        {
            return self.error(StatusCode::BAD_REQUEST, "malformed URL");
        }
        // 2c. Something is sent to a teammate's own board that isn't there yet (or no more): it is made now.
        if !matches!(*req.method(), Method::GET | Method::HEAD | Method::DELETE)
            && let Some(slug) = own_board_of(req.uri().path())
        {
            let root = self.root.clone();
            let bot = own_board::bot_of(&slug).unwrap_or_default().to_string();
            match tokio::task::spawn_blocking(move || own_board::ensure(&root, &bot)).await {
                Ok(Ok(Some((p, true)))) => self.core.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": p })),
                // There already, or nobody by that id: the route answers.
                Ok(Ok(_)) => {}
                Ok(Err(e)) => return self.error(StatusCode::INTERNAL_SERVER_ERROR, &format!("the teammate's own board can't be made: {e}")),
                Err(e) => return self.error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
            }
        }
        // `/mcp` is served only on the Cloudflare gate port, with a remote agent's key (`cf_gate`); never here.
        if crate::remote_agents::endpoint::claims(req.uri().path()) {
            return plain(StatusCode::NOT_FOUND, "not found");
        }
        if crate::remote_agents::api::claims(req.uri().path()) && !wants_upgrade(req.headers()) {
            return self.answer_remote_agents(req, peer, via).await;
        }
        if !wants_upgrade(req.headers())
            && let Some(route) = crate::share::owner::claims(req.uri().path())
        {
            return self.answer_shares(route, req, peer, via).await;
        }
        // A form shared from another app that the page's service worker didn't take. The checks above came first.
        if *req.method() == Method::POST && req.uri().path() == crate::web::SHARE_PATH {
            return crate::web::lost_share(req.into_body()).await;
        }
        // The share gate never forwards here. Cookies span ports, so the owner can have a share cookie too.
        if req.uri().path() == "/api/speech" || req.uri().path().starts_with("/api/speech/") {
            let h = req.headers();
            let read = *req.method() == Method::GET;
            let allowed = if read && via.is_phone() {
                guard::user_reads(via, h, peer.port(), self.remote_port).await
            } else {
                self.from_user(h, peer, via).await
            };
            if !allowed || live_of(&req).is_some() || crate::identify::names_someone(h)
                || [ASK_HEADER, write_routes::AGENT_HEADER, crate::identify::PASS_HEADER].iter().any(|n| h.contains_key(*n))
            {
                return refused(request::FORBIDDEN);
            }
            let (status, body) = self.speech.answer(req).await;
            let mut r = if status == 204 { plain(StatusCode::NO_CONTENT, "") } else { self.json(status, &body, false) };
            r.headers_mut().insert("cache-control", HeaderValue::from_static("no-store"));
            return r;
        }
        // 3. Own routes.
        if !wants_upgrade(req.headers())
            && let Some(own) = own_route(req.method(), req.uri().path())
        {
            return self.own(own, req.map(|b| b.boxed()), via, peer.port()).await;
        }
        // 3a. The message boxes' screenshot button (screenshot.rs): only from the board opened on this Mac.
        if let Some(r) = crate::screenshot::route_of(req.method(), req.uri().path()) {
            return match r {
                crate::screenshot::Route::Info => self.json(200, &json!({ "available": crate::screenshot::available(via, peer, req.headers()) }), true),
                crate::screenshot::Route::Capture => {
                    if let Some(why) = crate::screenshot::refusal(via, peer, req.headers()) {
                        return self.error(StatusCode::FORBIDDEN, why);
                    }
                    let (status, v) = crate::screenshot::capture(self.root.clone()).await;
                    self.json(status, &v, status < 400)
                }
            };
        }
        // 3a'. Full Disk Access (disk_access.rs). Its windows open on this Mac's screen, so only for its user, sitting here.
        if let Some(r) = crate::disk_access::route_of(req.method(), req.uri().path()) {
            use crate::disk_access::Route;
            let here = crate::screenshot::available(via, peer, req.headers());
            return match r {
                Route::Info => {
                    let mut v = self.disk_access.info().await;
                    v["here"] = json!(here);
                    self.json(200, &v, true)
                }
                Route::Open if !here => self.error(StatusCode::FORBIDDEN, crate::disk_access::NOT_HERE),
                Route::Open if !guard::user_only(req.headers(), peer.port()).await => self.error(StatusCode::FORBIDDEN, &guard::refusal("Opening the Mac's settings")),
                Route::Open => match self.disk_access.open().await {
                    Ok(()) => self.json(200, &json!({ "opened": true }), true),
                    Err(e) => self.error(StatusCode::INTERNAL_SERVER_ERROR, &e),
                },
                Route::Dismiss => {
                    let live = proven_of(&req);
                    if live.is_none() && !self.is_owner(req.headers(), via, peer.port()).await {
                        return self.error(StatusCode::FORBIDDEN, &guard::refusal("Don't show again"));
                    }
                    self.log_ai(live.as_ref(), Some("Turned down the Full Disk Access notice for good".into())).await;
                    match self.disk_access.dismiss().await {
                        Ok(mut v) => {
                            v["here"] = json!(here);
                            self.json(200, &v, true)
                        }
                        Err(e) => self.error(StatusCode::INTERNAL_SERVER_ERROR, &e),
                    }
                }
            };
        }
        // 3a''. Any file on this Mac, for its owner (mac_files.rs).
        if let Some(r) = crate::mac_files::route_of(req.method(), req.uri().path()) {
            return self.answer_mac_files(r, req, peer, via).await;
        }
        if crate::mac_files::opens_here(req.method(), req.uri().path(), req.uri().query()) && !crate::screenshot::on_this_mac(via, peer, req.headers()) {
            return self.error(StatusCode::FORBIDDEN, crate::mac_files::NOT_HERE);
        }
        // 3b. The outside services (P2), on both listeners: the phone is the user after its gate, as in Bun.
        let req = match self.answer_outside(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        // 4. The other tasks' routes. They check this Mac's Host and Origin themselves; a phone request that passed
        // the gate above is shown to them with this Mac's Host and Origin, and given back as it came. Their
        // user-only checks look at the caller, which for the phone is `tailscale serve`: they refuse the phone
        // (stricter than Bun, which lets the owner's phone in).
        let mut req = req;
        if via.is_phone() {
            as_local(req.headers_mut(), self.public_port);
        }
        if let Some(res) = self.answer(&req).await {
            return res;
        }
        if let Some(res) = self.answer_sessions(&req).await {
            return res;
        }
        let req = match self.answer_helper(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_chats(req, peer.port(), via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_request(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_team(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_huddles(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_schedules(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_extras(req, peer, via, native).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_dreaming(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_chatpage(req, peer, via).await {
            Ok(res) => return res,
            Err(r) => r,
        };
        let req = match self.answer_async(req).await {
            Ok(res) => return res,
            Err(Next::Untouched(r)) => r,
            // Its body already read: no other route takes it.
            Err(Next::Bun(r)) => return web.answer(&r).await,
        };
        // 5. The server's native routes (usage, spend, agents), then the web page and the JSON 404 (web.rs).
        match native.answer(req, peer).await {
            Ok(res) => res,
            Err(req) => web.answer(&req).await,
        }
    }

    /// The outside services (P2): publishing and the agents' `ckanban mcp` command line are this binary's, `notify`
    /// tells the UI of a change to the passes file.
    pub fn connect_outside(self: &Arc<Self>, notify: passes::Notify) {
        use crate::outside::{self, routes::Outside};
        let exe = ckanban_core::this_program().unwrap_or_else(|_| PathBuf::from("ckanban-rs"));
        let _ = self.publish_run.set(outside::edge::publish_run(exe.clone()));
        let bus = self.core.bus.clone();
        let emit: outside::Emit = Arc::new(move |v: Value| bus.emit_json(v));
        let home = ckanban_core::home::home_dir();
        // Claude-only: Claude Code's config for the Connections window (`Capabilities::connections`).
        let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home.clone());
        let claude_config = claude_dir.join(".claude.json");
        let mcp = outside::mcp::Mcp::new(outside::mcp::McpOptions::new(&self.root), emit.clone());
        let notify_moved = notify.clone();
        let signin = outside::signin::SignIn::new(
            self.root.clone(),
            format!("http://localhost:{}/api/passes/oauth/callback", self.public_port),
            notify,
            home.clone(),
            claude_config.clone(),
        );
        let phone = outside::phone::Phone::new(self.root.clone(), self.remote_port);
        let agents = Some(outside::agents_admin::AgentsAdmin::new(Arc::new(crate::agents::Agents::new(&exe))));
        let bugs = outside::bugreport::BugReports::new(self.root.clone(), None);
        let _ = self.outside_sat.signin.set(signin.clone());
        // The connection list for runs: claims checked by `/api/connection-call`, Claude's servers from the kept
        // `/api/mcp` list, the AIs from the kept providers list (nothing probed on a request).
        signin.set_claims(self.connections.clone());
        let (m2, cat) = (mcp.clone(), self.catalog.clone());
        signin.set_lists(Arc::new(move || m2.claude_list()), Arc::new(move || cat.kept().map(|v| (*v).clone()).unwrap_or_default()));
        let accounts = ckanban_core::claude_accounts::pool().cloned();
        if let Some(p) = &accounts {
            let emit = emit.clone();
            p.on_change(move || emit(json!({ "type": "claude-accounts.updated" })));
        }
        let claude = outside::claude_signin::ClaudeSignIn::new(outside::claude_signin::Options::new(), self.root.clone(), emit.clone(), accounts);
        // Whether Claude is signed in, for the AI list, the hand-off, the gallery and huddles.
        let login = Arc::new(outside::claude_signin::CanRun(claude.clone()));
        self.catalog.set_claude_login(login.clone());
        self.chats.set_claude_login(login);
        let cloudflare = self.cloudflare_setup();
        let o = Arc::new(Outside { mcp: mcp.clone(), signin, phone: phone.clone(), agents, bugs, claude: claude.clone(), cloudflare });
        if self.outside.set(o).is_ok() {
            // Boards' own online tools move into the connection list once (before the first MCP list).
            let (root, n) = (self.root.clone(), notify_moved);
            let m3 = mcp.clone();
            tokio::spawn(async move {
                match tokio::task::spawn_blocking(move || outside::signin::moving::move_board_tools(&root, &n)).await {
                    Ok(Ok(0)) => {}
                    Ok(Ok(k)) => {
                        eprintln!("ckanban-rs: moved {k} board tools into Connections");
                        m3.refresh();
                    }
                    Ok(Err(e)) => eprintln!("ckanban-rs: couldn't move board tools into Connections: {e}"),
                    Err(e) => eprintln!("ckanban-rs: couldn't move board tools into Connections: {e}"),
                }
            });
            mcp.start();
            phone.watch();
            self.watch_claude_signin(claude);
            self.move_to_teammates();
            // The helper offers a check-in only when some MCP server works (`checkinOffer`).
            self.mirror_mcp(mcp);
        }
    }

    /// Only explicit rollback needs the old probe-driven setup.
    fn move_to_teammates(&self) {
        use ckanban_board::team::moving;
        if !self.legacy_setup {
            return;
        }
        let (team, runs, index, catalog) = (self.team.clone(), self.runs.clone(), self.core.index.clone(), self.catalog.clone());
        tokio::spawn(async move {
            // Whether Claude is signed in is asked at start too; a check that takes longer counts as signed in, as it
            // does everywhere.
            for _ in 0..60 {
                if catalog.claude_login().is_none_or(|l| l.signed_in().is_some()) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            let moved = tokio::task::spawn_blocking(move || {
                index.wait_loaded(Duration::from_secs(600));
                if index.still_loading() {
                    return Err("the tickets aren't read yet".to_string());
                }
                let ready = runs.ai_states().into_iter().filter(|s| s.ready).map(|s| s.id).collect();
                // One look over each board's tickets in memory, once in the life of a data folder.
                let tickets = |slug: &str| {
                    let list = runs.tickets.list(slug);
                    list.tickets.iter().filter_map(|t| ckanban_board::provider::conversation_provider(&t.json).or_else(|| t.s("provider"))).map(str::to_string).collect()
                };
                moving::move_boards(&team, &moving::InUse { ready, tickets: &tickets }, &mut |_| true)
            })
            .await;
            match moved {
                Ok(Ok(m)) if m.added.is_empty() && m.twins == 0 => {}
                Ok(Ok(m)) => eprintln!("ckanban-rs: every AI in use has its own teammate now ({} added, {} twins are ordinary teammates)", m.added.len(), m.twins),
                Ok(Err(e)) => eprintln!("ckanban-rs: the teammates weren't set up, tried again at the next start: {e}"),
                Err(e) => eprintln!("ckanban-rs: the teammates weren't set up, tried again at the next start: {e}"),
            }
        });
    }

    /// Phone access through Cloudflare's setup, with the daemon's gate port (set before this) and the connector, which
    /// starts here and follows `cloudflare.json` every 5 s like the gate port.
    fn cloudflare_setup(self: &Arc<Self>) -> Arc<crate::outside::cloudflare::setup::CfSetup> {
        use crate::outside::cloudflare::{api, connector, setup};
        let log: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(|line: &str| eprintln!("ckanban-rs: {line}"));
        let gate = self.cf_gate.get().cloned();
        // The connector runs only while the gate port really listens (another program may hold the port).
        let g0 = gate.clone();
        let gate_check: connector::GateCheck = Arc::new(move || match &g0 {
            Some(g) => g.listening(),
            None => Err("The board's web address port isn't set up in this daemon".into()),
        });
        let conn = connector::Connector::new(&self.root, self.cf.clone(), gate_check, log.clone());
        conn.start(std::time::Duration::from_secs(5));
        let gate_port = gate.as_ref().map(|g| g.port()).unwrap_or(0);
        let (g1, g2, c2) = (gate.clone(), gate, conn.clone());
        let daemon = setup::Daemon {
            connector: conn,
            gate_running: Arc::new(move || g1.as_ref().is_some_and(|g| g.running())),
            on_change: Arc::new(move || {
                if let Some(g) = &g2 {
                    let _ = g.sync();
                }
                c2.sync();
            }),
        };
        let setup = setup::CfSetup::new(self.root.clone(), gate_port, self.cf.clone(), api::real_connect(), connector::real_install(), Some(daemon), log);
        let agents = self.remote_agents.clone();
        setup.set_agents(Arc::new(move || agents.any_active()));
        // The `/mcp` rule for agents follows the agents now: made when one is active and it is missing, removed when
        // none is (a board whose last start made it with no agent yet).
        tokio::spawn(setup.clone().keep_mcp_bypass());
        setup
    }

    /// Claude's sign-in: its status check on a timer, a check soon after a run shows a sign-in error (one event at a
    /// time, never a walk over tickets), and its two notifications sent like the helper's own messages.
    fn watch_claude_signin(&self, claude: Arc<crate::outside::claude_signin::ClaudeSignIn>) {
        use ckanban_board::helper::{core::OutBody, messages::NewMessage};
        let core = self.helper.core.clone();
        claude.set_tell(Arc::new(move |title: String, body: String| {
            let core = core.clone();
            tokio::spawn(async move {
                let url = format!("{}/", core.board.base_url().trim_end_matches('/'));
                let text = format!("{title}. {body}");
                let m = NewMessage::new("direct", title.clone(), text.clone());
                let out = OutBody::new("direct", &title, &body, &text, Some(url)).with("tag", "claude-signin");
                core.send(m, out, None).await;
            });
        }));
        let (team, catalog) = (self.team.clone(), self.catalog.clone());
        claude.set_needed(Arc::new(move || {
            if ckanban_board::provider::in_use::removed(ckanban_board::provider::CLAUDE) {
                return Some(false);
            }
            let list = catalog.kept();
            // Asked only when there is something to tell.
            crate::outside::claude_signin::needed(list.as_ref().map(|l| l.as_slice()), || team.claude_in_use())
        }));
        claude.start();
        let mut rx = self.core.bus.subscribe();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(e) => claude.on_event(&e.ty, &e.body),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return,
                }
            }
        });
    }

    /// What the watchdog did while the board was down (`ckanban watchdog`/`fix`, cli/watchdog.rs): its queued notices
    /// sent as one helper message, a moment after start, then deleted. A small file
    /// (at most 20 notices).
    pub fn send_watchdog_notices(&self) {
        use ckanban_board::helper::{core::OutBody, messages::NewMessage};
        let (core, root) = (self.helper.core.clone(), self.root.clone());
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
            let r = root.clone();
            let notices = tokio::task::spawn_blocking(move || crate::cli::watchdog::read_notices(&r)).await.unwrap_or_default();
            let Some((title, body)) = crate::cli::watchdog::notice_message(&notices) else { return };
            let text = format!("{title}. {body}");
            let url = format!("{}/", core.board.base_url().trim_end_matches('/'));
            let m = NewMessage::new("direct", title.clone(), text.clone());
            let out = OutBody::new("direct", &title, &body, &text, Some(url)).with("tag", "watchdog");
            core.send(m, out, None).await;
            let _ = tokio::task::spawn_blocking(move || crate::cli::watchdog::clear_notices(&root)).await;
        });
    }

    /// Tells the helper whether any MCP server is connected, at start and when that changes.
    fn mirror_mcp(&self, mcp: Arc<crate::outside::mcp::Mcp>) {
        let mut rx = self.core.bus.subscribe();
        let helper = self.helper.clone();
        tokio::spawn(async move {
            loop {
                let now = mcp.any_connected();
                if let Some(n) = helper.notify.get() {
                    n.channels.connected.store(now, std::sync::atomic::Ordering::Relaxed);
                }
                loop {
                    match rx.recv().await {
                        Ok(e) if e.ty == "mcp.updated" => break,
                        Ok(_) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                        Err(_) => return,
                    }
                }
            }
        });
    }

    /// The outside services' routes (P2, `crate::outside`): after the request gate and the JSON-only rule, as Bun's `api()` runs them before its routes. Err gives the request back.
    #[allow(clippy::result_large_err)]
    async fn answer_outside(&self, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<Response<Body>, Request<Incoming>> {
        use crate::outside::{Answer, Call, routes};
        let Some(outside) = self.outside.get() else { return Err(req) };
        if wants_upgrade(req.headers()) {
            return Err(req);
        }
        let Some(parts) = req.uri().path().strip_prefix("/api/").and_then(api_parts) else { return Err(req) };
        let method = req.method().as_str().to_string();
        if !routes::claims(&method, &parts, outside.agents.is_some()) {
            return Err(req);
        }
        let (head, body) = req.into_parts();
        let h = &head.headers;
        let bytes = if head.method != Method::GET && head.method != Method::HEAD {
            match Limited::new(body, MAX_BODY).collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => return Ok(self.error(StatusCode::PAYLOAD_TOO_LARGE, "request body too large")),
                Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "bad request")),
            }
        } else {
            Bytes::new()
        };
        let ctype = request::header_text(h, CONTENT_TYPE.as_str());
        if request::needs_json(&method) && !request::json_type(ctype.as_deref()) {
            return Ok(self.error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content-type must be application/json"));
        }
        // `userOnly`: the phone that passed its gate and came through Tailscale from another device; on this Mac, the
        // user's own browser. Asked only where a route may need it (the check runs lsof or netstat).
        let is_user = if matches!(routes::user_gate(&method, &parts), Some((_, true))) || routes::tools_read(&method, &parts) {
            crate::guard::user_reads(via, h, peer.port(), self.remote_port).await
        } else if routes::may_ask_user(&method, &parts) || routes::user_gate(&method, &parts).is_some() {
            crate::guard::user_on(via, h, peer.port(), self.remote_port).await
        } else {
            false
        };
        let user = move |what: &str| -> Result<(), Answer> { if is_user { Ok(()) } else { Err(Answer::error(403, crate::guard::refusal(what))) } };
        let query = head.uri.query().unwrap_or("").to_string();
        let call = Call {
            method: &method,
            parts: &parts,
            query: &query,
            body: &bytes,
            local: via == Listener::Local,
            from_run: request::header_text(h, RUN_HEADER).is_some_and(|v| !v.is_empty()),
            user: &user,
        };
        Ok(match outside.answer(&call).await {
            Some(Answer::Json(status, v)) => self.json_at(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &v),
            Some(Answer::Html(status, page)) => {
                let mut r = Response::new(Full::new(Bytes::from(page)).map_err(|never| match never {}).boxed());
                *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
                r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
                r.headers_mut().insert(hyper::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                r
            }
            Some(Answer::Empty(status)) => {
                let mut r = Response::new(Full::new(Bytes::new()).map_err(|never| match never {}).boxed());
                *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::NO_CONTENT);
                r
            }
            None => self.error(StatusCode::NOT_FOUND, "not found"),
        })
    }

    /// Phone access saw a visit (`noteVisit`): Bun keeps the time for `GET /api/remote`; requests it answers note
    /// it themselves.
    fn note_visit(&self) {
        if let Some(o) = self.outside.get() {
            o.phone.note_visit(iso(now_ms()));
        }
    }

    /// An own route after the gate: the JSON-only rule first, as Bun's `api()` does.
    async fn own(self: &Arc<Self>, own: Own, req: Request<Body>, via: Listener, peer_port: u16) -> Response<Body> {
        let live = proven_of(&req);
        let (parts, body) = req.into_parts();
        let h = &parts.headers;
        let ctype = request::header_text(h, CONTENT_TYPE.as_str());
        if request::needs_json(parts.method.as_str()) && !request::json_type(ctype.as_deref()) {
            return self.error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content-type must be application/json");
        }
        let query = parts.uri.query();
        match own {
            Own::Events => events::stream(&self.core.bus, self.hooks.clone(), events::PING_EVERY),
            Own::Health => self.json_at(StatusCode::OK, &system::health().await),
            Own::Version => {
                let mut v = self.updates.status().await;
                v["install"] = self.installer.state();
                v["justUpdated"] = self.installer.just_updated();
                // Which computer the board runs on: the page says "Mac" or "computer".
                v["host"] = json!(if cfg!(target_os = "macos") { "mac" } else { "linux" });
                self.json_at(StatusCode::OK, &v)
            }
            Own::CronPreview => {
                let expr = query_value(query, "expr");
                let v = tokio::task::spawn_blocking(move || cron::preview(expr.as_deref())).await.unwrap_or(Value::Null);
                self.json_at(StatusCode::OK, &v)
            }
            Own::ClaudeProjects => {
                let root = self.root.clone();
                let v = tokio::task::spawn_blocking(move || system::claude_projects(&root)).await.unwrap_or(Value::Array(vec![]));
                self.json_at(StatusCode::OK, &v)
            }
            Own::ClaudeDefaults => {
                let (versions, root, slug) = (self.versions.clone(), self.root.clone(), query_value(query, "profile"));
                let read = move || {
                    let board = slug.and_then(|s| ckanban_core::DataDir::new(root).profile(&s));
                    let folder = board.as_ref().and_then(|p| p.record.0.get("path")).and_then(Value::as_str).map(PathBuf::from);
                    system::claude_defaults(&versions, folder.as_deref())
                };
                let v = tokio::task::spawn_blocking(read).await.unwrap_or(Value::Null);
                self.json_at(StatusCode::OK, &v)
            }
            Own::Providers | Own::ProvidersRefresh => {
                let plan = self.plan_kept.get().cloned();
                let usage = |id: &str| if id == ckanban_board::provider::CLAUDE { plan.as_ref().map(|f| f()).unwrap_or(Value::Null) } else { Value::Null };
                // Check again (Settings) or `?usage=1` (the usage popover, Settings opened): Gemini's and Grok's meters
                // poll only while someone wants them.
                if matches!(own, Own::ProvidersRefresh) || query_value(query, "usage").as_deref() == Some("1") {
                    self.catalog.want_usage();
                }
                if matches!(own, Own::ProvidersRefresh)
                    && let Some(o) = self.outside.get()
                {
                    o.claude.check_now().await;
                }
                // New versions and Claude's model list too, before the probe that uses the list.
                if matches!(own, Own::ProvidersRefresh) {
                    self.ai_tools.check().await;
                }
                let v = if matches!(own, Own::ProvidersRefresh) { self.catalog.refresh(usage).await } else { self.catalog.list(usage).await };
                self.json_at(StatusCode::OK, &v)
            }
            Own::FloatingAis => {
                let put = parts.method == Method::PUT;
                // The user's own page, or a run or chat that proved it works now.
                if live.is_none() && (request::has(h, RUN_HEADER) || request::has(h, HUDDLE_HEADER) || h.contains_key(write_routes::AGENT_HEADER)) {
                    return self.error(StatusCode::FORBIDDEN, &guard::refusal("The floating AIs"));
                }
                if put && live.is_none() && !self.is_owner(h, via, peer_port).await {
                    return self.error(StatusCode::FORBIDDEN, &guard::refusal("Changing the floating AIs"));
                }
                // The board whose teammates are asked for (none: the AIs alone).
                let faces = crate::floating_ais::of_board(&self.catalog, &self.team, query_value(query, "profile")).await;
                let root = self.root.clone();
                let v = if put {
                    let b = match read_body(body).await {
                        Ok(bytes) => match std::str::from_utf8(&bytes).ok().and_then(ckanban_board::runs::js::parse) {
                            Some(v) => v,
                            None => return self.error(StatusCode::BAD_REQUEST, "invalid JSON body"),
                        },
                        Err(e) => return self.error(StatusCode::PAYLOAD_TOO_LARGE, &e),
                    };
                    let saved = tokio::task::spawn_blocking(move || {
                        let r = ckanban_core::floating_ais::put(&root, &b, &faces.here, |choice| faces.choice(choice));
                        r.map(|c| faces.answer(c))
                    });
                    match saved.await {
                        Ok(Ok(v)) => v,
                        Ok(Err((status, why))) => return self.error(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST), &why),
                        Err(_) => return self.error(StatusCode::INTERNAL_SERVER_ERROR, "save failed"),
                    }
                } else {
                    let kept = tokio::task::spawn_blocking(move || ckanban_core::floating_ais::Choice::load(&root).map(|c| faces.answer(c)));
                    match kept.await {
                        Ok(Ok(v)) => v,
                        _ => return self.error(StatusCode::INTERNAL_SERVER_ERROR, "Could not read floating-ais.json"),
                    }
                };
                if put {
                    // Every open page (other browsers, the phone) follows the change. It asks for its own board's list:
                    // each board has its own teammates.
                    self.core.bus.emit_json(json!({ "type": "floating-ais.updated" }));
                    self.log_ai(live.as_ref(), Some("Changed the floating AIs".into())).await;
                }
                self.json_at(StatusCode::OK, &v)
            }
            Own::PickFolder => self.json_at(StatusCode::OK, &system::pick_folder().await),
            Own::Awake => self.json_at(StatusCode::OK, &json!({ "held": self.awake.held() })),
            Own::Disk => {
                let d = self.disk.clone();
                let v = tokio::task::spawn_blocking(move || d.status()).await.unwrap_or(Value::Null);
                self.json_at(StatusCode::OK, &v)
            }
            Own::FreeUp if parts.method == Method::GET => self.json_at(StatusCode::OK, &self.landing.free_up_status()),
            Own::FreeUp => {
                let started = self.landing.start_free_up();
                let mut st = self.landing.free_up_status();
                st["alreadyRunning"] = json!(!started);
                self.json_at(if started { StatusCode::ACCEPTED } else { StatusCode::OK }, &st)
            }
            Own::Restart if parts.method == Method::GET => self.json_at(StatusCode::OK, &self.runs.restart_state()),
            Own::Restart => {
                let (running, pending) = self.restart_when_quiet();
                self.log_ai(live.as_ref(), Some("Asked for a restart of the board once nothing runs".into())).await;
                self.json_at(StatusCode::OK, &json!({ "running": running, "alreadyPending": pending }))
            }
            Own::RestartNow => {
                if live.is_none() && !self.is_owner(h, via, peer_port).await {
                    return self.error(StatusCode::FORBIDDEN, &guard::refusal("Restart now"));
                }
                let again = read_body(body).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).is_some_and(|b| b["again"] == true);
                // A run or chat that comes back from its own restart may ask for it again without meaning to.
                if let Some(l) = live.clone().filter(|_| !again) {
                    let root = self.root.clone();
                    let said = tokio::task::spawn_blocking(move || restart_asked::recent(&root, &l)).await.ok().flatten();
                    if let Some(why) = said {
                        return self.error(StatusCode::CONFLICT, &why);
                    }
                }
                // Read before the restart takes them away.
                let (runs, root, asker) = (self.runs.clone(), self.root.clone(), live.clone());
                let cut_off = tokio::task::spawn_blocking(move || {
                    let cut = runs.active_list();
                    if let Some(l) = &asker {
                        restart_asked::record(&root, l, &cut);
                    }
                    cut
                })
                .await
                .unwrap_or_default();
                self.log_ai(live.as_ref(), Some(format!("Restarted the board at once, which cut off {} pieces of work", cut_off.len()))).await;
                let running = self.restart_now();
                self.json_at(StatusCode::OK, &json!({ "running": running, "cutOff": cut_off }))
            }
            Own::Update => {
                if live.is_none() && !self.is_owner(h, via, peer_port).await {
                    return self.error(StatusCode::FORBIDDEN, &guard::refusal("Update now"));
                }
                self.log_ai(live.as_ref(), Some("Started the update of ckanban".into())).await;
                let me = self.clone();
                match self.installer.start(Arc::new(move || {
                    me.restart_when_quiet();
                })) {
                    Ok((mut st, started)) => {
                        st["alreadyRunning"] = json!(!started);
                        self.json_at(if started { StatusCode::ACCEPTED } else { StatusCode::OK }, &st)
                    }
                    Err(e) => self.error(StatusCode::CONFLICT, &e),
                }
            }
            Own::AiTools => self.json_at(StatusCode::OK, &self.ai_tools.json()),
            Own::AiToolUpdate(_) | Own::AiToolOpen(_) if live.is_none() && !self.is_owner(h, via, peer_port).await => {
                self.error(StatusCode::FORBIDDEN, &guard::refusal("Updating an AI"))
            }
            Own::AiToolUpdate(id) => match self.ai_tools.update(&id) {
                Ok((tools, started)) => self.json_at(if started { StatusCode::ACCEPTED } else { StatusCode::OK }, &tools),
                Err((status, why)) => self.error(StatusCode::from_u16(status).unwrap_or(StatusCode::CONFLICT), &why),
            },
            Own::AiToolOpen(id) => match self.ai_tools.open_app(&id).await {
                Ok(v) => self.json_at(StatusCode::OK, &v),
                Err((status, why)) => self.error(StatusCode::from_u16(status).unwrap_or(StatusCode::CONFLICT), &why),
            },
            Own::Profile => {
                let host = request::header_text(h, "host");
                let port = if via.is_phone() { 0 } else { self.remote_port };
                if via.is_phone() || !request::profile_allowed(request::has(h, RUN_HEADER), host.as_deref(), port) {
                    return self.error(StatusCode::FORBIDDEN, "profiles are taken from this Mac only");
                }
                match system::profile(query_value(query, "seconds").as_deref(), &self.root).await {
                    Ok(v) => self.json_at(StatusCode::OK, &v),
                    Err(e) => self.error(StatusCode::INTERNAL_SERVER_ERROR, &e),
                }
            }
        }
    }

    /// Plan %: the background job that keeps the plan's window history and the cards' numbers (`extras/plan.rs`),
    /// asking for plan usage through the same cache as the header (`native`).
    pub fn start_plan(&self, native: Arc<crate::routes::Native>) {
        let kept = native.clone();
        let _ = self.plan_kept.set(Arc::new(move || kept.plan_cached()));
        self.extras.start_plan(Arc::new(move |ask| {
            let n = native.clone();
            Box::pin(async move { if ask { n.plan_usage().await } else { n.plan_cached() } })
        }));
    }

    /// The pass store for key cards; `notify` tells the UI of a change to the passes file.
    pub fn connect_passes(&self, notify: passes::Notify) {
        let passes = Arc::new(passes::Passes::new(self.root.clone(), notify));
        self.writes.set_colleague_keys(passes.clone());
        let _ = self.passes.set(passes);
    }

    /// Of these names, those the board has a key for. None: its list can't be read. Blocking.
    pub fn taken_keys(&self, slug: &str, names: &[String]) -> Option<Vec<String>> {
        self.passes.get()?.taken_names(slug, names.iter().map(String::as_str))
    }

    /// Before the process ends: every run is stopped without an outcome (chat replies cut off are marked) so the next
    /// start resumes them; waits at most 6 s (Bun's `board.shutdown()`).
    pub async fn shutdown(&self) {
        // Huddle helpers mid-turn are marked for recover() too (Bun's `huddles.shutdown()`), at the same time.
        self.huddles.shutting_down.store(true, std::sync::atomic::Ordering::Relaxed);
        tokio::join!(self.runs.shutdown(), self.agents.shutdown());
    }

    /// Board mode ended with `code`: stop the core; a clean stop (0) is not counted as a crash.
    pub fn stop(&self, code: u8) {
        self.core.stop();
        mode::record_stop(&self.root, code == 0);
    }
}

/// Paths the board's read routes may answer (`ckanban_board::index::routes`); the rest of `/api/profiles/...` goes
/// on to Bun without a trip to the blocking pool.
fn is_read_route(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        ["api", "inbox", ..] | ["api", "activity"] | ["api", "activity", "history"] | ["api", "tickets"] | ["api", "profiles"] | ["api", "profiles", _] => true,
        ["api", "profiles", _, "tickets"] | ["api", "profiles", _, "tickets", _] => true,
        _ => false,
    }
}

/// Whether JS `decodeURIComponent` takes this path part: every `%` starts two hex digits and the bytes are UTF-8.
fn js_decodable(seg: &str) -> bool {
    let b = seg.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return false;
            }
            if !(b[i + 1].is_ascii_hexdigit() && b[i + 2].is_ascii_hexdigit()) {
                return false;
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    percent_encoding::percent_decode_str(seg).decode_utf8().is_ok()
}

fn json_text(status: u16, text: String) -> Response<Body> {
    use http_body_util::{BodyExt, Full};
    let mut r = Response::new(Full::new(bytes::Bytes::from(text)).map_err(|never| match never {}).boxed());
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r.headers_mut().insert(hyper::header::CONTENT_TYPE, hyper::header::HeaderValue::from_static("application/json"));
    r
}

/// The boards (folders under `profiles/`): a few names, read once at start.
fn boards(root: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(root.join("profiles"))
        .map(|d| d.flatten().filter(|e| e.path().is_dir()).filter_map(|e| e.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    out.sort();
    out
}

/// A header as Bun's `headers.get` gives it: every value joined with ", "; None when it isn't sent.
fn joined(h: &HeaderMap, name: &str) -> Option<String> {
    let vals: Vec<String> = h.get_all(name).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
    (!vals.is_empty()).then(|| vals.join(", "))
}

/// The ticket routes only the user changes whose caller is checked (`BoardMode::from_user`): the desk, its limit wait, the
/// hand-off and a waiting message.
/// What an AI's change of the team routes did, for its ticket's history.
fn team_words(method: &str, parts: &[String], body: &[u8], answer: &Value) -> String {
    let b: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let p = |i: usize| parts.get(i).map(String::as_str).unwrap_or("");
    let text = |k: &str| b.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let named = |i: usize| if p(i).is_empty() { text("name") } else { p(i).to_string() };
    let what = match (p(2), method, p(3), p(4)) {
        ("ais", "GET", ..) => String::new(),
        ("ais", _, "undo-remove", _) => format!("Put {} back among the AIs", answer["restored"]["name"].as_str().unwrap_or("an AI")),
        ("ais", ..) => format!("Removed {} from the AIs of all boards", answer["removed"]["name"].as_str().unwrap_or("an AI")),
        ("memory", "DELETE", ..) => format!("Took {} out of the memory", p(3)),
        ("memory", "PUT", ..) => format!("Changed {} in the memory: {}", p(3), text("text")),
        ("memory", ..) => format!("Saved to the memory: {}", text("text")),
        ("teammates", _, "create", _) => format!("Created the teammate @{}{}", text("name"), if text("instructions").is_empty() { "" } else { " with instructions" }),
        // Only a look: nothing changed.
        ("teammates", _, "manage", _) if matches!(text("action").as_str(), "list" | "settings" | "gallery" | "now" | "instructions") => String::new(),
        ("teammates", _, "manage", _) if matches!(text("action").as_str(), "write_instructions" | "undo_instructions") => {
            let verb = if text("action") == "undo_instructions" { "Took back a change of" } else { "Changed" };
            format!("{verb} the instructions of the teammate {} ({})", text("name"), text("place"))
        }
        ("teammates", _, "manage", _) if matches!(text("action").as_str(), "handover") => String::new(),
        _ if answer["deleted"]["handle"].is_string() => format!("Deleted the teammate @{}", answer["deleted"]["handle"].as_str().unwrap_or("")),
        _ if answer["restored"]["handle"].is_string() => format!("Took the deletion of the teammate @{} back", answer["restored"]["handle"].as_str().unwrap_or("")),
        ("teammates", _, "manage", _) => format!("Changed a teammate ({} {})", text("action"), text("name")),
        ("teammates", _, "default", _) => format!("Made @{} the default teammate", text("name")),
        ("teammates", _, "first", _) => "Set up the first teammate".into(),
        ("teammates", _, "undo-delete", _) => "Took a teammate's deletion back".into(),
        ("teammates", _, _, "delete") | ("huddle-presets", "DELETE", ..) => format!("Deleted the teammate @{}", p(3)),
        ("huddle-presets", _, _, "rename") => format!("Renamed the teammate @{} to @{}", p(3), text("name")),
        ("huddle-presets", ..) => format!("Saved the teammate @{}", named(3)),
        ("huddle-templates", "DELETE", ..) => format!("Deleted the squad {}", p(3)),
        ("huddle-templates", ..) => format!("Saved the squad {}", named(3)),
        ("squads", ..) => format!("Saved the squad {}", b["squad"]["name"].as_str().unwrap_or("")),
        ("teammate-gallery", ..) => format!("Added the teammate @{} from the gallery", p(3)),
        ("jobs", ..) => "Changed which teammate does which job".into(),
        _ => format!("Changed the team ({method} /{})", parts[2..].join("/")),
    };
    if what.is_empty() {
        return what;
    }
    let what: String = what.trim().chars().take(200).collect();
    format!("{what} (board {})", p(1))
}

fn users_desk(path: &str) -> bool {
    // Read the way the write routes read it, so no spelling of the path gets past.
    let parts = ckanban_board::index::routes::path_parts(path).unwrap_or_default();
    let p: Vec<&str> = parts.iter().map(String::as_str).collect();
    matches!(p.as_slice(), ["profiles", _, "tickets", _, "desk", _] | ["profiles", _, "tickets", _, "limit" | "handoff"] | ["profiles", _, "tickets", _, "queued", _])
}

/// The path parts after `/api/` as Bun splits them (`split("/").filter(Boolean)`, then `decodeURIComponent`); None
/// when one can't be decoded (Bun answers "malformed URL").
fn api_parts(rest: &str) -> Option<Vec<String>> {
    rest.split('/').filter(|p| !p.is_empty()).map(decode_component).collect()
}

/// `decodeURIComponent`: `%XX` bytes must make UTF-8, and a `%` must start one.
fn decode_component(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = |c: u8| (c as char).to_digit(16);
            let (h, l) = (hex(*b.get(i + 1)?)?, hex(*b.get(i + 2)?)?);
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_text_keeps_no_saved_value() {
        let secrets = vec!["zzboard-key-1234zz".to_string(), "board-key-1234".to_string(), "other-secret-99".to_string()];
        let own = vec![("board-key-1234".to_string(), "SENTRY_AUTH_TOKEN".to_string())];
        assert_eq!(mask_ticket_text(&secrets, &own, "a board-key-1234x b other-secret-99"), "a ${SENTRY_AUTH_TOKEN}x b ***");
        // Another value that holds the board's key is replaced whole.
        assert_eq!(mask_ticket_text(&secrets, &own, "w zzboard-key-1234zz"), "w ***");
        assert_eq!(mask_ticket_text(&secrets, &own, "plain"), "plain");
    }

    #[test]
    fn path_parts_decode_like_bun() {
        assert_eq!(api_parts("profiles/my%20board//huddle-notes/_all/general"), Some(vec!["profiles".into(), "my board".into(), "huddle-notes".into(), "_all".into(), "general".into()]));
        assert_eq!(api_parts("profiles/a%2Fb/x"), Some(vec!["profiles".into(), "a/b".into(), "x".into()]));
        assert_eq!(api_parts("profiles/%zz"), None);
        assert_eq!(api_parts("profiles/%E2%82"), None);
        assert_eq!(api_parts("profiles/a+b"), Some(vec!["profiles".into(), "a+b".into()]));
    }

    #[test]
    fn bad_escapes_are_malformed() {
        assert!(js_decodable("a%20b"));
        assert!(js_decodable("plain"));
        assert!(!js_decodable("%zz"));
        assert!(!js_decodable("x%2"));
        assert!(!js_decodable("%"));
        assert!(!js_decodable("%ff"));
        assert!(js_decodable("%C3%A9"));
    }

    #[test]
    fn repeated_headers_are_joined() {
        let mut h = HeaderMap::new();
        h.append(HOST, "localhost:1".parse().unwrap());
        h.append(HOST, "localhost:1".parse().unwrap());
        assert_eq!(joined(&h, "host").as_deref(), Some("localhost:1, localhost:1"));
        assert_eq!(joined(&h, "origin"), None);
    }
}

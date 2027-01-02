//! `ckanban-rs`: the ckanban server and CLI. `ckanban-rs dev` (and `start`) is the board's daemon: it listens on the
//! board's port (and the phone access port), runs the board (board_mode.rs, the `ckanban-board` crate), answers usage,
//! spend, passes and agents (routes.rs) and serves the built web page (web.rs). `ckanban-rs mcp` is the stdio MCP
//! server (mcp/); every other command is in cli/. Bun's server was removed in P4: Bun only builds the web page.

mod agents;
mod arrivals;
mod artifact;
mod board_mode;
mod chat_restart;
mod cf_gate;
mod cli;
mod disk_access;
mod floating_ais;
mod guard;
mod guarded;
mod identify;
mod js;
#[cfg(target_os = "macos")]
mod mac_procs;
mod mac_files;
mod mask;
mod mcp;
mod outside;
mod parent_watch;
mod passes;
mod phone;
mod ranges;
mod remote_agents;
mod routes;
mod screenshot;
mod self_update;
mod speech;
mod settings;
mod share;
mod web;

use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};

fn main() -> ExitCode {
    // Codex, Gemini and Grok for the board's provider layer (its AI table): before any command, the MCP server or the
    // board, so every one of them knows all the AIs.
    ckanban_board::provider::install_ais();
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Internal Claude PreToolUse hook. Never print the tool input or start the daemon.
    if args.first().is_some_and(|arg| arg == "--check-connector") {
        let names = args.get(1).and_then(|s| serde_json::from_str::<Vec<String>>(s).ok());
        let event = serde_json::from_reader(std::io::stdin().lock()).ok();
        if let (Some(names), Some(event)) = (names, event) {
            if ckanban_board::runs::connectors::permits_call(&names, &event) {
                return ExitCode::SUCCESS;
            }
        }
        eprintln!("This connector is unavailable on this board.");
        return ExitCode::from(2);
    }
    // Internal Claude PreToolUse hook on Slack's send: only a text the user didn't approve, in a place where they
    // approved another one, is stopped (`mcp::send_cards::check`).
    if args.first().is_some_and(|arg| arg == "--check-send") {
        return mcp::send_cards::check_main();
    }
    // `ckanban-rs mcp`: the board's stdio MCP server (src/mcp/, the port of `ckanban mcp`).
    if args.len() == 1 && args[0] == "mcp" {
        return mcp::main();
    }
    // Every other `ckanban` command but `dev`/`start` (the front server below) lives in cli/.
    if let Some(code) = cli::run(&args) {
        return ExitCode::from(code);
    }
    // Test copies only (CKANBAN_PARENT_PID, parent_watch.rs): read before any thread starts.
    let parent = parent_watch::take_parent_pid();
    // macOS, run by launchd: a helper that starts the board again when this process is gone. Before any other thread too.
    let helper = cli::start_again::Helper::start();
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("ckanban-rs: {e}");
            return ExitCode::from(1);
        }
    };
    // Linux, a board started by hand: its own program now, to start again after a restart (an update may swap the file).
    let again = start_again_program();
    let code = rt.block_on(dev(parent, helper.as_ref()));
    // Open tunnels and in-flight requests end with the process.
    rt.shutdown_timeout(Duration::from_millis(200));
    if code == 0 && RESTARTING.load(std::sync::atomic::Ordering::SeqCst) {
        if let Some(exe) = again {
            start_again(&exe);
        }
    }
    if let Some(h) = helper {
        h.finish();
    }
    ExitCode::from(code)
}

/// A restart the board asked for (`POST /api/restart`) ended `dev`.
static RESTARTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// On Linux when nothing starts the board again after it exits (no systemd service, see cli/systemd.rs): this
/// program's path, so a restart can start it again in the same terminal. None on a Mac (launchd, or `ckanban dev` by
/// hand, which the page tells to restart itself) and under the service.
fn start_again_program() -> Option<PathBuf> {
    if !cfg!(target_os = "linux") || cli::systemd::under_service() {
        return None;
    }
    ckanban_core::this_program().ok()
}

/// Replaces this process with a fresh start of `exe` with the same arguments; returns only when that fails.
fn start_again(exe: &std::path::Path) {
    use std::os::unix::process::CommandExt;
    eprintln!("ckanban-rs: starting again");
    let err = std::process::Command::new(exe).args(std::env::args_os().skip(1)).exec();
    eprintln!("ckanban-rs: couldn't start again ({err}); start it with: ckanban start");
}

fn fail(msg: impl std::fmt::Display) -> u8 {
    eprintln!("ckanban-rs: {msg}");
    1
}

/// The longest the shutdown may take before the process exits anyway (the runs' own limits add up to 16 s).
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(25);

/// `parent`: a test copy's watched process (parent_watch.rs); the board stops once it is gone. `helper`: told whether the
/// board stops for good or restarts.
async fn dev(parent: Option<i32>, helper: Option<&cli::start_again::Helper>) -> u8 {
    let root = settings::data_root();
    // Which AIs the user removed, before anything can start one.
    ckanban_board::provider::in_use::load(&root);
    let config = std::fs::read_to_string(root.join("config.json")).ok();
    let env_port = std::env::var("CKANBAN_PORT").ok();
    let public_port = settings::board_port(env_port.as_deref(), config.as_deref());
    let remote_port = settings::remote_port(public_port, std::env::var("CKANBAN_REMOTE_PORT").ok().as_deref(), config.as_deref());
    let cf_port = settings::cloudflare_port(public_port, std::env::var("CKANBAN_CF_PORT").ok().as_deref(), config.as_deref());

    let exe = ckanban_core::this_program().unwrap_or_default();
    let env_repo = std::env::var_os("CKANBAN_REPO").filter(|s| !s.is_empty()).map(PathBuf::from);
    // A release build carries the web page (web.rs); a build from source serves the source folder's `web/dist`, and
    // without one the board still runs (the page says how to build it).
    let web_dir = match settings::repo_root(env_repo.as_deref(), &exe) {
        _ if web::embedded() => PathBuf::new(),
        Ok(r) => settings::web_dir(&r),
        Err(e) => {
            eprintln!("ckanban-rs: {e}; the web page can't be served");
            PathBuf::from("/nonexistent/web/dist")
        }
    };
    let web = web::Web::new(web_dir);
    if !web.built() {
        eprintln!("web UI not built yet: run `bun run build:web` ({} is missing)", web.dir().join("index.html").display());
    }

    // The board's port first: if it is taken, fail before starting anything.
    let listener = match TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, public_port)).await {
        Ok(l) => l,
        Err(e) => return fail(format!("can't listen on 127.0.0.1:{public_port}: {e}")),
    };
    // Which git every git call runs (Apple's /usr/bin/git stub costs seconds per call on a busy Mac): found once here,
    // off the async threads, before the board's first git call.
    tokio::task::spawn_blocking(ckanban_board::git::cmd::git_bin);
    // The board (board_mode.rs): the data folder's lock, the core, runs, the helper, schedules.
    let board = match board_mode::prepare(&root, public_port, remote_port).await {
        Ok(b) => b,
        Err(e) => return fail(format!("the board can't start: {e}")),
    };
    // The phone access listener; a busy port only costs phone access.
    let phone = match TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, remote_port)).await {
        Ok(l) => Some(l),
        Err(e) => {
            eprintln!("ckanban-rs: phone access listener on 127.0.0.1:{remote_port} failed: {e}");
            None
        }
    };

    // The UI hears of a change to the passes file (Bun's `integration.updated`).
    let bus = board.core.bus.clone();
    let notify: passes::Notify = Arc::new(move |file: &str| {
        if file == "automation-passes.json" {
            bus.emit_json(serde_json::json!({ "type": "integration.updated" }));
        }
    });
    board.connect_passes(notify.clone());
    let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
    let mut sigint = signal(SignalKind::interrupt()).expect("SIGINT handler");
    eprintln!("ckanban-rs {} listening on http://localhost:{public_port}", cli::VERSION);

    // The Cloudflare gate port: listens only while `cloudflare.json` is ready (cf_gate.rs); its setup (connect_outside)
    // needs it, it starts serving below.
    let cf = cf_gate::CfGate::new(cf_port, board.cf.clone());
    let _ = board.cf_gate.set(cf.clone());
    // P2: the outside services (MCP servers, passes and sign-ins, phone access, agents, bug reports).
    board.connect_outside(notify.clone());
    let native = routes::Native::new(root.clone(), public_port, notify);
    board.start_plan(native.clone());
    // Up again: a restart is over (the watchdog's marker), and what the watchdog did while the board was down is told.
    cli::watchdog::clear_restart_mark(&root);
    board.send_watchdog_notices();
    // Installs from before the watchdog get it now, without `install` rewriting the daemon's plist (launchd.rs).
    // Only when launchd runs this process; launchctl and plutil calls, so off the async threads.
    if !cli::LINUX {
        tokio::task::spawn_blocking(cli::launchd::ensure_watchdog_at_start);
    }
    let phone_accept = phone.map(|l| tokio::spawn(phone::serve(l, web.clone(), native.clone(), board.clone())));
    cf.start(web.clone(), native.clone(), board.clone());
    // Colleagues on a shared ticket: its port listens only while something is shared (share/gate.rs).
    share::start(&board.shares, &board, settings::share_port_of(&root), web.clone(), native.clone());
    let accept = tokio::spawn(serve(listener, web, native, board.clone()));
    // A restart the board asked for (`POST /api/restart`, once its work is done) ends this process like a SIGTERM;
    // launchd starts it again.
    let exit = board.exit.clone();
    // Test copies only (CKANBAN_PARENT_PID, parent_watch.rs): the test run that started this copy is gone.
    tokio::select! {
        _ = sigterm.recv() => {}
        _ = sigint.recv() => {}
        _ = parent_watch::gone(parent, parent_watch::EVERY) => {
            eprintln!("ckanban-rs: process {} that started this copy is gone ({}); stopping", parent.unwrap_or(0), parent_watch::ENV);
        }
        _ = exit.notified() => {
            eprintln!("ckanban-rs: restarting");
            RESTARTING.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    if let Some(h) = helper {
        if RESTARTING.load(std::sync::atomic::Ordering::SeqCst) { h.restart() } else { h.stop() }
    }
    // The watchdog leaves a board that is stopping alone for a moment (launchd starts it again).
    cli::watchdog::mark_restart(&root);
    // Runs stop first (marked so the next start resumes them). Never waits forever: past the limit the process ends
    // anyway (the runtime is dropped with a short timeout), and launchd starts a fresh one.
    // A last guard for whatever comes after (a stop step stuck on a lock): the process ends regardless.
    std::thread::spawn(|| {
        std::thread::sleep(SHUTDOWN_LIMIT + Duration::from_secs(10));
        eprintln!("ckanban-rs: still not stopped {}s after the shutdown began; exiting now", SHUTDOWN_LIMIT.as_secs() + 10);
        std::process::exit(0);
    });
    if tokio::time::timeout(SHUTDOWN_LIMIT, board.shutdown()).await.is_err() {
        eprintln!("ckanban-rs: shutdown took over {}s; exiting anyway", SHUTDOWN_LIMIT.as_secs());
    }
    accept.abort();
    if let Some(p) = phone_accept {
        p.abort();
    }
    cf.close();
    board.shares.close_port();
    board.stop(0);
    0
}

async fn serve(listener: TcpListener, web: Arc<web::Web>, native: Arc<routes::Native>, board: Arc<board_mode::BoardMode>) {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                eprintln!("ckanban-rs: accept: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let (web, native, board) = (web.clone(), native.clone(), board.clone());
        tokio::spawn(async move {
            let cleared = crate::board_mode::Cleared::default();
            let svc = service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
                req.extensions_mut().insert(cleared.clone());
                let (web, native, board) = (web.clone(), native.clone(), board.clone());
                // Route on the path Bun's `new URL` would see (dot segments resolved).
                web::normalize_target(&mut req);
                async move { Ok::<_, std::convert::Infallible>(board.handle(req, peer, ckanban_board::gate::request::Listener::Local, &native, &web).await) }
            });
            // One `Conn` per connection: what the caller check found out is kept while it is open.
            let _ = crate::guard::per_connection(http1::Builder::new().half_close(true).serve_connection(TokioIo::new(stream), svc).with_upgrades()).await;
        });
    }
}

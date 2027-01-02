//! The `ckanban` commands in Rust (contracts/cli.md), with the same arguments, output, exit codes and HTTP calls as
//! Bun's `src/cli/cli.ts`. `dev`/`start` are the front server and `mcp` alone the stdio MCP server (main.rs, mcp/). `browser-mcp` (browser_mcp/), `remote` (remote.rs,
//! on outside::phone), `artifact` (artifact.rs, on crate::artifact) and `update` (update.rs) are Rust too:
//! no command starts Bun.

mod agents;
mod args;
mod artifact;
mod board;
mod browser_mcp;
mod connection_mcp;
mod http;
pub(crate) mod launchd;
mod remote;
pub(crate) mod start_again;
pub(crate) mod systemd;
mod text;
mod update;
pub(crate) mod watchdog;

use std::io::Write;

/// `VERSION` in `src/core/version.ts`: set at release build (CKANBAN_VERSION), else "dev".
pub const VERSION: &str = match option_env!("CKANBAN_VERSION") {
    Some(v) => v,
    None => "dev",
};

pub const TICKET_USAGE: &str = "  ckanban profiles     List boards (profiles) and their folders
  ckanban ticket list [--status <s>] [--query <words>] [--limit <n>] [--after <id>] [--include-tool]
                       Open work (not Done) newest first, 100 at a time; --status done pages
                       through Done, --query finds tickets by words in any column (at most 100)
  ckanban ticket show <id> [--comments-before <n>]
  ckanban ticket routines ID [JSON]   View or manage a teammate’s Look around
  ckanban ticket bots   List saved teammate IDs and availability
  ckanban ticket create --title <t> [--kind <kind>] [--body <md> | --body-file <f>] [--status <s>] [--mode interview|auto] [--needs <r1,r2>] [--tags <t1,t2>] [--teammate <teammate-id>] [--provider claude|codex|gemini|grok]
  ckanban ticket update <id> [--title <t>] [--body <md> | --body-file <f>] [--status <s>] [--mode <m>] [--needs <r1,r2>] [--tags <t1,t2>] [--show-on-board true|false] [--tracking true|false] [--provider claude|codex|gemini|grok|default]
  ckanban ticket move <id> <status>
  ckanban ticket chat <id> <message>
  ckanban ticket comment <id> <text>
  ckanban ticket stop <id>
  ckanban ticket delete <id> [--force]
  ckanban ticket setup [<board>/]<id>
                       Install a ticket's project dependencies (the board's setup command)
                       in its copy of the folder; waits until done. Runs ask for this.
  ckanban ticket take-device <name> [<name>...]
                       Inside a board run: take shared devices for this ticket just before
                       using them (all at once; waits up to 4 minutes, then call again).
  ckanban ticket release-device [<name>...]
                       Let go of them (all of this run's devices when no name is given).
  ckanban ticket report-bug [<id>] --title <t> [--body <md> | --body-file <f>] [--with-ticket] [--with-log] [--preview]
                       File a ckanban bug as a public GitHub issue. Needs gh, else prints a
                       link. Nothing of ticket <id> goes along unless named: --with-ticket
                       (title, description, last result), --with-log (its last run's log).
                       --preview sends nothing and prints the exact text.
                       Ticket commands act on the board whose folder contains the current
                       directory; --profile <slug> picks another. --json prints raw JSON.
                       --body - / --body-file - read the description from stdin.
  ckanban mcp          Run the board's MCP server on stdio (for Claude Code, Codex, ...)
  ckanban mcp install [--claude] [--codex]
                       Register the MCP server with Claude Code and/or Codex (default: both)
  ckanban mcp uninstall [--claude] [--codex]
  ckanban mcp status   Show where the MCP server is registered";

/// Whether this is Linux, where the background service is systemd (systemd.rs) instead of launchd.
pub const LINUX: bool = cfg!(target_os = "linux");

/// The service commands' lines of the usage: launchd on a Mac, systemd on Linux.
fn service_usage() -> &'static str {
    if LINUX {
        "  ckanban dev          Run the server in the foreground
  ckanban start        Same as dev (used by the systemd service; without one, run it in a terminal)
  ckanban install      Install and start the background service (a systemd user service)
  ckanban restart      Restart the board once no run is active (after pulling or building changes)
                       --now: restart at once (cut-off replies resume after the restart)
  ckanban stop         Stop the board (the service, or a board started with ckanban start)
  ckanban uninstall    Stop and remove the background service, turn off phone access and remove the
                       MCP from Claude Code and Codex (your boards stay)
  ckanban fix          The board isn't opening? Checks it and starts it again"
    } else {
        "  ckanban dev          Run the server in the foreground
  ckanban start        Same as dev (used by launchd)
  ckanban install      Install and start the launchd background daemon (macOS)
  ckanban restart      Restart the daemon once no run is active (after pulling or building changes)
                       --now: restart at once (cut-off replies resume after the restart)
  ckanban uninstall    Stop and remove the launchd daemon, turn off phone access and remove the MCP
                       from Claude Code and Codex (your boards stay)
  ckanban fix          The board isn't opening? Checks it and starts it again if macOS couldn't
  ckanban watchdog     One check by the watchdog launchd runs every minute (used by launchd)"
    }
}

fn usage() -> String {
    format!(
        "ckanban — kanban board for your AI teammates

Usage:
{}
  ckanban open         Open the board in your browser
  ckanban update       Update to the latest release; the board restarts once nothing is running
  ckanban remote on|off|status
                       Phone access over Tailscale (tailnet only, your login only)
  ckanban remote cloudflare status|key|setup|emails|off
                       Phone access through Cloudflare at your own address, with an email login
  ckanban artifact publish <file> [--url <artifact url>] [--title <title>]
                       Publish a page to claude.ai (works from headless board runs)
  ckanban artifact read <url> [--out <file>]
                       Save an artifact's page source to a local file
  ckanban call <service> <tool> ['<json arguments>']
                       From an automation's check script: call a tool of a service connected for automations
{TICKET_USAGE}
  ckanban --version    Print the version
",
        service_usage()
    )
}

/// `console.log`: the text and a newline; a closed stdout is not an error.
pub fn out(s: &str) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{s}");
    let _ = o.flush();
}

/// `os.homedir()`: HOME.
pub fn home() -> String {
    std::env::var("HOME").unwrap_or_default()
}

/// The board's port as the CLI finds it: CKANBAN_PORT, else config.json, else 7777.
pub fn board_port() -> u16 {
    let config = std::fs::read_to_string(crate::settings::data_root().join("config.json")).ok();
    crate::settings::board_port(std::env::var("CKANBAN_PORT").ok().as_deref(), config.as_deref())
}

/// Board commands print the error alone and exit 1.
fn board_cmd(r: Result<(), String>) -> u8 {
    match r {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

/// Runs one command. `None`: `dev` or `start`, which main.rs runs (the front server).
pub fn run(argv: &[String]) -> Option<u8> {
    let cmd = argv.first().map(String::as_str);
    let rest = argv.get(1..).unwrap_or(&[]);
    let client = || http::Client { port: board_port() };
    // An ask_ticket answer's shell (its Ask pass in the environment): reading its ticket and the version, nothing else. Without
    // this `ckanban restart` or `update` would go around the daemon, which refuses its requests itself.
    let answering = std::env::var(ckanban_board::runloop::ask::ASK_ENV).is_ok_and(|v| !v.is_empty());
    if answering && !matches!(cmd, Some("ticket" | "tickets" | "--version" | "-v" | "version")) {
        eprintln!("{}", board::ASK_READS);
        return Some(1);
    }
    Some(match cmd {
        Some("dev" | "start") => return None,
        Some("install") if LINUX => systemd::install(),
        Some("install") => launchd::install(),
        Some("restart") if LINUX => systemd::restart(rest.iter().any(|a| a == "--now")),
        Some("restart") => launchd::restart(rest.iter().any(|a| a == "--now")),
        Some("stop") if LINUX => systemd::stop(),
        Some("uninstall") if LINUX => systemd::uninstall(),
        Some("uninstall") => launchd::uninstall(),
        Some("fix") if LINUX => systemd::fix(),
        Some("fix") => watchdog::run(true),
        // systemd starts the board again itself: no watchdog job on Linux.
        Some("watchdog") if LINUX => 0,
        Some("watchdog") => watchdog::run(false),
        Some("open") if LINUX => systemd::open(),
        Some("open") => launchd::open(),
        Some("huddle") => board_cmd(board::huddle(rest, &client())),
        Some("profiles") => board_cmd(board::profiles(rest, &client())),
        Some("ticket" | "tickets") => board_cmd(board::ticket(rest, &client())),
        Some("call") => board_cmd(board::call(rest, &client())),
        Some("mcp") if !rest.is_empty() => board_cmd(agents::mcp_command(rest)),
        Some("browser-mcp") => browser_mcp::run(rest),
        Some("connection-mcp") => connection_mcp::run(rest),
        Some("artifact") => artifact::run(rest),
        Some("remote") if rest.first().map(String::as_str) == Some("cloudflare") => remote::cloudflare(&rest[1..]),
        Some("remote") => remote::run(rest.first().map(String::as_str)),
        Some("update") => update::run(VERSION),
        Some("--version" | "-v" | "version") => {
            out(VERSION);
            0
        }
        _ => {
            out(&usage());
            // `cmd ? 1 : 0`: an empty first argument counts as none.
            u8::from(cmd.is_some_and(|c| !c.is_empty()))
        }
    })
}

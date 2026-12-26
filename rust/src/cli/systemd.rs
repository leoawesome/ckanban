//! The background service on Linux: `ckanban install`, `restart`, `stop`, `uninstall`, `fix` and `open` with a
//! systemd user service (`~/.config/systemd/user/ckanban.service`, `systemctl --user`), the counterpart of launchd.rs.
//! systemd starts the board again when it exits (`Restart=always`), so the board's own quiet restart works as under
//! launchd, and it needs no watchdog.
//!
//! Without systemd (a container, a system without a user session bus) nothing runs in the background: `install` says
//! to run `ckanban start` in a terminal, a quiet restart starts the board again in the same terminal (main.rs), and
//! `stop` ends the board that holds the data folder's lock.
//!
//! Tests may point these at a test unit: CKANBAN_SYSTEMD_UNIT (the unit's name, default `ckanban`) and
//! CKANBAN_SYSTEMD_DIR (the unit folder).

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::launchd::{NOT_SET_UP, board_url, daemon_path_dirs, graceful_restart, restart_waiting, run_limited, say_what_stays, uninstall_extras};
use super::watchdog::{OnPort, on_port, port_taken};
use super::{board_port, home, out};

/// The variable the unit sets, so the board knows systemd starts it again after it exits.
pub const SERVICE_VAR: &str = "CKANBAN_SERVICE";
pub const SERVICE_VALUE: &str = "systemd";

/// The longest one systemctl call may take.
const SYSTEMCTL_LIMIT: Duration = Duration::from_secs(30);

/// The line `install` prints when nothing can run the board in the background.
pub const NO_SERVICE: &str =
    "This computer has no systemd user service, so the board can't run in the background on its own. Start it with `ckanban start` in a terminal and keep that terminal open.";

/// The unit's name without `.service`: CKANBAN_SYSTEMD_UNIT (tests), else `ckanban`.
fn unit_name() -> String {
    std::env::var("CKANBAN_SYSTEMD_UNIT").ok().filter(|u| !u.is_empty()).unwrap_or_else(|| "ckanban".into())
}

fn unit() -> String {
    format!("{}.service", unit_name())
}

/// The unit folder: CKANBAN_SYSTEMD_DIR (tests), else $XDG_CONFIG_HOME/systemd/user, else ~/.config/systemd/user.
fn unit_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("CKANBAN_SYSTEMD_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    let config = std::env::var_os("XDG_CONFIG_HOME").filter(|d| !d.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(home()).join(".config"));
    config.join("systemd").join("user")
}

fn unit_path() -> PathBuf {
    unit_dir().join(unit())
}

/// Whether this board runs under the systemd service (the unit's variable is set).
pub fn under_service() -> bool {
    std::env::var(SERVICE_VAR).is_ok_and(|v| v == SERVICE_VALUE)
}

/// A value on a systemd `Environment=` line: quoted, with `\`, `"`, `%` and `$` escaped.
fn env_value(v: &str) -> String {
    format!("\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$"))
}

/// A path on an `ExecStart=` or `StandardOutput=append:` line: `%` escaped, quoted when it has spaces.
fn exec_path(p: &str) -> String {
    let p = p.replace('%', "%%");
    if p.contains(char::is_whitespace) { format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\"")) } else { p }
}

/// The unit file: `<exe> start`, started again 2 s after it exits for any reason, its output appended to the
/// board's log, with the same PATH and HOME as the shell that installed it.
pub fn unit_text(exe: &str, path: &str, log_file: &str, home: &str) -> String {
    format!(
        "[Unit]
Description=ckanban board (http://localhost)
After=network-online.target

[Service]
Type=simple
ExecStart={} start
Restart=always
RestartSec=2
# The board stops its runs itself (they carry on after the next start); past this it is killed.
TimeoutStopSec=45
KillMode=mixed
Environment=PATH={}
Environment=HOME={}
Environment=LANG=C.UTF-8
Environment={SERVICE_VAR}={SERVICE_VALUE}
StandardOutput=append:{}
StandardError=append:{}

[Install]
WantedBy=default.target
",
        exec_path(exe),
        env_value(path),
        env_value(home),
        exec_path(log_file),
        exec_path(log_file)
    )
}

/// Runs `systemctl --user <args>` with its output dropped; its exit code (1 when it can't start, 124 when it hung).
fn systemctl(args: &[&str]) -> i32 {
    let mut all = vec!["--user"];
    all.extend_from_slice(args);
    run_limited("systemctl", &all, SYSTEMCTL_LIMIT, false).0
}

/// Whether systemd runs user services here: `systemctl --user` answers (it needs the user's session bus).
pub fn available() -> bool {
    run_limited("systemctl", &["--user", "show-environment"], Duration::from_secs(10), false).0 == 0
}

/// Whether the service is installed (its unit file is there) and systemd can run it.
fn installed() -> bool {
    unit_path().exists() && available()
}

/// Whether the user's services keep running after they log out (`loginctl enable-linger`).
fn lingers() -> bool {
    let user = std::env::var("USER").or_else(|_| std::env::var("LOGNAME")).unwrap_or_default();
    !user.is_empty() && Path::new("/var/lib/systemd/linger").join(&user).exists()
}

pub fn install() -> u8 {
    let root = crate::settings::data_root();
    if let Err(e) = std::fs::create_dir_all(&root) {
        eprintln!("{e}");
        return 1;
    }
    if !available() {
        out(NO_SERVICE);
        return 0;
    }
    let file = unit_path();
    if let Err(e) = file.parent().map_or(Ok(()), std::fs::create_dir_all) {
        eprintln!("{e}");
        return 1;
    }
    let h = home();
    let exe = ckanban_core::this_program().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let log = root.join("daemon.log").to_string_lossy().into_owned();
    if let Err(e) = std::fs::write(&file, unit_text(&exe, &daemon_path_dirs(&h).join(":"), &log, &h)) {
        eprintln!("{e}");
        return 1;
    }
    systemctl(&["daemon-reload"]);
    let u = unit();
    for step in [&["enable", u.as_str()][..], &["restart", u.as_str()][..]] {
        let code = systemctl(step);
        if code != 0 {
            eprintln!("systemctl --user {} failed (exit {code}); see: systemctl --user status {u}", step.join(" "));
            return super::launchd::exit_code(code);
        }
    }
    out(&format!("Installed {}\nBoard: {}\nLogs: {log}", file.display(), board_url()));
    if !lingers() {
        out("The board stops when you log out. To keep it running, run: loginctl enable-linger");
    }
    0
}

/// Whether something answers on the board's port.
fn board_answers() -> bool {
    use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, board_port()));
    TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok()
}

pub fn restart(now: bool) -> u8 {
    if installed() {
        let waiting = if now { None } else { graceful_restart() };
        match waiting {
            None => {
                super::watchdog::mark_restart(&crate::settings::data_root());
                let code = systemctl(&["restart", &unit()]);
                if code != 0 {
                    eprintln!("systemctl --user restart {} failed (exit {code})", unit());
                    return super::launchd::exit_code(code);
                }
                out(&format!("Restarted. Board: {}", board_url()));
            }
            Some(0) => out(&format!("Restarting. Board: {}", board_url())),
            Some(n) => out(&restart_waiting(n)),
        }
        return 0;
    }
    // A board started by hand (`ckanban start`) starts itself again in its terminal after a restart (main.rs).
    if !board_answers() {
        eprintln!("The board isn't running. Start it with: ckanban start (or run ckanban install to run it in the background)");
        return 1;
    }
    if now {
        return match stop_foreground() {
            Ok(()) => {
                out("Stopped. Start it again with: ckanban start");
                0
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        };
    }
    match graceful_restart() {
        Some(0) => out(&format!("Restarting. Board: {}", board_url())),
        Some(n) => out(&restart_waiting(n)),
        None => {
            eprintln!("The board didn't answer the restart request.");
            return 1;
        }
    }
    0
}

/// `ckanban stop`: the service stops (it starts again at the next login or `ckanban restart`), or a board started by
/// hand ends.
pub fn stop() -> u8 {
    if installed() {
        let code = systemctl(&["stop", &unit()]);
        if code != 0 {
            eprintln!("systemctl --user stop {} failed (exit {code})", unit());
            return super::launchd::exit_code(code);
        }
        out("Stopped. Start it again with: ckanban restart");
        return 0;
    }
    match stop_foreground() {
        Ok(()) => {
            out("Stopped.");
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

/// Ends the board that holds the data folder's lock (started by hand): SIGTERM, then a wait of up to 40 s for it to
/// let go of the lock (it stops its runs first).
fn stop_foreground() -> Result<(), String> {
    let root = crate::settings::data_root();
    let Some(pid) = ckanban_core::procs::lock_holder(&root.join(ckanban_board::lock::LOCK_FILE)) else {
        return Err("The board isn't running.".into());
    };
    // SAFETY: kill(2) with a pid read from /proc/locks, checked to be a ckanban program.
    if unsafe { libc::kill(pid as i32, libc::SIGTERM) } != 0 {
        return Err(format!("Couldn't stop the board (process {pid}): {}", std::io::Error::last_os_error()));
    }
    let end = std::time::Instant::now() + Duration::from_secs(40);
    while std::time::Instant::now() < end {
        if ckanban_core::procs::lock_holder(&root.join(ckanban_board::lock::LOCK_FILE)).is_none() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(format!("The board (process {pid}) is still stopping."))
}

/// After `ckanban update` swapped the binary: whether a board runs, and how many runs are active while its quiet
/// restart waits (None: it couldn't be asked, so systemd restarted it at once).
pub fn restart_after_update() -> (bool, Option<u32>) {
    if installed() {
        let waiting = graceful_restart();
        if waiting.is_none() {
            super::watchdog::mark_restart(&crate::settings::data_root());
            systemctl(&["restart", &unit()]);
        }
        return (true, waiting);
    }
    if !board_answers() {
        return (false, None);
    }
    // Started by hand: it starts itself again with the new binary once it is quiet (main.rs).
    match graceful_restart() {
        Some(n) => (true, Some(n)),
        None => (false, None),
    }
}

/// `ckanban uninstall`: phone access off, the MCP removed, the service stopped and its unit file gone. Board data
/// stays.
pub fn uninstall() -> u8 {
    uninstall_extras();
    if available() {
        systemctl(&["disable", "--now", &unit()]);
    }
    let _ = std::fs::remove_file(unit_path());
    if available() {
        systemctl(&["daemon-reload"]);
    }
    out("Uninstalled ckanban daemon");
    say_what_stays();
    0
}

/// `ckanban fix`: the board answers, or another program has its port, or the service is started again, or it says how to start it.
pub fn fix() -> u8 {
    let url = board_url();
    if board_answers() {
        let port = board_port();
        if on_port(port) == OnPort::Other {
            out(&port_taken(port, &crate::settings::data_root()));
            return 1;
        }
        out(&format!("The board is running fine at {url}. Nothing to fix."));
        return 0;
    }
    if !installed() {
        out(&format!("The board isn't running. Start it with: ckanban start (or ckanban install to run it in the background)."));
        return 1;
    }
    out("The board isn't answering. Starting it again…");
    systemctl(&["restart", &unit()]);
    for _ in 0..30 {
        std::thread::sleep(Duration::from_secs(1));
        if board_answers() {
            out(&format!("Fixed: the board is running at {url}."));
            return 0;
        }
    }
    out(&format!("The board still isn't answering. See what went wrong with: systemctl --user status {} and the log in {}", unit(), crate::settings::data_root().join("daemon.log").display()));
    1
}

/// `ckanban open`: the board in the default browser (`xdg-open`), else its address. Without the service it opens only a
/// board that answers (started by hand).
pub fn open() -> u8 {
    if !unit_path().exists() && on_port(board_port()) != OnPort::Board {
        out(NOT_SET_UP);
        return 1;
    }
    let url = board_url();
    if run_limited("xdg-open", &[&url], Duration::from_secs(10), false).0 != 0 {
        out(&format!("Open the board at {url}"));
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unit_runs_start_and_restarts_always() {
        let u = unit_text("/home/a b/.local/bin/ckanban", "/usr/bin:/bin", "/home/a/.claude-kanban/daemon.log", "/home/a");
        assert!(u.contains("ExecStart=\"/home/a b/.local/bin/ckanban\" start\n"));
        assert!(u.contains("Restart=always\n"));
        assert!(u.contains("Environment=PATH=\"/usr/bin:/bin\"\n"));
        assert!(u.contains("Environment=CKANBAN_SERVICE=systemd\n"));
        assert!(u.contains("StandardOutput=append:/home/a/.claude-kanban/daemon.log\n"));
        assert!(u.contains("WantedBy=default.target\n"));
    }

    #[test]
    fn unit_values_are_escaped() {
        assert_eq!(env_value("a\"b$c%d\\e"), "\"a\\\"b$$c%%d\\\\e\"");
        assert_eq!(exec_path("/x/100%/ck"), "/x/100%%/ck");
    }
}

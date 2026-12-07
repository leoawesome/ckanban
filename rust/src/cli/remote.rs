//! `ckanban remote on|off|status` (`remoteCommand` in src/cli/cli.ts): phone access over Tailscale, with the same
//! output and exit codes. It drives `outside::phone::Phone` (the port of `RemoteAccess`), which writes `remote.json`;
//! the daemon picks that up on its next request. The listener port is `remoteListenPort` (CKANBAN_REMOTE_PORT, else
//! config.json's remotePort, else the board's port + 1).
//!
//! `ckanban remote cloudflare ...`: phone access through Cloudflare (`outside::cloudflare::setup`), the same steps and
//! saved state as the board's Phone access window. The running daemon picks up the saved settings within seconds: it
//! opens its gate port and runs cloudflared.

use std::sync::Arc;

use serde_json::{Map, Value};

use super::out;
use crate::outside::phone::{Phone, default_probe, default_runner, qr_terminal};

const USAGE: &str = "usage: ckanban remote on|off|status";

fn text<'a>(st: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    st.get(k).and_then(Value::as_str)
}

/// `show(st)`: what the status says, then the address as a QR code.
fn show(st: &Map<String, Value>) {
    if st.get("enabled") != Some(&Value::Bool(true)) {
        out("Phone access is off.");
        if let Some(w) = text(st, "warning") {
            eprintln!("Warning: {w}");
        }
        return;
    }
    let url = text(st, "url").unwrap_or("");
    out(&format!("Phone access is on: {url}"));
    out(&format!("Only {} can open it, from devices on your tailnet (never public).", text(st, "allowedLogin").unwrap_or("undefined")));
    let ts = text(st, "tailscale");
    if ts == Some("stopped") || ts == Some("unavailable") {
        let what = if ts == Some("stopped") {
            format!("Tailscale is off on this Mac (state: {})", text(st, "backendState").unwrap_or("undefined"))
        } else {
            "Can't check Tailscale on this Mac".to_string()
        };
        out("");
        out(&format!("{what}: phone can't connect. Open the Tailscale app; turn on \"Launch Tailscale at login\" in its Settings."));
    }
    if let Some(p) = text(st, "serveProblem") {
        out("");
        out(&format!("The phone can't reach the board: {p}"));
    }
    out("");
    out(&qr_terminal(url));
}

pub fn run(action: Option<&str>) -> u8 {
    if !matches!(action, None | Some("on" | "off" | "status")) {
        eprintln!("{USAGE}");
        return 1;
    }
    let root = crate::settings::data_root();
    let config = std::fs::read_to_string(root.join("config.json")).ok();
    let port = crate::settings::remote_port(super::board_port(), std::env::var("CKANBAN_REMOTE_PORT").ok().as_deref(), config.as_deref());
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("ckanban: {e}");
            return 1;
        }
    };
    // The link check's log lines go to stdout, as Bun's `console.log`.
    let phone = Phone::with(root, port, default_runner(), default_probe(), Arc::new(|line: &str| out(line)));
    let r = rt.block_on(async {
        match action {
            Some("on") => phone.on().await,
            Some("off") => phone.off().await,
            _ => Ok(phone.live_status().await),
        }
    });
    match r {
        Ok(st) => {
            show(&st);
            0
        }
        Err(e) => {
            eprintln!("{}", e.message);
            1
        }
    }
}

const CF_USAGE: &str = "usage: ckanban remote cloudflare status
       ckanban remote cloudflare key            (paste the key when asked, or pipe it in; never as an argument)
       ckanban remote cloudflare key --forget
       ckanban remote cloudflare setup --host <address> --email <email> [--email <email>...]
       ckanban remote cloudflare emails --email <email> [--email <email>...]
       ckanban remote cloudflare off";

/// The values of every `--name <value>` (or `--name=value`).
fn flag_values(args: &[String], name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == format!("--{name}") {
            if let Some(v) = args.get(i + 1) {
                out.push(v.clone());
            }
            i += 2;
            continue;
        }
        if let Some(v) = args[i].strip_prefix(&format!("--{name}=")) {
            out.push(v.to_string());
        }
        i += 1;
    }
    // "--email a@b.c,d@e.f" works too.
    out.iter().flat_map(|v| v.split(',').map(|e| e.trim().to_string())).filter(|e| !e.is_empty()).collect()
}

/// Reads the key: a prompt that doesn't show what is typed when this is a terminal, else stdin's first line.
fn read_key() -> Option<String> {
    use std::io::{BufRead, IsTerminal, Write};
    let stdin = std::io::stdin();
    let tty = stdin.is_terminal();
    let mut saved: Option<libc::termios> = None;
    if tty {
        eprint!("Paste your Cloudflare key (it won't show), then press Return: ");
        let _ = std::io::stderr().flush();
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(0, &mut t) == 0 {
                saved = Some(t);
                t.c_lflag &= !libc::ECHO;
                libc::tcsetattr(0, libc::TCSANOW, &t);
            }
        }
    }
    let mut line = String::new();
    let r = stdin.lock().read_line(&mut line);
    if let Some(t) = saved {
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &t) };
        eprintln!();
    }
    r.ok()?;
    Some(line.trim().to_string()).filter(|k| !k.is_empty())
}

fn show_cf(st: &Value) {
    let s = |k: &str| st.get(k).and_then(Value::as_str);
    if st.get("enabled") == Some(&Value::Bool(true)) {
        out(&format!("Phone access through Cloudflare is on: {}", s("url").unwrap_or("")));
    } else if s("stage").is_some() {
        out(&format!("Phone access through Cloudflare isn't finished{}.", s("hostname").map(|h| format!(" (for {h})")).unwrap_or_default()));
    } else {
        out("Phone access through Cloudflare is off.");
    }
    let emails: Vec<&str> = st.get("allowedEmails").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if !emails.is_empty() {
        out(&format!("Allowed emails: {}", emails.join(", ")));
    }
    out(&format!("Cloudflare key: {}", if st.get("keySaved") == Some(&Value::Bool(true)) { "saved on this Mac" } else { "not saved" }));
    if let Some(t) = s("tunnel") {
        let plain = match t {
            "healthy" | "degraded" => "connected".to_string(),
            "missing" => "the tunnel is gone from Cloudflare".to_string(),
            other => format!("not connected ({other})"),
        };
        out(&format!("Connector: {plain}"));
    }
    if let Some(v) = s("lastVisit") {
        out(&format!("Last phone visit: {v}"));
    }
    if st.get("enabled") != Some(&Value::Bool(true)) || st.get("error").is_some_and(|e| !e.is_null()) {
        out("");
        for stage in st.get("stages").and_then(Value::as_array).into_iter().flatten() {
            let label = stage.get("label").and_then(Value::as_str).unwrap_or("");
            let state = stage.get("state").and_then(Value::as_str).unwrap_or("");
            let mark = match state {
                "done" => "done",
                "needsYou" => "needs you",
                "failed" => "failed",
                "working" => "working",
                _ => "to do",
            };
            out(&format!("  {label}: {mark}"));
            if let Some(m) = stage.get("message").and_then(Value::as_str) {
                out(&format!("    {m}"));
            }
            if state == "needsYou" && stage.get("id").and_then(Value::as_str) == Some("key") {
                out(&format!("    Key page: {}", stage.get("link").and_then(Value::as_str).unwrap_or("")));
                out("    Then run: ckanban remote cloudflare key");
            }
        }
    }
    if let Some(w) = s("warning") {
        out("");
        eprintln!("Warning: {w}");
    }
}

/// Inside a board run (CKANBAN_TICKET set), the commands that change phone access are refused: a run fooled by a web
/// page or a file could otherwise open the board to someone else's email. `status` and `off` stay allowed.
fn refused_in_run(cmd: &str, ticket: Option<&str>) -> Option<String> {
    let ticket = ticket.filter(|t| !t.is_empty())?;
    matches!(cmd, "key" | "setup" | "emails").then(|| {
        format!("Changing phone access is disabled inside a board run (CKANBAN_TICKET={ticket}). Ask the user to do it in the board's Phone access window or in Terminal.")
    })
}

/// The gate port of the running daemon (`gatePort` in `GET /api/remote/cloudflare`); None when it doesn't answer.
fn daemon_gate_port() -> Option<u16> {
    let port = super::board_port();
    let res = super::http::send(port, &format!("localhost:{port}"), "GET", "/api/remote/cloudflare", &[], None, Some(std::time::Duration::from_secs(5)))?;
    if res.status != 200 {
        return None;
    }
    let v: Value = serde_json::from_slice(&res.body).ok()?;
    v.get("gatePort")?.as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p > 0)
}

/// `ckanban remote cloudflare <command>`.
pub fn cloudflare(args: &[String]) -> u8 {
    use crate::outside::cloudflare::{api, connector, settings::SettingsFile, setup::CfSetup};
    let cmd = args.first().map(String::as_str).unwrap_or("status");
    if !matches!(cmd, "status" | "key" | "setup" | "emails" | "off") {
        eprintln!("{CF_USAGE}");
        return 1;
    }
    if let Some(why) = refused_in_run(cmd, std::env::var("CKANBAN_TICKET").ok().as_deref()) {
        eprintln!("{why}");
        return 1;
    }
    let root = crate::settings::data_root();
    // The tunnel must point at the port the running daemon's gate listens on, never one worked out from this shell's
    // environment (which may differ from launchd's). Only `setup` points the tunnel; it refuses without the daemon.
    let gate_port = daemon_gate_port();
    if cmd == "setup" && gate_port.is_none() {
        eprintln!("The board isn't answering, so the setup can't tell which port to point the tunnel at. Start the board (`ckanban start` or the app), then run this again.");
        return 1;
    }
    let gate_port = gate_port.unwrap_or(0);
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("ckanban: {e}");
            return 1;
        }
    };
    let file = Arc::new(SettingsFile::new(&root));
    let setup = CfSetup::new(root, gate_port, file, api::real_connect(), connector::real_install(), None, Arc::new(|_: &str| {}));
    let rest = &args[1.min(args.len())..];
    rt.block_on(async {
        let r: Result<Option<String>, String> = match cmd {
            "key" if rest.iter().any(|a| a == "--forget") => {
                let _ = setup.forget_key().await;
                out("The Cloudflare key is forgotten on this Mac (it still exists in Cloudflare until you delete it there).");
                return 0;
            }
            "key" => {
                if !rest.is_empty() {
                    eprintln!("The key is never given as an argument (others could see it). Run `ckanban remote cloudflare key` and paste it when asked.");
                    return 1;
                }
                let Some(key) = read_key() else {
                    eprintln!("No key was given.");
                    return 1;
                };
                match setup.save_key(&key).await {
                    Ok(()) => {
                        out("Key checked with Cloudflare and saved on this Mac.");
                        Ok(None)
                    }
                    Err(e) => Err(e.message),
                }
            }
            "setup" => {
                let host = flag_values(rest, "host").into_iter().next().unwrap_or_default();
                match setup.prepare(&host, &flag_values(rest, "email")) {
                    Err(e) => Err(e.message),
                    Ok(w) => {
                        let s = setup.run(w, &|label: &str| out(&format!("{label}..."))).await;
                        if s.error.is_empty() {
                            out("");
                            out("Set up. The board starts the connector within a few seconds (the board must be running: `ckanban start` or the app).");
                            Ok(None)
                        } else {
                            out("");
                            show_cf(&setup.status().await);
                            return 1;
                        }
                    }
                }
            }
            "emails" => setup.set_emails(&flag_values(rest, "email")).await.map_err(|e| e.message),
            "off" => setup.off().await.map_err(|e| e.message),
            _ => Ok(None),
        };
        match r {
            Ok(warning) => {
                let mut st = setup.status().await;
                if let (Some(w), Some(m)) = (warning, st.as_object_mut()) {
                    m.insert("warning".into(), Value::String(w));
                }
                show_cf(&st);
                0
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_are_refused_inside_a_board_run() {
        for cmd in ["key", "setup", "emails"] {
            assert!(refused_in_run(cmd, Some("kanban/t_1")).is_some_and(|w| w.contains("inside a board run")), "{cmd}");
            assert!(refused_in_run(cmd, None).is_none());
            assert!(refused_in_run(cmd, Some("")).is_none());
        }
        for cmd in ["status", "off"] {
            assert!(refused_in_run(cmd, Some("kanban/t_1")).is_none(), "{cmd}");
        }
    }

    #[test]
    fn flag_values_take_repeats_commas_and_equals() {
        let a: Vec<String> = ["--host", "x.dev", "--email", "a@b.c", "--email=d@e.f,g@h.i"].iter().map(|s| s.to_string()).collect();
        assert_eq!(flag_values(&a, "host"), vec!["x.dev"]);
        assert_eq!(flag_values(&a, "email"), vec!["a@b.c", "d@e.f", "g@h.i"]);
        assert!(flag_values(&a, "nope").is_empty());
    }
}

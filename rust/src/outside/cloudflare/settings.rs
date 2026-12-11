//! `cloudflare.json`: the settings of phone access through Cloudflare, in the data folder next to Tailscale's
//! `remote.json`. The setup (another part of the server) writes them; the Cloudflare gate port (`crate::cf_gate`)
//! reads them on every request, so they are cached by modification time and size (a stat per request).
//!
//! The file holds no secret: the Cloudflare key the setup uses lives in its own file (`key_path`, mode 0600). Both
//! are written with mode 0600 through a `.tmp` file and a rename.


use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

pub const SETTINGS_FILE: &str = "cloudflare.json";
/// The Cloudflare key of the setup (its own file, 0600; never in `cloudflare.json`, never logged).
pub const KEY_FILE: &str = "cloudflare-key.json";
/// The setup stage when every step is done; any other stage is a setup still under way (or stopped half way).
pub const STAGE_DONE: &str = "done";
/// Every Cloudflare Access team's address ends in this.
pub const TEAM_SUFFIX: &str = ".cloudflareaccess.com";

/// What `cloudflare.json` holds. Every field has a default, so a file written half way through the setup reads.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CfSettings {
    /// Phone access through Cloudflare is on (the gate port listens and lets valid logins in).
    pub enabled: bool,
    /// How far the setup got ("" not started; `STAGE_DONE` when every step is done; the setup names the others).
    pub stage: String,
    /// The Access team's address, e.g. `spring-boat-13da.cloudflareaccess.com` (no `https://`, no path).
    pub team_domain: String,
    /// The Access app's audience tag (AUD): every login token for the board's app carries it in `aud`.
    pub aud: String,
    /// The emails that may open the board (compared without regard to case).
    pub allowed_emails: Vec<String>,
    /// The board's public address, e.g. `leo.ckanban.dev` (no `https://`).
    pub hostname: String,
    /// The tunnel the board created (or found under its own name); "" when none.
    pub tunnel_id: String,
    pub tunnel_name: String,
    /// The Cloudflare account and domain (zone) the address is on, found through the key.
    pub account_id: String,
    pub zone_id: String,
    pub zone_name: String,
    /// The address's DNS record, the login rule (Access app) and its allow policy: only ever ones the board made, so
    /// turning off removes exactly these and nothing else.
    pub dns_record_id: String,
    pub app_id: String,
    pub policy_id: String,
    /// The second Access app, on `<host>/mcp` only, and its bypass policy: agents reach the MCP endpoint there with
    /// their own key instead of the email login. Made by the board too, so turning off removes them.
    pub mcp_app_id: String,
    pub mcp_policy_id: String,
    /// Why the `/mcp` rule couldn't be made or checked ("" when fine). The rest of Cloudflare works without it.
    pub mcp_error: String,
    /// The last setup step that stopped, its plain message, and whether the user must do something in Cloudflare.
    pub error: String,
    pub error_stage: String,
    pub needs_you: bool,
    /// When the settings last changed (ISO time), set by whoever writes them.
    pub updated_at: String,
}

impl CfSettings {
    /// Why the gate can't use these settings ("" when it can): on, every step done, and every field the token check
    /// needs filled in and well formed.
    pub fn not_ready(&self) -> &'static str {
        if !self.enabled {
            "phone access through Cloudflare is off"
        } else if self.stage != STAGE_DONE {
            "the Cloudflare setup isn't finished"
        } else if !valid_team(&self.team_domain) {
            "the Cloudflare team address is missing or not a cloudflareaccess.com address"
        } else if self.aud.trim().is_empty() {
            "the Cloudflare app's audience tag is missing"
        } else if !valid_host(&self.hostname) {
            "the board's Cloudflare address is missing or not a plain host name"
        } else if !self.allowed_emails.iter().any(|e| valid_email(e)) {
            "no email is allowed in"
        } else {
            ""
        }
    }

    pub fn ready(&self) -> bool {
        self.not_ready().is_empty()
    }

    /// `email` is on the allowed list: an exact match, ignoring case only.
    pub fn allows(&self, email: &str) -> bool {
        !email.is_empty() && self.allowed_emails.iter().any(|a| valid_email(a) && a.eq_ignore_ascii_case(email))
    }

    /// The token issuer Cloudflare uses for this team.
    pub fn issuer(&self) -> String {
        format!("https://{}", self.team_domain)
    }
}

/// A plain lower-case DNS name: letters, digits, `-` and `.`, no scheme, port, path or empty label.
pub fn valid_host(h: &str) -> bool {
    !h.is_empty()
        && h.len() <= 253
        && h.split('.').count() >= 2
        && h.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
}

/// A Cloudflare Access team address: `<team>.cloudflareaccess.com`.
pub fn valid_team(t: &str) -> bool {
    valid_host(t) && t.strip_suffix(TEAM_SUFFIX).is_some_and(|team| !team.is_empty() && !team.contains('.'))
}

fn valid_email(e: &str) -> bool {
    e.len() > 2 && e.contains('@') && !e.chars().any(char::is_whitespace)
}

pub fn settings_path(root: &Path) -> PathBuf {
    root.join(SETTINGS_FILE)
}

pub fn key_path(root: &Path) -> PathBuf {
    root.join(KEY_FILE)
}

/// The last request that passed the gate, in its own file so the gate never rewrites `cloudflare.json` (a save of
/// the settings by another process can't be lost to it).
pub const VISIT_FILE: &str = "cloudflare-visit.json";

/// Saves the time of the last request that passed the gate (`{"lastVisitAt": <ISO time>}`). Blocking.
pub fn write_visit(root: &Path, at: &str) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(&serde_json::json!({ "lastVisitAt": at })).map_err(std::io::Error::other)? + "\n";
    write_private(&root.join(VISIT_FILE), text.as_bytes())
}

/// The last request that passed the gate (ISO time), if any.
pub fn last_visit(root: &Path) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(root.join(VISIT_FILE)).ok()?).ok()?;
    v.get("lastVisitAt")?.as_str().map(str::to_string)
}

/// One writer at a time in this process (the setup and the gate's visit time), so neither loses the other's change.
static WRITE: Mutex<()> = Mutex::new(());

/// The saved settings; None when the file is missing or unreadable.
pub fn read(root: &Path) -> Option<CfSettings> {
    fs::read_to_string(settings_path(root)).ok().and_then(|t| serde_json::from_str(&t).ok())
}

/// Saves the settings (mode 0600). Blocking file work: call it off the async threads (`spawn_blocking`).
pub fn write(root: &Path, s: &CfSettings) -> std::io::Result<()> {
    let _w = WRITE.lock();
    write_unlocked(root, s)
}

/// Reads, changes and saves the settings as one step (a missing file starts from the defaults). Blocking.
#[allow(dead_code)] // The setup writes whole settings; kept for tests and later callers.
pub fn update(root: &Path, change: impl FnOnce(&mut CfSettings)) -> std::io::Result<CfSettings> {
    let _w = WRITE.lock();
    let mut s = read(root).unwrap_or_default();
    change(&mut s);
    write_unlocked(root, &s)?;
    Ok(s)
}

fn write_unlocked(root: &Path, s: &CfSettings) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(s).map_err(std::io::Error::other)? + "\n";
    write_private(&settings_path(root), text.as_bytes())
}

/// Writes a file only this user can read (0600), through `<file name>.tmp` and a rename. Blocking.
pub fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    // `<full file name>.tmp`: cloudflare-tunnel.json and cloudflare-tunnel.token never share a temp file.
    let mut name = file.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".tmp");
    let tmp = file.with_file_name(name);
    let _ = fs::remove_file(&tmp);
    {
        let mut out = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        out.write_all(bytes)?;
        out.sync_all()?;
    }
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp, file)
}

type Stamp = (Option<SystemTime>, u64);

/// `cloudflare.json` for the request path: re-read only when its modification time or size changed.
pub struct SettingsFile {
    root: PathBuf,
    cache: Mutex<Option<(Stamp, Option<CfSettings>)>>,
}

impl SettingsFile {
    pub fn new(root: &Path) -> Self {
        SettingsFile { root: root.to_path_buf(), cache: Mutex::new(None) }
    }

    /// The saved settings (None: missing or unreadable). A stat per call; a small file read when it changed.
    pub fn get(&self) -> Option<CfSettings> {
        let Ok(meta) = fs::metadata(settings_path(&self.root)) else {
            *self.cache.lock() = None;
            return None;
        };
        let stamp = (meta.modified().ok(), meta.len());
        if let Some((s, c)) = &*self.cache.lock()
            && *s == stamp
        {
            return c.clone();
        }
        let s = read(&self.root);
        *self.cache.lock() = Some((stamp, s.clone()));
        s
    }

    /// The settings when the gate may use them; Err: why not.
    pub fn ready(&self) -> Result<CfSettings, &'static str> {
        let Some(s) = self.get() else { return Err("phone access through Cloudflare isn't set up (no cloudflare.json)") };
        match s.not_ready() {
            "" => Ok(s),
            why => Err(why),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn ready_settings() -> CfSettings {
        CfSettings {
            enabled: true,
            stage: STAGE_DONE.into(),
            team_domain: "spring-boat-13da.cloudflareaccess.com".into(),
            aud: "aud-tag".into(),
            allowed_emails: vec!["Leo@Example.com".into()],
            hostname: "leo.example.dev".into(),
            tunnel_id: "t1".into(),
            tunnel_name: "ckanban".into(),
            ..Default::default()
        }
    }

    #[test]
    fn ready_needs_every_field() {
        assert!(ready_settings().ready());
        let cases: Vec<fn(&mut CfSettings)> = vec![
            |s| s.enabled = false,
            |s| s.stage = "tunnel".into(),
            |s| s.team_domain = String::new(),
            |s| s.team_domain = "https://spring-boat-13da.cloudflareaccess.com".into(),
            |s| s.team_domain = "evil.example.com".into(),
            |s| s.team_domain = "a.b.cloudflareaccess.com".into(),
            |s| s.aud = " ".into(),
            |s| s.hostname = String::new(),
            |s| s.hostname = "leo.example.dev/x".into(),
            |s| s.hostname = "Leo.example.dev".into(),
            |s| s.allowed_emails = vec![],
            |s| s.allowed_emails = vec!["".into(), "no at".into()],
        ];
        for (i, c) in cases.into_iter().enumerate() {
            let mut s = ready_settings();
            c(&mut s);
            assert!(!s.ready(), "case {i} should not be ready");
        }
        assert!(!CfSettings::default().ready());
    }

    #[test]
    fn allows_exact_email_any_case() {
        let s = ready_settings();
        assert!(s.allows("leo@example.com"));
        assert!(s.allows("LEO@EXAMPLE.COM"));
        assert!(!s.allows("leo@example.com.evil"));
        assert!(!s.allows("xleo@example.com"));
        assert!(!s.allows(" leo@example.com"));
        assert!(!s.allows(""));
        // ASCII case only: the Kelvin sign (U+212A) lowercases to "k" in Unicode but is not a "k" here.
        let k = CfSettings { allowed_emails: vec!["k@example.com".into()], ..Default::default() };
        assert!(k.allows("K@example.com"));
        assert!(!k.allows("\u{212A}@example.com"));
    }

    #[test]
    fn written_private_and_read_back_half_done() {
        let dir = std::env::temp_dir().join(format!("ckanban-cf-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = SettingsFile::new(&dir);
        assert!(file.get().is_none());
        assert!(file.ready().is_err());
        // A setup stopped half way: written, readable, not ready.
        update(&dir, |s| {
            s.team_domain = "spring-boat-13da.cloudflareaccess.com".into();
            s.stage = "tunnel".into();
        })
        .unwrap();
        assert_eq!(fs::metadata(settings_path(&dir)).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(file.get().unwrap().stage, "tunnel");
        assert_eq!(file.ready().unwrap_err(), "phone access through Cloudflare is off");
        write(&dir, &ready_settings()).unwrap();
        assert!(file.ready().is_ok());
        // Unknown fields from a newer setup don't break reading.
        fs::write(settings_path(&dir), r#"{"enabled":true,"future":1}"#).unwrap();
        assert!(file.get().unwrap().enabled);
        let _ = fs::remove_dir_all(&dir);
    }
}

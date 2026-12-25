//! Setting up phone access through Cloudflare, step by step, from the board (`/api/remote/cloudflare*`) or from
//! `ckanban remote cloudflare ...`. Both drive this and share what it saves in `cloudflare.json`, so a setup stopped
//! half way shows plainly and carries on (or is undone) from either.
//!
//! The steps (`STAGES`), each saved as `stage` before it runs, with the error and whether the user must act when it
//! stops: the key (saved in its own 0600 file, verified), the domain the address is on, the Zero Trust plan (its team
//! address), cloudflared, a remotely managed tunnel whose only route is the address -> the gate port, the address's
//! proxied CNAME (never over a record the board didn't make), the login rule (an Access app with an allow policy for
//! the chosen emails, its AUD tag saved; then, only while a remote agent is active, a second app on `<host>/mcp` only
//! with a bypass policy, so agents reach the MCP endpoint with their own key: its failure never stops the setup,
//! `sync_mcp_bypass` retries it and removes it once no agent is active), then the connector: the settings are marked on and done, so the daemon's gate
//! port opens and its `Connector` runs cloudflared.
//!
//! Turning off removes exactly what the board made (the ids it saved), from any stage, and keeps the key.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use ckanban_core::time::{iso, now_ms};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::api::{ApiError, Cloudflare, Connect, key_page_url, tunnel_target};
use super::connector::{self, Connector, Install};
use super::settings::{self, CfSettings, STAGE_DONE, SettingsFile, valid_host, valid_team};
use crate::outside::{Answer, Call};

/// The steps, in order: (id, label).
pub const STAGES: [(&str, &str); 8] = [
    ("key", "Cloudflare key"),
    ("domain", "Domain on Cloudflare"),
    ("zeroTrust", "Zero Trust plan"),
    ("cloudflared", "cloudflared on this Mac"),
    ("tunnel", "Tunnel"),
    ("address", "Address"),
    ("login", "Email login"),
    ("connector", "Connector"),
];

const ZERO_TRUST_URL: &str = "https://one.dash.cloudflare.com/";
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);
const TUNNEL_CACHE: Duration = Duration::from_secs(15);

fn stage_index(id: &str) -> usize {
    STAGES.iter().position(|(s, _)| *s == id).unwrap_or(0)
}

/// A refused request: its HTTP status and plain message.
#[derive(Debug, Clone, PartialEq)]
pub struct SetupError {
    pub status: u16,
    pub message: String,
}

fn err(status: u16, message: impl Into<String>) -> SetupError {
    SetupError { status, message: message.into() }
}

/// Why a step stopped: the plain message, and whether the user must do something first.
struct Stop {
    message: String,
    needs_you: bool,
}

fn failed(message: impl Into<String>) -> Stop {
    Stop { message: message.into(), needs_you: false }
}

fn needs_you(message: impl Into<String>) -> Stop {
    Stop { message: message.into(), needs_you: true }
}

/// A short name part that differs each time (for a second tunnel name): base 36 of the time in nanoseconds.
fn fresh_suffix() -> String {
    let mut n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0) % 36u128.pow(6);
    let mut out = Vec::new();
    for _ in 0..6 {
        out.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
    }
    String::from_utf8(out).unwrap_or_default()
}

/// The address as typed, made plain: lower case, no scheme, no path.
pub fn clean_host(h: &str) -> Result<String, SetupError> {
    let h = h.trim().to_ascii_lowercase();
    let h = h.strip_prefix("https://").or_else(|| h.strip_prefix("http://")).unwrap_or(&h);
    let h = h.trim_end_matches('/');
    if valid_host(h) { Ok(h.to_string()) } else { Err(err(400, "Type an address like board.example.com (no https://, no path)")) }
}

/// The emails as typed: trimmed, each once (ignoring case), at least one.
pub fn clean_emails(list: &[String]) -> Result<Vec<String>, SetupError> {
    let mut out: Vec<String> = Vec::new();
    for e in list {
        let e = e.trim();
        if e.is_empty() {
            continue;
        }
        let ok = e.len() <= 254 && e.split_once('@').is_some_and(|(a, d)| !a.is_empty() && d.contains('.') && !d.starts_with('.') && !d.ends_with('.')) && !e.chars().any(|c| c.is_whitespace() || c == ',');
        if !ok {
            return Err(err(400, format!("\"{e}\" isn't an email address")));
        }
        if !out.iter().any(|o| o.eq_ignore_ascii_case(e)) {
            out.push(e.to_string());
        }
    }
    if out.is_empty() {
        return Err(err(400, "Add at least one email that may open the board"));
    }
    Ok(out)
}

/// The key file (`{"key": ...}`, 0600).
fn read_key(root: &Path) -> Option<String> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(settings::key_path(root)).ok()?).ok()?;
    v.get("key")?.as_str().filter(|k| !k.is_empty()).map(str::to_string)
}

/// What the daemon adds: its gate port and connector (the command line has neither).
pub struct Daemon {
    pub connector: Arc<Connector>,
    /// The gate port is listening.
    pub gate_running: Arc<dyn Fn() -> bool + Send + Sync>,
    /// The settings changed: the gate port and the connector follow them now.
    pub on_change: Arc<dyn Fn() + Send + Sync>,
}

pub struct CfSetup {
    root: PathBuf,
    gate_port: u16,
    file: Arc<SettingsFile>,
    connect: Connect,
    install: Install,
    daemon: Option<Daemon>,
    working: AtomicBool,
    /// The tunnel's state as Cloudflare last said: (when, tunnel id, state).
    tunnel_seen: Mutex<Option<(Instant, String, Option<String>)>>,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    /// Whether at least one remote agent is active (not revoked): the `/mcp` rule exists only then. The daemon sets
    /// it to its in-memory list (`set_agents`); otherwise (the CLI) `remote-agents.json` is read.
    agents: Mutex<Arc<dyn Fn() -> bool + Send + Sync>>,
}

/// Releases the one-setup-at-a-time flag when a step run ends (or its task is dropped).
pub struct Working(Arc<CfSetup>);

impl Drop for Working {
    fn drop(&mut self) {
        self.0.working.store(false, Ordering::SeqCst);
    }
}

impl CfSetup {
    pub fn new(root: PathBuf, gate_port: u16, file: Arc<SettingsFile>, connect: Connect, install: Install, daemon: Option<Daemon>, log: Arc<dyn Fn(&str) + Send + Sync>) -> Arc<CfSetup> {
        let r2 = root.clone();
        let agents: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || crate::remote_agents::any_active_on_disk(&r2));
        Arc::new(CfSetup { root, gate_port, file, connect, install, daemon, working: AtomicBool::new(false), tunnel_seen: Mutex::new(None), log, agents: Mutex::new(agents) })
    }

    /// Where the `/mcp` rule asks whether any remote agent is active (the daemon's own list).
    pub fn set_agents(&self, active: Arc<dyn Fn() -> bool + Send + Sync>) {
        *self.agents.lock() = active;
    }

    /// Writes the tunnel's list: the board's own address, and the share address while `shares.json` says it is open
    /// (read from disk, so the command line's setup keeps it too). Hold `begin`/`begin_wait` around it.
    pub(crate) async fn route(&self, cf: &Cloudflare, s: &CfSettings) -> Result<(), ApiError> {
        self.route_with(cf, s, crate::share::store::open_host_on_disk(&self.root)).await
    }

    /// `route` with this share address (None: only the board's own), whatever the disk says.
    pub(crate) async fn route_with(&self, cf: &Cloudflare, s: &CfSettings, share: Option<String>) -> Result<(), ApiError> {
        let port = crate::settings::share_port_of(&self.root);
        cf.route_tunnel(&s.account_id, &s.tunnel_id, &s.hostname, self.gate_port, share.as_deref().map(|h| (h, port))).await
    }

    fn wants_mcp(&self) -> bool {
        let f = self.agents.lock().clone();
        f()
    }

    /// `begin`, waiting up to a minute while a setup, turn-off or another `/mcp` sync holds it.
    pub(crate) async fn begin_wait(self: &Arc<Self>) -> Result<Working, String> {
        for _ in 0..240 {
            if let Ok(w) = self.begin() {
                return Ok(w);
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err("the board's Cloudflare setup is busy".into())
    }

    fn settings(&self) -> CfSettings {
        self.file.get().unwrap_or_default()
    }

    async fn save(&self, s: &CfSettings) -> Result<(), SetupError> {
        let (root, mut s) = (self.root.clone(), s.clone());
        s.updated_at = iso(now_ms());
        tokio::task::spawn_blocking(move || settings::write(&root, &s))
            .await
            .map_err(|e| err(500, e.to_string()))?
            .map_err(|e| err(500, format!("can't save cloudflare.json: {e}")))
    }

    fn changed(&self) {
        if let Some(d) = &self.daemon {
            (d.on_change)();
        }
    }

    fn begin(self: &Arc<Self>) -> Result<Working, SetupError> {
        if self.working.swap(true, Ordering::SeqCst) {
            return Err(err(409, "The Cloudflare setup is already running; wait for it to finish"));
        }
        Ok(Working(self.clone()))
    }

    pub fn key_saved(&self) -> bool {
        read_key(&self.root).is_some()
    }

    pub(crate) fn cloudflare(&self) -> Option<Cloudflare> {
        read_key(&self.root).map(|k| Cloudflare::new((self.connect)(&k)))
    }

    /// Checks the key with Cloudflare, then saves it (0600). The key is never logged or sent back.
    pub async fn save_key(&self, key: &str) -> Result<(), SetupError> {
        let key = key.trim();
        if key.len() < 20 || key.len() > 400 || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(err(400, "That doesn't look like a Cloudflare API key (copy the whole key Cloudflare shows once after you press Create)"));
        }
        match Cloudflare::new((self.connect)(key)).verify().await {
            Ok(s) if s == "active" => {}
            Ok(s) => return Err(err(400, format!("Cloudflare says this key is {}; make a new one on the key page", if s.is_empty() { "not active" } else { &s }))),
            Err(e) if e.status == 0 => return Err(err(502, e.message)),
            Err(e) => return Err(err(400, format!("Cloudflare didn't accept this key ({})", e.message))),
        }
        let text = serde_json::to_string(&json!({ "key": key })).map_err(|e| err(500, e.to_string()))?;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || settings::write_private(&settings::key_path(&root), text.as_bytes()))
            .await
            .map_err(|e| err(500, e.to_string()))?
            .map_err(|e| err(500, format!("can't save the key: {e}")))?;
        // A setup waiting for a key can go on.
        let mut s = self.settings();
        if s.error_stage == "key" {
            s.error.clear();
            s.error_stage.clear();
            s.needs_you = false;
            self.save(&s).await?;
        }
        (self.log)("phone access through Cloudflare: key saved");
        Ok(())
    }

    pub async fn forget_key(&self) -> Result<(), SetupError> {
        let root = self.root.clone();
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_file(settings::key_path(&root))).await;
        (self.log)("phone access through Cloudflare: key forgotten");
        Ok(())
    }

    /// Checks the request and saves the address and emails; then `run` does the steps. Refuses another address while
    /// Cloudflare still holds what the board made for the old one.
    pub fn prepare(self: &Arc<Self>, host: &str, emails: &[String]) -> Result<Working, SetupError> {
        let host = clean_host(host)?;
        let emails = clean_emails(emails)?;
        let s = self.settings();
        let made = !(s.tunnel_id.is_empty() && s.dns_record_id.is_empty() && s.app_id.is_empty() && s.policy_id.is_empty() && s.mcp_app_id.is_empty() && s.mcp_policy_id.is_empty());
        if made && !s.hostname.is_empty() && s.hostname != host {
            return Err(err(409, format!("Phone access through Cloudflare is set up for {}. Turn it off first to use another address.", s.hostname)));
        }
        if s.stage == STAGE_DONE && s.enabled && s.hostname == host {
            return Err(err(409, "Phone access through Cloudflare is already on for this address; change the emails instead, or turn it off first"));
        }
        let w = self.begin()?;
        let mut s = s;
        s.hostname = host;
        s.allowed_emails = emails;
        s.enabled = false;
        if s.stage.is_empty() || s.stage == STAGE_DONE {
            s.stage = STAGES[0].0.into();
        }
        s.error.clear();
        s.error_stage.clear();
        s.needs_you = false;
        let (root, mut s2) = (self.root.clone(), s);
        s2.updated_at = iso(now_ms());
        settings::write(&root, &s2).map_err(|e| err(500, format!("can't save cloudflare.json: {e}")))?;
        self.changed();
        Ok(w)
    }

    /// Runs the steps from the saved stage to the end, or until one stops (saved with its message). `progress` hears
    /// each step's label as it starts (the command line prints it).
    pub async fn run(self: &Arc<Self>, _w: Working, progress: &(dyn Fn(&str) + Sync)) -> CfSettings {
        let mut s = self.settings();
        let start = stage_index(&s.stage);
        for (id, label) in &STAGES[start..] {
            s.stage = (*id).into();
            let _ = self.save(&s).await;
            progress(label);
            if let Err(stop) = self.step(id, &mut s).await {
                (self.log)(&format!("phone access through Cloudflare: setup stopped at \"{label}\": {}", stop.message));
                s.error = stop.message;
                s.error_stage = (*id).into();
                s.needs_you = stop.needs_you;
                let _ = self.save(&s).await;
                return s;
            }
        }
        s.enabled = true;
        s.stage = STAGE_DONE.into();
        s.error.clear();
        s.error_stage.clear();
        s.needs_you = false;
        if let Err(e) = self.save(&s).await {
            s.error = e.message;
            return s;
        }
        (self.log)(&format!("phone access through Cloudflare: set up for https://{}", s.hostname));
        self.changed();
        s
    }

    async fn step(&self, id: &str, s: &mut CfSettings) -> Result<(), Stop> {
        if id == "cloudflared" {
            return (self.install)(self.root.clone()).await.map(|_| ()).map_err(failed);
        }
        if id == "connector" {
            return Ok(());
        }
        let Some(cf) = self.cloudflare() else {
            return Err(needs_you("No Cloudflare key is saved. Open the key page, press Create, and paste the key here."));
        };
        let api = |what: &str, e: ApiError| {
            if e.status == 401 || e.status == 403 {
                needs_you(format!("Cloudflare refused the key while {what} ({}). Make a new key on the board's key page, which asks for the right permissions.", e.message))
            } else {
                failed(format!("Cloudflare failed while {what}: {}", e.message))
            }
        };
        match id {
            "key" => match cf.verify().await {
                Ok(st) if st == "active" => Ok(()),
                Ok(st) => Err(needs_you(format!("Cloudflare says the saved key is {st}. Make a new one on the key page and paste it here."))),
                Err(e) => Err(api("checking the key", e)),
            },
            "domain" => {
                let z = cf.find_zone(&s.hostname).await.map_err(|e| api("looking for your domain", e))?;
                let Some(z) = z else {
                    return Err(needs_you(format!(
                        "{} isn't on a domain in your Cloudflare account. Add the domain to Cloudflare first, or use an address under a domain you already have there.",
                        s.hostname
                    )));
                };
                if !z.status.is_empty() && z.status != "active" {
                    return Err(needs_you(format!(
                        "{} isn't active on Cloudflare yet (it says {}). Finish adding it in Cloudflare (point the domain's name servers to Cloudflare), then try again.",
                        z.name, z.status
                    )));
                }
                if z.account_id.is_empty() {
                    return Err(failed("Cloudflare didn't say which account the domain is in"));
                }
                s.account_id = z.account_id;
                s.zone_id = z.id;
                s.zone_name = z.name;
                Ok(())
            }
            "zeroTrust" => {
                let missing = |said: &str| {
                    needs_you(format!(
                        "Zero Trust isn't active on your Cloudflare account{said}. Open {ZERO_TRUST_URL}, pick the Free plan (it costs $0, but Cloudflare asks for a card on file), then try again."
                    ))
                };
                match cf.team_domain(&s.account_id).await {
                    Ok(d) if valid_team(&d) => {
                        s.team_domain = d;
                        Ok(())
                    }
                    Ok(_) => Err(missing("")),
                    Err(e) if e.status == 0 || e.status >= 500 => Err(api("reading your Zero Trust team", e)),
                    Err(e) => Err(missing(&format!(" (Cloudflare said: {})", e.message))),
                }
            }
            "tunnel" => {
                if s.tunnel_name.is_empty() {
                    s.tunnel_name = format!("ckanban-{}", s.hostname.replace('.', "-"));
                }
                if !s.tunnel_id.is_empty() && cf.tunnel_status(&s.account_id, &s.tunnel_id).await.map_err(|e| api("checking the tunnel", e))?.is_none() {
                    s.tunnel_id.clear();
                }
                if s.tunnel_id.is_empty() {
                    // Only a tunnel the board saved having made is used again (its id, above). One that merely carries the
                    // board's name may be the user's own: never taken over (turning off would delete it), so the board
                    // makes its own under another name.
                    let base = format!("ckanban-{}", s.hostname.replace('.', "-"));
                    let mut tries = 0u32;
                    while cf.find_tunnel(&s.account_id, &s.tunnel_name).await.map_err(|e| api("looking for the tunnel", e))?.is_some() {
                        tries += 1;
                        if tries > 5 {
                            return Err(failed("Couldn't find a free name for the board's tunnel in Cloudflare"));
                        }
                        s.tunnel_name = format!("{base}-{}", fresh_suffix());
                    }
                    s.tunnel_id = cf.create_tunnel(&s.account_id, &s.tunnel_name).await.map_err(|e| api("making the tunnel", e))?;
                    // Saved at once, so turning off removes it even if a later call fails.
                    let _ = self.save(s).await;
                }
                self.route(&cf, s).await.map_err(|e| api("pointing the tunnel at the board", e))?;
                let token = cf.tunnel_token(&s.account_id, &s.tunnel_id).await.map_err(|e| api("getting the tunnel's token", e))?;
                let root = self.root.clone();
                tokio::task::spawn_blocking(move || connector::save_token(&root, &token))
                    .await
                    .map_err(|e| failed(e.to_string()))?
                    .map_err(|e| failed(format!("can't save the tunnel's token: {e}")))
            }
            "address" => {
                let target = tunnel_target(&s.tunnel_id);
                let records = cf.records(&s.zone_id, &s.hostname).await.map_err(|e| api("reading the address's DNS records", e))?;
                if let Some(r) = records.iter().find(|r| !s.dns_record_id.is_empty() && r.id == s.dns_record_id) {
                    if r.kind != "CNAME" || r.content != target {
                        cf.update_cname(&s.zone_id, &r.id, &s.hostname, &s.tunnel_id).await.map_err(|e| api("updating the address", e))?;
                    }
                    return Ok(());
                }
                s.dns_record_id.clear();
                if let Some(r) = records.iter().find(|r| r.kind == "CNAME" && r.content == target) {
                    // Points at the board's own tunnel: the board made it (a setup that stopped before saving it).
                    s.dns_record_id = r.id.clone();
                    return Ok(());
                }
                if let Some(r) = records.first() {
                    return Err(needs_you(format!(
                        "{} already has a DNS record ({} to {}) that the board didn't make, so the board leaves it alone. Pick another address, or delete that record in Cloudflare and try again.",
                        s.hostname, r.kind, r.content
                    )));
                }
                s.dns_record_id = cf.create_cname(&s.zone_id, &s.hostname, &s.tunnel_id).await.map_err(|e| api("making the address", e))?;
                Ok(())
            }
            "login" => {
                if !s.policy_id.is_empty() {
                    match cf.update_policy(&s.account_id, &s.policy_id, &s.hostname, &s.allowed_emails).await {
                        Ok(()) => {}
                        Err(e) if e.not_found() => s.policy_id.clear(),
                        Err(e) => return Err(api("updating the allowed emails", e)),
                    }
                }
                if s.policy_id.is_empty() {
                    s.policy_id = cf.create_policy(&s.account_id, &s.hostname, &s.allowed_emails).await.map_err(|e| api("making the email rule", e))?;
                    let _ = self.save(s).await;
                }
                let app_hint = |e: ApiError| {
                    let mut stop = api("making the login rule", e);
                    if !stop.needs_you {
                        stop.message.push_str(&format!(" If another Access application already covers {} in Cloudflare, remove it and try again.", s.hostname));
                    }
                    stop
                };
                if !s.app_id.is_empty() {
                    match cf.refresh_app(&s.account_id, &s.app_id, &s.hostname, &s.policy_id).await.map_err(app_hint)? {
                        Some(aud) if !aud.is_empty() => s.aud = aud,
                        _ => {
                            s.app_id.clear();
                            s.aud.clear();
                        }
                    }
                }
                if s.app_id.is_empty() {
                    let (id, aud) = cf.create_app(&s.account_id, &s.hostname, &s.policy_id).await.map_err(app_hint)?;
                    s.app_id = id;
                    s.aud = aud;
                }
                if s.aud.is_empty() {
                    return Err(failed("Cloudflare made the login rule but sent no audience tag (AUD); try again"));
                }
                // The `/mcp` rule for agents never stops the setup: the board works without it, the error shows. It
                // exists only while a remote agent is active, so a board with none keeps `/mcp` behind the email login.
                let r = if self.wants_mcp() { self.mcp_bypass(&cf, s).await } else { self.remove_mcp(&cf, s).await };
                match r {
                    Ok(()) => s.mcp_error.clear(),
                    Err(m) => {
                        (self.log)(&format!("phone access through Cloudflare: {m}"));
                        s.mcp_error = m;
                    }
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// Makes (or checks) the second Access app, on `<host>/mcp` only, with its bypass policy, after the login app:
    /// agents reach the MCP endpoint there with their own key, every other path keeps the email login. Ids are saved
    /// as soon as Cloudflare gives them, so turning off removes them even if a later call fails. Err: a plain message.
    async fn mcp_bypass(&self, cf: &Cloudflare, s: &mut CfSettings) -> Result<(), String> {
        let api = |what: &str, e: ApiError| {
            if e.status == 401 || e.status == 403 {
                format!("Cloudflare refused the key while {what} ({}); agents can't reach /mcp until it works. Make a new key on the board's key page.", e.message)
            } else {
                format!("Cloudflare failed while {what}: {}; agents can't reach /mcp until it works", e.message)
            }
        };
        if !s.mcp_policy_id.is_empty() && cf.refresh_mcp_policy(&s.account_id, &s.mcp_policy_id, &s.hostname).await.map_err(|e| api("checking the /mcp rule for agents", e))?.is_none() {
            s.mcp_policy_id.clear();
        }
        if s.mcp_policy_id.is_empty() {
            s.mcp_policy_id = cf.create_mcp_policy(&s.account_id, &s.hostname).await.map_err(|e| api("making the /mcp rule for agents", e))?;
            if s.mcp_policy_id.is_empty() {
                return Err("Cloudflare made the /mcp rule for agents but sent no id; agents can't reach /mcp until it works".into());
            }
            let _ = self.save(s).await;
        }
        if !s.mcp_app_id.is_empty() && cf.refresh_mcp_app(&s.account_id, &s.mcp_app_id, &s.hostname, &s.mcp_policy_id).await.map_err(|e| api("checking the /mcp rule for agents", e))?.is_none() {
            s.mcp_app_id.clear();
        }
        if s.mcp_app_id.is_empty() {
            s.mcp_app_id = cf.create_mcp_app(&s.account_id, &s.hostname, &s.mcp_policy_id).await.map_err(|e| {
                let mut m = api("making the /mcp rule for agents", e);
                m.push_str(&format!(". If another Access application already covers {}/mcp in Cloudflare, remove it.", s.hostname));
                m
            })?;
            let _ = self.save(s).await;
        }
        Ok(())
    }

    /// Removes the `/mcp` rule (its app, then its policy) once no remote agent is active. Ids are cleared as each part
    /// goes, so a failure retries only what is left. Err: a plain message.
    async fn remove_mcp(&self, cf: &Cloudflare, s: &mut CfSettings) -> Result<(), String> {
        let fail = |e: ApiError| format!("Cloudflare failed while removing the /mcp rule for agents: {}", e.message);
        if !s.mcp_app_id.is_empty() {
            cf.delete_app(&s.account_id, &s.mcp_app_id).await.map_err(fail)?;
            s.mcp_app_id.clear();
            let _ = self.save(s).await;
        }
        if !s.mcp_policy_id.is_empty() {
            cf.delete_policy(&s.account_id, &s.mcp_policy_id).await.map_err(fail)?;
            s.mcp_policy_id.clear();
            let _ = self.save(s).await;
        }
        Ok(())
    }

    /// Whether the saved `/mcp` rule matches the agents: made (and its last try worked) while one is active, absent
    /// (and no error left) while none is.
    fn mcp_in_step(&self, s: &CfSettings) -> bool {
        let made = !s.mcp_app_id.is_empty() && !s.mcp_policy_id.is_empty();
        let none = s.mcp_app_id.is_empty() && s.mcp_policy_id.is_empty();
        s.mcp_error.is_empty() && if self.wants_mcp() { made } else { none }
    }

    /// Brings the `/mcp` rule in step with the agents: made when one is active and it is missing, removed when none
    /// is and it exists. Called at the daemon's start (`keep_mcp_bypass`), after an agent is added or revoked, and by
    /// the setup's login stage. Nothing to do (Cloudflare off, not set up, or already in step): Ok, no Cloudflare
    /// call. Waits for a setup or another sync to finish; never holds a lock across a Cloudflare call (the `working`
    /// flag only keeps two of them from running at once). Err: the error, also saved as `mcpError`.
    pub async fn sync_mcp_bypass(self: &Arc<Self>) -> Result<(), String> {
        let s = self.settings();
        if !s.enabled || s.stage != STAGE_DONE || s.account_id.is_empty() || !valid_host(&s.hostname) || self.mcp_in_step(&s) {
            return Ok(());
        }
        let _w = self.begin_wait().await?;
        // Read again under the flag: a setup, turn-off or other sync may have just finished.
        let mut s = self.settings();
        if !s.enabled || s.stage != STAGE_DONE || s.account_id.is_empty() || self.mcp_in_step(&s) {
            return Ok(());
        }
        let want = self.wants_mcp();
        let r = match self.cloudflare() {
            None if want => Err("No Cloudflare key is saved, so the /mcp rule for agents can't be made. Save the key again.".to_string()),
            None => Err("No Cloudflare key is saved, so the /mcp rule for agents can't be removed. Save the key again.".to_string()),
            Some(cf) if want => self.mcp_bypass(&cf, &mut s).await,
            Some(cf) => self.remove_mcp(&cf, &mut s).await,
        };
        s.mcp_error = r.as_ref().err().cloned().unwrap_or_default();
        self.save(&s).await.map_err(|e| e.message)?;
        match &r {
            Ok(()) if want => (self.log)(&format!("phone access through Cloudflare: agents can reach https://{}/mcp with their key", s.hostname)),
            Ok(()) => (self.log)(&format!("phone access through Cloudflare: no remote agent is active, so https://{}/mcp keeps the email login", s.hostname)),
            Err(m) => (self.log)(&format!("phone access through Cloudflare: {m}")),
        }
        r
    }

    /// The daemon's start: `sync_mcp_bypass` now, then again after 1, 5 and 15 minutes and every hour while it
    /// fails (a few small Cloudflare calls each time); stops once it is in step or nothing needs doing.
    pub async fn keep_mcp_bypass(self: Arc<Self>) {
        let waits = [60u64, 300, 900];
        let mut tries = 0usize;
        while self.sync_mcp_bypass().await.is_err() {
            let wait = waits.get(tries).copied().unwrap_or(3600);
            tries += 1;
            tokio::time::sleep(Duration::from_secs(wait)).await;
        }
    }

    /// Changes who may open the board: the settings first (the gate follows at once), then the login rule.
    pub async fn set_emails(self: &Arc<Self>, emails: &[String]) -> Result<Option<String>, SetupError> {
        let emails = clean_emails(emails)?;
        let _w = self.begin()?;
        let mut s = self.settings();
        s.allowed_emails = emails;
        self.save(&s).await?;
        self.changed();
        if s.policy_id.is_empty() || s.account_id.is_empty() {
            return Ok(None);
        }
        let Some(cf) = self.cloudflare() else {
            return Ok(Some("Saved on this Mac, but no Cloudflare key is saved, so Cloudflare's email login still lists the old emails. Save the key and change the emails again.".into()));
        };
        match cf.update_policy(&s.account_id, &s.policy_id, &s.hostname, &s.allowed_emails).await {
            Ok(()) => Ok(None),
            Err(e) => Ok(Some(format!("Saved on this Mac, but Cloudflare's email login couldn't be changed: {}", e.message))),
        }
    }

    /// Turns phone access through Cloudflare off: the gate and connector stop first, then what the board made in
    /// Cloudflare is removed. Ok(Some(warning)) when something couldn't be removed (its id stays, so off again retries).
    pub async fn off(self: &Arc<Self>) -> Result<Option<String>, SetupError> {
        let _w = self.begin()?;
        let mut s = self.settings();
        s.enabled = false;
        self.save(&s).await?;
        self.changed();
        match &self.daemon {
            Some(d) => d.connector.stop(),
            None => {
                let root = self.root.clone();
                let _ = tokio::task::spawn_blocking(move || connector::stop_left_behind(&root)).await;
            }
        }
        let root = self.root.clone();
        let _ = tokio::task::spawn_blocking(move || connector::remove_token(&root)).await;
        // The address shared tickets are at goes with it. The daemon forgets its id once this is through (`share/address.rs`).
        let shared = crate::share::store::record_on_disk(&self.root).and_then(|a| a.dns_record_id);
        let made = !(shared.is_none() && s.app_id.is_empty() && s.policy_id.is_empty() && s.dns_record_id.is_empty() && s.tunnel_id.is_empty() && s.mcp_app_id.is_empty() && s.mcp_policy_id.is_empty());
        let mut warnings: Vec<String> = Vec::new();
        if made {
            match self.cloudflare() {
                None => warnings.push(
                    "No Cloudflare key is saved, so the address, email login and tunnel the board made are still in Cloudflare. Save the key and turn off again, or delete them in Cloudflare."
                        .into(),
                ),
                Some(cf) => {
                    let acc = s.account_id.clone();
                    let mut note = |what: &str, r: Result<(), ApiError>| match r {
                        Ok(()) => true,
                        Err(e) => {
                            warnings.push(format!("Couldn't remove the {what} from Cloudflare: {}", e.message));
                            false
                        }
                    };
                    if let Some(id) = &shared {
                        note("address for shared tickets", cf.delete_record(&s.zone_id, id).await);
                    }
                    // The `/mcp` rule first (app, then its policy), so the bypass never outlives the email login.
                    if !s.mcp_app_id.is_empty() && note("/mcp rule for agents", cf.delete_app(&acc, &s.mcp_app_id).await) {
                        s.mcp_app_id.clear();
                    }
                    if !s.mcp_policy_id.is_empty() && s.mcp_app_id.is_empty() && note("/mcp bypass policy", cf.delete_policy(&acc, &s.mcp_policy_id).await) {
                        s.mcp_policy_id.clear();
                    }
                    if !s.app_id.is_empty() && note("email login", cf.delete_app(&acc, &s.app_id).await) {
                        s.app_id.clear();
                        s.aud.clear();
                    }
                    if !s.policy_id.is_empty() && s.app_id.is_empty() && note("email rule", cf.delete_policy(&acc, &s.policy_id).await) {
                        s.policy_id.clear();
                    }
                    if !s.dns_record_id.is_empty() && note("address", cf.delete_record(&s.zone_id, &s.dns_record_id).await) {
                        s.dns_record_id.clear();
                    }
                    if !s.tunnel_id.is_empty() && note("tunnel", cf.delete_tunnel(&acc, &s.tunnel_id).await) {
                        s.tunnel_id.clear();
                    }
                }
            }
        }
        let warning = if warnings.is_empty() { None } else { Some(warnings.join(" ")) };
        match &warning {
            None => {
                s.stage.clear();
                s.error.clear();
                s.error_stage.clear();
                s.needs_you = false;
                s.aud.clear();
                s.mcp_error.clear();
            }
            Some(w) => {
                s.error = w.clone();
                s.error_stage = "off".into();
                s.needs_you = false;
            }
        }
        self.save(&s).await?;
        (self.log)(&format!("phone access through Cloudflare: turned off{}", if warning.is_some() { " (some parts are still in Cloudflare)" } else { "" }));
        Ok(warning)
    }

    /// Whether Cloudflare sees the connector (the tunnel's state), asked at most every 15 s and for 3 s.
    async fn tunnel_state(&self, s: &CfSettings) -> Option<String> {
        if s.stage != STAGE_DONE || s.tunnel_id.is_empty() || s.account_id.is_empty() {
            return None;
        }
        if let Some((at, id, st)) = &*self.tunnel_seen.lock()
            && *id == s.tunnel_id
            && at.elapsed() < TUNNEL_CACHE
        {
            return st.clone();
        }
        let cf = self.cloudflare()?;
        let st = match tokio::time::timeout(STATUS_TIMEOUT, cf.tunnel_status(&s.account_id, &s.tunnel_id)).await {
            Ok(Ok(Some(st))) => Some(st),
            Ok(Ok(None)) => Some("missing".to_string()),
            _ => None,
        };
        *self.tunnel_seen.lock() = Some((Instant::now(), s.tunnel_id.clone(), st.clone()));
        st
    }

    /// Everything the Phone access window and `ckanban remote cloudflare status` show. Never holds the key or token.
    pub async fn status(&self) -> Value {
        let s = self.settings();
        let working = self.working.load(Ordering::SeqCst);
        let key = self.key_saved();
        let done = s.stage == STAGE_DONE;
        let at = if done { STAGES.len() } else if s.stage.is_empty() { 0 } else { stage_index(&s.stage) };
        let started = !s.stage.is_empty();
        let connector_running = self.daemon.as_ref().map(|d| d.connector.running());
        let connector_problem = self.daemon.as_ref().map(|d| d.connector.problem()).filter(|p| !p.is_empty());
        let stages: Vec<Value> = STAGES
            .iter()
            .enumerate()
            .map(|(i, (id, label))| {
                let mut m = Map::new();
                m.insert("id".into(), json!(id));
                m.insert("label".into(), json!(label));
                let (state, message): (&str, Option<String>) = if *id == "key" && !key {
                    ("needsYou", Some("No Cloudflare key is saved. Open the key page, press Create, and paste the key here.".into()))
                } else if *id == "connector" && done && s.enabled && connector_running == Some(false) {
                    ("failed", Some(connector_problem.clone().unwrap_or_else(|| "The connector isn't running yet; the board starts it within a few seconds".into())))
                } else if i < at || (*id == "key" && key && !started) {
                    ("done", None)
                } else if i == at && started {
                    if working {
                        ("working", None)
                    } else if s.error_stage == *id {
                        (if s.needs_you { "needsYou" } else { "failed" }, Some(s.error.clone()))
                    } else {
                        ("todo", None)
                    }
                } else {
                    ("todo", None)
                };
                m.insert("state".into(), json!(state));
                m.insert("message".into(), message.map(Value::String).unwrap_or(Value::Null));
                if *id == "key" {
                    m.insert("link".into(), json!(key_page_url()));
                } else if *id == "zeroTrust" {
                    m.insert("link".into(), json!(ZERO_TRUST_URL));
                }
                Value::Object(m)
            })
            .collect();
        let tunnel = if s.enabled { self.tunnel_state(&s).await } else { None };
        let connected = tunnel.as_deref().map(|t| t == "healthy" || t == "degraded");
        let host = Some(s.hostname.clone()).filter(|h| !h.is_empty());
        json!({
            "enabled": s.enabled && done,
            "ready": s.ready(),
            "stage": if s.stage.is_empty() { Value::Null } else { json!(s.stage) },
            "working": working,
            "hostname": host,
            "url": host.as_ref().map(|h| format!("https://{h}")),
            // The QR code of the address for the Phone access window, only while on (small, made on this Mac).
            "qrSvg": host.as_ref().filter(|_| s.enabled && done).map(|h| crate::outside::phone::qr_svg(&format!("https://{h}"))),
            "allowedEmails": s.allowed_emails,
            "teamDomain": Some(s.team_domain.clone()).filter(|t| !t.is_empty()),
            "keySaved": key,
            "keyUrl": key_page_url(),
            "error": Some(s.error.clone()).filter(|e| !e.is_empty()),
            // The `/mcp` rule for agents (their own key instead of the email login): made, and why not when it failed.
            "mcpBypass": s.enabled && done && !s.mcp_app_id.is_empty(),
            "mcpError": Some(s.mcp_error.clone()).filter(|e| !e.is_empty()),
            "lastVisit": if s.enabled { settings::last_visit(&self.root) } else { None },
            "gate": self.daemon.as_ref().map(|d| (d.gate_running)()),
            "gatePort": self.gate_port,
            "connector": connector_running.map(|r| if r { "running" } else { "stopped" }),
            "tunnel": tunnel,
            "connected": connected,
            "stages": stages,
        })
    }

    /// `/api/remote/cloudflare[/...]`. Reading the status is open like `GET /api/remote` (it holds no secret); every
    /// change is the user's only, on this Mac's own port, never from a board run or through either phone port.
    pub async fn answer(self: &Arc<Self>, c: &Call<'_>) -> Option<Answer> {
        let rest: Vec<&str> = c.parts.iter().skip(2).map(String::as_str).collect();
        let route = (c.method, rest.as_slice());
        if !matches!(route, ("GET", []) | ("POST", ["key"]) | ("DELETE", ["key"]) | ("POST", ["setup"]) | ("POST", ["emails"]) | ("POST", ["off"])) {
            return None;
        }
        if c.method == "GET" {
            return Some(Answer::Json(200, self.status().await));
        }
        if !c.local {
            return Some(Answer::error(403, "phone access can only be changed on this Mac"));
        }
        if c.from_run {
            return Some(Answer::error(403, "board runs can't change phone access"));
        }
        if let Err(a) = (c.user)("change phone access") {
            return Some(a);
        }
        let body = if c.method == "POST" && rest != ["off"] {
            match crate::outside::body_json(c.body) {
                Ok(b) => b,
                Err(a) => return Some(a),
            }
        } else {
            Value::Null
        };
        let list = |k: &str| -> Option<Vec<String>> { body.get(k)?.as_array()?.iter().map(|v| v.as_str().map(str::to_string)).collect() };
        let with = |mut v: Value, warning: Option<String>| {
            if let (Some(w), Some(m)) = (warning, v.as_object_mut()) {
                m.insert("warning".into(), Value::String(w));
            }
            v
        };
        let done = |r: Result<Option<String>, SetupError>, st: Value| match r {
            Ok(w) => Answer::Json(200, with(st, w)),
            Err(e) => Answer::error(e.status, e.message),
        };
        Some(match route {
            ("POST", ["key"]) => {
                let Some(key) = body.get("key").and_then(Value::as_str) else { return Some(Answer::error(400, "key must be a string")) };
                match self.save_key(key).await {
                    Ok(()) => Answer::Json(200, self.status().await),
                    Err(e) => Answer::error(e.status, e.message),
                }
            }
            ("DELETE", ["key"]) => {
                let _ = self.forget_key().await;
                Answer::Json(200, self.status().await)
            }
            ("POST", ["setup"]) => {
                let Some(host) = body.get("hostname").and_then(Value::as_str) else { return Some(Answer::error(400, "hostname must be a string")) };
                let Some(emails) = list("emails") else { return Some(Answer::error(400, "emails must be a list of strings")) };
                match self.prepare(host, &emails) {
                    Ok(w) => {
                        let me = self.clone();
                        // The steps can take minutes (installing cloudflared): they run on, the window reads the status.
                        tokio::spawn(async move {
                            me.run(w, &|_: &str| {}).await;
                        });
                        Answer::Json(202, self.status().await)
                    }
                    Err(e) => Answer::error(e.status, e.message),
                }
            }
            ("POST", ["emails"]) => {
                let Some(emails) = list("emails") else { return Some(Answer::error(400, "emails must be a list of strings")) };
                let r = self.set_emails(&emails).await;
                done(r, self.status().await)
            }
            _ => {
                let r = self.off().await;
                done(r, self.status().await)
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outside::cloudflare::api::Http;
    use futures_util::FutureExt;
    use futures_util::future::BoxFuture;
    use std::collections::HashMap;
    use std::os::unix::fs::PermissionsExt;

    const KEY: &str = "good-key-0123456789abcdefXYZ";
    const ACC: &str = "acc1";
    const TEAM: &str = "spring-boat-13da.cloudflareaccess.com";

    /// An in-memory Cloudflare: zones, the Zero Trust team, tunnels, DNS records, policies and Access apps.
    #[derive(Default)]
    struct World {
        zones: Vec<(String, String, String)>,
        org: Option<String>,
        tunnels: HashMap<String, (String, bool)>,
        configs: HashMap<String, Value>,
        records: Vec<(String, String, String, String)>,
        policies: HashMap<String, Value>,
        apps: HashMap<String, (Value, String)>,
        /// "METHOD /path-start" -> (status, message): that call fails (once when `once`).
        fail: Vec<(String, u16, String, bool)>,
        /// Making an Access app on a `/mcp` path fails with this status (a key without the permission, say).
        fail_mcp_app: Option<u16>,
        calls: Vec<String>,
        next: u32,
    }

    struct Fake {
        w: Arc<Mutex<World>>,
        key: String,
    }

    fn e(status: u16, m: &str) -> ApiError {
        ApiError { status, message: m.into() }
    }

    impl World {
        fn id(&mut self, p: &str) -> String {
            self.next += 1;
            format!("{p}{}", self.next)
        }

        fn answer(&mut self, key: &str, method: &str, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
            let line = format!("{method} {path}");
            self.calls.push(line.clone());
            if let Some(i) = self.fail.iter().position(|(p, ..)| line.starts_with(p.as_str())) {
                let (_, st, m, once) = self.fail[i].clone();
                if once {
                    self.fail.remove(i);
                }
                return Err(e(st, &m));
            }
            if key != KEY {
                return Err(e(401, "Invalid API Token"));
            }
            let (p, q) = path.split_once('?').unwrap_or((path, ""));
            let query: HashMap<String, String> = url::form_urlencoded::parse(q.as_bytes()).into_owned().collect();
            let seg: Vec<&str> = p.trim_start_matches('/').split('/').collect();
            let b = body.unwrap_or(Value::Null);
            match (method, seg.as_slice()) {
                ("GET", ["user", "tokens", "verify"]) => Ok(json!({"id": "tok", "status": "active"})),
                ("GET", ["zones"]) => Ok(Value::Array(
                    self.zones.iter().filter(|z| query.get("name") == Some(&z.1)).map(|z| json!({"id": z.0, "name": z.1, "status": z.2, "account": {"id": ACC}})).collect(),
                )),
                ("GET", ["accounts", _, "access", "organizations"]) => match &self.org {
                    Some(d) => Ok(json!({"auth_domain": d, "name": "team"})),
                    None => Err(e(404, "access.api.error.not_found: organization not found")),
                },
                ("GET", ["accounts", _, "cfd_tunnel"]) => Ok(Value::Array(
                    self.tunnels.iter().filter(|(_, (n, del))| !del && query.get("name") == Some(n)).map(|(id, (n, _))| json!({"id": id, "name": n, "deleted_at": null})).collect(),
                )),
                ("POST", ["accounts", _, "cfd_tunnel"]) => {
                    assert_eq!(b["config_src"], json!("cloudflare"));
                    let id = self.id("tun");
                    self.tunnels.insert(id.clone(), (b["name"].as_str().unwrap().into(), false));
                    Ok(json!({"id": id, "name": b["name"]}))
                }
                ("GET", ["accounts", _, "cfd_tunnel", id]) => match self.tunnels.get(*id) {
                    Some((_, false)) => Ok(json!({"id": id, "status": "healthy", "deleted_at": null})),
                    _ => Err(e(404, "tunnel not found")),
                },
                ("PUT", ["accounts", _, "cfd_tunnel", id, "configurations"]) => {
                    self.configs.insert(id.to_string(), b);
                    Ok(json!({}))
                }
                ("GET", ["accounts", _, "cfd_tunnel", id, "token"]) => Ok(json!(format!("tunnel-token-of-{id}"))),
                ("DELETE", ["accounts", _, "cfd_tunnel", id, "connections"]) => {
                    if self.tunnels.contains_key(*id) { Ok(Value::Null) } else { Err(e(404, "not found")) }
                }
                ("DELETE", ["accounts", _, "cfd_tunnel", id]) => match self.tunnels.get_mut(*id) {
                    Some(t) => {
                        t.1 = true;
                        Ok(json!({}))
                    }
                    None => Err(e(404, "not found")),
                },
                ("GET", ["zones", z, "dns_records"]) => Ok(Value::Array(
                    self.records
                        .iter()
                        .filter(|r| r.1 == *z && query.get("name") == Some(&r.2))
                        .map(|r| json!({"id": r.0, "name": r.2, "type": r.3.split(' ').next().unwrap(), "content": r.3.split(' ').nth(1).unwrap()}))
                        .collect(),
                )),
                ("POST", ["zones", z, "dns_records"]) => {
                    assert_eq!(b["proxied"], json!(true));
                    let id = self.id("rec");
                    self.records.push((id.clone(), z.to_string(), b["name"].as_str().unwrap().into(), format!("{} {}", b["type"].as_str().unwrap(), b["content"].as_str().unwrap())));
                    Ok(json!({"id": id}))
                }
                ("DELETE", ["zones", _, "dns_records", id]) => {
                    let before = self.records.len();
                    self.records.retain(|r| r.0 != *id);
                    if self.records.len() < before { Ok(json!({"id": id})) } else { Err(e(404, "not found")) }
                }
                ("POST", ["accounts", _, "access", "policies"]) => {
                    let id = self.id("pol");
                    self.policies.insert(id.clone(), b);
                    Ok(json!({"id": id}))
                }
                ("PUT", ["accounts", _, "access", "policies", id]) => match self.policies.get_mut(*id) {
                    Some(p) => {
                        *p = b;
                        Ok(json!({"id": id}))
                    }
                    None => Err(e(404, "not found")),
                },
                ("DELETE", ["accounts", _, "access", "policies", id]) => self.policies.remove(*id).map(|_| json!({})).ok_or_else(|| e(404, "not found")),
                ("POST", ["accounts", _, "access", "apps"]) => {
                    if let Some(st) = self.fail_mcp_app.filter(|_| b["domain"].as_str().is_some_and(|d| d.ends_with("/mcp"))) {
                        return Err(e(st, "Authentication error"));
                    }
                    let id = self.id("app");
                    let aud = format!("aud-{id}");
                    self.apps.insert(id.clone(), (b, aud.clone()));
                    Ok(json!({"id": id, "aud": aud}))
                }
                ("PUT", ["accounts", _, "access", "apps", id]) => match self.apps.get_mut(*id) {
                    Some(a) => {
                        a.0 = b;
                        Ok(json!({"id": id, "aud": a.1}))
                    }
                    None => Err(e(404, "not found")),
                },
                ("DELETE", ["accounts", _, "access", "apps", id]) => self.apps.remove(*id).map(|_| json!({})).ok_or_else(|| e(404, "not found")),
                _ => panic!("unexpected call {line}"),
            }
        }
    }

    impl Http for Fake {
        fn call(&self, method: &str, path: &str, body: Option<Value>) -> BoxFuture<'static, Result<Value, ApiError>> {
            let r = self.w.lock().answer(&self.key, method, path, body);
            async move { r }.boxed()
        }
    }

    struct T {
        root: PathBuf,
        w: Arc<Mutex<World>>,
        setup: Arc<CfSetup>,
        logs: Arc<Mutex<Vec<String>>>,
        installs: Arc<Mutex<u32>>,
        /// Whether a remote agent is active (true unless a test says otherwise).
        agents: Arc<AtomicBool>,
    }

    impl Drop for T {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn world() -> World {
        World { zones: vec![("zone1".into(), "ckanban.dev".into(), "active".into())], org: Some(TEAM.into()), ..Default::default() }
    }

    fn t(tag: &str, w: World) -> T {
        let root = std::env::temp_dir().join(format!("ck-cf-setup-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let w = Arc::new(Mutex::new(w));
        let w2 = w.clone();
        let connect: Connect = Arc::new(move |key: &str| -> Arc<dyn Http> { Arc::new(Fake { w: w2.clone(), key: key.into() }) });
        let installs = Arc::new(Mutex::new(0u32));
        let i2 = installs.clone();
        let install: Install = Arc::new(move |_root: PathBuf| {
            *i2.lock() += 1;
            async { Ok(PathBuf::from("/opt/homebrew/bin/cloudflared")) }.boxed()
        });
        let logs = Arc::new(Mutex::new(Vec::new()));
        let l2 = logs.clone();
        let file = Arc::new(SettingsFile::new(&root));
        let setup = CfSetup::new(root.clone(), 7779, file, connect, install, None, Arc::new(move |s: &str| l2.lock().push(s.to_string())));
        let agents = Arc::new(AtomicBool::new(true));
        let a2 = agents.clone();
        setup.set_agents(Arc::new(move || a2.load(Ordering::SeqCst)));
        T { root, w, setup, logs, installs, agents }
    }

    impl T {
        async fn run(&self, host: &str, emails: &[&str]) -> Result<CfSettings, SetupError> {
            let emails: Vec<String> = emails.iter().map(|s| s.to_string()).collect();
            let w = self.setup.prepare(host, &emails)?;
            Ok(self.setup.run(w, &|_: &str| {}).await)
        }

        fn stage_states(&self, st: &Value) -> Vec<String> {
            st["stages"].as_array().unwrap().iter().map(|s| format!("{}:{}", s["id"].as_str().unwrap(), s["state"].as_str().unwrap())).collect()
        }

        /// Neither the key nor the tunnel token is in the status, the logs, or the settings file.
        async fn no_secrets(&self) {
            let st = self.setup.status().await.to_string();
            let logs = self.logs.lock().join("\n");
            let file = std::fs::read_to_string(settings::settings_path(&self.root)).unwrap_or_default();
            for text in [&st, &logs, &file] {
                assert!(!text.contains(KEY), "key leaked: {text}");
                assert!(!text.contains("tunnel-token-of"), "tunnel token leaked: {text}");
            }
        }
    }

    #[tokio::test]
    async fn every_step_from_nothing_to_on() {
        let t = t("full", world());
        t.setup.save_key(KEY).await.unwrap();
        assert_eq!(std::fs::metadata(settings::key_path(&t.root)).unwrap().permissions().mode() & 0o777, 0o600);
        let s = t.run("https://Leo.ckanban.dev/", &["Leo@Example.com", "leo@example.com", " b@c.de "]).await.unwrap();
        assert_eq!(s.error, "");
        assert!(s.ready(), "{s:?}");
        assert_eq!((s.hostname.as_str(), s.team_domain.as_str(), s.zone_name.as_str()), ("leo.ckanban.dev", TEAM, "ckanban.dev"));
        assert_eq!(s.allowed_emails, vec!["Leo@Example.com", "b@c.de"]);
        assert_eq!(s.tunnel_name, "ckanban-leo-ckanban-dev");
        let w = t.w.lock();
        // The tunnel goes to the gate port only, with a 404 for everything else.
        assert_eq!(
            w.configs[&s.tunnel_id],
            json!({"config": {"ingress": [{"hostname": "leo.ckanban.dev", "service": "http://127.0.0.1:7779"}, {"service": "http_status:404"}]}})
        );
        assert_eq!(w.records, vec![(s.dns_record_id.clone(), "zone1".into(), "leo.ckanban.dev".into(), format!("CNAME {}.cfargotunnel.com", s.tunnel_id))]);
        assert_eq!(w.policies[&s.policy_id]["include"], json!([{"email": {"email": "Leo@Example.com"}}, {"email": {"email": "b@c.de"}}]));
        let (app, aud) = &w.apps[&s.app_id];
        assert_eq!((app["domain"].clone(), app["type"].clone(), app["policies"][0]["id"].clone()), (json!("leo.ckanban.dev"), json!("self_hosted"), json!(s.policy_id)));
        assert_eq!(&s.aud, aud);
        // The `/mcp` rule: its own app on the two /mcp paths only, with a bypass policy for everyone.
        let (mcp, _) = &w.apps[&s.mcp_app_id];
        assert_eq!(mcp["destinations"], json!([{"type": "public", "uri": "leo.ckanban.dev/mcp"}, {"type": "public", "uri": "leo.ckanban.dev/mcp/*"}]));
        assert_eq!((mcp["domain"].clone(), mcp["policies"][0]["id"].clone()), (json!("leo.ckanban.dev/mcp"), json!(s.mcp_policy_id)));
        assert_eq!((w.policies[&s.mcp_policy_id]["decision"].clone(), w.policies[&s.mcp_policy_id]["include"].clone()), (json!("bypass"), json!([{"everyone": {}}])));
        assert_eq!(w.apps.len(), 2);
        drop(w);
        assert_eq!(connector::read_token(&t.root).unwrap(), format!("tunnel-token-of-{}", s.tunnel_id));
        let st = t.setup.status().await;
        assert!(t.stage_states(&st).iter().all(|x| x.ends_with(":done")), "{st}");
        assert_eq!((st["enabled"].clone(), st["keySaved"].clone(), st["connected"].clone(), st["tunnel"].clone()), (json!(true), json!(true), json!(true), json!("healthy")));
        assert_eq!(st["url"], json!("https://leo.ckanban.dev"));
        assert_eq!((st["mcpBypass"].clone(), st["mcpError"].clone()), (json!(true), Value::Null));
        assert!(st["qrSvg"].as_str().unwrap().starts_with("<svg"), "{st}");
        t.no_secrets().await;
        // Already on: a second setup for the same address is refused (emails are changed on their own).
        assert_eq!(t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap_err().status, 409);
        // Another address while Cloudflare holds the first: turn off first.
        let e = t.run("other.ckanban.dev", &["a@b.cd"]).await.unwrap_err();
        assert_eq!((e.status, e.message.contains("Turn it off first")), (409, true));
    }

    #[tokio::test]
    async fn a_missing_key_then_zero_trust_need_the_user_and_the_setup_resumes_where_it_stopped() {
        let mut w = world();
        w.org = None;
        let t = t("resume", w);
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert_eq!((s.stage.as_str(), s.error_stage.as_str(), s.needs_you), ("key", "key", true));
        let st = t.setup.status().await;
        assert_eq!(t.stage_states(&st)[0], "key:needsYou");
        assert!(st["stages"][0]["link"].as_str().unwrap().contains("permissionGroupKeys="));
        // A key Cloudflare refuses is not saved.
        assert_eq!(t.setup.save_key("bad-key-0123456789abcdefXYZ").await.unwrap_err().status, 400);
        assert!(!t.setup.key_saved());
        assert_eq!(t.setup.save_key("short").await.unwrap_err().status, 400);
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert_eq!((s.stage.as_str(), s.needs_you), ("zeroTrust", true));
        assert!(s.error.contains("Free plan") && s.error.contains("card"), "{}", s.error);
        let st = t.setup.status().await;
        assert_eq!(t.stage_states(&st)[..3], ["key:done", "domain:done", "zeroTrust:needsYou"]);
        assert_eq!((st["enabled"].clone(), st["qrSvg"].clone()), (json!(false), Value::Null));
        // Activated: the run starts at the Zero Trust step, not from the start.
        t.w.lock().org = Some(TEAM.into());
        let zone_calls = t.w.lock().calls.iter().filter(|c| c.starts_with("GET /zones?")).count();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(s.ready(), "{s:?}");
        assert_eq!(t.w.lock().calls.iter().filter(|c| c.starts_with("GET /zones?")).count(), zone_calls);
        t.no_secrets().await;
    }

    #[tokio::test]
    async fn a_failed_step_resumes_without_making_things_twice() {
        let mut w = world();
        w.fail.push(("POST /accounts/acc1/access/apps".into(), 500, "internal error".into(), true));
        let t = t("fail", w);
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert_eq!((s.stage.as_str(), s.needs_you), ("login", false));
        assert!(s.error.starts_with("Cloudflare failed while making the login rule: internal error"), "{}", s.error);
        assert!(!s.ready());
        let st = t.setup.status().await;
        assert_eq!(t.stage_states(&st)[6], "login:failed");
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(s.ready());
        let w = t.w.lock();
        assert_eq!((w.tunnels.len(), w.records.len(), w.policies.len(), w.apps.len()), (1, 1, 2, 2));
        assert_eq!(*t.installs.lock(), 1);
    }

    #[tokio::test]
    async fn a_record_the_board_didnt_make_is_never_overwritten_and_off_undoes_a_half_done_setup() {
        let mut w = world();
        w.records.push(("theirs".into(), "zone1".into(), "leo.ckanban.dev".into(), "A 192.0.2.1".into()));
        let t = t("refuse", w);
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert_eq!((s.stage.as_str(), s.needs_you), ("address", true));
        assert!(s.error.contains("already has a DNS record (A to 192.0.2.1) that the board didn't make"), "{}", s.error);
        assert!(!t.w.lock().calls.iter().any(|c| c.starts_with("POST /zones") || c.starts_with("PUT /zones")));
        assert!(!s.tunnel_id.is_empty());
        // Off from here removes the tunnel the board made and leaves their record.
        assert_eq!(t.setup.off().await.unwrap(), None);
        let w = t.w.lock();
        assert!(w.tunnels.values().all(|(_, deleted)| *deleted));
        assert_eq!(w.records.len(), 1);
        drop(w);
        let s = t.setup.settings();
        assert_eq!((s.stage.as_str(), s.tunnel_id.as_str(), s.enabled), ("", "", false));
        assert!(connector::read_token(&t.root).is_none());
    }

    #[tokio::test]
    async fn a_tunnel_with_the_boards_name_it_didnt_make_is_never_taken_over() {
        let mut w = world();
        w.tunnels.insert("users-own".into(), ("ckanban-leo-ckanban-dev".into(), false));
        let t = t("theirtunnel", w);
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(s.ready(), "{s:?}");
        assert_ne!(s.tunnel_id, "users-own");
        assert!(s.tunnel_name.starts_with("ckanban-leo-ckanban-dev-") && s.tunnel_name.len() == "ckanban-leo-ckanban-dev-".len() + 6, "{}", s.tunnel_name);
        assert!(!t.w.lock().configs.contains_key("users-own"), "their tunnel's routes are left alone");
        assert_eq!(t.setup.off().await.unwrap(), None);
        let w = t.w.lock();
        assert_eq!(w.tunnels["users-own"], ("ckanban-leo-ckanban-dev".to_string(), false), "their tunnel isn't deleted");
        assert!(w.tunnels[&s.tunnel_id].1, "the board's own is");
    }

    #[tokio::test]
    async fn off_removes_what_the_board_made_and_retries_what_failed() {
        let t = t("off", world());
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(s.ready());
        t.w.lock().fail.push((format!("DELETE /accounts/acc1/access/apps/{}", s.app_id), 500, "busy".into(), true));
        let warning = t.setup.off().await.unwrap().unwrap();
        assert!(warning.contains("Couldn't remove the email login from Cloudflare: busy"), "{warning}");
        let half = t.setup.settings();
        assert!(!half.enabled && !half.ready());
        assert_eq!(half.app_id, s.app_id);
        // The policy stays while its app does; the address and tunnel are gone.
        assert_eq!(half.policy_id, s.policy_id);
        assert_eq!((half.dns_record_id.as_str(), half.tunnel_id.as_str()), ("", ""));
        assert_eq!(t.setup.status().await["error"], json!(warning));
        assert_eq!(t.setup.off().await.unwrap(), None);
        let w = t.w.lock();
        assert!(w.apps.is_empty() && w.policies.is_empty() && w.records.is_empty());
        drop(w);
        // The key stays unless forgotten.
        assert!(t.setup.key_saved());
        t.setup.forget_key().await.unwrap();
        assert!(!t.setup.key_saved());
    }

    #[tokio::test]
    async fn the_mcp_rule_failing_keeps_cloudflare_working_and_is_made_later() {
        let mut w = world();
        w.fail_mcp_app = Some(403);
        let t = t("mcpfail", w);
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(s.ready() && s.error.is_empty(), "{s:?}");
        assert!(s.mcp_error.contains("refused the key while making the /mcp rule for agents"), "{}", s.mcp_error);
        // The policy made before the failure is saved, so it is reused (and turn-off would remove it).
        assert!(!s.mcp_policy_id.is_empty() && s.mcp_app_id.is_empty());
        let st = t.setup.status().await;
        assert_eq!((st["enabled"].clone(), st["mcpBypass"].clone()), (json!(true), json!(false)));
        assert_eq!(st["mcpError"], json!(s.mcp_error));
        // Still failing: Err, the error stays.
        assert!(t.setup.sync_mcp_bypass().await.is_err());
        t.w.lock().fail_mcp_app = None;
        t.setup.sync_mcp_bypass().await.unwrap();
        let s2 = t.setup.settings();
        assert_eq!((s2.mcp_policy_id.as_str(), s2.mcp_error.as_str()), (s.mcp_policy_id.as_str(), ""));
        assert!(!s2.mcp_app_id.is_empty());
        let w = t.w.lock();
        assert_eq!((w.policies.len(), w.apps.len()), (2, 2));
        drop(w);
        assert_eq!(t.setup.status().await["mcpBypass"], json!(true));
        t.no_secrets().await;
    }

    #[tokio::test]
    async fn a_board_set_up_before_the_mcp_rule_gets_it_once_and_off_removes_it() {
        let t = t("mcplater", world());
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        // As leo.ckanban.dev was before: set up, no /mcp rule saved and none in Cloudflare.
        {
            let mut w = t.w.lock();
            w.apps.remove(&s.mcp_app_id);
            w.policies.remove(&s.mcp_policy_id);
        }
        let mut old = s.clone();
        old.mcp_app_id.clear();
        old.mcp_policy_id.clear();
        settings::write(&t.root, &old).unwrap();
        t.setup.clone().keep_mcp_bypass().await;
        let s = t.setup.settings();
        assert!(s.ready() && !s.mcp_app_id.is_empty() && !s.mcp_policy_id.is_empty() && s.mcp_error.is_empty(), "{s:?}");
        // The email login app and its policy are left as they were.
        assert_eq!((s.app_id.as_str(), s.policy_id.as_str(), s.aud.as_str()), (old.app_id.as_str(), old.policy_id.as_str(), old.aud.as_str()));
        assert_eq!(t.w.lock().apps[&s.mcp_app_id].0["domain"], json!("leo.ckanban.dev/mcp"));
        // Made: later starts call Cloudflare no more.
        let calls = t.w.lock().calls.len();
        t.setup.sync_mcp_bypass().await.unwrap();
        assert_eq!(t.w.lock().calls.len(), calls);
        // Off removes the /mcp app, then its policy; a failure keeps the id and turning off again retries.
        t.w.lock().fail.push((format!("DELETE /accounts/acc1/access/apps/{}", s.mcp_app_id), 500, "busy".into(), true));
        let warning = t.setup.off().await.unwrap().unwrap();
        assert!(warning.contains("Couldn't remove the /mcp rule for agents from Cloudflare: busy"), "{warning}");
        let half = t.setup.settings();
        assert_eq!((half.mcp_app_id.as_str(), half.mcp_policy_id.as_str()), (s.mcp_app_id.as_str(), s.mcp_policy_id.as_str()));
        // Off: nothing to make.
        let calls = t.w.lock().calls.len();
        t.setup.sync_mcp_bypass().await.unwrap();
        assert_eq!(t.w.lock().calls.len(), calls);
        assert_eq!(t.setup.off().await.unwrap(), None);
        let w = t.w.lock();
        assert!(w.apps.is_empty() && w.policies.is_empty(), "{:?} {:?}", w.apps.keys().collect::<Vec<_>>(), w.policies.keys().collect::<Vec<_>>());
        let app_del = w.calls.iter().rposition(|c| c == &format!("DELETE /accounts/acc1/access/apps/{}", s.mcp_app_id)).unwrap();
        let pol_del = w.calls.iter().rposition(|c| c == &format!("DELETE /accounts/acc1/access/policies/{}", s.mcp_policy_id)).unwrap();
        assert!(app_del < pol_del);
        drop(w);
        let s = t.setup.settings();
        assert_eq!((s.mcp_app_id.as_str(), s.mcp_policy_id.as_str(), s.mcp_error.as_str()), ("", "", ""));
    }

    #[tokio::test]
    async fn the_mcp_rule_exists_only_while_an_agent_is_active() {
        let t = t("mcpagents", world());
        t.agents.store(false, Ordering::SeqCst);
        t.setup.save_key(KEY).await.unwrap();
        // No agent: the setup makes the email login only, and /mcp stays behind it.
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(s.ready() && s.mcp_app_id.is_empty() && s.mcp_policy_id.is_empty() && s.mcp_error.is_empty(), "{s:?}");
        {
            let w = t.w.lock();
            assert_eq!((w.apps.len(), w.policies.len()), (1, 1));
        }
        assert_eq!(t.setup.status().await["mcpBypass"], json!(false));
        // Nothing to do: no Cloudflare call.
        let calls = t.w.lock().calls.len();
        t.setup.sync_mcp_bypass().await.unwrap();
        assert_eq!(t.w.lock().calls.len(), calls);
        // The first agent: the rule is made.
        t.agents.store(true, Ordering::SeqCst);
        t.setup.sync_mcp_bypass().await.unwrap();
        let s = t.setup.settings();
        assert!(!s.mcp_app_id.is_empty() && !s.mcp_policy_id.is_empty() && s.mcp_error.is_empty(), "{s:?}");
        assert_eq!(t.w.lock().apps[&s.mcp_app_id].0["domain"], json!("leo.ckanban.dev/mcp"));
        assert_eq!(crate::remote_agents::api::address_fields(true, true, &s.mcp_error, true), (true, None));
        // A second agent: already made, no call.
        let calls = t.w.lock().calls.len();
        t.setup.sync_mcp_bypass().await.unwrap();
        assert_eq!(t.w.lock().calls.len(), calls);
        // The last one revoked: the app goes, then its policy; the email login stays.
        t.agents.store(false, Ordering::SeqCst);
        t.setup.sync_mcp_bypass().await.unwrap();
        let s2 = t.setup.settings();
        assert_eq!((s2.mcp_app_id.as_str(), s2.mcp_policy_id.as_str(), s2.mcp_error.as_str()), ("", "", ""));
        let w = t.w.lock();
        assert_eq!((w.apps.len(), w.policies.len()), (1, 1));
        assert!(w.apps.contains_key(&s2.app_id) && w.policies.contains_key(&s2.policy_id));
        let app_del = w.calls.iter().position(|c| c == &format!("DELETE /accounts/acc1/access/apps/{}", s.mcp_app_id)).unwrap();
        let pol_del = w.calls.iter().position(|c| c == &format!("DELETE /accounts/acc1/access/policies/{}", s.mcp_policy_id)).unwrap();
        assert!(app_del < pol_del);
        drop(w);
        assert_eq!(t.setup.status().await["mcpBypass"], json!(false));
    }

    #[tokio::test]
    async fn the_start_removes_a_rule_left_with_no_agent_and_retries_a_failed_removal() {
        // As the live board after its last start: the rule made, no agent yet.
        let t = t("mcpstart", world());
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert!(!s.mcp_app_id.is_empty());
        t.agents.store(false, Ordering::SeqCst);
        // Removing fails once: the ids stay, the error is saved, and the next try finishes.
        t.w.lock().fail.push((format!("DELETE /accounts/acc1/access/apps/{}", s.mcp_app_id), 500, "busy".into(), true));
        let e = t.setup.sync_mcp_bypass().await.unwrap_err();
        assert!(e.contains("removing the /mcp rule for agents: busy"), "{e}");
        let half = t.setup.settings();
        assert_eq!((half.mcp_app_id.as_str(), half.mcp_error.as_str()), (s.mcp_app_id.as_str(), e.as_str()));
        // A removal failure isn't shown as "not opened yet": no agent waits for the address.
        assert_eq!(crate::remote_agents::api::address_fields(true, true, &half.mcp_error, false), (false, None));
        t.setup.clone().keep_mcp_bypass().await;
        let s2 = t.setup.settings();
        assert_eq!((s2.mcp_app_id.as_str(), s2.mcp_policy_id.as_str(), s2.mcp_error.as_str()), ("", "", ""));
        {
            let w = t.w.lock();
            assert_eq!((w.apps.len(), w.policies.len()), (1, 1));
        }
        // And an agent made while Cloudflare was off is opened at the next start.
        t.agents.store(true, Ordering::SeqCst);
        t.setup.clone().keep_mcp_bypass().await;
        assert!(!t.setup.settings().mcp_app_id.is_empty());
    }

    #[tokio::test]
    async fn a_failed_open_keeps_the_error_for_the_list_and_the_next_add_retries() {
        let t = t("mcpaddfail", world());
        t.agents.store(false, Ordering::SeqCst);
        t.setup.save_key(KEY).await.unwrap();
        t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        // The first agent is added while Cloudflare refuses: Err, saved as the error the list shows.
        t.agents.store(true, Ordering::SeqCst);
        t.w.lock().fail_mcp_app = Some(500);
        let e = t.setup.sync_mcp_bypass().await.unwrap_err();
        let s = t.setup.settings();
        assert_eq!(s.mcp_error, e);
        assert!(s.mcp_app_id.is_empty());
        let (ready, error) = crate::remote_agents::api::address_fields(true, !s.mcp_app_id.is_empty(), &s.mcp_error, true);
        assert_eq!((ready, error.as_deref()), (false, Some(e.as_str())));
        // The next add (or start) tries again and clears it.
        t.w.lock().fail_mcp_app = None;
        t.setup.sync_mcp_bypass().await.unwrap();
        let s = t.setup.settings();
        assert!(!s.mcp_app_id.is_empty() && s.mcp_error.is_empty());
        assert_eq!(crate::remote_agents::api::address_fields(true, true, "", true), (true, None));
    }

    #[tokio::test]
    async fn a_sync_waits_for_a_running_setup() {
        let t = t("mcpwait", world());
        t.setup.save_key(KEY).await.unwrap();
        t.agents.store(false, Ordering::SeqCst);
        t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        t.agents.store(true, Ordering::SeqCst);
        let held = t.setup.begin().unwrap();
        let setup = t.setup.clone();
        let sync = tokio::spawn(async move { setup.sync_mcp_bypass().await });
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!sync.is_finished());
        drop(held);
        sync.await.unwrap().unwrap();
        assert!(!t.setup.settings().mcp_app_id.is_empty());
    }

    #[tokio::test]
    async fn emails_change_the_policy_and_the_settings() {
        let t = t("emails", world());
        t.setup.save_key(KEY).await.unwrap();
        let s = t.run("leo.ckanban.dev", &["a@b.cd"]).await.unwrap();
        assert_eq!(t.setup.set_emails(&["x@y.zz".into(), "X@Y.ZZ".into()]).await.unwrap(), None);
        assert_eq!(t.setup.settings().allowed_emails, vec!["x@y.zz"]);
        assert_eq!(t.w.lock().policies[&s.policy_id]["include"], json!([{"email": {"email": "x@y.zz"}}]));
        assert_eq!(t.setup.set_emails(&[]).await.unwrap_err().status, 400);
        assert_eq!(t.setup.set_emails(&["nope".into()]).await.unwrap_err().status, 400);
        t.setup.forget_key().await.unwrap();
        assert!(t.setup.set_emails(&["q@r.st".into()]).await.unwrap().unwrap().contains("no Cloudflare key"));
        assert_eq!(t.setup.settings().allowed_emails, vec!["q@r.st"]);
    }

    #[tokio::test]
    async fn the_routes_refuse_runs_phones_and_other_programs_before_doing_anything() {
        let t = t("routes", world());
        let parts: Vec<String> = ["remote", "cloudflare", "key"].iter().map(|s| s.to_string()).collect();
        let yes = |_: &str| Ok(());
        let no = |w: &str| Err(Answer::error(403, format!("only the user can {w}")));
        let body = format!("{{\"key\":\"{KEY}\"}}");
        let call = |local: bool, from_run: bool, user: &'static (dyn Fn(&str) -> Result<(), Answer> + Send + Sync)| Call { method: "POST", parts: &parts, query: "", body: body.as_bytes(), local, from_run, user };
        let yes: &'static (dyn Fn(&str) -> Result<(), Answer> + Send + Sync) = Box::leak(Box::new(yes));
        let no: &'static (dyn Fn(&str) -> Result<(), Answer> + Send + Sync) = Box::leak(Box::new(no));
        assert_eq!(t.setup.answer(&call(false, false, yes)).await, Some(Answer::error(403, "phone access can only be changed on this Mac")));
        assert_eq!(t.setup.answer(&call(true, true, yes)).await, Some(Answer::error(403, "board runs can't change phone access")));
        assert_eq!(t.setup.answer(&call(true, false, no)).await, Some(Answer::error(403, "only the user can change phone access")));
        assert!(t.w.lock().calls.is_empty());
        let Some(Answer::Json(200, st)) = t.setup.answer(&call(true, false, yes)).await else { panic!() };
        assert_eq!(st["keySaved"], json!(true));
        assert!(!st.to_string().contains(KEY));
        // Reading the status is open; unknown routes aren't this one's.
        let get: Vec<String> = ["remote", "cloudflare"].iter().map(|s| s.to_string()).collect();
        let c = Call { method: "GET", parts: &get, query: "", body: b"", local: false, from_run: true, user: no };
        assert!(matches!(t.setup.answer(&c).await, Some(Answer::Json(200, _))));
        let c = Call { method: "PUT", parts: &get, query: "", body: b"", local: true, from_run: false, user: yes };
        assert_eq!(t.setup.answer(&c).await, None);
        t.no_secrets().await;
    }

    #[test]
    fn clean_host_and_emails() {
        assert_eq!(clean_host(" HTTPS://Leo.Ckanban.dev/ ").unwrap(), "leo.ckanban.dev");
        for bad in ["", "leo", "leo.dev/x", "leo.dev:443", "a b.dev"] {
            assert!(clean_host(bad).is_err(), "{bad}");
        }
        assert!(clean_emails(&["a@b".into()]).is_err());
        assert!(clean_emails(&["a@b.c,d@e.f".into()]).is_err());
    }
}

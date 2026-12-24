//! Updating this program to the latest release, shared by `ckanban update` (cli/update.rs) and the board's Update now
//! (`POST /api/update`, `Installer`): find the latest release, download the binary for this Mac's chip and the
//! release's SHA256SUMS, check the download against its checksum, then write it next to this binary, check macOS
//! accepts its signature (from the same Apple team as this binary when this one has a Developer ID) and that it starts
//! and reports the release's version, and only then rename it over this binary. Nothing is replaced unless every check
//! passes. After a swap `last-update.json` in the data folder records the versions, so the new daemon can tell the page
//! it was just updated. `CKANBAN_RELEASES_URL` (tests only) points it at a local stand-in for GitHub's API.
//!
//! Safety: every address is https (redirects included; only a `CKANBAN_RELEASES_URL` stand-in may use http), every
//! download has a size cap, and the new binary must be signed by the Apple team baked in at build time
//! (`CKANBAN_TEAM_ID`, set by release.yml), else by this binary's own team; a team that can't be read stops the update.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use ckanban_board::gate::update::{REPO, is_newer};
use ckanban_core::time::{iso, now_ms};


const API_TIMEOUT: Duration = Duration::from_secs(8);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
/// Size caps: the release JSON, SHA256SUMS and the binary (a release binary is about 30 MB).
const RELEASE_JSON_MAX: u64 = 2 << 20;
const SUMS_MAX: u64 = 1 << 20;
const BIN_MAX: u64 = 200 << 20;
/// The Apple team that signs releases, baked in by release.yml (`CKANBAN_TEAM_ID`); None for other builds.
const BUILT_TEAM: Option<&str> = option_env!("CKANBAN_TEAM_ID");
/// How long the new daemon keeps saying it was just updated (the page shows it once per update).
const JUST_UPDATED_MS: f64 = 7.0 * 24.0 * 3600_000.0;
/// Ends every failure: a failed update never changes anything.
pub const NOTHING_CHANGED: &str = "Nothing was changed.";

pub struct Release {
    pub version: String,
    pub assets: Vec<(String, String)>,
}

/// A download that matched its checksum, not yet checked or swapped in.
pub struct Fetched {
    pub version: String,
    pub bin: Vec<u8>,
}

/// Where an update is, for the CLI's lines and the board's progress.
pub enum Step<'a> {
    /// Downloading release `version`.
    Downloading(&'a str),
    /// Checking the download (checksum, signature, that it starts).
    Checking,
}

/// The release asset for this binary's system and chip (the names release.yml publishes), or None for one ckanban
/// doesn't ship.
pub fn asset_name() -> Option<&'static str> {
    asset_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// `asset_name` for a given system (`std::env::consts::OS`) and chip.
pub fn asset_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("ckanban-darwin-arm64"),
        ("macos", "x86_64") => Some("ckanban-darwin-x64"),
        ("linux", "aarch64") => Some("ckanban-linux-arm64"),
        ("linux", "x86_64") => Some("ckanban-linux-x64"),
        _ => None,
    }
}

/// The sha256 for `asset` in a SHA256SUMS file (`<hash>  <name>` or `<hash> *<name>`), lower case.
pub fn expected_sum(sums: &str, asset: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let mut it = line.split_whitespace();
        let (hash, name) = (it.next()?, it.next()?);
        (name == asset || name.strip_prefix('*') == Some(asset)).then(|| hash.to_ascii_lowercase())
    })
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// GitHub's latest release address, or the stand-in of `CKANBAN_RELEASES_URL` (tests only).
pub fn releases_url() -> String {
    std::env::var("CKANBAN_RELEASES_URL")
        .ok()
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| format!("https://api.github.com/repos/{REPO}/releases/latest"))
}

/// True when `CKANBAN_RELEASES_URL` points at a stand-in (tests): its addresses may be plain http.
pub fn stand_in_releases() -> bool {
    std::env::var("CKANBAN_RELEASES_URL").is_ok_and(|u| !u.is_empty())
}

/// Only https addresses, unless `allow_http` (a test stand-in).
fn https_ok(url: &str, allow_http: bool) -> bool {
    allow_http || url.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://"))
}

/// The client for updates: redirects are followed only to https addresses (any address with `allow_http`, for a
/// test stand-in), at most 10 of them.
pub fn http_client(allow_http: bool) -> reqwest::Client {
    let policy = reqwest::redirect::Policy::custom(move |a| {
        if a.previous().len() >= 10 {
            a.error("too many redirects")
        } else if !https_ok(a.url().as_str(), allow_http) {
            a.error("refused a redirect to an address that isn't https")
        } else {
            a.follow()
        }
    });
    reqwest::Client::builder().redirect(policy).build().expect("http client")
}

/// The body of `r`, refused once it is larger than `max` bytes (by its stated length, or while it comes in).
async fn read_capped(mut r: reqwest::Response, max: u64) -> Result<Vec<u8>, String> {
    let too_big = || format!("larger than the expected {} MB", max.div_ceil(1 << 20));
    if r.content_length().is_some_and(|n| n > max) {
        return Err(too_big());
    }
    let mut buf = Vec::new();
    while let Some(c) = r.chunk().await.map_err(|e| e.to_string())? {
        if buf.len() as u64 + c.len() as u64 > max {
            return Err(too_big());
        }
        buf.extend_from_slice(&c);
    }
    Ok(buf)
}

fn release_of(j: &Value) -> Release {
    let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
    let tag = s(j.get("tag_name"));
    let assets = j
        .get("assets")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(|x| (s(x.get("name")), s(x.get("browser_download_url")))).collect())
        .unwrap_or_default();
    Release { version: tag.strip_prefix('v').unwrap_or(&tag).to_string(), assets }
}

async fn latest_release(http: &reqwest::Client, url: &str) -> Option<Release> {
    let r = http
        .get(url)
        .header("accept", "application/vnd.github+json")
        .header("user-agent", "ckanban")
        .timeout(API_TIMEOUT)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let j: Value = serde_json::from_slice(&read_capped(r, RELEASE_JSON_MAX).await.ok()?).ok()?;
    j.is_object().then(|| release_of(&j))
}

async fn download(http: &reqwest::Client, url: &str, max: u64) -> Result<Vec<u8>, String> {
    let failed = |why: String| format!("The download failed ({why}). {NOTHING_CHANGED}");
    let r = http.get(url).header("user-agent", "ckanban").timeout(DOWNLOAD_TIMEOUT).send().await.map_err(|e| failed(e.to_string()))?;
    let status = r.status();
    if !status.is_success() {
        return Err(failed(format!("{} {}", status.as_u16(), status.canonical_reason().unwrap_or("")).trim_end().to_string()));
    }
    read_capped(r, max).await.map_err(failed)
}

/// The latest release's binary for this Mac's chip, downloaded and matched against the release's SHA256SUMS; None
/// when `current` is already the latest (or newer). Every address must be https unless `allow_http` (a test
/// stand-in; `http` should come from `http_client` with the same flag, so redirects follow the same rule).
pub async fn fetch_verified(http: &reqwest::Client, url: &str, allow_http: bool, current: &str, step: &(dyn Fn(Step) + Send + Sync)) -> Result<Option<Fetched>, String> {
    let not_https = || format!("The update's address isn't a secure (https) one, so it wasn't used. {NOTHING_CHANGED}");
    if !https_ok(url, allow_http) {
        return Err(not_https());
    }
    let Some(rel) = latest_release(http, url).await else {
        return Err(format!("Couldn't reach GitHub to check for updates. {NOTHING_CHANGED}"));
    };
    if !is_newer(&rel.version, current) {
        return Ok(None);
    }
    let arch = std::env::consts::ARCH;
    let url_of = |n: &str| rel.assets.iter().find(|(a, _)| a == n).map(|(_, u)| u.clone());
    let Some((name, asset_url)) = asset_name().and_then(|n| Some((n, url_of(n)?))) else {
        return Err(format!("Release v{} has no version for this {}'s chip ({arch}). {NOTHING_CHANGED}", rel.version, ckanban_core::host::MACHINE));
    };
    let Some(sums_url) = url_of("SHA256SUMS") else {
        return Err(format!("Release v{} has no checksum list, so the download can't be checked. {NOTHING_CHANGED}", rel.version));
    };
    if !https_ok(&asset_url, allow_http) || !https_ok(&sums_url, allow_http) {
        return Err(not_https());
    }
    step(Step::Downloading(&rel.version));
    let (bin, sums) = tokio::join!(download(http, &asset_url, BIN_MAX), download(http, &sums_url, SUMS_MAX));
    let (bin, sums) = (bin?, sums?);
    step(Step::Checking);
    match expected_sum(&String::from_utf8_lossy(&sums), name) {
        None => Err(format!("The release's checksum list has no entry for {name}, so the download can't be checked. {NOTHING_CHANGED}")),
        Some(want) if want != sha256_hex(&bin) => {
            Err(format!("The download didn't match its checksum, so it may be damaged or tampered with. {NOTHING_CHANGED}"))
        }
        Some(_) => Ok(Some(Fetched { version: rel.version, bin })),
    }
}

/// This program's file, links resolved (the file a swap replaces).
pub fn this_exe() -> Result<PathBuf, String> {
    ckanban_core::this_program().and_then(|p| p.canonicalize()).map_err(|e| format!("Can't find this app's file ({e}). {NOTHING_CHANGED}"))
}

/// Who signed a binary, as `codesign -dv` tells it.
#[derive(Debug, PartialEq)]
enum Signer {
    /// A Developer ID from this Apple team.
    Team(String),
    /// Ad-hoc (no team: release.yml without the Apple secrets).
    AdHoc,
    /// Unsigned, or `codesign` failed, hung or said something else: its team can't be known.
    Unknown,
}

/// An Apple team ID: 10 letters and digits.
fn valid_team(t: &str) -> bool {
    t.len() == 10 && t.chars().all(|c| c.is_ascii_alphanumeric())
}

/// `codesign -dv`'s answer (`ok` its exit, `text` its stderr) as a `Signer`.
fn parse_signer(ok: bool, text: &str) -> Signer {
    if !ok {
        return Signer::Unknown;
    }
    let field = |k: &str| text.lines().find_map(|l| l.strip_prefix(k)).map(str::trim);
    match field("TeamIdentifier=") {
        Some(t) if valid_team(t) => Signer::Team(t.to_string()),
        Some("not set") if field("Signature=") == Some("adhoc") => Signer::AdHoc,
        _ => Signer::Unknown,
    }
}

/// Who signed `file` (`codesign -dv`, with the check's time limit).
fn signer_of(file: &Path) -> Signer {
    let mut cmd = Command::new("/usr/bin/codesign");
    cmd.arg("-dv").arg(file);
    match run_capture(cmd, CHECK_TIMEOUT, true) {
        Some((ok, err)) => parse_signer(ok, &String::from_utf8_lossy(&err)),
        None => Signer::Unknown,
    }
}

/// The Apple team a download must be signed by: the one baked in at build time (`built`), else the running binary's
/// (`running`, asked only then); None when the running binary is ad-hoc and nothing is baked in. An unreadable team
/// stops the update rather than skipping the check.
fn required_team(built: Option<&str>, running: impl FnOnce() -> Signer) -> Result<Option<String>, String> {
    if let Some(t) = built.map(str::trim).filter(|t| !t.is_empty()) {
        return if valid_team(t) { Ok(Some(t.to_string())) } else { Err(format!("This app's signing team ({t}) isn't valid, so the download can't be checked. {NOTHING_CHANGED}")) };
    }
    match running() {
        Signer::Team(t) => Ok(Some(t)),
        Signer::AdHoc => Ok(None),
        Signer::Unknown => Err(format!("Can't read this app's own signature, so the download's can't be checked against it. {NOTHING_CHANGED}")),
    }
}

/// The checks a downloaded binary passes before it replaces this one: macOS accepts its signature (when
/// `signature`; from `team` when there is one, so replaced release files and checksums signed by anyone else are
/// refused), and it starts and reports the release's version.
fn check_new_binary(file: &Path, version: &str, team: Option<&str>, signature: bool) -> Result<(), String> {
    if signature {
        let mut verify = Command::new("/usr/bin/codesign");
        verify.args(["--verify", "--strict"]);
        if let Some(t) = team {
            verify.arg(format!("-R=anchor apple generic and certificate leaf[subject.OU] = \"{t}\""));
        }
        verify.arg(file);
        let ok = run_for(verify, CHECK_TIMEOUT).is_some_and(|(ok, _)| ok);
        if !ok {
            return Err(format!("The downloaded app's signature doesn't check out. {NOTHING_CHANGED}"));
        }
    }
    let mut ver = Command::new(file);
    ver.arg("--version");
    match run_for(ver, CHECK_TIMEOUT) {
        Some((true, out)) if String::from_utf8_lossy(&out).trim() == version => Ok(()),
        Some((true, out)) => Err(format!("The downloaded app says it is version {}, not v{version}. {NOTHING_CHANGED}", String::from_utf8_lossy(&out).trim())),
        _ => Err(format!("The downloaded app doesn't start. {NOTHING_CHANGED}")),
    }
}

/// How long `codesign` or the new binary's `--version` may take before the check fails.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

/// Runs `cmd` (no stdin, stderr dropped) for at most `limit`: (exited with success, its stdout), or None when it
/// didn't start or ran too long (then it is killed), so a hanging binary can't leave an update stuck.
fn run_for(cmd: Command, limit: Duration) -> Option<(bool, Vec<u8>)> {
    run_capture(cmd, limit, false)
}

/// `run_for`, keeping stderr instead of stdout when `stderr` (`codesign -dv` writes there).
fn run_capture(mut cmd: Command, limit: Duration, stderr: bool) -> Option<(bool, Vec<u8>)> {
    use std::io::Read;
    let (out, err) = if stderr { (Stdio::null(), Stdio::piped()) } else { (Stdio::piped(), Stdio::null()) };
    let mut child = cmd.stdin(Stdio::null()).stdout(out).stderr(err).spawn().ok()?;
    let mut stdout: Box<dyn Read + Send> = if stderr { Box::new(child.stderr.take()?) } else { Box::new(child.stdout.take()?) };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = std::time::Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    // Something it started may still hold its output open: wait a moment, never forever.
    let out = rx.recv_timeout(Duration::from_secs(2)).ok()?;
    Some((status.success(), out))
}

/// Holds `<exe>.update.lock` (flock) while a swap runs, so `ckanban update` in a terminal and the board's Update now
/// never swap at the same time. Released when dropped (the lock file stays, empty).
struct SwapLock(#[allow(dead_code)] std::fs::File);

fn swap_lock(exe: &Path) -> Result<SwapLock, String> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    let mut name = exe.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".update.lock");
    let path = exe.with_file_name(name);
    let f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path)
        .map_err(|e| format!("Can't save the new version next to the old one ({e}). {NOTHING_CHANGED}"))?;
    // SAFETY: flock on a descriptor this File owns.
    if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(format!("Another update is running right now. {NOTHING_CHANGED}"));
    }
    Ok(SwapLock(f))
}

/// Writes the new binary next to `exe`, checks it (`check_new_binary`, the signature when `signature`) and renames it
/// over `exe` (same folder, so the swap is one rename). Blocking: run it off the server's threads. On any failure
/// `exe` is untouched and the new file is gone. One swap at a time (`swap_lock`), each with its own new file, so two
/// updates at once can never rename the other's unchecked file over `exe`.
pub fn swap_in(exe: &Path, bin: &[u8], version: &str, signature: bool) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let _lock = swap_lock(exe)?;
    // Before anything is written: whose signature the download needs (never skipped when this binary's is unreadable).
    let team = if signature { required_team(BUILT_TEAM, || signer_of(exe))? } else { None };
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let mut name = exe.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(format!(".new-{}-{nanos}", std::process::id()));
    let tmp = exe.with_file_name(name);
    // This swap's own fresh file (create_new: never through a link or a file someone else left there); only this
    // file is ever removed.
    let write = || -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o755).open(&tmp)?;
        f.write_all(bin)?;
        f.sync_all()?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Can't save the new version next to the old one ({e}). {NOTHING_CHANGED}"));
    }
    if let Err(e) = check_new_binary(&tmp, version, team.as_deref(), signature) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, exe).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Can't replace the app with the new version ({e}). {NOTHING_CHANGED}")
    })
}

/// `<data>/last-update.json`: `{from, to, at}` of the last swap.
pub fn record_path(root: &Path) -> PathBuf {
    root.join("last-update.json")
}

/// Records a swap from `from` to `to` (failures are only logged: the update itself is done).
pub fn record_swap(root: &Path, from: &str, to: &str) {
    let v = json!({ "from": from, "to": to, "at": iso(now_ms()) });
    let path = record_path(root);
    let tmp = path.with_extension("json.tmp");
    let r = std::fs::write(&tmp, format!("{v:#}\n")).and_then(|_| std::fs::rename(&tmp, &path));
    if let Err(e) = r {
        eprintln!("ckanban-rs: can't write {}: {e}", path.display());
    }
}

/// `justUpdated` of `/api/version`: `{from, to, at}` when this program is the version the last swap installed and it
/// was at most 7 days ago, else null.
pub fn just_updated(root: &Path, current: &str, now: f64) -> Value {
    let Some(v) = std::fs::read(record_path(root)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return Value::Null };
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let (Some(from), Some(to), Some(at)) = (s("from"), s("to"), s("at")) else { return Value::Null };
    let at_ms = ckanban_core::time::parse_date(&at).unwrap_or(f64::NAN);
    if to != current || current == "dev" || !(now - at_ms <= JUST_UPDATED_MS) {
        return Value::Null;
    }
    json!({ "from": from, "to": to, "at": at })
}

/// How the board's Installer runs: tests point it at a stand-in release server, a scratch file and no signature check.
pub struct Setup {
    /// This program's version ("dev" from source: Update now is refused).
    pub current: String,
    pub releases_url: String,
    /// The file to replace; None: this program's own file.
    pub exe: Option<PathBuf>,
    /// Check macOS accepts the download's signature (always on a Mac outside tests).
    pub signature: bool,
    /// Plain http addresses are allowed (a `CKANBAN_RELEASES_URL` stand-in, tests only).
    pub allow_http: bool,
    /// Ask for the quiet restart once installed: false for a program running in the foreground (not under launchd),
    /// which wouldn't come back after exiting; the page then says to restart it yourself.
    pub auto_restart: bool,
    /// The data folder (`last-update.json`).
    pub root: PathBuf,
}

/// Update now on the board (`POST /api/update`): one update at a time, run in the background, its progress in
/// `state()` (`install` of `/api/version`) and sent through `on_change` (the `update.updated` event).
pub struct Installer {
    setup: Setup,
    http: reqwest::Client,
    state: Mutex<Value>,
    on_change: Mutex<Option<Arc<dyn Fn(&Value) + Send + Sync>>>,
    /// `justUpdated`, read once at start (it describes how this daemon was installed).
    just_updated: Value,
}

/// The refusal for a build from source.
pub const FROM_SOURCE: &str = "This board runs from source, so it can't update itself from the board. Get the new code and rebuild instead (see README, Development).";

impl Installer {
    pub fn new(setup: Setup) -> Arc<Self> {
        let just_updated = just_updated(&setup.root, &setup.current, now_ms());
        let state = Mutex::new(json!({
            "state": "idle", "from": setup.current, "version": null, "error": null, "changed": false,
            "startedAt": null, "finishedAt": null, "autoRestart": setup.auto_restart,
        }));
        Arc::new(Installer {
            http: http_client(setup.allow_http),
            setup,
            state,
            on_change: Mutex::new(None),
            just_updated,
        })
    }

    /// The daemon's own Installer; `auto_restart` false when it runs in the foreground (not under launchd).
    pub fn for_daemon(root: &Path, current: &str, auto_restart: bool) -> Arc<Self> {
        Installer::new(Setup {
            current: current.to_string(),
            releases_url: releases_url(),
            exe: None,
            signature: cfg!(target_os = "macos"),
            allow_http: stand_in_releases(),
            auto_restart,
            root: root.to_path_buf(),
        })
    }

    /// `{state, from, version, error, changed, startedAt, finishedAt, autoRestart}`: `state` is "idle", "downloading",
    /// "checking", "installed" (swapped in; the restart waits for a quiet moment), "upToDate" or "failed" (`error`
    /// says why in plain words; `changed` false: nothing was replaced). `version` is the release being installed.
    /// `autoRestart` false: the board runs in the foreground, so it doesn't restart by itself after an update.
    pub fn state(&self) -> Value {
        self.state.lock().clone()
    }

    pub fn just_updated(&self) -> Value {
        self.just_updated.clone()
    }

    /// Called with the state whenever it moves on.
    pub fn on_change(&self, f: impl Fn(&Value) + Send + Sync + 'static) {
        *self.on_change.lock() = Some(Arc::new(f));
    }

    fn set(&self, f: impl FnOnce(&mut Value)) {
        let st = {
            let mut st = self.state.lock();
            f(&mut st);
            st.clone()
        };
        let cb = self.on_change.lock().clone();
        if let Some(cb) = cb {
            cb(&st);
        }
    }

    fn finish(&self, state: &str, error: Option<String>) {
        self.set(|st| {
            st["state"] = json!(state);
            st["error"] = json!(error);
            st["changed"] = json!(state == "installed");
            st["finishedAt"] = json!(iso(now_ms()));
        });
    }

    /// Starts an update in the background unless one is running or already installed (single flight: a second call
    /// gets that one's state). Ok((state, started)); Err for a build from source. `on_installed` runs once the new
    /// version is swapped in, unless `auto_restart` is off (the daemon asks for a quiet restart there).
    pub fn start(self: &Arc<Self>, on_installed: Arc<dyn Fn() + Send + Sync>) -> Result<(Value, bool), String> {
        if self.setup.current == "dev" {
            return Err(FROM_SOURCE.into());
        }
        {
            let mut st = self.state.lock();
            if matches!(st["state"].as_str(), Some("downloading" | "checking" | "installed")) {
                return Ok((st.clone(), false));
            }
            *st = json!({
                "state": "downloading", "from": self.setup.current, "version": null, "error": null, "changed": false,
                "startedAt": iso(now_ms()), "finishedAt": null, "autoRestart": self.setup.auto_restart,
            });
        }
        let started = self.state();
        let cb = self.on_change.lock().clone();
        if let Some(cb) = cb {
            cb(&started);
        }
        let me = self.clone();
        tokio::spawn(async move {
            // Its own task: a panic in it still ends the state ("failed"), never stuck mid-way.
            let inner = me.clone();
            match tokio::spawn(async move { inner.run().await }).await {
                Ok(Ok(true)) => {
                    me.finish("installed", None);
                    if me.setup.auto_restart {
                        on_installed();
                    }
                }
                Ok(Ok(false)) => me.finish("upToDate", None),
                Ok(Err(e)) => me.finish("failed", Some(e)),
                Err(e) => me.finish("failed", Some(format!("The update stopped unexpectedly ({e}). {NOTHING_CHANGED}"))),
            }
        });
        Ok((started, true))
    }

    /// The update: Ok(true) swapped in, Ok(false) already the latest.
    async fn run(self: &Arc<Self>) -> Result<bool, String> {
        let me = self.clone();
        let step = move |s: Step| match s {
            Step::Downloading(v) => {
                let v = v.to_string();
                me.set(|st| st["version"] = json!(v));
            }
            Step::Checking => me.set(|st| st["state"] = json!("checking")),
        };
        let Some(got) = fetch_verified(&self.http, &self.setup.releases_url, self.setup.allow_http, &self.setup.current, &step).await? else {
            return Ok(false);
        };
        let exe = match &self.setup.exe {
            Some(p) => p.clone(),
            None => this_exe()?,
        };
        let (signature, root, from) = (self.setup.signature, self.setup.root.clone(), self.setup.current.clone());
        tokio::task::spawn_blocking(move || {
            swap_in(&exe, &got.bin, &got.version, signature)?;
            record_swap(&root, &from, &got.version);
            Ok(true)
        })
        .await
        .map_err(|e| format!("The update stopped unexpectedly ({e}). {NOTHING_CHANGED}"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn sums_and_assets() {
        let sums = "ABC123  ckanban-darwin-arm64\ndef456 *ckanban-darwin-x64\n\n";
        assert_eq!(expected_sum(sums, "ckanban-darwin-arm64").as_deref(), Some("abc123"));
        assert_eq!(expected_sum(sums, "ckanban-darwin-x64").as_deref(), Some("def456"));
        assert_eq!(expected_sum(sums, "ckanban-darwin"), None);
        assert_eq!(asset_for("macos", "aarch64"), Some("ckanban-darwin-arm64"));
        assert_eq!(asset_for("macos", "x86_64"), Some("ckanban-darwin-x64"));
        assert_eq!(asset_for("linux", "aarch64"), Some("ckanban-linux-arm64"));
        assert_eq!(asset_for("linux", "x86_64"), Some("ckanban-linux-x64"));
        assert_eq!(asset_for("windows", "x86_64"), None);
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let rel = release_of(&json!({
            "tag_name": "v1.2.3",
            "assets": [{ "name": "SHA256SUMS", "browser_download_url": "https://x/SHA256SUMS" }],
        }));
        assert_eq!(rel.version, "1.2.3");
        assert_eq!(rel.assets, vec![("SHA256SUMS".to_string(), "https://x/SHA256SUMS".to_string())]);
        assert!(asset_name().is_some());
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ckupdate-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn no_new_files(dir: &Path) -> bool {
        std::fs::read_dir(dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().starts_with("ckanban.new"))
    }

    #[test]
    fn one_swap_at_a_time_and_a_hanging_binary_fails() {
        let dir = scratch("lock");
        let exe = dir.join("ckanban");
        std::fs::write(&exe, b"old").unwrap();
        let held = swap_lock(&exe).unwrap();
        let e = swap_in(&exe, b"#!/bin/sh\necho 1.0.0\n", "1.0.0", false).unwrap_err();
        assert_eq!(e, format!("Another update is running right now. {NOTHING_CHANGED}"));
        assert_eq!(std::fs::read(&exe).unwrap(), b"old");
        drop(held);
        let t = std::time::Instant::now();
        let mut slow = Command::new("/bin/sleep");
        slow.arg("5");
        assert_eq!(run_for(slow, Duration::from_millis(200)), None);
        assert!(t.elapsed() < Duration::from_secs(3));
        swap_in(&exe, b"#!/bin/sh\necho 1.0.0\n", "1.0.0", false).unwrap();
        assert!(no_new_files(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_bad_download_is_never_swapped_in() {
        let dir = scratch("bad");
        let exe = dir.join("ckanban");
        let mac = cfg!(target_os = "macos");
        if mac {
            // An ad-hoc signed app (like a release without the Apple secrets), so the download's own check runs.
            std::fs::copy("/usr/bin/true", &exe).unwrap();
            assert!(Command::new("/usr/bin/codesign").args(["--force", "-s", "-"]).arg(&exe).stderr(Stdio::null()).status().unwrap().success());
        } else {
            std::fs::write(&exe, b"old").unwrap();
        }
        let before = std::fs::read(&exe).unwrap();
        let e = swap_in(&exe, b"#!/bin/sh\necho 9.9.9\n", "1.0.0", mac).unwrap_err();
        assert!(e.ends_with(NOTHING_CHANGED), "{e}");
        if mac && BUILT_TEAM.is_none_or(str::is_empty) {
            assert!(e.starts_with("The downloaded app's signature doesn't check out"), "{e}");
        }
        assert_eq!(std::fs::read(&exe).unwrap(), before);
        assert!(no_new_files(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn just_updated_only_for_the_version_it_installed() {
        let dir = scratch("record");
        assert_eq!(just_updated(&dir, "1.1.0", now_ms()), Value::Null);
        record_swap(&dir, "1.0.0", "1.1.0");
        let j = just_updated(&dir, "1.1.0", now_ms());
        assert_eq!((j["from"].as_str(), j["to"].as_str()), (Some("1.0.0"), Some("1.1.0")));
        assert_eq!(just_updated(&dir, "1.0.0", now_ms()), Value::Null);
        assert_eq!(just_updated(&dir, "1.1.0", now_ms() + JUST_UPDATED_MS + 1000.0), Value::Null);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A stand-in release server: the release JSON, the binary and SHA256SUMS (with `sum` as the binary's checksum).
    async fn release_server(version: &str, bin: Vec<u8>, sum: String) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let name = asset_name().unwrap();
        let release = json!({
            "tag_name": format!("v{version}"),
            "assets": [
                { "name": name, "browser_download_url": format!("{base}/bin") },
                { "name": "SHA256SUMS", "browser_download_url": format!("{base}/sums") },
            ],
        })
        .to_string();
        let sums = format!("{sum}  {name}\n");
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else { return };
                let (release, sums, bin) = (release.clone(), sums.clone(), bin.clone());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let body: Vec<u8> = if head.starts_with("GET /bin") {
                        bin
                    } else if head.starts_with("GET /sums") {
                        sums.into_bytes()
                    } else {
                        release.into_bytes()
                    };
                    let _ = s.write_all(format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len()).as_bytes()).await;
                    let _ = s.write_all(&body).await;
                });
            }
        });
        format!("{base}/latest")
    }

    async fn settle(i: &Arc<Installer>) -> Value {
        for _ in 0..200 {
            let st = i.state();
            if !matches!(st["state"].as_str(), Some("downloading" | "checking")) {
                return st;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("update never finished: {}", i.state());
    }

    fn installer(dir: &Path, url: String) -> Arc<Installer> {
        Installer::new(Setup { current: "1.0.0".into(), releases_url: url, exe: Some(dir.join("ckanban")), signature: false, allow_http: true, auto_restart: true, root: dir.to_path_buf() })
    }

    #[tokio::test]
    async fn a_newer_release_is_swapped_in_once_and_asks_for_a_restart() {
        let dir = scratch("good");
        std::fs::write(dir.join("ckanban"), b"old").unwrap();
        let bin = b"#!/bin/sh\necho 1.1.0\n".to_vec();
        let url = release_server("1.1.0", bin.clone(), sha256_hex(&bin)).await;
        let i = installer(&dir, url);
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let s = seen.clone();
        i.on_change(move |st| s.lock().push(st["state"].as_str().unwrap_or("").to_string()));
        let restarts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let r = restarts.clone();
        let on_installed: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            r.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        let (first, started) = i.start(on_installed.clone()).unwrap();
        assert!(started);
        assert_eq!(first["state"], "downloading");
        // A double click: no second update.
        let (_, again) = i.start(on_installed.clone()).unwrap();
        assert!(!again);
        let st = settle(&i).await;
        assert_eq!(st["state"], "installed", "{st}");
        for _ in 0..100 {
            if restarts.load(std::sync::atomic::Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!((st["from"].as_str(), st["version"].as_str(), st["changed"].as_bool()), (Some("1.0.0"), Some("1.1.0"), Some(true)));
        assert_eq!(std::fs::read(dir.join("ckanban")).unwrap(), bin);
        assert_eq!(restarts.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(*seen.lock(), vec!["downloading", "downloading", "checking", "installed"]);
        // Installed: a later click doesn't download again.
        assert!(!i.start(on_installed).unwrap().1);
        assert_eq!(just_updated(&dir, "1.1.0", now_ms())["from"], "1.0.0");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_bad_checksum_fails_and_changes_nothing() {
        let dir = scratch("sum");
        std::fs::write(dir.join("ckanban"), b"old").unwrap();
        let bin = b"#!/bin/sh\necho 1.1.0\n".to_vec();
        let url = release_server("1.1.0", bin, sha256_hex(b"something else")).await;
        let i = installer(&dir, url);
        let restarts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let r = restarts.clone();
        i.start(Arc::new(move || {
            r.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }))
        .unwrap();
        let st = settle(&i).await;
        assert_eq!(st["state"], "failed");
        assert_eq!(st["changed"], false);
        assert_eq!(st["error"], format!("The download didn't match its checksum, so it may be damaged or tampered with. {NOTHING_CHANGED}"));
        assert_eq!(std::fs::read(dir.join("ckanban")).unwrap(), b"old");
        assert!(no_new_files(&dir));
        assert!(!record_path(&dir).exists());
        assert_eq!(restarts.load(std::sync::atomic::Ordering::SeqCst), 0);
        // A failed update can be tried again.
        assert!(i.start(Arc::new(|| {})).unwrap().1);
        settle(&i).await;
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn the_latest_already_or_a_source_build_changes_nothing() {
        let dir = scratch("same");
        std::fs::write(dir.join("ckanban"), b"old").unwrap();
        let url = release_server("1.0.0", b"x".to_vec(), sha256_hex(b"x")).await;
        let i = installer(&dir, url.clone());
        i.start(Arc::new(|| {})).unwrap();
        assert_eq!(settle(&i).await["state"], "upToDate");
        assert_eq!(std::fs::read(dir.join("ckanban")).unwrap(), b"old");
        let dev = Installer::new(Setup { current: "dev".into(), releases_url: url, exe: Some(dir.join("ckanban")), signature: false, allow_http: true, auto_restart: true, root: dir.clone() });
        assert_eq!(dev.start(Arc::new(|| {})).unwrap_err(), FROM_SOURCE);
        assert_eq!(dev.state()["state"], "idle");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_signing_team_is_pinned_and_never_skipped() {
        let adhoc = "Executable=/x\nSignature=adhoc\nTeamIdentifier=not set\n";
        let platform = "Executable=/usr/bin/true\nPlatform identifier=16\nTeamIdentifier=not set\n";
        assert_eq!(parse_signer(true, "Authority=Developer ID Application\nTeamIdentifier=ABCDE12345\n"), Signer::Team("ABCDE12345".into()));
        assert_eq!(parse_signer(true, adhoc), Signer::AdHoc);
        // Not ad-hoc but no team, a failed codesign, garbage: unknown.
        assert_eq!(parse_signer(true, platform), Signer::Unknown);
        assert_eq!(parse_signer(false, adhoc), Signer::Unknown);
        assert_eq!(parse_signer(true, "TeamIdentifier=AB\"C\n"), Signer::Unknown);
        // A team baked in wins, and the running binary isn't even asked.
        let never = || -> Signer { panic!("the running binary's team was asked") };
        assert_eq!(required_team(Some("ABCDE12345"), never), Ok(Some("ABCDE12345".into())));
        assert!(required_team(Some("AB\" or 1"), never).unwrap_err().ends_with(NOTHING_CHANGED));
        // Nothing baked in: the running binary's team, none when it is ad-hoc, and a refusal when it can't be read.
        assert_eq!(required_team(None, || Signer::Team("ZZZZZ99999".into())), Ok(Some("ZZZZZ99999".into())));
        assert_eq!(required_team(Some(""), || Signer::AdHoc), Ok(None));
        assert!(required_team(None, || Signer::Unknown).unwrap_err().ends_with(NOTHING_CHANGED));
        if cfg!(target_os = "macos") {
            assert_eq!(signer_of(Path::new("/usr/bin/true")), Signer::Unknown);
            assert_eq!(signer_of(Path::new("/nonexistent/ckanban")), Signer::Unknown);
        }
    }

    #[test]
    fn a_swap_stops_when_this_apps_own_team_cant_be_read() {
        if !cfg!(target_os = "macos") || BUILT_TEAM.is_some_and(|t| !t.is_empty()) {
            return;
        }
        let dir = scratch("team");
        let exe = dir.join("ckanban");
        // An unsigned script: no signature to read.
        std::fs::write(&exe, b"#!/bin/sh\necho old\n").unwrap();
        let e = swap_in(&exe, b"#!/bin/sh\necho 1.0.0\n", "1.0.0", true).unwrap_err();
        assert!(e.starts_with("Can't read this app's own signature"), "{e}");
        assert_eq!(std::fs::read(&exe).unwrap(), b"#!/bin/sh\necho old\n");
        assert!(no_new_files(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A server answering each request whose first line starts with `GET <path>` with that raw HTTP response.
    async fn raw_server(routes: Vec<(&'static str, Vec<u8>)>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let routes = Arc::new(routes);
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else { return };
                let routes = routes.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let resp = routes.iter().find(|(p, _)| head.starts_with(&format!("GET {p} "))).map(|(_, r)| r.clone()).unwrap_or_default();
                    let _ = s.write_all(&resp).await;
                });
            }
        });
        base
    }

    fn ok_with(body: &[u8], length: bool) -> Vec<u8> {
        let len = if length { format!("content-length: {}\r\n", body.len()) } else { String::new() };
        let mut r = format!("HTTP/1.1 200 OK\r\n{len}connection: close\r\n\r\n").into_bytes();
        r.extend_from_slice(body);
        r
    }

    #[tokio::test]
    async fn downloads_over_their_cap_are_refused() {
        let big = vec![b'x'; 5000];
        let base = raw_server(vec![
            ("/stated", ok_with(&big, true)),
            ("/unstated", ok_with(&big, false)),
            ("/small", ok_with(b"fine", false)),
        ])
        .await;
        let http = http_client(true);
        for path in ["/stated", "/unstated"] {
            let e = download(&http, &format!("{base}{path}"), 1000).await.unwrap_err();
            assert!(e.contains("larger than the expected") && e.ends_with(NOTHING_CHANGED), "{path}: {e}");
        }
        assert_eq!(download(&http, &format!("{base}/small"), 1000).await.unwrap(), b"fine");
        // A release JSON over its cap reads as no answer.
        let mut json = b"{\"tag_name\":\"v9.9.9\",\"pad\":\"".to_vec();
        json.extend(std::iter::repeat_n(b'x', RELEASE_JSON_MAX as usize));
        json.extend_from_slice(b"\"}");
        let base = raw_server(vec![("/latest", ok_with(&json, true))]).await;
        assert!(latest_release(&http, &format!("{base}/latest")).await.is_none());
    }

    #[tokio::test]
    async fn only_https_addresses_and_redirects() {
        assert!(https_ok("https://api.github.com/x", false));
        assert!(https_ok("HTTPS://github.com/x", false));
        assert!(!https_ok("http://github.com/x", false));
        assert!(!https_ok("ftp://x", false));
        assert!(https_ok("http://127.0.0.1:1/x", true));
        // An http release address is refused before anything is asked.
        let none = |_: Step| {};
        let e = fetch_verified(&http_client(false), "http://127.0.0.1:9/latest", false, "1.0.0", &none).await.err().unwrap();
        assert!(e.contains("https") && e.ends_with(NOTHING_CHANGED), "{e}");
        // A release naming an http asset fails the same check fetch_verified runs on every asset address.
        let name = asset_name().unwrap();
        let rel = json!({ "tag_name": "v1.1.0", "assets": [
            { "name": name, "browser_download_url": "http://example.com/bin" },
            { "name": "SHA256SUMS", "browser_download_url": "https://example.com/sums" },
        ] })
        .to_string();
        let base = raw_server(vec![
            ("/latest", ok_with(rel.as_bytes(), true)),
            ("/hop", format!("HTTP/1.1 302 Found\r\nlocation: /small\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").into_bytes()),
            ("/small", ok_with(b"fine", true)),
        ])
        .await;
        let rel = latest_release(&http_client(true), &format!("{base}/latest")).await.unwrap();
        assert!(rel.assets.iter().any(|(_, u)| !https_ok(u, false)));
        // A redirect to a plain http address isn't followed, unless http is allowed (a test stand-in).
        let e = download(&http_client(false), &format!("{base}/hop"), 1000).await.unwrap_err();
        assert!(e.contains("failed"), "{e}");
        assert_eq!(download(&http_client(true), &format!("{base}/hop"), 1000).await.unwrap(), b"fine");
    }
}

//! `cloudflared`: finding or installing it, and running the tunnel's connector.
//!
//! The connector is a child of the daemon (`Connector`): it is only useful while the daemon's gate port answers, so it
//! lives and dies with the daemon. `Connector::sync` (every few seconds, and right after the setup saves) starts it
//! when `cloudflare.json` is ready AND the gate port is really listening, and stops it when either is not: if another
//! program held the gate port, cloudflared would send the internet's requests to that program; a connector that exits is started again with a growing
//! pause. After a daemon restart the new daemon starts it again within seconds; one left behind by a daemon that was
//! killed is found by its pid file and ended first. The tunnel token is read by cloudflared from a 0600 file
//! (`TUNNEL_TOKEN_FILE`), so it is on no command line and in no environment.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::Value;

use super::settings::{self, SettingsFile};

/// The tunnel token (`{"token": ...}`, 0600).
pub const TOKEN_FILE: &str = "cloudflare-tunnel.json";
/// The bare token for cloudflared's `--token-file` (0600), written from `TOKEN_FILE` before each start.
const RUN_TOKEN_FILE: &str = "cloudflare-tunnel.token";
const PID_FILE: &str = "cloudflared.pid";
const LOG_FILE: &str = "cloudflared.log";
const LOG_MAX: u64 = 2 * 1024 * 1024;
const RETRY_MAX: Duration = Duration::from_secs(60);

pub fn token_path(root: &Path) -> PathBuf {
    root.join(TOKEN_FILE)
}

/// Saves the tunnel token (blocking).
pub fn save_token(root: &Path, token: &str) -> std::io::Result<()> {
    let text = serde_json::to_string(&serde_json::json!({ "token": token })).map_err(std::io::Error::other)?;
    settings::write_private(&token_path(root), text.as_bytes())
}

pub fn read_token(root: &Path) -> Option<String> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(token_path(root)).ok()?).ok()?;
    v.get("token")?.as_str().filter(|t| !t.is_empty()).map(str::to_string)
}

/// The pid of the connector this daemon runs (0: none), for the gate port's user-only check (`guard::cloudflare_user`):
/// only requests cloudflared carries count as the user's. One daemon runs one connector.
static RUNNING_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// The running connector's pid, if any.
pub fn running_pid() -> Option<u32> {
    Some(RUNNING_PID.load(std::sync::atomic::Ordering::SeqCst)).filter(|p| *p > 0)
}

fn set_running_pid(pid: Option<u32>) {
    RUNNING_PID.store(pid.unwrap_or(0), std::sync::atomic::Ordering::SeqCst);
}

/// Whether the gate port is listening: Err is why not, in plain words (shown on the Connected step).
pub type GateCheck = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

pub fn remove_token(root: &Path) {
    let _ = std::fs::remove_file(token_path(root));
    let _ = std::fs::remove_file(root.join(RUN_TOKEN_FILE));
}

fn executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Where cloudflared is: `CKANBAN_CLOUDFLARED` (tests), Homebrew's places, PATH, then the copy the board downloaded.
pub fn find(root: &Path) -> Option<PathBuf> {
    if let Some(own) = std::env::var_os("CKANBAN_CLOUDFLARED").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(own);
        return executable(&p).then_some(p);
    }
    let mut places = vec![PathBuf::from("/opt/homebrew/bin/cloudflared"), PathBuf::from("/usr/local/bin/cloudflared")];
    if let Some(path) = std::env::var_os("PATH") {
        places.extend(std::env::split_paths(&path).filter(|d| !d.as_os_str().is_empty()).map(|d| d.join("cloudflared")));
    }
    places.push(own_copy(root));
    places.into_iter().find(|p| executable(p))
}

fn own_copy(root: &Path) -> PathBuf {
    root.join("bin").join("cloudflared")
}

/// Installs cloudflared when it is missing (the setup's step); Ok is its path.
pub type Install = Arc<dyn Fn(PathBuf) -> BoxFuture<'static, Result<PathBuf, String>> + Send + Sync>;

/// The real install: `brew install cloudflared` when Homebrew is there, else Cloudflare's macOS (or Linux) release
/// from GitHub into `<data>/bin`, checked against the SHA-256 the release lists (and on a Mac its code signature when
/// it has one).
pub fn real_install() -> Install {
    Arc::new(|root: PathBuf| {
        async move {
            if let Some(p) = find(&root) {
                return Ok(p);
            }
            // A cloudflared of its own (tests) is never installed over.
            if let Some(own) = std::env::var_os("CKANBAN_CLOUDFLARED").filter(|v| !v.is_empty()) {
                return Err(format!("cloudflared isn't at {} (CKANBAN_CLOUDFLARED)", PathBuf::from(own).display()));
            }
            let brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].iter().map(PathBuf::from).find(|p| executable(p));
            if let Some(brew) = brew {
                let out = tokio::time::timeout(
                    Duration::from_secs(600),
                    tokio::process::Command::new(&brew).args(["install", "cloudflared"]).env("HOMEBREW_NO_AUTO_UPDATE", "1").stdin(Stdio::null()).output(),
                )
                .await;
                match out {
                    Ok(Ok(o)) if o.status.success() => {}
                    Ok(Ok(o)) => {
                        let said = String::from_utf8_lossy(&o.stderr).lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").to_string();
                        return Err(format!("Homebrew couldn't install cloudflared ({said}). Run `brew install cloudflared` in Terminal, then try again."));
                    }
                    Ok(Err(e)) => return Err(format!("Homebrew couldn't be started ({e}). Run `brew install cloudflared` in Terminal, then try again.")),
                    Err(_) => return Err("Installing cloudflared with Homebrew took over 10 minutes. Run `brew install cloudflared` in Terminal, then try again.".into()),
                }
                return find(&root).ok_or_else(|| "Homebrew said it installed cloudflared, but the board can't find it. Try again.".into());
            }
            download(&root).await
        }
        .boxed()
    })
}

async fn download(root: &Path) -> Result<PathBuf, String> {
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };
    // On a Mac a .tgz with a signed program in it; on Linux the program itself.
    let linux = cfg!(target_os = "linux");
    let asset = if linux { format!("cloudflared-linux-{arch}") } else { format!("cloudflared-darwin-{arch}.tgz") };
    let fail = |why: String| format!("Couldn't download cloudflared ({why}). Install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ and try again.");
    let client = reqwest::Client::builder().timeout(Duration::from_secs(300)).user_agent("ckanban").build().map_err(|e| fail(e.to_string()))?;
    // The release's notes list each file's SHA-256 ("cloudflared-darwin-arm64.tgz: <hex>").
    let release = client
        .get("https://api.github.com/repos/cloudflare/cloudflared/releases/latest")
        .send()
        .await
        .map_err(|e| fail(e.without_url().to_string()))?
        .text()
        .await
        .map_err(|e| fail(e.without_url().to_string()))?;
    let release: Value = serde_json::from_str(&release).unwrap_or(Value::Null);
    let notes = release.get("body").and_then(Value::as_str).unwrap_or("");
    let want = notes
        .lines()
        .find_map(|l| l.trim().strip_prefix(&format!("{asset}:")).map(|h| h.trim().to_lowercase()))
        .filter(|h| h.len() == 64)
        .ok_or_else(|| fail("the release doesn't list its checksum".into()))?;
    let bytes = client
        .get(format!("https://github.com/cloudflare/cloudflared/releases/latest/download/{asset}"))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| fail(e.without_url().to_string()))?
        .bytes()
        .await
        .map_err(|e| fail(e.without_url().to_string()))?;
    let got = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, &bytes);
    let got: String = got.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    if got != want {
        return Err(fail("the file didn't match Cloudflare's checksum".into()));
    }
    let dir = root.join("bin");
    let work = dir.join("cloudflared-download");
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| fail(e.to_string()))?;
    std::fs::write(work.join(&asset), &bytes).map_err(|e| fail(e.to_string()))?;
    if linux {
        let bin = work.join(&asset);
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).map_err(|e| fail(e.to_string()))?;
        std::fs::rename(&bin, own_copy(root)).map_err(|e| fail(e.to_string()))?;
        let _ = std::fs::remove_dir_all(&work);
        return Ok(own_copy(root));
    }
    let tar = tokio::process::Command::new("/usr/bin/tar").arg("-xzf").arg(work.join(&asset)).arg("-C").arg(&work).output().await.map_err(|e| fail(e.to_string()))?;
    let bin = work.join("cloudflared");
    if !tar.status.success() || !bin.is_file() {
        return Err(fail("the archive had no cloudflared in it".into()));
    }
    // Signed: the signature must be intact and Cloudflare's.
    let sig = tokio::process::Command::new("/usr/bin/codesign").args(["-dv", "--verbose=2"]).arg(&bin).output().await.map_err(|e| fail(e.to_string()))?;
    let said = String::from_utf8_lossy(&sig.stderr).to_string();
    if !said.contains("not signed") {
        let ok = tokio::process::Command::new("/usr/bin/codesign").args(["--verify", "--strict"]).arg(&bin).status().await.is_ok_and(|s| s.success());
        if !ok || !said.contains("Authority=Developer ID Application: Cloudflare") {
            return Err(fail("its code signature isn't Cloudflare's".into()));
        }
    }
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).map_err(|e| fail(e.to_string()))?;
    std::fs::rename(&bin, own_copy(root)).map_err(|e| fail(e.to_string()))?;
    let _ = std::fs::remove_dir_all(&work);
    Ok(own_copy(root))
}

/// Ends a connector a previous daemon (or another process) left running, found by its pid file. Blocking.
pub fn stop_left_behind(root: &Path) {
    let file = root.join(PID_FILE);
    let Some(pid) = std::fs::read_to_string(&file).ok().and_then(|t| t.trim().parse::<i32>().ok()).filter(|p| *p > 1) else { return };
    let comm = std::process::Command::new("/bin/ps").args(["-p", &pid.to_string(), "-o", "comm="]).output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    if comm.ends_with("cloudflared") {
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    let _ = std::fs::remove_file(file);
}

struct Child {
    proc: tokio::process::Child,
    started: Instant,
}

#[derive(Default)]
struct State {
    child: Option<Child>,
    /// When the next start may happen after an exit, and the pause after the next one.
    retry_at: Option<Instant>,
    pause: Duration,
    /// Why the connector isn't running (plain words), "" when it is or isn't wanted.
    problem: String,
}

/// The daemon's connector (see the module notes).
pub struct Connector {
    root: PathBuf,
    file: Arc<SettingsFile>,
    state: Mutex<State>,
    gate: GateCheck,
    log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Connector {
    /// `gate` says whether the daemon's gate port is listening; the connector only runs while it is.
    pub fn new(root: &Path, file: Arc<SettingsFile>, gate: GateCheck, log: Arc<dyn Fn(&str) + Send + Sync>) -> Arc<Connector> {
        Arc::new(Connector { root: root.to_path_buf(), file, state: Mutex::new(State::default()), gate, log })
    }

    /// Ends a left-behind connector, then follows the settings every `every`.
    pub fn start(self: &Arc<Self>, every: Duration) {
        let me = self.clone();
        tokio::spawn(async move {
            let root = me.root.clone();
            let _ = tokio::task::spawn_blocking(move || stop_left_behind(&root)).await;
            loop {
                me.sync();
                tokio::time::sleep(every).await;
            }
        });
    }

    /// The connector is running.
    pub fn running(&self) -> bool {
        let mut st = self.state.lock();
        Self::reap(&mut st, &self.root, &self.log);
        st.child.is_some()
    }

    /// Why it isn't running when it should ("" otherwise).
    pub fn problem(&self) -> String {
        self.state.lock().problem.clone()
    }

    fn reap(st: &mut State, root: &Path, log: &Arc<dyn Fn(&str) + Send + Sync>) {
        let Some(c) = st.child.as_mut() else { return };
        if let Ok(Some(status)) = c.proc.try_wait() {
            let lived = c.started.elapsed();
            st.child = None;
            set_running_pid(None);
            let _ = std::fs::remove_file(root.join(PID_FILE));
            // A connector that ran a while starts again soon; one that keeps failing waits longer each time.
            st.pause = if lived > Duration::from_secs(120) { Duration::from_secs(2) } else { (st.pause * 2).clamp(Duration::from_secs(2), RETRY_MAX) };
            st.retry_at = Some(Instant::now() + st.pause);
            let tail = last_line(&root.join(LOG_FILE));
            st.problem = format!("cloudflared stopped ({status}){}", if tail.is_empty() { String::new() } else { format!(": {tail}") });
            log(&format!("phone access through Cloudflare: {}; starting it again in {}s", st.problem, st.pause.as_secs()));
        }
    }

    /// Starts or stops the connector to match the settings and the gate port. Quick: no waiting on the process.
    pub fn sync(&self) {
        let want = self.file.ready().is_ok();
        // Only asked while wanted: the gate port is closed whenever the settings aren't ready.
        let gate = if want { (self.gate)() } else { Ok(()) };
        let mut st = self.state.lock();
        Self::reap(&mut st, &self.root, &self.log);
        if !want || gate.is_err() {
            if let Some(mut c) = st.child.take() {
                let _ = c.proc.start_kill();
                set_running_pid(None);
                let _ = std::fs::remove_file(self.root.join(PID_FILE));
                (self.log)(&match &gate {
                    Err(why) => format!("phone access through Cloudflare: connector stopped: {why}"),
                    Ok(()) => "phone access through Cloudflare: connector stopped".to_string(),
                });
            }
            *st = State::default();
            if let Err(why) = gate {
                st.problem = why;
            }
            return;
        }
        if st.child.is_some() || st.retry_at.is_some_and(|t| Instant::now() < t) {
            return;
        }
        match self.spawn() {
            Ok(c) => {
                st.child = Some(c);
                st.problem.clear();
                (self.log)("phone access through Cloudflare: connector started");
            }
            Err(why) => {
                st.pause = (st.pause * 2).clamp(Duration::from_secs(5), RETRY_MAX);
                st.retry_at = Some(Instant::now() + st.pause);
                if st.problem != why {
                    (self.log)(&format!("phone access through Cloudflare: connector can't start: {why}"));
                }
                st.problem = why;
            }
        }
    }

    /// Stops it now (turning off); `sync` keeps it stopped while the settings aren't ready.
    pub fn stop(&self) {
        let mut st = self.state.lock();
        if let Some(mut c) = st.child.take() {
            let _ = c.proc.start_kill();
            set_running_pid(None);
            let _ = std::fs::remove_file(self.root.join(PID_FILE));
        }
        *st = State::default();
    }

    fn spawn(&self) -> Result<Child, String> {
        let bin = find(&self.root).ok_or("cloudflared isn't installed: run the setup again")?;
        let token = read_token(&self.root).ok_or("the tunnel's token is missing: run the setup again")?;
        let token_file = self.root.join(RUN_TOKEN_FILE);
        settings::write_private(&token_file, token.as_bytes()).map_err(|e| format!("can't write the token file: {e}"))?;
        let log = self.root.join(LOG_FILE);
        if std::fs::metadata(&log).is_ok_and(|m| m.len() > LOG_MAX) {
            let _ = std::fs::remove_file(&log);
        }
        let out = std::fs::OpenOptions::new().create(true).append(true).open(&log).map_err(|e| e.to_string())?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        let proc = tokio::process::Command::new(&bin)
            .args(["tunnel", "--no-autoupdate", "run"])
            .env("TUNNEL_TOKEN_FILE", &token_file)
            .env_remove("TUNNEL_TOKEN")
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(err)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("{}: {e}", bin.display()))?;
        if let Some(pid) = proc.id() {
            let _ = std::fs::write(self.root.join(PID_FILE), pid.to_string());
        }
        set_running_pid(proc.id());
        Ok(Child { proc, started: Instant::now() })
    }
}

/// The last line cloudflared logged, for the status (it never logs the token).
fn last_line(log: &Path) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(log) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(2048)));
    let mut buf = String::new();
    let _ = f.read_to_string(&mut buf);
    buf.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").chars().take(300).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ck-cf-conn-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn token_file_is_private() {
        let d = dir("tok");
        assert!(read_token(&d).is_none());
        save_token(&d, "secret-token").unwrap();
        assert_eq!(read_token(&d).unwrap(), "secret-token");
        assert_eq!(std::fs::metadata(token_path(&d)).unwrap().permissions().mode() & 0o777, 0o600);
        remove_token(&d);
        assert!(read_token(&d).is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Runs a stub cloudflared only while the settings are ready, with the token in a file, never in its arguments
    /// or environment. One test owns `CKANBAN_CLOUDFLARED` in this process.
    #[tokio::test]
    async fn runs_while_ready_and_keeps_the_token_off_the_command_line() {
        let d = dir("run");
        let stub = d.join("cloudflared-stub");
        let seen = d.join("seen.txt");
        std::fs::write(&stub, format!("#!/bin/sh\necho \"args=$* env=$TUNNEL_TOKEN file=$(cat \"$TUNNEL_TOKEN_FILE\")\" > '{}'\nexec sleep 30\n", seen.display())).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        unsafe { std::env::set_var("CKANBAN_CLOUDFLARED", &stub) };
        let file = Arc::new(SettingsFile::new(&d));
        // The gate port as the test says: listening or not.
        let gate_up = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let g = gate_up.clone();
        let gate: GateCheck = Arc::new(move || if g.load(std::sync::atomic::Ordering::SeqCst) { Ok(()) } else { Err("the gate port isn't listening".into()) });
        let c = Connector::new(&d, file, gate, Arc::new(|_: &str| {}));
        c.sync();
        assert!(!c.running());
        let mut s = super::super::settings::CfSettings {
            enabled: true,
            stage: settings::STAGE_DONE.into(),
            team_domain: "t.cloudflareaccess.com".into(),
            aud: "a".into(),
            allowed_emails: vec!["a@b.c".into()],
            hostname: "x.example.dev".into(),
            ..Default::default()
        };
        settings::write(&d, &s).unwrap();
        c.sync();
        assert!(!c.running(), "no token yet");
        assert!(c.problem().contains("token"));
        save_token(&d, "tok-123").unwrap();
        c.state.lock().retry_at = None;
        c.sync();
        assert!(c.running());
        for _ in 0..200 {
            if seen.exists() && std::fs::read_to_string(&seen).unwrap().contains("file=") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(std::fs::read_to_string(&seen).unwrap().trim(), "args=tunnel --no-autoupdate run env= file=tok-123");
        assert!(d.join(PID_FILE).exists());
        assert!(running_pid().is_some());
        // The gate port stops listening: the connector stops too, and says why; it starts again once the port is back.
        gate_up.store(false, std::sync::atomic::Ordering::SeqCst);
        c.sync();
        assert!(!c.running());
        assert!(running_pid().is_none());
        assert_eq!(c.problem(), "the gate port isn't listening");
        gate_up.store(true, std::sync::atomic::Ordering::SeqCst);
        c.sync();
        assert!(c.running());
        assert!(c.problem().is_empty());
        s.enabled = false;
        settings::write(&d, &s).unwrap();
        c.sync();
        assert!(!c.running());
        assert!(!d.join(PID_FILE).exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}

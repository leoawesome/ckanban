//! The AI tools on this computer: which version is installed, whether a newer one is out, and updating one on the
//! user's click (`GET /api/ai-tools`, `POST /api/ai-tools/:id/update`).
//!
//! - Checks run in the background: at start and every `CHECK_EVERY_MS` for new versions; every `LOOK_EVERY` a few file
//!   stats notice a tool that was updated somewhere else (a terminal). A check that fails says nothing.
//! - An update runs the tool's own update command on the copy the board starts (`<tool> update`), or Homebrew's for a
//!   copy Homebrew installed. A copy inside an app (Codex in ChatGPT) is updated by that app, never by the board.
//! - It is called done only when the tool then reports another version.
//! - Claude and Grok keep each version in its own file, and Gemini's updater moves the file in use aside (tried
//!   2026-12-22: a session started before went on through the update), so running tickets aren't touched. npm and
//!   Homebrew delete the files in use, and `codex update` may restart Codex's background server: those wait until no
//!   run of the board uses that AI, and runs that start meanwhile wait in `ready`.
//! - After an update, and when Claude Code's file changed, Claude's model list is read again (`claude/models.rs`) and
//!   every AI is probed again.

use std::collections::{BTreeMap, HashMap};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::watch;

use ckanban_core::host::{MAC, MACHINE};
use ckanban_core::time::{iso, now_ms};

use super::catalog::Catalog;
use super::claude::{install, models};
use super::run::inherited_env;
use super::terminal::{command_name, configured_bin};
use super::{CLAUDE, CODEX, GEMINI, GROK, PROVIDER_IDS, provider_name};
use crate::gate::update::is_newer;

const CHECK_EVERY_MS: f64 = 6.0 * 3600_000.0;
const LOOK_EVERY: Duration = Duration::from_secs(60);
/// `--version`, `update --check`.
const ASK_WAIT: Duration = Duration::from_secs(20);
const HTTP_WAIT: Duration = Duration::from_secs(8);
const HTTP_MAX: usize = 2 << 20;
/// An update that takes longer is stopped: asked to end first, so npm and Homebrew can put the old copy back.
const UPDATE_WAIT: Duration = Duration::from_secs(30 * 60);
const STOP_WAIT: Duration = Duration::from_secs(60);
/// How long an update waits for a moment without runs of its AI.
const QUIET_WAIT: Duration = Duration::from_secs(6 * 3600);
const QUIET_EVERY: Duration = Duration::from_secs(3);
/// How much of the updater's output is read for the reason it failed.
const TAIL: u64 = 16 << 10;

// ---- runs wait while their AI's files are replaced ----

#[derive(Default)]
struct Gate {
    /// AIs whose files are being replaced: their runs wait.
    held: Vec<&'static str>,
    /// Runs on their way to starting their AI, which `ps` doesn't show yet.
    starting: Vec<&'static str>,
}

static GATE: LazyLock<watch::Sender<Gate>> = LazyLock::new(|| watch::Sender::new(Gate::default()));

/// A run about to start its AI. Keep it until the process is there: an update waits for it.
#[must_use]
pub struct Starting(&'static str);

impl Drop for Starting {
    fn drop(&mut self) {
        GATE.send_if_modified(|g| {
            if let Some(i) = g.starting.iter().position(|x| *x == self.0) {
                g.starting.swap_remove(i);
            }
            false
        });
    }
}

/// Waits while an update replaces the files of AI `id` (at once otherwise). Everything of the board that starts an AI
/// for work calls it first.
pub async fn ready(id: &'static str) -> Starting {
    let mut rx = GATE.subscribe();
    loop {
        let mut free = false;
        GATE.send_if_modified(|g| {
            free = !g.held.contains(&id);
            if free {
                g.starting.push(id);
            }
            false
        });
        if free {
            return Starting(id);
        }
        let _ = rx.wait_for(|g| !g.held.contains(&id)).await;
    }
}

/// `ready` for a run that can be stopped while it waits: None then, and nothing should start.
pub async fn ready_unless(id: &'static str, stopped: &AtomicBool) -> Option<Starting> {
    let stop = async {
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            if stopped.load(Ordering::SeqCst) {
                return;
            }
        }
    };
    tokio::select! {
        biased;
        s = ready(id) => Some(s),
        _ = stop => None,
    }
}

/// Holds new runs of one AI until dropped (also when the update panics).
struct Hold(&'static str);

impl Hold {
    fn new(id: &'static str) -> Hold {
        GATE.send_modify(|g| g.held.push(id));
        Hold(id)
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        GATE.send_modify(|g| {
            if let Some(i) = g.held.iter().position(|x| *x == self.0) {
                g.held.swap_remove(i);
            }
        });
    }
}

// ---- how a copy was installed ----

/// How the copy the board runs was installed, read from where its file really is.
#[derive(Debug, Clone, PartialEq)]
enum How {
    /// The tool's own installer.
    Own,
    /// npm (or bun, pnpm): the folder its packages share.
    Npm { packages: String },
    Homebrew { brew: String, name: String, cask: bool, folder: String },
    /// Inside a Mac app, which updates it.
    App { app: String },
}

/// Homebrew's packages of these tools. Any other one a copy sits in (node, mise, volta; Homebrew's own "grok" is
/// something else) only carries it, and updating that would be wrong.
const BREW_NAMES: [&str; 5] = ["claude-code", "claude-code@latest", "codex", "antigravity-cli", "grok-build"];

fn how_of(real: &str) -> How {
    if MAC && let Some(i) = real.find(".app/Contents/") {
        return How::App { app: real[..i + 4].to_string() };
    }
    for (dir, cask) in [("/Caskroom/", true), ("/Cellar/", false)] {
        if let Some(i) = real.find(dir) {
            let name = real[i + dir.len()..].split('/').next().unwrap_or("").to_string();
            let folder = format!("{}{dir}{name}/", &real[..i]);
            if BREW_NAMES.contains(&name.as_str()) {
                return How::Homebrew { brew: format!("{}/bin/brew", &real[..i]), name, cask, folder };
            }
        }
    }
    const MODULES: &str = "/node_modules/";
    if let Some(i) = real.find(MODULES) {
        let at = i + MODULES.len();
        // "@openai/codex" and "@openai/codex-darwin-arm64" share the scope's folder.
        let first = real[at..].split('/').next().unwrap_or("");
        return How::Npm { packages: format!("{}{first}/", &real[..at]) };
    }
    How::Own
}

impl How {
    fn word(&self) -> &'static str {
        match self {
            How::Own => "own",
            How::Npm { .. } => "npm",
            How::Homebrew { .. } => "homebrew",
            How::App { .. } => "app",
        }
    }

    /// Updating takes files away that running work may still need.
    fn needs_quiet(&self, id: &str) -> bool {
        matches!(self, How::Npm { .. } | How::Homebrew { .. }) || id == CODEX
    }
}

/// The app's name ("ChatGPT").
fn app_name(app: &str) -> &str {
    let name = app.rsplit('/').next().unwrap_or(app);
    name.strip_suffix(".app").unwrap_or(name)
}

#[derive(Debug, Clone, PartialEq)]
struct Found {
    /// What the board starts.
    path: PathBuf,
    /// The file behind it, its size, number and change time: another one means the tool was updated. Not the date it
    /// was written: npm gives every file the same one.
    stamp: (PathBuf, u64, u64, (i64, i64)),
    how: How,
}

/// A few file checks. Blocking.
fn found_at(path: PathBuf) -> Option<Found> {
    let real = std::fs::canonicalize(&path).ok()?;
    let meta = std::fs::metadata(&real).ok()?;
    let how = how_of(&real.to_string_lossy());
    Some(Found { path, stamp: (real, meta.len(), meta.ino(), (meta.ctime(), meta.ctime_nsec())), how })
}

/// The copy of AI `id` the board's runs start.
async fn find(id: &'static str) -> Option<Found> {
    let bin = configured_bin(id);
    let path = match id {
        CLAUDE if bin == "claude" => Some(install::find_claude(install::FindClaude::default()).await.1),
        CLAUDE => Some(std::env::var("PATH").unwrap_or_default()),
        _ => None,
    };
    let look = move || {
        let p = match path {
            Some(path) if !bin.contains('/') => install::which(&bin, &path)?,
            Some(_) => PathBuf::from(&bin),
            None => (super::registry::ai(id)?.find)(&bin)?,
        };
        found_at(p)
    };
    tokio::task::spawn_blocking(look).await.ok().flatten()
}

// ---- versions ----

/// The first version in a text: "codex-cli 0.179.0-alpha.5.1" → "0.179.0-alpha.5.1".
fn version_in(text: &str) -> Option<String> {
    text.split(|c: char| c.is_whitespace() || "(),\"".contains(c)).map(|w| w.strip_prefix('v').unwrap_or(w)).find(|w| is_version(w)).map(str::to_string)
}

/// Digits, a dot, digits, then what versions are made of: also what may be shown on the page.
fn is_version(w: &str) -> bool {
    let mut parts = w.splitn(3, '.');
    let digits = |p: Option<&str>| p.is_some_and(|p| p.starts_with(|c: char| c.is_ascii_digit()));
    w.len() <= 40 && digits(parts.next()) && digits(parts.next()) && w.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
}

/// The environment of a tool started for a check or an update: the daemon's without a run's identity, with the tool's
/// own folder first (npm and node are often beside it) and the usual ones after.
fn tool_env(program: &Path) -> Vec<(String, String)> {
    let mut env = inherited_env(std::env::vars());
    let mut dirs: Vec<String> = program.parent().map(|d| vec![d.to_string_lossy().into_owned()]).unwrap_or_default();
    dirs.extend(install::path_for_runs(&std::env::var("PATH").unwrap_or_default()).split(':').map(str::to_string));
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(str::to_string));
    let mut path: Vec<String> = Vec::new();
    for d in dirs {
        if !d.is_empty() && !path.contains(&d) {
            path.push(d);
        }
    }
    env.retain(|(k, _)| k != "PATH" && k != "CLAUDECODE");
    env.push(("PATH".into(), path.join(":")));
    env.push(("NO_COLOR".into(), "1".into()));
    env
}

/// Runs a short command and gives its stdout; None when it fails or takes too long.
async fn ask(program: &Path, args: &[&str]) -> Option<String> {
    let out = tokio::process::Command::new(program)
        .args(args)
        .env_clear()
        .envs(tool_env(program))
        .current_dir(ckanban_core::home::home_dir())
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(ASK_WAIT, out).await.ok()?.ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn installed_version(f: &Found) -> Option<String> {
    version_in(&ask(&f.path, &["--version"]).await?)
}

/// Where new versions are read. `CKANBAN_AI_VERSIONS_URL` (tests only) is a stand-in for all of them.
struct Sources {
    npm: String,
    brew: String,
    agy: String,
}

impl Sources {
    fn from_env() -> Sources {
        match std::env::var("CKANBAN_AI_VERSIONS_URL").ok().filter(|u| !u.is_empty()) {
            Some(u) => Sources { npm: u.clone(), brew: u.clone(), agy: u },
            None => Sources {
                npm: "https://registry.npmjs.org".into(),
                brew: "https://formulae.brew.sh/api".into(),
                // Where `agy update` itself looks.
                agy: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app".into(),
            },
        }
    }
}

async fn get_json(http: &reqwest::Client, url: &str) -> Option<Value> {
    let get = async {
        let mut r = http.get(url).header("user-agent", "ckanban").header("accept", "application/json").send().await.ok()?;
        if !r.status().is_success() {
            return None;
        }
        let mut buf = Vec::new();
        while let Some(c) = r.chunk().await.ok()? {
            if buf.len() + c.len() > HTTP_MAX {
                return None;
            }
            buf.extend_from_slice(&c);
        }
        serde_json::from_slice(&buf).ok()
    };
    tokio::time::timeout(HTTP_WAIT, get).await.ok().flatten()
}

/// The newest version `f` can be updated to, from where its own updater gets it; None when that can't be found out.
async fn latest_version(http: &reqwest::Client, from: &Sources, id: &str, f: &Found) -> Option<String> {
    let text = |v: Option<Value>, at: &str| v?.pointer(at)?.as_str().map(str::to_string);
    let v = match (&f.how, id) {
        (How::App { .. }, _) => None,
        (How::Homebrew { name, cask: true, .. }, _) => text(get_json(http, &format!("{}/cask/{name}.json", from.brew)).await, "/version").map(|v| v.split(',').next().unwrap_or("").to_string()),
        (How::Homebrew { name, .. }, _) => text(get_json(http, &format!("{}/formula/{name}.json", from.brew)).await, "/versions/stable"),
        (_, CLAUDE) => {
            // `claude update` follows the user's own channel.
            let stable = tokio::task::spawn_blocking(install::stable_channel).await.unwrap_or(false);
            text(get_json(http, &format!("{}/@anthropic-ai/claude-code/{}", from.npm, if stable { "stable" } else { "latest" })).await, "/version")
        }
        (_, CODEX) => text(get_json(http, &format!("{}/@openai/codex/latest", from.npm)).await, "/version"),
        (_, GEMINI) => {
            let os = if MAC { "darwin" } else { "linux" };
            let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };
            text(get_json(http, &format!("{}/manifests/{os}_{arch}.json", from.agy)).await, "/version")
        }
        (_, GROK) => text(ask(&f.path, &["update", "--check", "--json"]).await.and_then(|t| serde_json::from_str(t.trim()).ok()), "/latestVersion"),
        _ => None,
    };
    v.filter(|v| is_version(v))
}

// ---- the service ----

#[derive(Default)]
struct Tool {
    found: Option<Found>,
    version: Option<String>,
    latest: Option<String>,
    checked_at: Option<String>,
    /// The last update since the daemon started: `{state, from, to, waiting, error, newModels, startedAt, finishedAt}`.
    update: Option<Value>,
}

type OnChange = Arc<dyn Fn(Value) + Send + Sync>;

/// One per daemon.
pub struct AiTools {
    root: PathBuf,
    catalog: Arc<Catalog>,
    http: reqwest::Client,
    sources: Sources,
    tools: Mutex<BTreeMap<&'static str, Tool>>,
    /// One look, and one check for new versions, at a time.
    looking: tokio::sync::Mutex<()>,
    on_change: Mutex<Option<OnChange>>,
    carried: Mutex<Vec<Carried>>,
    off: bool,
}

/// An update that was running when the board restarted.
struct Carried {
    id: &'static str,
    pid: i32,
    from: String,
    left: Duration,
    hold: Option<Hold>,
}

/// `CKANBAN_AI_TOOLS=off` (tests): no checks and no updates, so nothing reaches the real tools or the internet.
fn off() -> bool {
    std::env::var("CKANBAN_AI_TOOLS").is_ok_and(|v| v == "off")
}

impl AiTools {
    /// Reads the kept model list, so the first answer already has the right names. Blocking (one small file).
    pub fn new(root: &Path, catalog: Arc<Catalog>) -> Arc<Self> {
        models::load(&models_file(root));
        let me = Arc::new(AiTools {
            root: root.to_path_buf(),
            catalog,
            http: reqwest::Client::builder().build().expect("http client"),
            sources: Sources::from_env(),
            tools: Mutex::new(PROVIDER_IDS.into_iter().map(|id| (id, Tool::default())).collect()),
            looking: Default::default(),
            on_change: Mutex::new(None),
            carried: Default::default(),
            off: off(),
        });
        if !me.off {
            me.carry_on();
        }
        me
    }

    /// Called with `json()` whenever something in it changed.
    pub fn on_change(&self, f: impl Fn(Value) + Send + Sync + 'static) {
        *self.on_change.lock() = Some(Arc::new(f));
    }

    fn changed(&self) {
        let cb = self.on_change.lock().clone();
        if let Some(cb) = cb {
            cb(self.json());
        }
    }

    /// Starts the background checks.
    pub fn watch(self: &Arc<Self>) {
        if self.off {
            return;
        }
        for c in std::mem::take(&mut *self.carried.lock()) {
            self.finish_with(c.id, async move |me: Arc<Self>| {
                if c.hold.is_some() {
                    let end = tokio::time::Instant::now() + c.left;
                    while group_alive(c.pid) && tokio::time::Instant::now() < end {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                    end_group(c.pid).await;
                }
                let said = tail(&me.root.join(format!("ai-update-{}.log", c.id)));
                me.ended(c.id, c.from, Vec::new(), Err(said), c.hold, format!("{} update", command_name(c.id))).await
            });
        }
        let me = self.clone();
        tokio::spawn(async move {
            // Wall clock, so a Mac that slept checks soon after it wakes.
            let mut checked = f64::NEG_INFINITY;
            loop {
                if now_ms() - checked >= CHECK_EVERY_MS {
                    checked = now_ms();
                    me.check().await;
                } else {
                    me.look(false, None).await;
                }
                tokio::time::sleep(LOOK_EVERY).await;
            }
        });
    }

    /// Looks at the tools and asks for new versions now (at start, every 6 hours, "Check again").
    pub async fn check(self: &Arc<Self>) {
        if self.off {
            return;
        }
        self.look(true, None).await;
        let _one = self.looking.lock().await;
        let found: Vec<(&'static str, Found)> = self.tools.lock().iter().filter_map(|(id, t)| Some((*id, t.found.clone()?))).collect();
        let asked = found.iter().map(|(id, f)| async move { (*id, latest_version(&self.http, &self.sources, id, f).await) });
        let asked = futures_util::future::join_all(asked).await;
        {
            let mut g = self.tools.lock();
            for (id, latest) in asked {
                let Some(t) = g.get_mut(id) else { continue };
                match latest {
                    Some(v) => {
                        t.latest = Some(v);
                        t.checked_at = Some(iso(now_ms()));
                    }
                    // Not found out: a newer version seen before is still out, but nothing says this one is the newest.
                    None => t.latest = t.latest.take().filter(|l| t.version.as_deref().is_some_and(|v| is_newer(l, v))),
                }
            }
        }
        self.changed();
    }

    /// Notices a tool that appeared, went or was replaced: its version is read again, and Claude's model list when it
    /// is Claude's (`models_too`: that list anyway; `again`: the AI just updated, read whatever its file says). Then every AI is probed again.
    async fn look(self: &Arc<Self>, models_too: bool, again: Option<&str>) {
        let _one = self.looking.lock().await;
        let now = futures_util::future::join_all(PROVIDER_IDS.map(|id| async move { (id, find(id).await) })).await;
        let moved: Vec<(&'static str, Option<Found>)> = {
            let g = self.tools.lock();
            now.into_iter().filter(|(id, f)| again == Some(*id) || g[id].found != *f || (f.is_some() && g[id].version.is_none())).collect()
        };
        let claude = moved.iter().any(|(id, _)| *id == CLAUDE);
        let read = futures_util::future::join_all(moved.into_iter().map(|(id, f)| async move {
            let v = match &f {
                Some(f) => installed_version(f).await,
                None => None,
            };
            (id, f, v)
        }))
        .await;
        let mut any = false;
        {
            let mut g = self.tools.lock();
            for (id, found, version) in read {
                let Some(t) = g.get_mut(id) else { continue };
                any |= t.version != version || t.found != found;
                (t.found, t.version) = (found, version);
            }
        }
        let models = (claude || models_too) && self.read_models().await;
        if any || models {
            self.catalog.probed().await;
            self.changed();
        }
    }

    /// Asks Claude Code for its models; true when the list changed.
    async fn read_models(&self) -> bool {
        let Some(path) = self.tools.lock()[CLAUDE].found.as_ref().map(|f| f.path.clone()) else { return false };
        let Some(list) = models::read(&path).await else { return false };
        let file = models_file(&self.root);
        tokio::task::spawn_blocking(move || models::keep(list, &file)).await.unwrap_or(false)
    }

    /// `GET /api/ai-tools`: every AI, from what is kept.
    pub fn json(&self) -> Value {
        let g = self.tools.lock();
        Value::Array(PROVIDER_IDS.iter().map(|id| tool_json(id, &g[id])).collect())
    }

    /// Updates running now, for the restart that waits for a quiet moment (one still waiting itself doesn't count).
    pub fn updating(&self) -> Vec<String> {
        self.tools.lock().iter().filter(|(_, t)| state_of(t) == "updating").map(|(id, _)| format!("updating {}", provider_name(id))).collect()
    }

    /// Opens the app AI `id` is part of (Codex in ChatGPT), where its update is.
    pub async fn open_app(&self, id: &str) -> Result<Value, (u16, String)> {
        let how = self.tools.lock().get(id).and_then(|t| t.found.as_ref().map(|f| f.how.clone()));
        let Some(How::App { app }) = how else { return Err((409, "This AI isn't part of an app.".into())) };
        let bin = std::env::var("CKANBAN_OPEN_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "open".into());
        let ran = tokio::process::Command::new(bin).arg("-a").arg(&app).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().await;
        match ran {
            Ok(s) if s.success() => Ok(json!({ "opened": app_name(&app) })),
            _ => Err((500, format!("Couldn't open {}. Open it yourself on this {MACHINE}.", app_name(&app)))),
        }
    }

    /// The user's click on Update. Ok((every AI, started)): false when that AI's update already runs.
    pub fn update(self: &Arc<Self>, id: &str) -> Result<(Value, bool), (u16, String)> {
        let Some(id) = super::choice::ai_id(id) else { return Err((404, "No such AI.".into())) };
        let name = provider_name(id);
        let (found, from) = {
            let mut g = self.tools.lock();
            let t = g.get_mut(id).expect("every AI is listed");
            if matches!(state_of(t), "waiting" | "updating") {
                drop(g);
                return Ok((self.json(), false));
            }
            let (Some(found), Some(from)) = (t.found.clone(), t.version.clone()) else {
                return Err((409, format!("{name} isn't installed on this {MACHINE}.")));
            };
            if let How::App { app } = &found.how {
                return Err((409, format!("{name} updates with the {} app.", app_name(app))));
            }
            let Some(to) = newer(t) else { return Err((409, format!("There is no newer {name} to install."))) };
            t.update = Some(json!({ "state": "updating", "from": from, "to": to, "waiting": 0, "error": null, "newModels": [], "startedAt": iso(now_ms()), "finishedAt": null }));
            (found, from)
        };
        self.changed();
        self.finish_with(id, async move |me| me.run_update(id, found, from).await);
        Ok((self.json(), true))
    }

    /// Runs an update in the background and keeps how it ended.
    fn finish_with<F>(self: &Arc<Self>, id: &'static str, work: impl FnOnce(Arc<Self>) -> F)
    where
        F: Future<Output = Result<(String, Vec<String>), String>> + Send + 'static,
    {
        let me = self.clone();
        // Its own task: a panic in it still ends the state, never stuck half way.
        let work = tokio::spawn(work(self.clone()));
        tokio::spawn(async move {
            let r = work.await.unwrap_or_else(|_| Err("The update stopped unexpectedly.".into()));
            let _ = tokio::fs::remove_file(me.running_file(id)).await;
            me.set(id, |u| {
                match r {
                    Ok((version, new)) => {
                        u["state"] = json!("done");
                        u["to"] = json!(version);
                        u["newModels"] = json!(new);
                    }
                    Err(e) => {
                        u["state"] = json!("failed");
                        u["error"] = json!(e);
                    }
                }
                u["finishedAt"] = json!(iso(now_ms()));
            });
        });
    }

    /// The updater running now, for a board that restarts meanwhile (the updater goes on without it).
    fn running_file(&self, id: &str) -> PathBuf {
        self.root.join(format!("ai-update-{id}.json"))
    }

    /// Updates the board started before it restarted: runs of those AIs wait from now on. Blocking (small files).
    fn carry_on(&self) {
        for id in PROVIDER_IDS {
            let file = self.running_file(id);
            let Some(v) = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { continue };
            let (Some(pid), Some(from), Some(at)) = (v["pid"].as_i64().and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1), v["from"].as_str(), v["startedMs"].as_f64()) else {
                let _ = std::fs::remove_file(&file);
                continue;
            };
            let left = UPDATE_WAIT.as_millis() as f64 - (now_ms() - at);
            // Its process id may be another program's by now when it is older than an update can be.
            let alive = left > 0.0 && group_alive(pid);
            if let Some(t) = self.tools.lock().get_mut(id) {
                t.update = Some(json!({ "state": "updating", "from": from, "to": v["to"], "waiting": 0, "error": null, "newModels": [], "startedAt": iso(at), "finishedAt": null }));
            }
            self.carried.lock().push(Carried { id, pid, from: from.to_string(), left: Duration::from_millis(left.max(0.0) as u64), hold: alive.then(|| Hold::new(id)) });
        }
    }

    fn set(&self, id: &'static str, f: impl FnOnce(&mut Value)) {
        if let Some(u) = self.tools.lock().get_mut(id).and_then(|t| t.update.as_mut()) {
            f(u);
        }
        self.changed();
    }

    /// The labels the catalog's kept answer marks as new for `id` (`look` probed again if the update changed anything).
    fn new_models(&self, id: &str) -> Vec<String> {
        let list = self.catalog.kept().unwrap_or_default();
        let new = list.iter().find(|e| e["id"] == id).and_then(|e| e["newModels"].as_array().cloned()).unwrap_or_default();
        new.iter().filter_map(Value::as_str).map(str::to_string).collect()
    }

    /// Ok((the version now, models that came with it)); Err: why it failed, in plain words.
    async fn run_update(self: &Arc<Self>, id: &'static str, found: Found, from: String) -> Result<(String, Vec<String>), String> {
        let name = provider_name(id);
        let before = self.new_models(id);
        let hold = if found.how.needs_quiet(id) {
            Some(self.quiet(id, &found).await?)
        } else {
            // Its updater moves the file aside, then writes the new one: nothing should start in between.
            (id == GEMINI).then(|| Hold::new(id))
        };
        let (program, args) = command(&found);
        let to = self.tools.lock()[id].update.as_ref().map(|u| u["to"].clone());
        let file = self.running_file(id);
        let started = |pid: i32| {
            let text = json!({ "pid": pid, "from": from, "to": to, "startedMs": now_ms() }).to_string();
            if let Err(e) = ckanban_core::atomic::atomic_write(&file, text) {
                eprintln!("couldn't note the update of {name}: {e}");
            }
        };
        let ran = run_command(&program, &args, &self.root.join(format!("ai-update-{id}.log")), started).await;
        let shown = [program.to_string_lossy().into_owned()].into_iter().chain(args).collect::<Vec<_>>().join(" ");
        self.ended(id, from, before, ran, hold, shown).await
    }

    /// The updater ended: what the tool says now.
    async fn ended(self: &Arc<Self>, id: &'static str, from: String, before: Vec<String>, ran: Result<(), String>, hold: Option<Hold>, shown: String) -> Result<(String, Vec<String>), String> {
        let name = provider_name(id);
        // What counts is the version the tool reports now, whatever its updater said.
        self.look(false, Some(id)).await;
        let now = self.tools.lock()[id].version.clone();
        drop(hold);
        match (now, ran) {
            (Some(v), _) if v != from => {
                let new = self.new_models(id).into_iter().filter(|m| !before.contains(m)).collect();
                Ok((v, new))
            }
            (Some(_), Ok(())) => Err(format!("The updater finished, but {name} is still {from}.")),
            (Some(_), Err(why)) => Err(format!("{} You still have {name} {from}, and it works.", in_words(&why, name, &shown))),
            (None, ran) => {
                let why = ran.err().map(|w| in_words(&w, name, &shown) + " ").unwrap_or_default();
                Err(format!("{why}{name} doesn't answer now. Run `{shown}` in a terminal on this {MACHINE}."))
            }
        }
    }

    /// Waits until no run of the board uses `id`, saying so on the page, and holds new ones from then on.
    async fn quiet(&self, id: &'static str, found: &Found) -> Result<Hold, String> {
        let folder = match &found.how {
            How::Npm { packages } => Some(packages.clone()),
            How::Homebrew { folder, .. } => Some(folder.clone()),
            _ => None,
        };
        let mut shown = 0;
        let since = now_ms();
        loop {
            // Held before counting, so nothing starts between the count and the update.
            let hold = Hold::new(id);
            // Those on their way first: once gone from there, `ps` has them.
            let starting = GATE.borrow().starting.iter().filter(|x| **x == id).count();
            let n = in_use(&command_name(id), folder.as_deref()).await.max(starting);
            if n != shown {
                shown = n;
                self.set(id, |u| {
                    u["state"] = json!(if n > 0 { "waiting" } else { "updating" });
                    u["waiting"] = json!(n);
                });
            }
            if n == 0 {
                return Ok(hold);
            }
            drop(hold);
            if now_ms() - since > QUIET_WAIT.as_millis() as f64 {
                return Err(format!("{0} was in use for 6 hours, so nothing was changed. Try again when no ticket runs on {0}.", provider_name(id)));
            }
            tokio::time::sleep(QUIET_EVERY).await;
        }
    }
}

fn models_file(root: &Path) -> PathBuf {
    root.join("claude-models.json")
}

fn state_of(t: &Tool) -> &str {
    t.update.as_ref().and_then(|u| u["state"].as_str()).unwrap_or("")
}

/// The newer version that is out, if the board can install it.
fn newer(t: &Tool) -> Option<String> {
    if matches!(t.found.as_ref()?.how, How::App { .. }) {
        return None;
    }
    let (latest, now) = (t.latest.clone()?, t.version.as_deref()?);
    is_newer(&latest, now).then_some(latest)
}

fn tool_json(id: &str, t: &Tool) -> Value {
    let how = t.found.as_ref().map(|f| &f.how);
    json!({
        "id": id,
        "name": provider_name(id),
        "installed": t.found.is_some(),
        "version": t.version,
        "latest": t.latest,
        "updateAvailable": newer(t).is_some(),
        "checkedAt": t.checked_at,
        "managedBy": how.map(How::word),
        "app": match how { Some(How::App { app }) => Some(app_name(app)), _ => None },
        "update": t.update,
    })
}

/// The command that updates this copy, the way it was installed. npm copies too: each tool's own `update` runs npm.
fn command(f: &Found) -> (PathBuf, Vec<String>) {
    match &f.how {
        How::Homebrew { brew, name, cask, .. } => (PathBuf::from(brew), ["upgrade"].into_iter().chain(cask.then_some("--cask")).chain([name.as_str()]).map(str::to_string).collect()),
        _ => (f.path.clone(), vec!["update".into()]),
    }
}

/// Runs an update to its end, its output in `log` (a file, so a program it leaves behind can't hold a pipe open). In a
/// process group of its own: a restart of the board doesn't cut it off half way. Err: what it said.
async fn run_command(program: &Path, args: &[String], log: &Path, started: impl FnOnce(i32)) -> Result<(), String> {
    let files = std::fs::File::create(log).and_then(|f| Ok((f.try_clone()?, f)));
    let (out, err) = files.map_err(|e| e.to_string())?;
    let child = tokio::process::Command::new(program).args(args).env_clear().envs(tool_env(program)).current_dir(ckanban_core::home::home_dir()).stdin(Stdio::null()).stdout(out).stderr(err).process_group(0).spawn();
    let mut child = child.map_err(|e| format!("couldn't start: {e}"))?;
    let pid = child.id().map(|p| p as i32).filter(|p| *p > 0);
    if let Some(pid) = pid {
        started(pid);
    }
    match tokio::time::timeout(UPDATE_WAIT, child.wait()).await {
        Ok(Ok(s)) if s.success() => Ok(()),
        Ok(Ok(_)) => Err(tail(log)),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => {
            if let Some(pid) = pid {
                // Waiting for the child too, or it stays listed after it ended.
                tokio::join!(end_group(pid), async { let _ = child.wait().await; });
            }
            Err("took too long".into())
        }
    }
}

fn group_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the group is there.
    pid > 1 && unsafe { libc::kill(-pid, 0) } == 0
}

/// Ends an updater's process group: asked first, by force after `STOP_WAIT`.
async fn end_group(pid: i32) {
    if !group_alive(pid) {
        return;
    }
    // SAFETY: a signal to the group of an updater this board started and that is still there.
    unsafe { libc::kill(-pid, libc::SIGTERM) };
    let gone = async {
        while group_alive(pid) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    };
    if tokio::time::timeout(STOP_WAIT, gone).await.is_err() {
        // SAFETY: as above.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
}

fn tail(log: &Path) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let mut buf = Vec::new();
    if let Ok(mut f) = std::fs::File::open(log) {
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let _ = f.seek(SeekFrom::Start(len.saturating_sub(TAIL)));
        let _ = f.take(TAIL).read_to_end(&mut buf);
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// What an updater said, as one plain sentence.
fn in_words(said: &str, name: &str, command: &str) -> String {
    static ANSI: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("regex"));
    let said = ANSI.replace_all(said, "");
    let low = said.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| low.contains(w));
    if has(&["took too long"]) {
        return "The update took too long, so it was stopped.".into();
    }
    if has(&["eacces", "permission denied", "operation not permitted", "not writable", "sudo "]) {
        return format!("The board isn't allowed to change {name}'s files. Run `{command}` in a terminal on this {MACHINE}.");
    }
    if has(&["enospc", "no space left"]) {
        return "The disk is full.".into();
    }
    if has(&["enotfound", "getaddrinfo", "resolve host", "econnrefused", "econnreset", "etimedout", "network", "offline", "unable to connect", "failed to connect", "connection refused", "timed out"]) {
        return "Couldn't download it. Check the internet connection.".into();
    }
    let last = said.lines().map(str::trim).rfind(|l| l.chars().any(char::is_alphabetic));
    match last {
        Some(l) => {
            let l: String = l.chars().filter(|c| !c.is_control()).take(200).collect();
            format!("The updater said: “{}”.", l.trim_end_matches('.'))
        }
        None => "The updater stopped without saying why.".into(),
    }
}

/// How many processes under this daemon run the tool: named `command`, or started from `folder`.
async fn in_use(command: &str, folder: Option<&str>) -> usize {
    let out = tokio::process::Command::new("ps").args(["-axo", "pid=,ppid=,args="]).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(ASK_WAIT, out).await {
        Ok(Ok(o)) => count_uses(&String::from_utf8_lossy(&o.stdout), std::process::id(), command, folder),
        // Can't tell: counts as in use, so nothing is taken away from under a run.
        _ => 1,
    }
}

fn count_uses(ps: &str, daemon: u32, command: &str, folder: Option<&str>) -> usize {
    let mut parent: HashMap<u32, u32> = HashMap::new();
    let mut uses: Vec<u32> = Vec::new();
    for line in ps.lines() {
        let mut w = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (w.next().and_then(|p| p.parse().ok()), w.next().and_then(|p| p.parse().ok())) else { continue };
        parent.insert(pid, ppid);
        // The program, or what node was given to run.
        if w.take(2).any(|a| a.rsplit('/').next() == Some(command) || folder.is_some_and(|f| a.starts_with(f))) {
            uses.push(pid);
        }
    }
    // A run is counted once: not the copies of itself a tool starts.
    let under = |pid: u32, of: &dyn Fn(u32) -> bool| {
        let mut p = pid;
        for _ in 0..64 {
            match parent.get(&p) {
                Some(up) if of(*up) => return true,
                Some(up) if *up > 1 => p = *up,
                _ => break,
            }
        }
        false
    };
    uses.iter().filter(|p| under(**p, &|x| x == daemon) && !under(**p, &|x| uses.contains(&x))).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn where_a_copy_is_says_how_it_was_installed() {
        assert_eq!(how_of("/Users/a/.local/share/claude/versions/2.1.354"), How::Own);
        assert_eq!(how_of("/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"), How::Npm { packages: "/opt/homebrew/lib/node_modules/@openai/".into() });
        let cask = how_of("/opt/homebrew/Caskroom/claude-code@latest/2.1.352/claude");
        assert_eq!(cask, How::Homebrew { brew: "/opt/homebrew/bin/brew".into(), name: "claude-code@latest".into(), cask: true, folder: "/opt/homebrew/Caskroom/claude-code@latest/".into() });
        // Inside another Homebrew package: node's global tools are npm's, a version manager isn't the tool.
        assert_eq!(how_of("/opt/homebrew/Cellar/node/24.1.0/lib/node_modules/@openai/codex/bin/codex.js").word(), "npm");
        assert_eq!(how_of("/opt/homebrew/Cellar/mise/2026.12.3/bin/mise"), How::Own);
        assert_eq!(how_of("/opt/homebrew/Cellar/grok/0.9.2/bin/grok"), How::Own);
        if MAC {
            let app = how_of("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
            assert_eq!(app, How::App { app: "/Applications/ChatGPT.app".into() });
            assert_eq!(app_name("/Applications/ChatGPT.app"), "ChatGPT");
        }
        let f = |how| Found { path: "/x/codex".into(), stamp: ("/x".into(), 0, 0, (0, 0)), how };
        assert_eq!(command(&f(cask)), ("/opt/homebrew/bin/brew".into(), vec!["upgrade".into(), "--cask".into(), "claude-code@latest".into()]));
        assert_eq!(command(&f(How::Own)), ("/x/codex".into(), vec!["update".into()]));
        assert!(How::Own.needs_quiet(CODEX) && !How::Own.needs_quiet(GEMINI));
    }

    #[test]
    fn versions_are_read_from_what_each_tool_prints() {
        for (said, v) in [("2.1.354 (Claude Code)", "2.1.354"), ("codex-cli 0.179.0-alpha.5.1", "0.179.0-alpha.5.1"), ("grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]", "2.0.15"), ("1.6.1\n", "1.6.1")] {
            assert_eq!(version_in(said).as_deref(), Some(v));
        }
        assert_eq!(version_in("command not found"), None);
        assert!(!is_version("1.2<b>") && !is_version("1") && !is_version(""));
    }

    #[test]
    fn a_failed_update_says_why_in_plain_words() {
        let w = |s: &str| in_words(s, "Grok", "/x/grok update");
        assert_eq!(w("Error: getaddrinfo ENOTFOUND x.ai"), "Couldn't download it. Check the internet connection.");
        assert_eq!(w("npm ERR! code EACCES"), format!("The board isn't allowed to change Grok's files. Run `/x/grok update` in a terminal on this {MACHINE}."));
        assert_eq!(w("step 1\n\u{1b}[31mChecksum mismatch.\u{1b}[0m\n\n"), "The updater said: “Checksum mismatch”.");
        assert_eq!(w(""), "The updater stopped without saying why.");
    }

    #[test]
    fn only_the_boards_own_runs_count_as_using_a_tool() {
        let ps = "  10 1 /x/ckanban-rs dev\n 20 10 claude -p\n 21 20 /b/claude --helper\n 22 10 node /opt/lib/node_modules/@openai/codex/bin/codex.js app-server\n 30 1 -zsh\n 31 30 claude\n 40 10 git status\n";
        assert_eq!(count_uses(ps, 10, "claude", None), 1);
        assert_eq!(count_uses(ps, 10, "codex", Some("/opt/lib/node_modules/@openai/")), 1);
        assert_eq!(count_uses(ps, 10, "grok", None), 0);
    }

    #[tokio::test]
    async fn an_updater_is_asked_to_end_before_it_is_killed() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("rolled-back");
        let mut c = tokio::process::Command::new("/bin/sh");
        c.arg("-c").arg(format!("trap 'echo x > {}; exit 1' TERM; echo ready; while kill -0 $PPID 2>/dev/null; do sleep 0.1; done", f.display())).process_group(0).kill_on_drop(true).stdout(Stdio::piped());
        let mut c = c.spawn().unwrap();
        let pid = c.id().unwrap() as i32;
        let mut b = [0u8; 5];
        tokio::io::AsyncReadExt::read_exact(c.stdout.as_mut().unwrap(), &mut b).await.unwrap();
        assert!(group_alive(pid));
        tokio::join!(end_group(pid), async { let _ = c.wait().await; });
        assert!(f.exists() && !group_alive(pid));
    }

    #[tokio::test]
    async fn runs_wait_only_while_their_own_ai_is_replaced() {
        let hold = Hold::new(GROK);
        drop(ready(GEMINI).await);
        // Stopped while it waits: nothing starts.
        assert!(ready_unless(GROK, &AtomicBool::new(true)).await.is_none());
        let waiting = tokio::spawn(ready(GROK));
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(hold);
        let starting = |n| assert_eq!(GATE.borrow().starting.iter().filter(|x| **x == GROK).count(), n);
        let s = waiting.await.unwrap();
        starting(1);
        drop(s);
        starting(0);
    }
}

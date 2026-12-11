//! Several Claude accounts on one Mac (idea from Orca's `src/main/claude-accounts/`).
//!
//! - The first account, "A", is Claude Code's own folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`): nothing changes
//!   for a user who never adds a second one, and with no `claude-accounts.json` every run is exactly as before.
//! - Each added account has its own config folder `<data>/claude-accounts/<id>/`, given to its runs as
//!   `CLAUDE_CONFIG_DIR`. Claude Code keeps that account's login in its own Keychain item
//!   (`Claude Code-credentials-<first 8 hex of sha256(folder)>`), so signing in there never touches A's login.
//! - Chat history and settings are shared: the folder's `projects`, `todos`, `file-history`... and `settings.json`,
//!   `CLAUDE.md`, `skills`, `plugins`... are links to A's, so a conversation started on one account resumes on the
//!   other and the board reads every transcript where it always did. `prepare` only adds missing links: it never
//!   deletes or overwrites anything.
//! - Claude in Chrome only pairs with the account Chrome's extension is signed in to (checked 2026-12-07), so one
//!   account is marked as Chrome's. A run that needs Chrome always uses that account; every other run uses the active
//!   one. Which runs need Chrome is `needs_chrome`.
//!
//! - Switch by itself (`auto`, on unless turned off): the account the user picked is "home". When the account new runs
//!   use hits its usage limit (`ran_out`), new runs use the next account with usage left; when home resets (`tick`),
//!   new runs go back to it. A tap on an account (`pick`) makes it home and the one in use. Which accounts are out
//!   and until when is `out` (epoch ms), from the limit messages of runs, and each account's saved usage numbers.
//!
//! `claude-accounts.json`: `{"accounts":[{"id","name","email"?}], "active": id, "chrome": id, "home": id, "auto": bool,
//! "out": {id: resetMs}}`; a small fixed-size file, read whole. Every change goes through `update` (one at a time in
//! this process: the board's limit checks and the user's taps both write it).

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

pub const FILE: &str = "claude-accounts.json";
pub const DIR: &str = "claude-accounts";
/// The id of Claude Code's own folder.
pub const DEFAULT_ID: &str = "default";
/// At most this many accounts (A to F): enough for a few plans, and the letter names stay short.
pub const MAX_ACCOUNTS: usize = 6;

/// Folders of Claude's history, shared by every account (Orca's `CLAUDE_PROFILE_HISTORY_DIRS`; not `sessions`,
/// which is each folder's own live-process list). Made in A's folder when missing, so the link always has a target.
pub const SHARED_DIRS: [&str; 9] = ["projects", "session-env", "file-history", "shell-snapshots", "todos", "paste-cache", "tasks", "plans", "transcripts"];
/// Settings shared when A has them: the user's instructions, skills, agents, commands and plugins.
pub const SHARED_IF_PRESENT: [&str; 8] = ["settings.json", "CLAUDE.md", "agents", "commands", "skills", "plugins", "output-styles", "hooks"];

#[derive(Clone, Debug, PartialEq)]
pub struct Account {
    pub id: String,
    /// "A", "B"...
    pub name: String,
    /// The claude.ai email the account signed in with, once known.
    pub email: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Accounts {
    pub list: Vec<Account>,
    pub active: String,
    pub chrome: String,
    /// The account the user picked: new runs go back to it when it resets.
    pub home: String,
    /// Switch by itself when the account in use runs out.
    pub auto: bool,
    /// Accounts known to be out of usage, and when they reset (epoch ms).
    pub out: std::collections::BTreeMap<String, f64>,
}

/// What `ran_out` or `tick` changed about the account new runs use (names, for the message).
#[derive(Clone, Debug, PartialEq)]
pub enum Switch {
    /// `from` ran out; new runs use `to` until `from` resets at `until`.
    Out { from: String, to: String, until: f64 },
    /// `name` reset and new runs use it (again: it is home).
    Reset { name: String, again: bool },
}

/// Which account a run uses, when there is more than one.
#[derive(Clone, Debug, PartialEq)]
pub struct RunAccount {
    pub id: String,
    pub name: String,
    /// Its config folder; None for A (the run's environment is left as it is).
    pub dir: Option<PathBuf>,
    /// It is the account Chrome is paired with (else the run gets no Chrome).
    pub chrome: bool,
}

fn default_account() -> Account {
    Account { id: DEFAULT_ID.into(), name: "A".into(), email: None }
}

impl Default for Accounts {
    fn default() -> Self {
        Accounts { list: vec![default_account()], active: DEFAULT_ID.into(), chrome: DEFAULT_ID.into(), home: DEFAULT_ID.into(), auto: true, out: Default::default() }
    }
}

/// The account's saved plan usage says a window is full: when the last full one resets (epoch ms). A's numbers are
/// `usage-last.json`, an added account's `claude-accounts/usage-<id>.json` (both written by the usage checks).
pub fn full_until(root: &Path, id: &str, now: f64) -> Option<f64> {
    let file = if id == DEFAULT_ID { root.join("usage-last.json") } else { root.join(DIR).join(format!("usage-{id}.json")) };
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    v.pointer("/last/windows")?
        .as_array()?
        .iter()
        .filter(|w| w.get("percent").and_then(Value::as_f64).is_some_and(|p| p >= 100.0))
        .filter_map(|w| w.get("resetsAt").and_then(Value::as_str).and_then(crate::time::parse_date))
        .filter(|r| *r > now)
        .reduce(f64::max)
}

/// Whether account `id` has a login: A always counts (its own Keychain login is never read or changed here); an added
/// account has its own credentials file or its own Keychain item (only whether the item exists is asked, never its
/// secret, so no Keychain prompt). Blocking, a few ms (one `security` call on a Mac): called only when a switch is
/// being decided, never on every run. A wrong yes is as before (the run fails "Not logged in"); a wrong no only waits.
pub fn signed_in(root: &Path, id: &str) -> bool {
    let Some(dir) = config_dir(root, id) else { return true };
    if dir.join(".credentials.json").is_file() {
        return true;
    }
    let keychain = cfg!(target_os = "macos") && std::env::var("CKANBAN_NO_KEYCHAIN").ok().as_deref() != Some("1");
    keychain
        && std::process::Command::new("security")
            .args(["find-generic-password", "-s", &keychain_service(&dir)])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
}

static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Reads the list, lets `f` change it and saves it when `f` says it changed (one change at a time). Blocking, short.
pub fn update<T>(root: &Path, f: impl FnOnce(&mut Accounts) -> (bool, T)) -> std::io::Result<T> {
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut a = Accounts::load(root);
    let (changed, out) = f(&mut a);
    if changed {
        a.save(root)?;
    }
    Ok(out)
}

/// Claude Code's own folder (A's): `CLAUDE_CONFIG_DIR`, else `~/.claude`.
pub fn home_config_dir() -> PathBuf {
    std::env::var("CLAUDE_CONFIG_DIR").ok().filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| crate::home::home_dir().join(".claude"))
}

/// An account's config folder; None for A.
pub fn config_dir(root: &Path, id: &str) -> Option<PathBuf> {
    (id != DEFAULT_ID).then(|| root.join(DIR).join(id))
}

/// Ids are made here ("b", "c"...), but the file can be edited: only these are used as folder names.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl Accounts {
    pub fn from_json(v: &Value) -> Accounts {
        let mut list = vec![default_account()];
        for a in v.get("accounts").and_then(Value::as_array).into_iter().flatten() {
            let Some(id) = a.get("id").and_then(Value::as_str).filter(|i| safe_id(i)) else { continue };
            let email = a.get("email").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
            if id == DEFAULT_ID {
                list[0].email = email;
                continue;
            }
            if list.iter().any(|x| x.id == id) || list.len() >= MAX_ACCOUNTS {
                continue;
            }
            let name = a.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(id).to_string();
            list.push(Account { id: id.into(), name, email });
        }
        let known = |k: &str| v.get(k).and_then(Value::as_str).filter(|i| list.iter().any(|a| a.id == *i)).unwrap_or(DEFAULT_ID).to_string();
        let (active, chrome) = (known("active"), known("chrome"));
        let home = if v.get("home").is_some() { known("home") } else { active.clone() };
        let auto = v.get("auto").and_then(Value::as_bool).unwrap_or(true);
        let out = v
            .get("out")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(id, _)| list.iter().any(|a| a.id == **id))
            .filter_map(|(id, r)| Some((id.clone(), r.as_f64()?)))
            .collect();
        Accounts { list, active, chrome, home, auto, out }
    }

    pub fn to_json(&self) -> Value {
        let list: Vec<Value> = self
            .list
            .iter()
            .map(|a| {
                let mut m = Map::new();
                m.insert("id".into(), json!(a.id));
                m.insert("name".into(), json!(a.name));
                if let Some(e) = &a.email {
                    m.insert("email".into(), json!(e));
                }
                Value::Object(m)
            })
            .collect();
        let out: Map<String, Value> = self.out.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
        json!({ "accounts": list, "active": self.active, "chrome": self.chrome, "home": self.home, "auto": self.auto, "out": out })
    }

    /// The saved list, or A alone when there is none (or it can't be read).
    pub fn load(root: &Path) -> Accounts {
        std::fs::read_to_string(root.join(FILE)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|v| Accounts::from_json(&v)).unwrap_or_default()
    }

    pub fn save(&self, root: &Path) -> std::io::Result<()> {
        crate::atomic::atomic_write(&root.join(FILE), serde_json::to_string_pretty(&self.to_json()).unwrap_or_default())
    }

    pub fn get(&self, id: &str) -> Option<&Account> {
        self.list.iter().find(|a| a.id == id)
    }

    /// The next free letter and id ("B"/"b"...), None when full.
    pub fn next(&self) -> Option<Account> {
        if self.list.len() >= MAX_ACCOUNTS {
            return None;
        }
        ('B'..='Z').find(|c| !self.list.iter().any(|a| a.name == c.to_string() || a.id == c.to_ascii_lowercase().to_string())).map(|c| Account {
            id: c.to_ascii_lowercase().to_string(),
            name: c.to_string(),
            email: None,
        })
    }

    fn name(&self, id: &str) -> String {
        self.get(id).map(|a| a.name.clone()).unwrap_or_else(|| "A".into())
    }

    /// The account is out of usage now: a run hit its limit and it hasn't reset, or its saved numbers say it is full.
    pub fn is_out(&self, root: &Path, id: &str, now: f64) -> bool {
        self.out.get(id).is_some_and(|r| *r > now) || full_until(root, id, now).is_some()
    }

    /// New runs can move to the account now: it has usage left and it is signed in (`signed_in`, checked last: it
    /// asks the Keychain).
    pub fn usable(&self, root: &Path, id: &str, now: f64) -> bool {
        !self.is_out(root, id, now) && signed_in(root, id)
    }

    /// A tap on an account: new runs use it, and it is the one they go back to.
    pub fn pick(&mut self, id: &str) {
        self.active = id.into();
        self.home = id.into();
    }

    /// Switch by itself on or off. Off keeps the account in use now, which becomes the user's pick.
    pub fn set_auto(&mut self, on: bool) {
        self.auto = on;
        if !on {
            self.home = self.active.clone();
        }
    }

    /// A run on account `id` hit its usage limit, which resets at `reset`. Marks it out; when it is the account new
    /// runs use and switching by itself is on, the next account (in list order) with usage left that is signed in becomes
    /// it. With none, nothing changes and the run waits for the reset.
    pub fn ran_out(&mut self, root: &Path, id: &str, reset: f64, now: f64) -> Option<Switch> {
        self.get(id)?;
        self.out.insert(id.into(), reset);
        if !self.auto || self.active != id || self.list.len() < 2 {
            return None;
        }
        let at = self.list.iter().position(|a| a.id == id).unwrap_or(0);
        let n = self.list.len();
        let next = (1..n).map(|k| &self.list[(at + k) % n]).find(|a| self.usable(root, &a.id, now))?.id.clone();
        self.active = next.clone();
        Some(Switch::Out { from: self.name(id), to: self.name(&next), until: reset })
    }

    /// The account a one-off run without Chrome uses ("Run on B now" on a ticket waiting for Chrome's account): the
    /// one new runs use when it has usage left and is signed in, else the first such one in list order. None with
    /// one account, or when none has usage left.
    pub fn with_usage_left(&self, root: &Path, now: f64) -> Option<&Account> {
        if self.list.len() < 2 {
            return None;
        }
        if self.usable(root, &self.active, now) {
            return self.get(&self.active);
        }
        self.list.iter().find(|a| self.usable(root, &a.id, now))
    }

    /// What a run on account `id` uses (an override names it); None with one account or an unknown id.
    pub fn run_on(&self, root: &Path, id: &str) -> Option<RunAccount> {
        if self.list.len() < 2 {
            return None;
        }
        let a = self.get(id)?;
        Some(RunAccount { id: a.id.clone(), name: a.name.clone(), dir: config_dir(root, &a.id), chrome: a.id == self.chrome })
    }

    /// Where a run cut off on `ran_out_id` carries on now: the account new runs use, when switching by itself is on,
    /// it is another one with usage left and signed in, and the run doesn't need Chrome (those stay on Chrome's account).
    pub fn carry_on_with(&self, root: &Path, ran_out_id: &str, needs_chrome: bool, now: f64) -> Option<&Account> {
        if self.list.len() < 2 || !self.auto || needs_chrome || self.active == ran_out_id || !self.usable(root, &self.active, now) {
            return None;
        }
        self.get(&self.active)
    }

    /// Forgets the limits that have reset. The first return is whether anything changed (to save); the second, when
    /// the account new runs use changed or came back: home is back when it reset, else an account that reset while
    /// every account was out is used (only one that is signed in).
    pub fn tick(&mut self, root: &Path, now: f64) -> (bool, Option<Switch>) {
        let reset: Vec<String> = self.out.iter().filter(|(_, r)| **r <= now).map(|(id, _)| id.clone()).collect();
        if reset.is_empty() {
            return (false, None);
        }
        for id in &reset {
            self.out.remove(id);
        }
        if !self.auto || self.list.len() < 2 {
            return (true, None);
        }
        if self.active != self.home && reset.contains(&self.home) && self.usable(root, &self.home, now) {
            self.active = self.home.clone();
            return (true, Some(Switch::Reset { name: self.name(&self.home), again: true }));
        }
        if reset.contains(&self.active) && !self.is_out(root, &self.active, now) {
            return (true, Some(Switch::Reset { name: self.name(&self.active), again: self.active == self.home }));
        }
        if self.is_out(root, &self.active, now) {
            if let Some(id) = reset.iter().find(|id| self.usable(root, id, now)).cloned() {
                self.active = id.clone();
                return (true, Some(Switch::Reset { name: self.name(&id), again: id == self.home }));
            }
        }
        (true, None)
    }

    /// The account a run uses: Chrome's when it needs Chrome, else the active one. None with one account only.
    pub fn for_run(&self, root: &Path, needs_chrome: bool) -> Option<RunAccount> {
        if self.list.len() < 2 {
            return None;
        }
        let id = if needs_chrome { &self.chrome } else { &self.active };
        let a = self.get(id).unwrap_or(&self.list[0]);
        Some(RunAccount { id: a.id.clone(), name: a.name.clone(), dir: config_dir(root, &a.id), chrome: a.id == self.chrome })
    }
}

/// `Accounts::load(root).for_run(...)`: what a run starting now uses.
pub fn for_run(root: &Path, needs_chrome: bool) -> Option<RunAccount> {
    Accounts::load(root).for_run(root, needs_chrome)
}

/// Whether a ticket's runs need Claude in Chrome: `chrome_why` says so.
pub fn needs_chrome(ticket: &Map<String, Value>) -> bool {
    chrome_why(ticket).is_some()
}

/// Why a ticket's runs need Claude in Chrome, None when they don't. From strongest to weakest:
/// - `"used"`: one of its runs called a Claude in Chrome tool (`usedChrome`, written as the run calls it);
/// - `"browser"`: it picked a Chrome itself (`browsers`, or the old `chrome`);
/// - `"needs"`: it needs a Chrome device (`needs: ["chrome-..."]`);
/// - `"tag"`: it is tagged chrome or browser;
/// - `"text"`: its title or text tells the run how to reach Chrome (a posting schedule's tickets name the deviceId or
///   `select_browser`), unless a whole run of it already went by without Chrome (`ranWithoutChrome`): that evidence
///   wins over the guess. Only mentioning Chrome or the browser doesn't count: a ticket about the Chrome extension or
///   a browser bug is code work and can run on any account.
///
/// A board's default Chrome doesn't count: most boards have one, and code tickets on them don't need it. A wrong yes
/// only keeps a run on Chrome's account, as before accounts existed.
pub fn chrome_why(ticket: &Map<String, Value>) -> Option<&'static str> {
    if ticket.get("usedChrome").is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) {
        return Some("used");
    }
    let picks = ticket.get("browsers").and_then(Value::as_array);
    if picks.into_iter().flatten().any(|p| p.get("kind").and_then(Value::as_str) == Some("chrome")) {
        return Some("browser");
    }
    if ticket.get("chrome").and_then(Value::as_str).is_some_and(|c| !c.is_empty()) {
        return Some("browser");
    }
    let list = |k: &str| ticket.get(k).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_lowercase).collect::<Vec<_>>();
    if list("needs").iter().any(|n| n.starts_with("chrome")) {
        return Some("needs");
    }
    if list("tags").iter().any(|t| t.contains("chrome") || t.contains("browser")) {
        return Some("tag");
    }
    if ticket.get("ranWithoutChrome").is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) {
        return None;
    }
    // How a run is told to use Claude in Chrome; words a run can't act on without the browser.
    const HOW: [&str; 4] = ["deviceid", "select_browser", "list_connected_browsers", "claude-in-chrome__"];
    let guessed = ["title", "body"].iter().filter_map(|k| ticket.get(*k).and_then(Value::as_str)).any(|s| {
        let s = s.to_lowercase();
        HOW.iter().any(|h| s.contains(h))
    });
    guessed.then_some("text")
}

/// Claude Code's Keychain item for a config folder (Claude 2.1+, as Orca's `claudeKeychainService`).
pub fn keychain_service(dir: &Path) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(dir.to_string_lossy().as_bytes());
    let hex: String = hash.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{}-{hex}", crate::usage::KEYCHAIN_SERVICE)
}

/// Makes an account's folder and links what every account shares to A's folder `home`. Only adds what is missing:
/// an entry already in the folder (a link, or a file Claude wrote) is left as it is. Blocking.
pub fn prepare(dir: &Path, home: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let link = |name: &str| -> std::io::Result<()> {
        let target = dir.join(name);
        if std::fs::symlink_metadata(&target).is_ok() {
            return Ok(());
        }
        std::os::unix::fs::symlink(home.join(name), target)
    };
    for name in SHARED_DIRS {
        std::fs::create_dir_all(home.join(name))?;
        link(name)?;
    }
    for name in SHARED_IF_PRESENT {
        if home.join(name).exists() {
            link(name)?;
        }
    }
    // The user's own tool servers (`mcpServers` in A's `.claude.json`), only into a new folder: Claude owns the
    // file once it runs there.
    let state = dir.join(".claude.json");
    if !state.exists() {
        let a_state = if std::env::var_os("CLAUDE_CONFIG_DIR").is_some_and(|c| !c.is_empty()) { home.join(".claude.json") } else { crate::home::home_dir().join(".claude.json") };
        let servers = std::fs::read_to_string(a_state).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.get("mcpServers").cloned()).filter(Value::is_object);
        let mut m = Map::new();
        m.insert("hasCompletedOnboarding".into(), json!(true));
        if let Some(s) = servers {
            m.insert("mcpServers".into(), s);
        }
        crate::atomic::atomic_write(&state, serde_json::to_string_pretty(&Value::Object(m)).unwrap_or_default())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ckanban-accounts-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn no_file_means_one_account_and_runs_unchanged() {
        let root = tmp("none");
        let a = Accounts::load(&root);
        assert_eq!(a.list.len(), 1);
        assert_eq!(a.for_run(&root, false), None);
        assert_eq!(a.for_run(&root, true), None);
    }

    #[test]
    fn chrome_runs_stay_on_chromes_account() {
        let root = tmp("pick");
        let mut a = Accounts::default();
        let b = a.next().unwrap();
        assert_eq!((b.id.as_str(), b.name.as_str()), ("b", "B"));
        a.list.push(b);
        a.active = "b".into();
        a.save(&root).unwrap();
        let a = Accounts::load(&root);
        let plain = a.for_run(&root, false).unwrap();
        assert_eq!((plain.name.as_str(), plain.chrome), ("B", false));
        assert_eq!(plain.dir, Some(root.join(DIR).join("b")));
        let chrome = a.for_run(&root, true).unwrap();
        assert_eq!((chrome.name.as_str(), chrome.chrome, chrome.dir), ("A", true, None));
    }

    #[test]
    fn odd_files_fall_back_to_a() {
        let a = Accounts::from_json(&json!({ "accounts": [{ "id": "../x" }, { "id": "b", "name": "B" }, { "id": "b" }], "active": "zz", "chrome": "b" }));
        assert_eq!(a.list.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), ["default", "b"]);
        assert_eq!((a.active.as_str(), a.chrome.as_str()), ("default", "b"));
    }

    /// A and B, B signed in (its own credentials file).
    fn two(root: &Path) -> Accounts {
        let mut a = Accounts::default();
        a.list.push(a.next().unwrap());
        a.save(root).unwrap();
        let dir = config_dir(root, "b").unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".credentials.json"), "{}").unwrap();
        a
    }

    #[test]
    fn signed_out_accounts_are_skipped() {
        let root = tmp("signedout");
        let mut a = two(&root);
        assert!(signed_in(&root, DEFAULT_ID) && signed_in(&root, "b"));
        std::fs::remove_file(config_dir(&root, "b").unwrap().join(".credentials.json")).unwrap();
        // No Keychain item either: the folder's hash has none (only whether it exists is asked).
        assert!(!signed_in(&root, "b"));
        // A runs out: B has usage left but no login, so nothing switches and a cut-off run waits for A's reset.
        assert_eq!(a.ran_out(&root, "default", 5_000.0, 0.0), None);
        assert_eq!(a.active, "default");
        assert_eq!(a.carry_on_with(&root, "default", false, 0.0), None);
        // B is the pick but out, A in use and out too; B resets first: it isn't used while it has no login...
        a.pick("b");
        a.out.insert("b".into(), 1_000.0);
        a.active = "default".into();
        a.out.insert("default".into(), 9_000.0);
        assert_eq!(a.tick(&root, 1_000.0), (true, None));
        assert_eq!(a.active, "default");
        // ...and once signed in, a run cut off on A carries on with B.
        std::fs::write(config_dir(&root, "b").unwrap().join(".credentials.json"), "{}").unwrap();
        a.active = "b".into();
        assert_eq!(a.carry_on_with(&root, "default", false, 1_000.0).map(|x| x.name.as_str()), Some("B"));
    }

    #[test]
    fn old_files_switch_by_itself_from_the_pick() {
        let a = Accounts::from_json(&json!({ "accounts": [{ "id": "b", "name": "B" }], "active": "b", "chrome": "default" }));
        assert_eq!((a.home.as_str(), a.auto, a.out.len()), ("b", true, 0));
        let back = Accounts::from_json(&a.to_json());
        assert_eq!(back, a);
    }

    #[test]
    fn out_swaps_to_the_next_then_back_when_home_resets() {
        let root = tmp("swap");
        let mut a = two(&root);
        let (now, reset) = (1_000_000.0, 5_000_000.0);
        assert_eq!(a.ran_out(&root, "default", reset, now), Some(Switch::Out { from: "A".into(), to: "B".into(), until: reset }));
        assert_eq!((a.active.as_str(), a.home.as_str()), ("b", "default"));
        // A plain run cut off on A carries on with B; a Chrome run stays on A.
        assert_eq!(a.carry_on_with(&root, "default", false, now).map(|x| x.name.as_str()), Some("B"));
        assert_eq!(a.carry_on_with(&root, "default", true, now), None);
        assert_eq!(a.for_run(&root, true).unwrap().name, "A");
        // Before the reset nothing changes; after it, A again.
        assert_eq!(a.tick(&root, reset - 1.0), (false, None));
        assert_eq!(a.tick(&root, reset), (true, Some(Switch::Reset { name: "A".into(), again: true })));
        assert_eq!(a.active, "default");
    }

    #[test]
    fn every_account_out_waits_for_the_first_reset() {
        let root = tmp("allout");
        let mut a = two(&root);
        a.ran_out(&root, "default", 9_000.0, 100.0);
        // B runs out too: nowhere to go, B stays in use and runs wait.
        assert_eq!(a.ran_out(&root, "b", 5_000.0, 200.0), None);
        assert_eq!(a.active, "b");
        assert_eq!(a.carry_on_with(&root, "b", false, 200.0), None);
        // B resets first: new runs use B, and a run that waited on A carries on with it.
        assert_eq!(a.tick(&root, 5_000.0), (true, Some(Switch::Reset { name: "B".into(), again: false })));
        assert_eq!(a.carry_on_with(&root, "default", false, 5_000.0).map(|x| x.name.as_str()), Some("B"));
        assert_eq!(a.tick(&root, 9_000.0), (true, Some(Switch::Reset { name: "A".into(), again: true })));
    }

    #[test]
    fn off_and_manual_picks() {
        let root = tmp("off");
        let mut a = two(&root);
        a.set_auto(false);
        assert_eq!(a.ran_out(&root, "default", 5_000.0, 0.0), None);
        assert_eq!(a.active, "default");
        assert_eq!(a.carry_on_with(&root, "default", false, 0.0), None);
        assert_eq!(a.tick(&root, 5_000.0), (true, None));
        // A tap is the new home: it stays until it runs out.
        a.set_auto(true);
        a.pick("b");
        assert_eq!(a.ran_out(&root, "b", 7_000.0, 6_000.0).map(|_| a.active.clone()), Some("default".into()));
        assert_eq!(a.tick(&root, 7_000.0).1, Some(Switch::Reset { name: "B".into(), again: true }));
        // An account out of usage by its own numbers is skipped.
        std::fs::create_dir_all(root.join(DIR)).unwrap();
        std::fs::write(root.join(DIR).join("usage-b.json"), r#"{"last":{"windows":[{"key":"five_hour","percent":100,"resetsAt":"2100-01-01T00:00:00Z"}]}}"#).unwrap();
        assert!(a.is_out(&root, "b", 0.0));
        a.pick("default");
        assert_eq!(a.ran_out(&root, "default", 9_000.0, 8_000.0), None);
        assert_eq!(a.active, "default");
    }

    #[test]
    fn update_saves_only_changes() {
        let root = tmp("update");
        update(&root, |_| (false, ())).unwrap();
        assert!(!root.join(FILE).exists());
        two(&root);
        update(&root, |a| (true, a.set_auto(false))).unwrap();
        assert!(!Accounts::load(&root).auto);
    }

    #[test]
    fn which_tickets_need_chrome() {
        let t = |v: Value| v.as_object().unwrap().clone();
        assert!(needs_chrome(&t(json!({ "title": "X replies", "body": "Use Chrome deviceId 8e2..." }))));
        assert!(needs_chrome(&t(json!({ "title": "Inbox", "body": "list_connected_browsers, then select_browser" }))));
        assert!(needs_chrome(&t(json!({ "title": "x", "browsers": [{ "kind": "chrome", "id": "d" }] }))));
        assert!(needs_chrome(&t(json!({ "title": "x", "chrome": "8e2" }))));
        assert!(needs_chrome(&t(json!({ "title": "x", "needs": ["chrome-personal"] }))));
        assert!(needs_chrome(&t(json!({ "title": "x", "tags": ["chrome"] }))));
        assert!(!needs_chrome(&t(json!({ "title": "Fix login bug", "body": "in rust/", "browsers": [{ "kind": "board", "id": "w" }] }))));
        // Talking about Chrome or the browser is not using it.
        assert!(!needs_chrome(&t(json!({ "title": "Several Claude accounts", "body": "the Claude in Chrome extension only pairs with its own account" }))));
        assert!(!needs_chrome(&t(json!({ "title": "Fix the browser pane crash", "needs": ["iphone-15"] }))));
    }

    #[test]
    fn evidence_from_runs_decides_over_the_text() {
        let t = |v: Value| v.as_object().unwrap().clone();
        let text = json!({ "title": "Posting", "body": "Use Chrome deviceId 8e2..." });
        assert_eq!(chrome_why(&t(text.clone())), Some("text"));
        // A whole run went by without Chrome: the guess from the text no longer counts.
        let mut ran = text.clone();
        ran["ranWithoutChrome"] = json!("2026-12-11T05:00:00.000Z");
        assert_eq!(chrome_why(&t(ran.clone())), None);
        // A run that called a Chrome tool wins over everything.
        ran["usedChrome"] = json!(true);
        assert_eq!(chrome_why(&t(ran)), Some("used"));
        assert_eq!(chrome_why(&t(json!({ "title": "x", "usedChrome": true }))), Some("used"));
        // A pick, a need or a tag still says Chrome after a run without it.
        let r = json!("2026-12-11T05:00:00.000Z");
        assert_eq!(chrome_why(&t(json!({ "title": "x", "ranWithoutChrome": r, "browsers": [{ "kind": "chrome", "id": "d" }] }))), Some("browser"));
        assert_eq!(chrome_why(&t(json!({ "title": "x", "ranWithoutChrome": r, "chrome": "8e2" }))), Some("browser"));
        assert_eq!(chrome_why(&t(json!({ "title": "x", "ranWithoutChrome": r, "needs": ["chrome-personal"] }))), Some("needs"));
        assert_eq!(chrome_why(&t(json!({ "title": "x", "ranWithoutChrome": r, "tags": ["browser"] }))), Some("tag"));
        assert_eq!(chrome_why(&t(json!({ "title": "x", "usedChrome": false }))), None);
    }

    #[test]
    fn one_run_without_chrome_uses_an_account_with_usage_left() {
        let root = tmp("left");
        two(&root);
        let mut a = Accounts::load(&root);
        let now = 1_000.0;
        // A (in use, Chrome's) is out: B, the first with usage left.
        a.out.insert("default".into(), now + 60_000.0);
        assert_eq!(a.with_usage_left(&root, now).map(|x| x.id.as_str()), Some("b"));
        a.active = "b".into();
        assert_eq!(a.with_usage_left(&root, now).map(|x| x.id.as_str()), Some("b"));
        // Every account out: none.
        a.out.insert("default".into(), now + 60_000.0);
        a.out.insert("b".into(), now + 60_000.0);
        assert!(a.with_usage_left(&root, now).is_none());
        let r = a.run_on(&root, "b").unwrap();
        assert_eq!((r.name.as_str(), r.chrome), ("B", false));
        assert!(a.run_on(&root, "zz").is_none());
        assert!(Accounts::default().run_on(&root, "default").is_none());
    }

    #[test]
    fn keychain_item_per_folder() {
        let s = keychain_service(Path::new("/Users/x/.claude-kanban/claude-accounts/b"));
        assert!(s.starts_with("Claude Code-credentials-"));
        assert_eq!(s.len(), "Claude Code-credentials-".len() + 8);
        assert_ne!(s, keychain_service(Path::new("/Users/x/.claude-kanban/claude-accounts/c")));
    }

    #[test]
    fn prepare_links_history_and_keeps_what_is_there() {
        let base = tmp("prep");
        let (home, dir) = (base.join("home"), base.join("acct"));
        std::fs::create_dir_all(home.join("skills")).unwrap();
        std::fs::write(home.join("settings.json"), "{}").unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("CLAUDE.md"), "own").unwrap();
        prepare(&dir, &home).unwrap();
        assert!(std::fs::symlink_metadata(dir.join("projects")).unwrap().file_type().is_symlink());
        assert!(home.join("projects").is_dir());
        assert!(std::fs::symlink_metadata(dir.join("skills")).unwrap().file_type().is_symlink());
        assert!(std::fs::symlink_metadata(dir.join("settings.json")).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap(), "own");
        assert!(std::fs::symlink_metadata(dir.join("plugins")).is_err());
        std::fs::write(dir.join("projects").join("x.jsonl"), "1").unwrap();
        assert!(home.join("projects").join("x.jsonl").exists());
        // Twice is fine and changes nothing.
        prepare(&dir, &home).unwrap();
    }
}

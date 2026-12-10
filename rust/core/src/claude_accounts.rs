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
//! `claude-accounts.json`: `{"accounts":[{"id","name","email"?}], "active": id, "chrome": id}`; a small fixed-size
//! file, read whole.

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
        Accounts { list: vec![default_account()], active: DEFAULT_ID.into(), chrome: DEFAULT_ID.into() }
    }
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
        Accounts { list, active, chrome }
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
        json!({ "accounts": list, "active": self.active, "chrome": self.chrome })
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

/// Whether a ticket's runs need Claude in Chrome: the ticket picked a Chrome itself (`browsers`), or its title, text
/// or tags name Chrome or the browser (a posting schedule's tickets say which Chrome to use). A board's default
/// Chrome doesn't count: most boards have one, and code tickets on them don't need it. A wrong yes only keeps a run
/// on Chrome's account, as before accounts existed.
pub fn needs_chrome(ticket: &Map<String, Value>) -> bool {
    let picks = ticket.get("browsers").and_then(Value::as_array);
    if picks.into_iter().flatten().any(|p| p.get("kind").and_then(Value::as_str) == Some("chrome")) {
        return true;
    }
    let mentions = |s: &str| {
        let s = s.to_lowercase();
        s.contains("chrome") || s.contains("browser")
    };
    ["title", "body"].iter().any(|k| ticket.get(*k).and_then(Value::as_str).is_some_and(mentions))
        || ticket.get("tags").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).any(mentions)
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

    #[test]
    fn which_tickets_need_chrome() {
        let t = |v: Value| v.as_object().unwrap().clone();
        assert!(needs_chrome(&t(json!({ "title": "X replies", "body": "Use Chrome deviceId 8e2..." }))));
        assert!(needs_chrome(&t(json!({ "title": "Check the site in the browser" }))));
        assert!(needs_chrome(&t(json!({ "title": "x", "browsers": [{ "kind": "chrome", "id": "d" }] }))));
        assert!(needs_chrome(&t(json!({ "title": "x", "tags": ["chrome"] }))));
        assert!(!needs_chrome(&t(json!({ "title": "Fix login bug", "body": "in rust/", "browsers": [{ "kind": "board", "id": "w" }] }))));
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

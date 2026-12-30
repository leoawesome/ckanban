//! The data folder (`defaultRoot()` in `src/core/store.ts`) and the paths the usage and spend routes read, laid out
//! as `contracts/data-files.md` describes them.

use crate::record::JsonRecord;
use std::ffi::CStr;
use std::io;
use std::path::PathBuf;

/// The OS user's home and name from the password database (Node's `os.homedir()` / `os.userInfo()`).
fn passwd() -> Option<(PathBuf, String)> {
    // SAFETY: getpwuid_r with a buffer we own; the strings are copied out before the buffer goes.
    unsafe {
        let mut pw: libc::passwd = std::mem::zeroed();
        let mut out: *mut libc::passwd = std::ptr::null_mut();
        let mut buf = vec![0 as libc::c_char; 4096];
        let rc = libc::getpwuid_r(libc::getuid(), &mut pw, buf.as_mut_ptr(), buf.len(), &mut out);
        if rc != 0 || out.is_null() {
            return None;
        }
        let dir = if pw.pw_dir.is_null() { String::new() } else { CStr::from_ptr(pw.pw_dir).to_string_lossy().into_owned() };
        let name = if pw.pw_name.is_null() { String::new() } else { CStr::from_ptr(pw.pw_name).to_string_lossy().into_owned() };
        Some((PathBuf::from(dir), name))
    }
}

/// `os.homedir()`: $HOME, else the password database.
pub fn home_dir() -> PathBuf {
    match std::env::var_os("HOME") {
        Some(h) if !h.is_empty() => PathBuf::from(h),
        _ => passwd().map(|p| p.0).unwrap_or_default(),
    }
}

/// `userInfo().username || $USER`.
pub fn user_name() -> Option<String> {
    passwd().map(|p| p.1).filter(|n| !n.is_empty()).or_else(|| std::env::var("USER").ok().filter(|u| !u.is_empty()))
}

/// The boards in the user's own order (`{"order": [slug, …]}`), saved by `PUT /api/profiles`.
pub const BOARD_ORDER_FILE: &str = "board-order.json";

/// The data folder: `CKANBAN_HOME` when set (even empty, like `??`), else `~/.claude-kanban`.
#[derive(Clone, Debug)]
pub struct DataDir {
    pub root: PathBuf,
}

impl DataDir {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn from_env() -> Self {
        match std::env::var_os("CKANBAN_HOME") {
            Some(h) => Self::new(h),
            None => Self::new(home_dir().join(".claude-kanban")),
        }
    }

    pub fn profiles_dir(&self) -> PathBuf {
        self.root.join("profiles")
    }
    pub fn profile_dir(&self, slug: &str) -> PathBuf {
        self.profiles_dir().join(slug)
    }
    pub fn tickets_dir(&self, slug: &str) -> PathBuf {
        self.profile_dir(slug).join("tickets")
    }
    pub fn ticket_dir(&self, slug: &str, id: &str) -> PathBuf {
        self.tickets_dir(slug).join(id)
    }
    pub fn activity_path(&self, slug: &str, id: &str) -> PathBuf {
        self.ticket_dir(slug, id).join("activity.jsonl")
    }
    pub fn side_spend_path(&self, slug: &str, id: &str) -> PathBuf {
        self.ticket_dir(slug, id).join("side-spend.jsonl")
    }
    pub fn chats_dir(&self, slug: &str) -> PathBuf {
        self.profile_dir(slug).join("chats")
    }
    pub fn usage_last(&self) -> PathBuf {
        self.root.join("usage-last.json")
    }
    pub fn usage_windows(&self) -> PathBuf {
        self.root.join("usage-windows.json")
    }
    pub fn spend_days(&self) -> PathBuf {
        self.root.join("spend-days.json")
    }
    pub fn helper_spend(&self) -> PathBuf {
        self.root.join("helper-spend.jsonl")
    }

    /// `Store.getProfile`: the board's `profile.json`, or None when missing, unreadable or not an object.
    pub fn profile(&self, slug: &str) -> Option<Profile> {
        let mut record = JsonRecord::read(&self.profile_dir(slug).join("profile.json")).ok().flatten()?;
        // The spending cap is gone (2026-12-22): an old board's cap is read as never set (and left out of the next save).
        record.0.shift_remove("runCapUsd");
        Some(Profile { record })
    }

    pub fn team_defaults(&self) -> JsonRecord {
        JsonRecord::read(&self.root.join("team-defaults.json")).ok().flatten().unwrap_or_else(|| JsonRecord(Default::default()))
    }

    /// Runtime only. Editors and writers always read the unmerged profile. A board's "Who does tasks" row replaces the
    /// All-boards row of its kind only when it says something (`task_row_counts`).
    pub fn work_profile(&self, slug: &str) -> Option<Profile> {
        let mut profile = self.profile(slug)?;
        let local = &mut profile.record.0;
        for (key, mut value) in self.team_defaults().0 {
            if key == "taskModels" {
                if let Some(rows) = value.as_object_mut() {
                    if let Some(overrides) = local.get(&key).and_then(|v| v.as_object()) {
                        rows.extend(overrides.iter().filter(|(_, row)| task_row_counts(row)).map(|(k, v)| (k.clone(), v.clone())));
                    }
                    local.insert(key, value);
                }
            } else if matches!(key.as_str(), "model" | "effort" | "mainModel" | "codexModel" | "codexEffort" | "geminiModel" | "geminiEffort" | "grokModel" | "grokEffort")
                && value.is_string() && local.get(&key).is_none_or(|v| v.is_null() || v == "")
            {
                local.insert(key, value);
            }
        }
        Some(profile)
    }

    /// The boards' slugs in the order the user dragged them into (`board-order.json`): empty when none was ever moved,
    /// or when the file is missing or damaged. It can name a board that is gone and miss a newer one.
    pub fn board_order(&self) -> Vec<String> {
        let saved = crate::datafile::read_json(&self.root.join(BOARD_ORDER_FILE)).ok().flatten();
        let order = saved.as_ref().and_then(|v| v.get("order")).and_then(|v| v.as_array());
        order.map(|l| l.iter().filter_map(|s| s.as_str().map(str::to_string)).collect()).unwrap_or_default()
    }

    /// `Store.listProfiles`: every readable board in the user's order, then the ones it doesn't name (never moved, or made
    /// since), oldest first (by `createdAt`). "Less used" boards aren't put last here: the lists on screen do that. Errors
    /// when `profiles/` is missing, as Bun's readdirSync does.
    pub fn list_profiles(&self) -> io::Result<Vec<Profile>> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(self.profiles_dir())? {
            let name = e?.file_name();
            if let Some(p) = name.to_str().and_then(|s| self.profile(s)) {
                out.push(p);
            }
        }
        // Bun's localeCompare on ISO times orders them like a plain compare. A board without createdAt (Bun throws
        // there) sorts first.
        let order = self.board_order();
        let place = |p: &Profile| p.slug().and_then(|s| order.iter().position(|o| o == s)).unwrap_or(usize::MAX);
        out.sort_by(|a, b| place(a).cmp(&place(b)).then_with(|| a.created_at().cmp(b.created_at())));
        Ok(out)
    }

    /// The boards the user made: `list_profiles` without the teammates' own ones. For lists the user picks a board from
    /// and for work that goes over their boards for its own sake. What looks for tickets, chats or spend takes them all.
    pub fn user_boards(&self) -> io::Result<Vec<Profile>> {
        Ok(self.list_profiles()?.into_iter().filter(|p| p.of_teammate().is_none()).collect())
    }
}

/// A board's `profile.json`. Only the fields these routes read are typed; the rest is kept as is.
#[derive(Clone, Debug)]
pub struct Profile {
    pub record: JsonRecord,
}

impl Profile {
    pub fn slug(&self) -> Option<&str> {
        self.record.str("slug")
    }
    /// The permanent id of the teammate whose own hidden board this is (`team/own_board.rs` in the board's prompts crate).
    pub fn of_teammate(&self) -> Option<&str> {
        self.record.str("ofTeammate").filter(|b| !b.is_empty())
    }
    pub fn created_at(&self) -> &str {
        self.record.str("createdAt").unwrap_or("")
    }
    /// `p.name` as stored (normally a string).
    pub fn name(&self) -> serde_json::Value {
        self.record.get("name").cloned().unwrap_or(serde_json::Value::Null)
    }
    pub fn save(&self, dir: &DataDir) -> io::Result<()> {
        let slug = self.slug().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "profile without slug"))?;
        self.record.write_pretty(&dir.profile_dir(slug).join("profile.json"))
    }
}

/// Whether a "Who does tasks" row (`taskModels[kind]`) says something: a teammate, an AI, an effort step of -1 or 1, or
/// `copy: true`. An older row that only holds a model or effort says nothing now (a task runs on its teammate's own).
pub fn task_row_counts(row: &serde_json::Value) -> bool {
    let text = |k: &str| row.get(k).and_then(serde_json::Value::as_str).is_some_and(|s| !s.trim().is_empty());
    text("teammate") || text("provider") || task_row_step(row) != 0 || row.get("copy") == Some(&serde_json::Value::Bool(true))
}

/// A "Who does tasks" row's effort step: exactly -1 or 1, anything else 0 (the teammate's).
pub fn task_row_step(row: &serde_json::Value) -> i64 {
    // As a number, so 1.0 reads as on the page.
    match row.get("effortStep").and_then(serde_json::Value::as_f64) {
        Some(s) if s == -1.0 => -1,
        Some(s) if s == 1.0 => 1,
        _ => 0,
    }
}

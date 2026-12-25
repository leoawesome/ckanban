//! Several Claude accounts on one computer: which one Claude work uses, and what happens when it reaches its limit.
//!
//! - The main account is Claude Code's own sign-in (`CLAUDE_CONFIG_DIR`, else `~/.claude`). Each added account has its
//!   own config folder `<data>/claude-accounts/<id>/`, given to its runs as `CLAUDE_CONFIG_DIR`; Claude Code keeps that
//!   account's sign-in under a Keychain name made from the folder (or in the folder itself), so the two never mix. The
//!   board never reads a sign-in here: only `usage.rs` does, for the usage numbers, as it does for the main account.
//! - Chats, skills and settings are shared: the folder holds links to the main one's (`prepare`), so a conversation
//!   started on one account goes on with another.
//! - An added account is used only while it is `ready`: the user signed it in on the board and Claude Code itself said
//!   so afterwards. A list saved by an older board has no `ready`, so its accounts show as signed out until then.
//! - The account in use is worked out each time, never saved (`in_use`): the chosen one while it can work, else (with
//!   `auto`) the next one in the list that can. So work goes back by itself once the chosen one's limit is over.
//! - With no `ready` account everything here answers "nothing to do" and runs are exactly as with one account.
//! - "Use extra credit" (`credit`) off: Claude Code goes on with paid credit at the plan's limit by itself, so the board
//!   stops the work instead (`provider/claude/accounts.rs`). That counts with one account too, for every Claude account,
//!   and work no longer starts on an account known to be full (`held_until`). A limit of one model then holds back only
//!   that model (`models`). On, nothing here changes.
//!
//! `claude-accounts.json`: `{"accounts": [{"id", "email"?, "org"?, "ready"}], "chosen": id, "auto": bool,
//! "extraCredit": bool, "limits": {id: {"until", "at"}}, "modelLimits"?: {id: {model: {"until", "at"}}}}` (times in
//! epoch ms; without `extraCredit`, as an older board saved it, extra credit is on). `Pool` keeps it in memory and writes each change; the lock on
//! that memory is held only for moments, never across a file or a process.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime};

use serde_json::{json, Map, Value};

use crate::usage::UsageClient;
use crate::usage_cache::{Fetcher, UsageCache};

/// The main account's id (Claude Code's own sign-in).
pub const MAIN: &str = "default";
pub const DIR: &str = "claude-accounts";
pub const FILE: &str = "claude-accounts.json";
pub const MAX_ACCOUNTS: usize = 6;

/// Linked to the main folder's, made there when missing: one conversation's files must be found from every account.
pub const SHARED_DIRS: [&str; 9] = ["projects", "session-env", "file-history", "shell-snapshots", "todos", "paste-cache", "tasks", "plans", "transcripts"];
/// Linked when the main folder has them.
pub const SHARED_IF_PRESENT: [&str; 8] = ["settings.json", "CLAUDE.md", "agents", "commands", "skills", "plugins", "output-styles", "hooks"];

/// With one of these set, Claude Code doesn't use a claude.ai sign-in, so another account would change nothing.
const OTHER_WAYS_IN: [&str; 6] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

/// Marks of a Claude session a process was started from: a sign-in check must not carry them.
const PARENT_MARKERS: [&str; 9] = [
    "CLAUDE_CODE_ENTRYPOINT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_PID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH",
];

/// A sign-in Claude Code confirmed this recently isn't asked about again before a run.
const CHECKED_FOR_MS: f64 = 10.0 * 60_000.0;
/// A limit whose message names no time still ahead counts for this long, so work never bounces back at once.
const SHORTEST_LIMIT_MS: f64 = 5.0 * 60_000.0;
/// Usage read this long after a limit was hit, and well below full, says the limit is over early.
const NEWS_AFTER_MS: f64 = 5.0 * 60_000.0;
const STATUS_TIMEOUT: Duration = Duration::from_secs(20);

const ORDINALS: [&str; MAX_ACCOUNTS] = ["Main", "Second", "Third", "Fourth", "Fifth", "Sixth"];

#[derive(Clone, Debug, PartialEq)]
struct Account {
    id: String,
    email: Option<String>,
    org: Option<String>,
    /// Signed in on the board, and Claude Code confirmed it.
    ready: bool,
    /// When Claude Code last confirmed it (epoch ms; not saved).
    checked_at: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Limit {
    until: f64,
    at: f64,
}

/// Who an account is, as `claude auth status` says it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Who {
    pub email: Option<String>,
    pub org: Option<String>,
}

#[derive(Clone, Debug)]
struct State {
    added: Vec<Account>,
    chosen: String,
    auto: bool,
    /// Work may go on with paid extra credit past the plan's limit.
    credit: bool,
    limits: BTreeMap<String, Limit>,
    /// Limits of one model ("opus"), by account: only found while `credit` is off.
    models: BTreeMap<String, BTreeMap<String, Limit>>,
    /// The main account, as its last check said (None: not known).
    main_in: Option<bool>,
    main_who: Who,
    /// A run on the main account ended "not signed in" (epoch ms): left out until something shows a new sign-in
    /// (`set_main`, `Pool::snapshot`, the board's own sheet).
    main_failed: Option<f64>,
    /// Added accounts whose last check gave no clear answer: passed over until one does.
    unclear: Vec<String>,
    /// Runs going now, by account.
    live: HashMap<String, usize>,
    /// Being removed: no run and no sign-in starts on it.
    leaving: Vec<String>,
    /// Sign-ins under way, by account: their Claude Code can still write to the folder.
    signing: HashMap<String, usize>,
}

impl Default for State {
    fn default() -> Self {
        State { added: vec![], chosen: MAIN.into(), auto: true, credit: true, limits: BTreeMap::new(), models: BTreeMap::new(), main_in: None, main_who: Who::default(), main_failed: None, unclear: vec![], live: HashMap::new(), leaving: vec![], signing: HashMap::new() }
    }
}

/// Ids become folder names, and the file can be edited by hand.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id != MAIN && id.len() <= 32 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl State {
    /// None: not a list of accounts.
    fn from_json(v: &Value) -> Option<State> {
        let rows = v.get("accounts")?.as_array()?;
        let text = |a: &Value, k: &str| a.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let mut s = State::default();
        for a in rows {
            let Some(id) = text(a, "id").filter(|i| safe_id(i)) else { continue };
            if s.added.len() + 1 >= MAX_ACCOUNTS || s.added.iter().any(|x| x.id == id) {
                continue;
            }
            s.added.push(Account { id, email: text(a, "email"), org: text(a, "org"), ready: a.get("ready") == Some(&Value::Bool(true)), checked_at: f64::NEG_INFINITY });
        }
        s.auto = v.get("auto").and_then(Value::as_bool).unwrap_or(true);
        if let Some(c) = text(v, "chosen").filter(|c| s.added.iter().any(|a| a.id == *c)) {
            s.chosen = c;
        }
        s.credit = v.get("extraCredit").and_then(Value::as_bool).unwrap_or(true);
        let known = |id: &str| id == MAIN || s.added.iter().any(|a| a.id == id);
        let rows = |v: Option<&Value>| -> Vec<(String, Value)> { v.and_then(Value::as_object).into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())).collect() };
        let limit = |l: &Value| Some(Limit { until: l.get("until")?.as_f64()?, at: l.get("at")?.as_f64()? });
        let limits = rows(v.get("limits")).into_iter().filter(|(id, _)| known(id)).filter_map(|(id, l)| Some((id, limit(&l)?))).collect();
        let models = rows(v.get("modelLimits")).into_iter().filter(|(id, _)| known(id)).map(|(id, l)| (id, rows(Some(&l)).into_iter().filter_map(|(m, l)| Some((m, limit(&l)?))).collect())).collect();
        (s.limits, s.models) = (limits, models);
        Some(s)
    }

    fn to_json(&self) -> Value {
        let accounts: Vec<Value> = self
            .added
            .iter()
            .map(|a| {
                let mut m = Map::new();
                m.insert("id".into(), a.id.clone().into());
                for (k, v) in [("email", &a.email), ("org", &a.org)] {
                    if let Some(v) = v {
                        m.insert(k.into(), v.clone().into());
                    }
                }
                m.insert("ready".into(), a.ready.into());
                Value::Object(m)
            })
            .collect();
        let rows = |l: &BTreeMap<String, Limit>| -> Value { l.iter().map(|(k, l)| (k.clone(), json!({ "until": l.until, "at": l.at }))).collect::<Map<String, Value>>().into() };
        let mut out = json!({ "accounts": accounts, "chosen": self.chosen, "auto": self.auto, "extraCredit": self.credit, "limits": rows(&self.limits) });
        if self.models.values().any(|m| !m.is_empty()) {
            out["modelLimits"] = self.models.iter().map(|(k, m)| (k.clone(), rows(m))).collect::<Map<String, Value>>().into();
        }
        out
    }

    fn get(&self, id: &str) -> Option<&Account> {
        self.added.iter().find(|a| a.id == id)
    }

    fn several(&self) -> bool {
        self.added.iter().any(|a| a.ready && !self.leaving.contains(&a.id))
    }

    /// Work may go to it as far as signing in goes. The main account counts until something says it is signed out.
    fn signed_in(&self, id: &str) -> bool {
        if id == MAIN {
            return self.main_in != Some(false) && self.main_failed.is_none();
        }
        self.get(id).is_some_and(|a| a.ready) && !self.leaving.iter().chain(&self.unclear).any(|l| l == id)
    }

    /// What Claude Code says of the main account. "Signed in" after "signed out" is a new sign-in.
    fn set_main(&mut self, yes: Option<bool>) {
        if self.main_in == Some(false) && yes == Some(true) {
            self.main_failed = None;
        }
        self.main_in = yes;
    }

    fn ids(&self) -> Vec<String> {
        std::iter::once(MAIN.to_string()).chain(self.added.iter().map(|a| a.id.clone())).collect()
    }

    /// The chosen account, or the main one while the chosen one is signed out.
    fn wanted(&self) -> String {
        if self.chosen != MAIN && !self.signed_in(&self.chosen) { MAIN.into() } else { self.chosen.clone() }
    }
}

/// What the board knows and this crate doesn't: reading a reset out of Claude's words, and a time as the user reads it.
#[derive(Clone, Copy)]
pub struct Words {
    /// (the limit message, now) -> when it resets.
    pub reset: fn(&str, f64) -> f64,
    /// (a time, now) -> "17:42".
    pub clock: fn(f64, f64) -> String,
}

impl Default for Words {
    fn default() -> Self {
        Words { reset: |_, now| now + 3_600_000.0, clock: |at, _| crate::time::iso(at) }
    }
}

/// Why a run can't go on with its account.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Why {
    Limit,
    SignedOut,
}

/// The account a run uses. It counts as one of the account's live runs until it is dropped.
pub struct Seat {
    pub id: String,
    /// Its config folder; None: the main account, whose runs keep their environment as it is.
    pub dir: Option<PathBuf>,
    pool: Arc<Pool>,
}

impl Seat {
    pub fn is_main(&self) -> bool {
        self.dir.is_none()
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        let mut s = self.pool.state();
        if let Some(n) = s.live.get_mut(&self.id) {
            *n = n.saturating_sub(1);
        }
    }
}

/// A sign-in under way in an account's folder; the account can't be removed until this is dropped.
pub struct Signing {
    id: String,
    pool: Arc<Pool>,
}

impl Drop for Signing {
    fn drop(&mut self) {
        let mut s = self.pool.state();
        if let Some(n) = s.signing.get_mut(&self.id) {
            *n = n.saturating_sub(1);
        }
    }
}

/// The models a limit can be for alone.
const FAMILIES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];

/// What a limit covers when it isn't the whole account's: the model's name in `text` (a model id, "seven_day_opus").
pub fn model_in(text: &str) -> Option<&'static str> {
    let t = text.to_ascii_lowercase();
    FAMILIES.into_iter().find(|f| t.contains(f))
}

/// Windows that count for every model.
pub fn whole_account(window: &str) -> bool {
    matches!(window, "five_hour" | "seven_day")
}

/// A usage file as last read: when each full window resets, the highest share used, and when it was fetched.
#[derive(Clone, Default)]
struct Seen {
    stamp: Option<(u64, SystemTime)>,
    /// (the window's key, its reset)
    resets: Vec<(String, f64)>,
    top: f64,
    /// `top` of the windows that count for every model.
    top_all: f64,
    fetched_at: f64,
}

type Changed = Box<dyn Fn() + Send + Sync>;

pub struct Pool {
    root: PathBuf,
    bin: String,
    /// The main account's own folder.
    home: PathBuf,
    words: Words,
    state: Mutex<State>,
    /// The saved list is there but couldn't be read or put aside: nothing is written over it.
    locked: bool,
    /// Held while a change is made and written, so an older list can't be written over a newer one.
    writing: Mutex<()>,
    seen: Mutex<HashMap<String, Seen>>,
    usage: Mutex<HashMap<String, Arc<UsageCache>>>,
    changes: AtomicU64,
    changed: OnceLock<Changed>,
    refreshing: tokio::sync::Mutex<()>,
    /// The model Claude Code last picked for work that names none.
    default_model: Mutex<Option<String>>,
}

impl std::fmt::Debug for Pool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Pool")
    }
}

static POOL: OnceLock<Arc<Pool>> = OnceLock::new();

/// The daemon's accounts, set once at its start; every other process (and every unit test) has none.
pub fn install(pool: Arc<Pool>) {
    let _ = POOL.set(pool);
}

pub fn pool() -> Option<&'static Arc<Pool>> {
    POOL.get()
}

/// When Claude can work again, when it can't now because of a usage limit: over every account when there are several
/// (or extra credit is off, which has its own marks), else the saved usage alone. Blocking (a few small files at most).
pub fn full_until(root: &Path, now: f64) -> Option<f64> {
    match pool().filter(|p| p.root == root && (p.several() || !p.credit())) {
        Some(p) => p.full_until(now),
        None => crate::usage::full_until(root, now),
    }
}

/// Until when work on `model` waits because of a limit of that model alone, on every account it may use: only while
/// extra credit is off. None while other work has to wait too (`full_until`). Blocking, short.
pub fn model_full_until(model: Option<&str>, now: f64) -> Option<f64> {
    pool().and_then(|p| p.model_full_until(model, now))
}

/// The config folder Claude Code runs with now when it isn't the main account's.
pub fn dir_in_use() -> Option<PathBuf> {
    let p = pool().filter(|p| p.several())?;
    p.dir(&p.in_use(crate::time::now_ms()))
}

/// Claude Code's own folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`.
fn home_folder() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| crate::home::home_dir().join(".claude"))
}

impl Pool {
    /// Reads the saved list (a small file). One that makes no sense is kept beside it and the list starts over; one
    /// that can't be read stays as it is, and nothing is saved until the next start.
    pub fn open(root: impl Into<PathBuf>, bin: impl Into<String>, words: Words) -> Arc<Pool> {
        Self::open_with(root, bin, words, home_folder())
    }

    pub fn open_with(root: impl Into<PathBuf>, bin: impl Into<String>, words: Words, home: PathBuf) -> Arc<Pool> {
        let root = root.into();
        let file = root.join(FILE);
        let mut locked = false;
        let state = match std::fs::read(&file) {
            Ok(b) => serde_json::from_slice::<Value>(&b).ok().and_then(|v| State::from_json(&v)).unwrap_or_else(|| {
                let aside = root.join(format!("{FILE}.corrupt-{}-{}", crate::time::now_ms() as u64, crate::atomic::new_id()));
                locked = std::fs::rename(&file, aside).is_err();
                State::default()
            }),
            Err(e) => {
                locked = e.kind() != std::io::ErrorKind::NotFound;
                State::default()
            }
        };
        if locked {
            eprintln!("[accounts] {FILE} can't be read: only the main account is used, and nothing is saved over it");
        }
        Self::with(root, bin.into(), words, home, state, locked)
    }

    fn with(root: PathBuf, bin: String, words: Words, home: PathBuf, state: State, locked: bool) -> Arc<Pool> {
        Arc::new(Pool {
            root,
            bin,
            home,
            words,
            state: Mutex::new(state),
            locked,
            writing: Mutex::new(()),
            seen: Mutex::new(HashMap::new()),
            usage: Mutex::new(HashMap::new()),
            changes: AtomicU64::new(0),
            changed: OnceLock::new(),
            refreshing: tokio::sync::Mutex::new(()),
            default_model: Mutex::new(None),
        })
    }

    /// The saved list as another process reads it (a run's own `ckanban artifact`): nothing is ever written. None: no list.
    pub fn peek(root: impl Into<PathBuf>, words: Words) -> Option<Arc<Pool>> {
        let root = root.into();
        let state = State::from_json(&serde_json::from_slice(&std::fs::read(root.join(FILE)).ok()?).ok()?)?;
        Some(Self::with(root, "claude".into(), words, home_folder(), state, true))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Called after every change (the pages hear of it).
    pub fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        let _ = self.changed.set(Box::new(f));
    }

    /// Counts up whenever which account can work may have changed.
    pub fn changes(&self) -> u64 {
        self.changes.load(Ordering::SeqCst)
    }

    fn tell(&self) {
        self.changes.fetch_add(1, Ordering::SeqCst);
        if let Some(f) = self.changed.get() {
            f();
        }
    }

    /// The state as it is now, for working out which account to use. Usage read with the main account's sign-in after a
    /// run found it signed out means it was signed in again (in a terminal, say). Blocking, short.
    fn snapshot(&self) -> State {
        let failed = self.state().main_failed;
        if let Some(at) = failed {
            if self.seen(MAIN).fetched_at > at {
                let mut s = self.state();
                if s.main_failed == failed {
                    s.main_failed = None;
                }
            }
        }
        self.state().clone()
    }

    /// A change the user asked for: saved, or taken back. `f` says whether it changed anything.
    fn update<T>(&self, f: impl FnOnce(&mut State) -> (bool, T)) -> std::io::Result<T> {
        self.change(true, f)
    }

    /// Something the board found out: it counts also when it can't be saved, or work would go back to a full account.
    fn note<T>(&self, f: impl FnOnce(&mut State) -> (bool, T)) -> T {
        let mut out = None;
        let saved = self.change(false, |s| {
            let (changed, v) = f(s);
            out = Some(v);
            (changed, ())
        });
        if let Err(e) = saved {
            eprintln!("[accounts] not saved: {e}");
        }
        out.expect("the change was made")
    }

    fn change<T>(&self, back: bool, f: impl FnOnce(&mut State) -> (bool, T)) -> std::io::Result<T> {
        let _one = self.writing.lock().unwrap_or_else(|e| e.into_inner());
        let (before, changed, out, text) = {
            let mut s = self.state();
            let before = s.clone();
            let (changed, out) = f(&mut s);
            (before, changed, out, serde_json::to_string_pretty(&s.to_json()).unwrap_or_default())
        };
        if !changed {
            return Ok(out);
        }
        let saved = if self.locked { Err(std::io::Error::other(format!("{FILE} can't be read"))) } else { crate::atomic::atomic_write(&self.root.join(FILE), text) };
        if saved.is_err() && back {
            // Only what the file holds goes back (it changes nowhere but here); the rest is newer than `before`.
            let mut s = self.state();
            (s.added, s.chosen, s.auto, s.credit, s.limits, s.models) = (before.added, before.chosen, before.auto, before.credit, before.limits, before.models);
        } else {
            self.tell();
        }
        saved.map(|()| out)
    }

    /// An added account's folder; None for the main one.
    pub fn dir(&self, id: &str) -> Option<PathBuf> {
        (id != MAIN).then(|| self.root.join(DIR).join(id))
    }

    /// There is more than one account to work with. False: runs are as if this module didn't exist.
    pub fn several(&self) -> bool {
        self.state().several()
    }

    /// Whether a run with these saved keys may be moved between accounts: not when a key, a token or its own config
    /// folder decides who it runs as.
    pub fn manages(&self, env: &BTreeMap<String, String>) -> bool {
        self.several() && self.on_plan(env)
    }

    /// A run with these saved keys works on one of these accounts, so its limits are theirs.
    pub fn on_plan(&self, env: &BTreeMap<String, String>) -> bool {
        let set = |k: &str| env.get(k).is_some_and(|v| !v.is_empty()) || std::env::var_os(k).is_some_and(|v| !v.is_empty());
        !env.contains_key("CLAUDE_CONFIG_DIR") && !OTHER_WAYS_IN.iter().any(|k| set(k))
    }

    // ---------- limits ----------

    fn usage_file(&self, id: &str) -> PathBuf {
        if id == MAIN { self.root.join("usage-last.json") } else { self.root.join(DIR).join(format!("usage-{id}.json")) }
    }

    /// The account's saved usage, read again only when its file changed.
    fn seen(&self, id: &str) -> Seen {
        let file = self.usage_file(id);
        let stamp = std::fs::metadata(&file).ok().and_then(|m| Some((m.len(), m.modified().ok()?)));
        if let Some(s) = self.seen.lock().unwrap_or_else(|e| e.into_inner()).get(id).filter(|s| s.stamp == stamp) {
            return s.clone();
        }
        let v: Value = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
        let at = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).and_then(crate::time::parse_date);
        let mut s = Seen { stamp, fetched_at: v.get("last").and_then(|l| at(l, "fetchedAt")).unwrap_or(f64::NEG_INFINITY), ..Seen::default() };
        for w in v.pointer("/last/windows").and_then(Value::as_array).into_iter().flatten() {
            let used = w.get("percent").and_then(Value::as_f64).unwrap_or(0.0);
            // A window without a name counts for everything.
            let key = w.get("key").and_then(Value::as_str).unwrap_or("five_hour");
            s.top = s.top.max(used);
            if whole_account(key) {
                s.top_all = s.top_all.max(used);
            }
            if used >= 100.0 {
                s.resets.extend(at(w, "resetsAt").map(|r| (key.to_string(), r)));
            }
        }
        self.seen.lock().unwrap_or_else(|e| e.into_inner()).insert(id.into(), s.clone());
        s
    }

    /// Until when the account is out of usage: a run hit its limit, or its saved usage says a window is full.
    pub fn account_full_until(&self, id: &str, now: f64) -> Option<f64> {
        self.full_for(id, None, now)
    }

    /// `account_full_until` for work on `model`. While extra credit is off, a limit of one model counts only for it.
    /// `model`: None asks about the account as a whole; one with no known name (""), about work whose model isn't known.
    fn full_for(&self, id: &str, model: Option<&str>, now: f64) -> Option<f64> {
        let seen = self.seen(id);
        let family = model.and_then(model_in);
        let (credit, hit, own) = {
            let s = self.state();
            let of = |m: &BTreeMap<String, Limit>| match (family, model) {
                (Some(f), _) => m.get(f).copied(),
                // Work whose model nobody knows yet: any of them may be its own, and guessing wrong costs money.
                (None, Some(_)) => m.values().copied().filter(|l| l.until > now).max_by(|a, b| a.until.total_cmp(&b.until)),
                (None, None) => None,
            };
            (s.credit, s.limits.get(id).copied(), s.models.get(id).and_then(of))
        };
        let top = if credit { seen.top } else { seen.top_all };
        let hit = hit.filter(|l| l.until > now && !(seen.fetched_at > l.at + NEWS_AFTER_MS && top < 90.0));
        let own = own.filter(|l| !credit && l.until > now);
        let counts = |window: &str| credit || whole_account(window) || (family.is_some() && model_in(window) == family);
        seen.resets.into_iter().filter(|(w, r)| *r > now && counts(w)).map(|(_, r)| r).chain(hit.map(|l| l.until)).chain(own.map(|l| l.until)).reduce(f64::max)
    }

    fn can_work(&self, s: &State, id: &str, model: Option<&str>, now: f64) -> bool {
        s.signed_in(id) && self.full_for(id, model, now).is_none()
    }

    /// Until when work on `model` may not start on account `id`: only while extra credit is off, as Claude Code would
    /// go on with it there. Blocking, short.
    pub fn held_until(&self, id: &str, model: Option<&str>, now: f64) -> Option<f64> {
        if self.credit() { None } else { self.full_for(id, model, now) }
    }

    /// The first account after `from` in the list (around its end) that can work now.
    fn next(&self, s: &State, from: &str, model: Option<&str>, not: &[String], now: f64) -> Option<String> {
        let ids = s.ids();
        let at = ids.iter().position(|i| i == from).unwrap_or(0);
        (1..ids.len()).map(|k| &ids[(at + k) % ids.len()]).find(|id| !not.contains(id) && self.can_work(s, id, model, now)).cloned()
    }

    /// The account new work uses now.
    pub fn in_use(&self, now: f64) -> String {
        self.in_use_for(None, now)
    }

    /// The account new work on `model` uses now.
    fn in_use_for(&self, model: Option<&str>, now: f64) -> String {
        let s = self.snapshot();
        let want = s.wanted();
        if !s.several() || self.can_work(&s, &want, model, now) {
            return want;
        }
        let other = if s.auto || !s.signed_in(&want) { self.next(&s, &want, model, &[], now) } else { None };
        // All of them full: the chosen one, or one that is signed in at least.
        other.unwrap_or_else(|| if s.signed_in(&want) { want } else { s.ids().into_iter().find(|i| s.signed_in(i)).unwrap_or(want) })
    }

    /// When work can go on, while no account it may use has usage left.
    pub fn full_until(&self, now: f64) -> Option<f64> {
        self.full_until_for(None, now)
    }

    /// `full_until` for work on `model`.
    pub fn full_until_for(&self, model: Option<&str>, now: f64) -> Option<f64> {
        let id = self.in_use_for(model, now);
        let mine = self.full_for(&id, model, now)?;
        let s = self.snapshot();
        if !s.auto {
            return Some(mine);
        }
        s.ids().iter().filter(|i| s.signed_in(i)).filter_map(|i| self.full_for(i, model, now)).reduce(f64::min)
    }

    /// See the free function of this name.
    pub fn model_full_until(&self, model: Option<&str>, now: f64) -> Option<f64> {
        if self.credit() || self.full_until(now).is_some() {
            return None;
        }
        self.full_until_for(model, now)
    }

    /// Some model waits although other work goes on: that Claude can work then says nothing about work on that model.
    pub fn one_model_full(&self, now: f64) -> bool {
        FAMILIES.iter().any(|f| self.model_full_until(Some(f), now).is_some())
    }

    /// The model of work that names none, as such a run last said it.
    pub fn default_model(&self) -> Option<String> {
        self.default_model.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set_default_model(&self, model: &str) {
        *self.default_model.lock().unwrap_or_else(|e| e.into_inner()) = Some(model.into());
    }

    /// Whether a run on `id` that can't go on there has somewhere to go.
    /// `not`: the accounts this run was cut off on, still at that limit.
    pub fn has_next(&self, id: &str, why: Why, model: Option<&str>, not: &[String], now: f64) -> bool {
        let s = self.snapshot();
        (s.auto || why == Why::SignedOut) && self.next(&s, id, model, not, now).is_some()
    }

    /// A run on `id` hit a limit that covers only `model`, until `until` (extra credit is off). Blocking, short.
    pub fn model_ran_out(&self, id: &str, model: &str, until: Option<f64>, now: f64) {
        let Some(family) = model_in(model) else { return };
        let until = until.filter(|u| u.is_finite() && *u > now).unwrap_or(now + SHORTEST_LIMIT_MS);
        self.note(|s| {
            if id != MAIN && s.get(id).is_none() {
                return (false, ());
            }
            s.models.values_mut().for_each(|m| m.retain(|_, l| l.until > now));
            s.models.retain(|_, m| !m.is_empty());
            s.models.entry(id.into()).or_default().insert(family.into(), Limit { until, at: now });
            (true, ())
        });
    }

    /// A run on `id` ended because of `why`. `reset`: when Claude Code said the limit is over, else it is read from
    /// `message`. Blocking, short.
    pub fn ran_out(&self, id: &str, why: Why, reset: Option<f64>, message: &str, now: f64) {
        self.note(|s| match why {
            Why::Limit => {
                let until = reset.filter(|r| *r > now).unwrap_or_else(|| (self.words.reset)(message, now));
                let until = if until.is_finite() && until > now { until } else { now + SHORTEST_LIMIT_MS };
                if id != MAIN && s.get(id).is_none() {
                    return (false, ());
                }
                s.limits.retain(|_, l| l.until > now);
                s.limits.insert(id.into(), Limit { until, at: now });
                (true, ())
            }
            Why::SignedOut if id == MAIN => {
                s.main_failed = Some(now);
                (true, ())
            }
            Why::SignedOut => match s.added.iter_mut().find(|a| a.id == id) {
                Some(a) => (std::mem::take(&mut a.ready), ()),
                None => (false, ()),
            },
        });
    }

    // ---------- runs ----------

    fn sit(self: &Arc<Self>, id: &str) -> Option<Seat> {
        let mut s = self.state();
        if s.leaving.iter().any(|l| l == id) || (id != MAIN && s.get(id).is_none()) {
            return None;
        }
        *s.live.entry(id.into()).or_insert(0) += 1;
        drop(s);
        Some(Seat { id: id.into(), dir: self.dir(id), pool: self.clone() })
    }

    /// The main account's seat, for a run that isn't moved between accounts.
    pub fn main_seat(self: &Arc<Self>) -> Seat {
        Seat { id: MAIN.into(), dir: None, pool: self.clone() }.counted()
    }

    /// The account a run on `model` starting now uses, its folder made ready and its sign-in confirmed by Claude Code
    /// lately.
    pub async fn seat(self: &Arc<Self>, model: Option<&str>) -> Seat {
        // Each round either answers or finds an account signed out, so this ends.
        for _ in 0..=MAX_ACCOUNTS {
            let (me, m) = (self.clone(), model.map(str::to_string));
            let id = tokio::task::spawn_blocking(move || me.in_use_for(m.as_deref(), crate::time::now_ms())).await.unwrap_or_else(|_| MAIN.into());
            if id != MAIN && !self.confirmed(&id, CHECKED_FOR_MS).await {
                continue;
            }
            if let Some(seat) = self.sit(&id) {
                self.ready_folder(&seat).await;
                return seat;
            }
        }
        self.main_seat()
    }

    /// Where a run on `from` goes on now: the next account with usage left that Claude Code says is signed in.
    pub async fn seat_after(self: &Arc<Self>, from: &str, why: Why, model: Option<&str>, not: &[String]) -> Option<Seat> {
        // The main account gave no clear answer: passed over this time only.
        let mut no_main = false;
        for _ in 0..=MAX_ACCOUNTS {
            let (me, f, m, not) = (self.clone(), from.to_string(), model.map(str::to_string), not.to_vec());
            let id = tokio::task::spawn_blocking(move || {
                let mut s = me.snapshot();
                let now = crate::time::now_ms();
                if no_main {
                    s.main_in = Some(false);
                }
                // The chosen account first, as for any new run.
                let want = s.wanted();
                (s.auto || why == Why::SignedOut).then(|| if want != f && !not.contains(&want) && me.can_work(&s, &want, m.as_deref(), now) { Some(want) } else { me.next(&s, &f, m.as_deref(), &not, now) }).flatten()
            })
            .await
            .ok()
            .flatten()?;
            if !self.confirmed(&id, 60_000.0).await {
                no_main |= id == MAIN;
                continue;
            }
            if let Some(seat) = self.sit(&id) {
                self.ready_folder(&seat).await;
                return Some(seat);
            }
        }
        None
    }

    async fn ready_folder(self: &Arc<Self>, seat: &Seat) {
        let Some(dir) = seat.dir.clone() else { return };
        let home = self.home.clone();
        // Claude Code writes its own state file while it runs: only touched when no other run is on the account.
        let alone = self.state().live.get(&seat.id).is_some_and(|n| *n == 1);
        let done = tokio::task::spawn_blocking(move || prepare(&dir, &home, alone)).await;
        if let Ok(Err(e)) = done {
            eprintln!("[accounts] {}: its folder isn't ready: {e}", seat.id);
        }
    }

    /// Claude Code says the account is signed in: asked now, unless it said so within `fresh` ms.
    async fn confirmed(self: &Arc<Self>, id: &str, fresh: f64) -> bool {
        let now = crate::time::now_ms();
        if id != MAIN && self.state().get(id).is_some_and(|a| a.ready && now - a.checked_at < fresh) {
            return true;
        }
        self.check(id).await == Some(true)
    }

    /// Asks Claude Code whether the account is signed in and keeps a clear answer. It never makes an added account
    /// `ready` again (only a sign-in does). Without a clear answer an added account is passed over until there is one
    /// (`refresh` asks again), so work doesn't wait for it or go round.
    pub async fn check(self: &Arc<Self>, id: &str) -> Option<bool> {
        let said = self.status(self.dir(id)).await.map(|(yes, _)| yes);
        if id != MAIN {
            let news = {
                let mut s = self.state();
                let was = s.unclear.iter().any(|u| u == id);
                s.unclear.retain(|u| u != id);
                if said.is_none() {
                    s.unclear.push(id.into());
                }
                was != said.is_none()
            };
            if news {
                self.tell();
            }
        }
        let yes = said?;
        let now = crate::time::now_ms();
        let me = self.clone();
        let id2 = id.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            me.note(|s| {
                if id2 == MAIN {
                    let news = s.main_in != Some(yes);
                    s.set_main(Some(yes));
                    return (news, ());
                }
                match s.added.iter_mut().find(|a| a.id == id2) {
                    Some(a) => {
                        if yes {
                            a.checked_at = now;
                        }
                        (!yes && std::mem::take(&mut a.ready), ())
                    }
                    None => (false, ()),
                }
            })
        })
        .await;
        Some(yes)
    }

    /// `claude auth status` in a folder: signed in to a claude.ai account, and as whom. None: no clear answer.
    async fn status(&self, dir: Option<PathBuf>) -> Option<(bool, Who)> {
        let out = tokio::time::timeout(STATUS_TIMEOUT, self.command(&["auth", "status"], dir).spawn().ok()?.wait_with_output()).await.ok()?.ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let v: Value = serde_json::from_str(text[text.find('{')?..].trim_end()).ok()?;
        let yes = v.get("loggedIn")?.as_bool()?;
        let account = v.get("authMethod").and_then(Value::as_str).is_none_or(|m| m == "claude.ai");
        Some((yes && account, who_of(&v)))
    }

    /// Claude Code's own command for one account, without the marks of a session this process may run in.
    fn command(&self, args: &[&str], dir: Option<PathBuf>) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(&self.bin);
        cmd.args(args).current_dir(crate::home::home_dir()).env("BROWSER", "/usr/bin/true");
        for k in PARENT_MARKERS {
            cmd.env_remove(k);
        }
        if let Some(d) = dir {
            cmd.env("CLAUDE_CONFIG_DIR", d);
        }
        cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
        cmd
    }

    /// What the board's own check of the main account said.
    pub fn main_is(&self, signed_in: Option<bool>, who: Who) {
        let news = {
            let mut s = self.state();
            let news = s.main_in != signed_in || s.main_who != who;
            s.set_main(signed_in);
            if signed_in.is_some() {
                s.main_who = who;
            }
            news && !s.added.is_empty()
        };
        if news {
            self.tell();
        }
    }

    /// The user signed the main account in on the board.
    pub fn main_signed_in(&self) {
        self.state().main_failed = None;
    }

    /// Another account does the work while the main one is signed out.
    pub fn covers_main(&self) -> bool {
        self.several() && self.in_use(crate::time::now_ms()) != MAIN
    }

    // ---------- the user's changes ----------

    pub fn known(&self, id: &str) -> bool {
        id == MAIN || self.state().get(id).is_some()
    }

    pub fn choose(&self, id: &str) -> Result<(), String> {
        self.update(|s| {
            let ok = id == MAIN || s.get(id).is_some_and(|a| a.ready);
            if ok {
                s.chosen = id.into();
            }
            (ok, ok)
        })
        .map_err(not_saved)?
        .then_some(())
        .ok_or_else(|| "Sign in to this account first.".into())
    }

    pub fn set_auto(&self, on: bool) -> Result<(), String> {
        self.update(|s| {
            let news = s.auto != on;
            s.auto = on;
            (news, ())
        })
        .map_err(not_saved)
    }

    /// Whether work may go on with paid extra credit past the plan's limit.
    pub fn credit(&self) -> bool {
        self.state().credit
    }

    pub fn set_credit(&self, on: bool) -> Result<(), String> {
        self.update(|s| {
            let news = s.credit != on;
            s.credit = on;
            (news, ())
        })
        .map_err(not_saved)
    }

    /// A new account's id and its folder, for signing in; the list gets it once that worked (`signed_in`). The folder
    /// never existed before, so an account from an earlier time is never picked up. Blocking.
    pub fn new_folder(&self) -> Result<(String, PathBuf), String> {
        let s = self.state().clone();
        if s.added.len() + 1 >= MAX_ACCOUNTS {
            return Err(format!("At most {MAX_ACCOUNTS} accounts."));
        }
        let base = self.root.join(DIR);
        std::fs::create_dir_all(&base).map_err(not_saved)?;
        for n in 2..1000 {
            let id = format!("account-{n}");
            let dir = base.join(&id);
            if s.get(&id).is_some() {
                continue;
            }
            // `create_dir` fails when anything is there, also a dead link.
            match std::fs::create_dir(&dir) {
                Ok(()) => {
                    prepare(&dir, &self.home, true).map_err(not_saved)?;
                    return Ok((id, dir));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(not_saved(e)),
            }
        }
        Err("Could not make a folder for the account.".into())
    }

    /// An account on the list, about to be signed in again: its folder. Blocking.
    pub fn old_folder(self: &Arc<Self>, id: &str) -> Result<(PathBuf, Signing), String> {
        let dir = self.dir(id).ok_or("No such account.")?;
        let hold = self.hold(id, false).ok_or("This account is being removed.")?;
        real_or_missing(&self.root.join(DIR), &dir).map_err(not_saved)?;
        let alone = self.state().live.get(id).is_none_or(|n| *n == 0);
        prepare(&dir, &self.home, alone).map_err(not_saved)?;
        Ok((dir, hold))
    }

    /// Keeps an account from being removed while a sign-in writes to its folder. None: it is going or gone.
    pub fn hold(self: &Arc<Self>, id: &str, new: bool) -> Option<Signing> {
        let mut s = self.state();
        if s.leaving.iter().any(|l| l == id) || (!new && s.get(id).is_none()) {
            return None;
        }
        *s.signing.entry(id.into()).or_insert(0) += 1;
        drop(s);
        Some(Signing { id: id.into(), pool: self.clone() })
    }

    pub fn signing(&self, id: &str) -> bool {
        self.state().signing.get(id).is_some_and(|n| *n > 0)
    }

    /// A sign-in in `id`'s folder ended well as far as it says: asks Claude Code itself, and only then the account is
    /// one to work with. An account that is on the list already is refused and signed out again. `new`: it isn't on the
    /// list yet; `wanted`: the user hasn't stopped this sign-in meanwhile.
    pub async fn signed_in(self: &Arc<Self>, id: &str, new: bool, wanted: impl Fn() -> bool + Send + 'static) -> Result<(), String> {
        let dir = self.dir(id).ok_or("No such account.")?;
        let Some((true, who)) = self.status(Some(dir.clone())).await else {
            // A new account's folder goes again, so its sign-in must not stay behind either.
            if !self.known(id) {
                let _ = self.sign_out(dir).await;
            }
            return Err("Claude Code doesn't say this account is signed in. Tap Start again for a new link.".into());
        };
        // Who the main account is may not be known yet (the board just started).
        let unknown = self.state().main_who.email.is_none();
        if unknown {
            if let Some((yes, main)) = self.status(None).await {
                self.main_is(Some(yes), main);
            }
        }
        let same = {
            let s = self.state();
            let same = |email: &Option<String>, org: &Option<String>| who.email.is_some() && *email == who.email && *org == who.org;
            same(&s.main_who.email, &s.main_who.org) || s.added.iter().any(|a| a.id != id && same(&a.email, &a.org))
        };
        if same {
            let _ = self.sign_out(dir).await;
            let (me, i) = (self.clone(), id.to_string());
            let _ = tokio::task::spawn_blocking(move || me.ran_out(&i, Why::SignedOut, None, "", crate::time::now_ms())).await;
            return Err("This account is on the list already. Open the link where the other account is signed in, such as a private window.".into());
        }
        let (me, i, now) = (self.clone(), id.to_string(), crate::time::now_ms());
        let added = tokio::task::spawn_blocking(move || {
            // Another account under the same id: what was known of the old one's usage no longer counts.
            let other = me.state().get(&i).is_none_or(|a| a.email != who.email || a.org != who.org);
            if other {
                let _ = std::fs::remove_file(me.usage_file(&i));
                me.usage.lock().unwrap_or_else(|e| e.into_inner()).remove(&i);
            }
            me.update(|s| {
                if !wanted() || (!new && s.get(&i).is_none()) {
                    return (false, false);
                }
                if other {
                    s.limits.remove(&i);
                    s.models.remove(&i);
                }
                s.unclear.retain(|u| *u != i);
                let fresh = Account { id: i.clone(), email: who.email, org: who.org, ready: true, checked_at: now };
                match s.added.iter_mut().find(|a| a.id == i) {
                    Some(a) => *a = fresh,
                    None => s.added.push(fresh),
                }
                (true, true)
            })
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(not_saved)?;
        if added {
            return Ok(());
        }
        let _ = self.sign_out(dir).await;
        Err("This sign-in was stopped. Tap Start again for a new link.".into())
    }

    /// A new account's sign-in is over: when it didn't make it to the list, it is signed out and its folder goes.
    pub async fn forget_new(self: &Arc<Self>, id: &str) {
        let Some(dir) = self.dir(id).filter(|_| !self.known(id)) else { return };
        if let Err(e) = self.sign_out(dir).await {
            eprintln!("[accounts] {id}: {e}");
        }
        let (me, i) = (self.clone(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || me.drop_new(&i)).await;
    }

    /// A new account's sign-in didn't work out: its folder goes again, unless it made it to the list. Blocking.
    fn drop_new(&self, id: &str) {
        if !self.known(id) && safe_id(id) {
            if let Err(e) = remove_folder(&self.root.join(DIR), id) {
                eprintln!("[accounts] {id}: its unused folder is still there: {e}");
            }
        }
    }

    async fn sign_out(&self, dir: PathBuf) -> Result<(), String> {
        let gone = async { self.command(&["auth", "logout"], Some(dir)).spawn().ok()?.wait_with_output().await.ok() };
        match tokio::time::timeout(STATUS_TIMEOUT, gone).await {
            Ok(Some(o)) if o.status.success() => Ok(()),
            _ => Err("Claude Code couldn't sign this account out, so it is still here. Try again in a moment.".into()),
        }
    }

    /// Signs an added account out through Claude Code and deletes its folder, never what its links point to.
    pub async fn remove(self: &Arc<Self>, id: &str) -> Result<(), (u16, String)> {
        {
            let mut s = self.state();
            if id == MAIN {
                return Err((400, "The main account is Claude Code's own sign-in and stays.".into()));
            }
            if s.get(id).is_none() {
                return Err((404, "No such account.".into()));
            }
            if s.leaving.iter().any(|l| l == id) {
                return Err((409, "This account is being removed already.".into()));
            }
            if s.live.get(id).is_some_and(|n| *n > 0) {
                return Err((409, "Claude is working with this account right now. Choose another one, then remove it when that work is done.".into()));
            }
            if s.signing.get(id).is_some_and(|n| *n > 0) {
                return Err((409, "A sign-in for this account is still open. Close it, then remove the account.".into()));
            }
            // From here no run and no sign-in can start on it.
            s.leaving.push(id.into());
        }
        let done = self.remove_now(id).await;
        self.state().leaving.retain(|l| l != id);
        done.map_err(|e| (500, e))
    }

    async fn remove_now(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let base = self.root.join(DIR);
        let dir = base.join(id);
        let (b, d) = (base.clone(), dir.clone());
        let there = tokio::task::spawn_blocking(move || real_or_missing(&b, &d)).await.map_err(|e| e.to_string())?.map_err(not_removed)?;
        if there {
            self.sign_out(dir).await?;
        }
        let (me, i) = (self.clone(), id.to_string());
        tokio::task::spawn_blocking(move || {
            remove_folder(&base, &i).map_err(not_removed)?;
            let _ = std::fs::remove_file(me.usage_file(&i));
            me.usage.lock().unwrap_or_else(|e| e.into_inner()).remove(&i);
            me.update(|s| {
                s.added.retain(|a| a.id != i);
                s.limits.remove(&i);
                s.models.remove(&i);
                s.unclear.retain(|u| *u != i);
                if s.chosen == i {
                    s.chosen = MAIN.into();
                }
                (true, ())
            })
            .map_err(not_saved)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    // ---------- usage ----------

    /// The main account's usage, which the daemon keeps anyway.
    pub fn set_main_usage(&self, c: Arc<UsageCache>) {
        self.usage.lock().unwrap_or_else(|e| e.into_inner()).insert(MAIN.into(), c);
    }

    /// An account's own usage numbers, with the same pauses between checks as the main one's.
    pub fn usage(&self, id: &str) -> Option<Arc<UsageCache>> {
        let mut all = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = all.get(id) {
            return Some(c.clone());
        }
        let client = Arc::new(UsageClient::for_account(self.dir(id)?));
        let fetcher: Fetcher = Arc::new(move || {
            let c = client.clone();
            Box::pin(async move { c.fetch_usage().await })
        });
        let cache = Arc::new(UsageCache::new(fetcher, Arc::new(crate::time::now_ms), Some(self.usage_file(id))));
        all.insert(id.into(), cache.clone());
        Some(cache)
    }

    /// The usage of the account in use, when that isn't the main one. Blocking, short.
    pub fn usage_in_use(&self) -> Option<Arc<UsageCache>> {
        if !self.several() {
            return None;
        }
        let id = self.in_use(crate::time::now_ms());
        (id != MAIN).then(|| self.usage(&id)).flatten()
    }

    /// Asks again whether the added accounts are signed in, and (`usage`) for every account's usage numbers. In the
    /// background; one at a time.
    pub async fn refresh(self: &Arc<Self>, usage: bool) {
        let Ok(_one) = self.refreshing.try_lock() else { return };
        let ids: Vec<String> = self.state().added.iter().filter(|a| a.ready).map(|a| a.id.clone()).collect();
        if ids.is_empty() {
            return;
        }
        for id in &ids {
            self.check(id).await;
        }
        // The main account's usage also tells when it is signed in again (`snapshot`).
        let main = usage || self.state().main_failed.is_some();
        if main {
            for id in std::iter::once(MAIN).chain(ids.iter().map(String::as_str)).take(if usage { MAX_ACCOUNTS } else { 1 }) {
                if let Some(c) = self.usage(id) {
                    c.get(false).await;
                }
            }
        }
        self.tell();
    }

    // ---------- words and the page ----------

    /// "main", "second"... by the account's place in the list.
    fn ordinal(&self, id: &str) -> &'static str {
        let at = self.state().ids().iter().position(|i| i == id).unwrap_or(0);
        ORDINALS[at.min(MAX_ACCOUNTS - 1)]
    }

    /// When a limit is over, as its message says.
    pub fn reset_in(&self, message: &str, now: f64) -> f64 {
        (self.words.reset)(message, now)
    }

    /// A time as the user reads it.
    pub fn clock(&self, at: f64, now: f64) -> String {
        (self.words.clock)(at, now)
    }

    /// The one line a chat gets when its work moved: "Claude reached its limit at 17:42 and carried on with your
    /// second account."
    pub fn moved_line(&self, why: Why, at: f64, to: &str) -> String {
        let what = if why == Why::Limit { "reached its limit" } else { "was signed out" };
        format!("Claude {what} at {} and carried on with your {} account.", (self.words.clock)(at, at), self.ordinal(to).to_lowercase())
    }

    /// The list for the Claude card. Blocking, short (the kept usage files).
    pub fn view(&self) -> Value {
        let now = crate::time::now_ms();
        let used = self.in_use(now);
        let s = self.snapshot();
        let rows: Vec<Value> = s
            .ids()
            .iter()
            .map(|id| {
                let a = s.get(id);
                let signed_in = if id == MAIN { s.main_in.map(|yes| yes && s.signed_in(MAIN)) } else { Some(a.is_some_and(|a| a.ready) && !s.leaving.contains(id)) };
                json!({
                    "id": id, "name": format!("{} account", self.ordinal(id)), "main": id == MAIN,
                    "email": a.map_or(&s.main_who.email, |a| &a.email),
                    "signedIn": signed_in, "chosen": *id == s.chosen, "inUse": *id == used,
                    "fullUntil": self.account_full_until(id, now).filter(|_| signed_in != Some(false)).map(crate::time::iso),
                    "usage": self.usage(id).map(|c| c.cached()),
                })
            })
            .collect();
        json!({ "accounts": rows, "auto": s.auto, "credit": s.credit, "canAdd": s.added.len() + 1 < MAX_ACCOUNTS })
    }
}

impl Seat {
    fn counted(self) -> Seat {
        *self.pool.state().live.entry(self.id.clone()).or_insert(0) += 1;
        self
    }
}

pub fn who_of(status: &Value) -> Who {
    let text = |k: &str| status.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    Who { email: text("email"), org: text("orgId") }
}

fn not_saved(e: std::io::Error) -> String {
    format!("Could not save the accounts: {e}")
}

fn not_removed(e: std::io::Error) -> String {
    format!("Could not remove the account: {e}")
}

/// Claude Code's Keychain name for a config folder that isn't its default one.
pub fn keychain_service(dir: &Path) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(dir.to_string_lossy().as_bytes());
    let hex: String = hash.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{}-{hex}", crate::usage::KEYCHAIN_SERVICE)
}

/// Makes an account's folder and links what every account shares to the main one's (`home`). Only adds what is missing:
/// anything already there stays as it is. `state`: also bring the user's own tool servers in Claude Code's state file
/// up to date (only while Claude Code doesn't run there). Blocking.
fn prepare(dir: &Path, home: &Path, state: bool) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    if let Some(base) = dir.parent() {
        real_or_missing(base, dir)?;
    }
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    let link = |name: &str| -> std::io::Result<()> {
        let at = dir.join(name);
        if std::fs::symlink_metadata(&at).is_ok() {
            return Ok(());
        }
        match std::os::unix::fs::symlink(home.join(name), at) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            r => r,
        }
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
    if !state {
        return Ok(());
    }
    let read = |f: &Path| std::fs::read(f).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(Value::is_object);
    // Claude Code keeps the main state file beside `~/.claude`, and inside a folder named by CLAUDE_CONFIG_DIR.
    let beside = home.parent().map(|p| p.join(".claude.json")).filter(|_| home.file_name().is_some_and(|n| n == ".claude") && !home.join(".claude.json").exists());
    let servers = read(&beside.unwrap_or_else(|| home.join(".claude.json"))).and_then(|v| v.get("mcpServers").cloned()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    let file = dir.join(".claude.json");
    let mut mine = match read(&file) {
        Some(v) => v,
        // There but unreadable: Claude Code's to sort out.
        None if file.exists() => return Ok(()),
        None => json!({ "hasCompletedOnboarding": true }),
    };
    if mine.get("mcpServers") == Some(&servers) {
        return Ok(());
    }
    mine["mcpServers"] = servers;
    // Tool servers can hold keys: only the user may read the file, from its first byte on.
    let tmp = dir.join(format!(".claude.json.tmp-{}", crate::atomic::new_id()));
    let wrote = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).and_then(|mut f| std::io::Write::write_all(&mut f, serde_json::to_string_pretty(&mine).unwrap_or_default().as_bytes())).and_then(|()| std::fs::rename(&tmp, &file));
    if wrote.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    wrote
}

/// True: `dir` is a real folder in the real folder `base`; false: it isn't there. A link in either place is an error.
fn real_or_missing(base: &Path, dir: &Path) -> std::io::Result<bool> {
    for p in [base, dir] {
        match std::fs::symlink_metadata(p) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(std::io::Error::other("its folder isn't an ordinary folder")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

/// Deletes account folder `base/id`. Its links go, never what they point to; a shared folder that is the account's own
/// with something in it (chats that are nowhere else) stays. Blocking.
fn remove_folder(base: &Path, id: &str) -> std::io::Result<()> {
    if !safe_id(id) {
        return Err(std::io::Error::other("not an account's folder"));
    }
    let dir = base.join(id);
    if !real_or_missing(base, &dir)? {
        return Ok(());
    }
    let mut kept = false;
    for e in std::fs::read_dir(&dir)? {
        let e = e?;
        let p = e.path();
        // `file_type` doesn't follow a link, and `remove_dir_all` removes links inside without following them.
        if !e.file_type()?.is_dir() {
            std::fs::remove_file(&p)?;
        } else if SHARED_DIRS.iter().any(|n| e.file_name() == *n) && std::fs::read_dir(&p)?.next().is_some() {
            kept = true;
        } else {
            std::fs::remove_dir_all(&p)?;
        }
    }
    if kept { Ok(()) } else { std::fs::remove_dir(&dir) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tmp(name: &str) -> Tmp {
        let d = std::env::temp_dir().join(format!("ck-accounts-{name}-{}", crate::atomic::new_id()));
        std::fs::create_dir_all(d.join("home/.claude")).unwrap();
        Tmp(std::fs::canonicalize(d).unwrap())
    }

    /// `auth status` says what `.state` in the account's folder holds ("in <email>", "out", else no answer; the main
    /// account's is in `home/.claude`), `auth logout` writes "out" there. The main account is asked with the
    /// `CLAUDE_CONFIG_DIR` these tests were started with (a run on an added account has one): that one means it too.
    fn fake(d: &Path) -> String {
        let bin = d.join("claude");
        let home = d.join("home/.claude");
        let ours = std::env::var("CLAUDE_CONFIG_DIR").unwrap_or_default().replace('\'', r"'\''");
        std::fs::write(&bin, format!(r#"#!/bin/sh
dir=${{CLAUDE_CONFIG_DIR:-{0}}}
[ "$dir" = '{ours}' ] && dir={0}
echo "$2 $dir" >> "{1}/calls"
[ "$2" = logout ] && {{ echo out > "$dir/.state"; exit 0; }}
read s who < "$dir/.state"
case "$s" in
  in) echo "{{\"loggedIn\": true, \"authMethod\": \"claude.ai\", \"email\": \"$who\", \"orgId\": \"o\"}}";;
  out) echo '{{"loggedIn": false, "authMethod": "none"}}'; exit 1;;
  *) exit 1;;
esac
"#, home.display(), d.display())).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin.to_string_lossy().into_owned()
    }

    fn open(d: &Path) -> Arc<Pool> {
        Pool::open_with(d.join("data"), fake(d), Words { reset: |_, now| now + 3_600_000.0, clock: |_, _| "17:42".into() }, d.join("home/.claude"))
    }

    fn list(d: &Path, v: Value) {
        std::fs::create_dir_all(d.join("data")).unwrap();
        std::fs::write(d.join("data").join(FILE), v.to_string()).unwrap();
    }

    fn two(d: &Path, auto: bool) -> Arc<Pool> {
        list(d, json!({ "accounts": [{ "id": "account-2", "email": "two@x", "org": "o", "ready": true }], "auto": auto }));
        let p = open(d);
        for (dir, who) in [(d.join("home/.claude"), "one@x"), (p.dir("account-2").unwrap(), "two@x")] {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(".state"), format!("in {who}\n")).unwrap();
        }
        p
    }

    const NOW: f64 = 1_800_000_000_000.0;
    const HOUR: f64 = 3_600_000.0;

    #[test]
    fn an_older_boards_list_is_never_used() {
        let d = tmp("old");
        list(&d.0, json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B", "email": "b@x" }], "active": "b", "home": "b", "chrome": "b", "auto": true, "out": { "default": NOW + HOUR } }));
        let p = open(&d.0);
        assert!(!p.several() && !p.manages(&BTreeMap::new()));
        assert_eq!(p.in_use(NOW), MAIN);
        assert_eq!(p.usage_in_use().map(|_| ()), None);
        assert!(p.choose("b").is_err());
        let v = p.view();
        assert_eq!((v["accounts"][1]["name"].as_str(), v["accounts"][1]["signedIn"].as_bool()), (Some("Second account"), Some(false)));
        // An odd list starts over, and is kept.
        std::fs::write(d.0.join("data").join(FILE), "{oops").unwrap();
        assert_eq!(open(&d.0).view()["accounts"].as_array().unwrap().len(), 1);
        assert!(std::fs::read_dir(d.0.join("data")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(&format!("{FILE}.corrupt-"))));
    }

    #[test]
    fn work_moves_at_a_limit_and_comes_back_after_it() {
        let d = tmp("move");
        let p = two(&d.0, true);
        assert_eq!((p.in_use(NOW).as_str(), p.full_until(NOW)), (MAIN, None));
        assert!(p.has_next(MAIN, Why::Limit, None, &[], NOW));
        p.ran_out(MAIN, Why::Limit, Some(NOW + HOUR), "", NOW);
        assert_eq!((p.in_use(NOW).as_str(), p.full_until(NOW)), ("account-2", None));
        // Both full: no going back and forth, and the wait is until the first of them is free.
        p.ran_out("account-2", Why::Limit, Some(NOW + 3.0 * HOUR), "", NOW);
        assert!(!p.has_next("account-2", Why::Limit, None, &[], NOW) && !p.has_next(MAIN, Why::Limit, None, &[], NOW));
        assert_eq!((p.in_use(NOW).as_str(), p.full_until(NOW)), (MAIN, Some(NOW + HOUR)));
        assert_eq!((p.in_use(NOW + HOUR + 1.0).as_str(), p.full_until(NOW + HOUR + 1.0)), (MAIN, None));
        // The chosen one counts, not the first; and what was saved is what a new start reads.
        p.choose("account-2").unwrap();
        assert_eq!(open(&d.0).in_use(NOW + 2.0 * HOUR), MAIN);
        assert_eq!(open(&d.0).in_use(NOW + 3.0 * HOUR + 1.0), "account-2");
        assert_eq!(p.moved_line(Why::Limit, NOW, "account-2"), "Claude reached its limit at 17:42 and carried on with your second account.");
    }

    /// Older lists say nothing of extra credit: it stays on, and nothing else of the list is lost by saving the switch.
    #[test]
    fn an_older_list_reads_as_extra_credit_on_and_keeps_everything() {
        let d = tmp("credit-old");
        let old = json!({ "accounts": [{ "id": "account-2", "email": "two@x", "org": "o", "ready": true }], "chosen": "account-2", "auto": false, "limits": { "default": { "until": NOW + HOUR, "at": NOW } } });
        list(&d.0, old.clone());
        let p = open(&d.0);
        assert!(p.credit() && p.held_until(MAIN, None, NOW).is_none());
        p.set_credit(false).unwrap();
        let mut saved: Value = serde_json::from_slice(&std::fs::read(d.0.join("data").join(FILE)).unwrap()).unwrap();
        assert_eq!(saved.as_object_mut().unwrap().remove("extraCredit"), Some(json!(false)));
        assert_eq!(saved, old);
        assert!(!open(&d.0).credit());
        // Without any list (one account, nothing ever saved) the switch is on, and is saved all the same.
        let d = tmp("credit-new");
        assert!(open(&d.0).credit());
        std::fs::create_dir_all(d.0.join("data")).unwrap();
        open(&d.0).set_credit(false).unwrap();
        assert!(!open(&d.0).credit());
        let read = Pool::peek(d.0.join("data"), Words::default()).unwrap();
        assert!(!read.credit() && read.set_credit(true).is_err() && !open(&d.0).credit());
    }

    #[test]
    fn without_extra_credit_a_full_account_takes_no_work_and_one_models_limit_holds_only_that_model() {
        let d = tmp("credit-off");
        let p = open(&d.0);
        std::fs::create_dir_all(d.0.join("data")).unwrap();
        p.ran_out(MAIN, Why::Limit, Some(NOW + HOUR), "", NOW);
        assert_eq!(p.held_until(MAIN, None, NOW), None, "on: nothing is held");
        p.set_credit(false).unwrap();
        for m in [None, Some("opus"), Some("claude-sonnet-5-6")] {
            assert_eq!(p.held_until(MAIN, m, NOW), Some(NOW + HOUR));
        }
        let later = NOW + 2.0 * HOUR;
        assert_eq!(p.held_until(MAIN, None, later), None);
        p.model_ran_out(MAIN, "claude-opus-5-6", Some(later + HOUR), later);
        let p = open(&d.0);
        assert_eq!((p.held_until(MAIN, Some("opus"), later), p.model_full_until(Some("opus"), later)), (Some(later + HOUR), Some(later + HOUR)));
        assert!(p.one_model_full(later) && !p.one_model_full(later + HOUR));
        for m in [None, Some("sonnet")] {
            assert_eq!((p.held_until(MAIN, m, later), p.full_until(later)), (None, None));
        }
        // The usage numbers tell the same way: a full window of one model is only that model's.
        let usage = |key: &str| std::fs::write(d.0.join("data/usage-last.json"), json!({ "last": { "fetchedAt": crate::time::iso(NOW), "windows": [{ "key": key, "percent": 100, "resetsAt": crate::time::iso(later + 9.0 * HOUR) }] } }).to_string()).unwrap();
        usage("seven_day_sonnet");
        assert_eq!((p.held_until(MAIN, Some("sonnet"), later), p.held_until(MAIN, Some("haiku"), later)), (Some(later + 9.0 * HOUR), None));
        usage("seven_day");
        assert_eq!(p.held_until(MAIN, Some("haiku"), later), Some(later + 9.0 * HOUR));
    }

    #[test]
    fn work_on_a_full_model_moves_to_the_account_that_has_it() {
        let d = tmp("credit-model");
        let p = two(&d.0, true);
        p.set_credit(false).unwrap();
        p.model_ran_out(MAIN, "opus", Some(NOW + HOUR), NOW);
        assert_eq!((p.in_use_for(Some("opus"), NOW).as_str(), p.in_use_for(Some("sonnet"), NOW).as_str()), ("account-2", MAIN));
        assert!(!p.one_model_full(NOW), "the other account has it");
        // A run already cut off on the other account doesn't go back there, whatever its own model is.
        assert!(p.has_next(MAIN, Why::Limit, Some("sonnet"), &[], NOW) && !p.has_next(MAIN, Why::Limit, Some("sonnet"), &["account-2".into()], NOW));
        // Work whose model nobody knows could be on Opus: it goes where Opus works, and waits where none does.
        assert!(p.held_until(MAIN, Some(""), NOW).is_some() && p.held_until("account-2", Some(""), NOW).is_none() && p.held_until(MAIN, None, NOW).is_none());
        p.model_ran_out("account-2", "opus", Some(NOW + 2.0 * HOUR), NOW);
        assert_eq!((p.full_until_for(Some("opus"), NOW), p.full_until(NOW)), (Some(NOW + HOUR), None));
        assert!(p.one_model_full(NOW));
    }

    #[test]
    fn a_reset_in_the_past_still_counts_for_a_while() {
        let d = tmp("past");
        let p = two(&d.0, true);
        p.ran_out(MAIN, Why::Limit, Some(NOW - 1.0), "", NOW);
        assert!(p.account_full_until(MAIN, NOW + 60_000.0).is_some());
    }

    #[test]
    fn saved_usage_counts_too() {
        let d = tmp("usage");
        let p = two(&d.0, true);
        let save = |percent: f64, fetched: f64| {
            let w = json!({ "last": { "windows": [{ "percent": percent, "resetsAt": crate::time::iso(NOW + HOUR) }], "fetchedAt": crate::time::iso(fetched) } });
            std::fs::write(d.0.join("data/usage-last.json"), format!("{w}{}", " ".repeat(percent as usize))).unwrap();
        };
        save(100.0, NOW);
        assert_eq!(p.in_use(NOW), "account-2");
        assert_eq!(p.in_use(NOW + HOUR), MAIN);
        // A limit that ended early: newer numbers well below full say so, older ones don't.
        save(20.0, NOW);
        p.ran_out(MAIN, Why::Limit, Some(NOW + HOUR), "", NOW);
        assert_eq!(p.in_use(NOW + 1.0), "account-2");
        save(21.0, NOW + 10.0 * 60_000.0);
        assert_eq!(p.in_use(NOW + 11.0 * 60_000.0), MAIN);
    }

    #[test]
    fn without_switch_by_itself_only_the_chosen_account_counts() {
        let d = tmp("auto-off");
        let p = two(&d.0, false);
        p.ran_out(MAIN, Why::Limit, Some(NOW + HOUR), "", NOW);
        assert!(!p.has_next(MAIN, Why::Limit, None, &[], NOW));
        assert_eq!((p.in_use(NOW).as_str(), p.full_until(NOW)), (MAIN, Some(NOW + HOUR)));
        p.choose("account-2").unwrap();
        assert_eq!((p.in_use(NOW).as_str(), p.full_until(NOW)), ("account-2", None));
        // Signed out: never chosen again until it is signed in, and the main one does the work.
        p.ran_out("account-2", Why::SignedOut, None, "", NOW);
        assert_eq!(p.in_use(NOW + 2.0 * HOUR), MAIN);
        assert!(p.choose("account-2").is_err() && !p.several());
    }

    #[test]
    fn a_key_or_its_own_folder_decides_who_a_run_is() {
        let d = tmp("key");
        let p = two(&d.0, true);
        let env = |k: &str| BTreeMap::from([(k.to_string(), "x".to_string())]);
        assert!(!p.manages(&env("ANTHROPIC_API_KEY")) && !p.manages(&env("CLAUDE_CONFIG_DIR")));
        assert!(p.manages(&env("OTHER")));
    }

    #[tokio::test]
    async fn a_run_only_goes_where_claude_code_says_it_is_signed_in() {
        let d = tmp("seat");
        let p = two(&d.0, true);
        let state = p.dir("account-2").unwrap().join(".state");
        p.choose("account-2").unwrap();
        let seat = p.seat(None).await;
        assert_eq!((seat.id.as_str(), seat.dir.as_deref()), ("account-2", p.dir("account-2").as_deref()));
        assert!(p.dir("account-2").unwrap().join("projects").is_symlink());
        // In use: it can't be removed.
        assert_eq!(p.remove("account-2").await.unwrap_err().0, 409);
        drop(seat);
        // No clear answer: the run doesn't go there, and nothing is marked.
        p.state().added[0].checked_at = 0.0;
        std::fs::write(&state, "hm\n").unwrap();
        assert!(p.seat_after(MAIN, Why::Limit, None, &[]).await.is_none() && p.several());
        // The next clear answer decides.
        std::fs::write(&state, "out\n").unwrap();
        p.refresh(false).await;
        assert!(p.seat_after(MAIN, Why::Limit, None, &[]).await.is_none() && !p.several());
        assert!(p.seat(None).await.is_main());
        // Claude Code says it is signed in again: only a sign-in on the board counts.
        std::fs::write(&state, "in two@x\n").unwrap();
        assert_eq!(p.check("account-2").await, Some(true));
        assert!(!p.several());
        p.signed_in("account-2", false, || true).await.unwrap();
        assert!(p.several());
    }

    #[tokio::test]
    async fn a_new_account_gets_a_fresh_folder_and_the_same_one_twice_is_refused() {
        let d = tmp("new");
        list(&d.0, json!({ "accounts": [{ "id": "b" }] }));
        std::fs::create_dir_all(d.0.join("data").join(DIR).join("account-2")).unwrap();
        std::fs::write(d.0.join("home/.claude.json"), r#"{"mcpServers":{"x":{"env":{"K":"v"}}},"oauthAccount":{"a":1}}"#).unwrap();
        std::fs::write(d.0.join("home/.claude/.state"), "in one@x\n").unwrap();
        let p = open(&d.0);
        let (id, dir) = p.new_folder().unwrap();
        assert_eq!(id, "account-3");
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        let state = dir.join(".claude.json");
        assert_eq!(std::fs::metadata(&state).unwrap().permissions().mode() & 0o777, 0o600);
        let v: Value = serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
        assert_eq!(v, json!({ "hasCompletedOnboarding": true, "mcpServers": { "x": { "env": { "K": "v" } } } }));
        // The main account again.
        std::fs::write(dir.join(".state"), "in one@x\n").unwrap();
        assert!(p.signed_in(&id, true, || true).await.unwrap_err().contains("on the list already"));
        assert_eq!(std::fs::read_to_string(dir.join(".state")).unwrap(), "out\n");
        p.drop_new(&id);
        assert!(!dir.exists() && d.0.join("home/.claude/projects").is_dir());
        // Another one.
        let (id, dir) = p.new_folder().unwrap();
        std::fs::write(dir.join(".state"), "in two@x\n").unwrap();
        p.signed_in(&id, true, || true).await.unwrap();
        p.drop_new(&id);
        assert!(dir.is_dir(), "an account on the list is no leftover");
        let row = &p.view()["accounts"][2];
        assert_eq!((row["name"].as_str(), row["email"].as_str(), row["signedIn"].as_bool()), (Some("Third account"), Some("two@x"), Some(true)));
    }

    /// Every file under `d` with its content.
    fn files(d: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut out = BTreeMap::new();
        for e in std::fs::read_dir(d).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                out.extend(files(&e.path()));
            } else {
                out.insert(e.path(), std::fs::read(e.path()).unwrap());
            }
        }
        out
    }

    #[tokio::test]
    async fn removing_an_account_leaves_the_shared_folder_untouched() {
        let d = tmp("remove");
        let home = d.0.join("home/.claude");
        for f in ["projects/p/chat.jsonl", "skills/s/SKILL.md", "settings.json", "hooks/h.sh"] {
            std::fs::create_dir_all(home.join(f).parent().unwrap()).unwrap();
            std::fs::write(home.join(f), f).unwrap();
        }
        let p = two(&d.0, true);
        let dir = p.dir("account-2").unwrap();
        prepare(&dir, &home, true).unwrap();
        // Links deeper down, to a folder and to one file, and a folder of its own.
        std::fs::create_dir_all(dir.join("cache/deep")).unwrap();
        symlink(&home, dir.join("cache/deep/all")).unwrap();
        symlink(home.join("settings.json"), dir.join("cache/s.json")).unwrap();
        p.choose("account-2").unwrap();
        let before = files(&home);
        assert!(before.len() >= 5);
        p.remove("account-2").await.unwrap();
        assert!(!dir.exists());
        assert_eq!(files(&home), before);
        assert_eq!((p.in_use(NOW).as_str(), p.view()["accounts"].as_array().unwrap().len()), (MAIN, 1));
        // It was signed out in its own folder, never in the main one.
        let calls = std::fs::read_to_string(d.0.join("calls")).unwrap();
        assert_eq!(calls.lines().filter(|l| l.starts_with("logout")).collect::<Vec<_>>(), [format!("logout {}", dir.display())]);
        assert_eq!((p.remove(MAIN).await.unwrap_err().0, p.remove("account-2").await.unwrap_err().0), (400, 404));
    }

    #[tokio::test]
    async fn a_linked_account_folder_is_not_followed_and_its_own_chats_stay() {
        let d = tmp("linked");
        let home = d.0.join("home/.claude");
        std::fs::write(home.join("keep"), "x").unwrap();
        let p = two(&d.0, true);
        let dir = p.dir("account-2").unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        symlink(&home, &dir).unwrap();
        assert_eq!(p.remove("account-2").await.unwrap_err().0, 500);
        assert!(home.join("keep").is_file() && !d.0.join("calls").exists());
        // Chats kept in the account's own folder are nowhere else.
        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir_all(dir.join("projects/p")).unwrap();
        std::fs::create_dir_all(dir.join("todos")).unwrap();
        std::fs::write(dir.join("projects/p/chat.jsonl"), "only here").unwrap();
        std::fs::write(dir.join(".credentials.json"), "{}").unwrap();
        p.remove("account-2").await.unwrap();
        assert_eq!(files(&dir).into_keys().collect::<Vec<_>>(), [dir.join("projects/p/chat.jsonl")]);
        assert!(!p.known("account-2"));
    }

    #[tokio::test]
    async fn an_account_without_a_clear_answer_is_passed_over_and_work_waits_for_the_known_reset() {
        let d = tmp("unclear");
        list(&d.0, json!({ "accounts": [{ "id": "account-2", "email": "two@x", "org": "o", "ready": true }, { "id": "account-3", "email": "three@x", "org": "o", "ready": true }] }));
        let p = open(&d.0);
        for (id, state) in [("account-2", "hm\n"), ("account-3", "in three@x\n")] {
            std::fs::create_dir_all(p.dir(id).unwrap()).unwrap();
            std::fs::write(p.dir(id).unwrap().join(".state"), state).unwrap();
        }
        let now = crate::time::now_ms();
        p.ran_out(MAIN, Why::Limit, Some(now + HOUR), "", now);
        // The one after it takes over.
        assert_eq!(p.seat_after(MAIN, Why::Limit, None, &[]).await.map(|s| s.id.clone()).as_deref(), Some("account-3"));
        p.ran_out("account-3", Why::Limit, Some(now + 2.0 * HOUR), "", now);
        // Nobody else: the unclear one doesn't count as free, or work would start again at once on the full one.
        assert!(p.seat_after("account-3", Why::Limit, None, &[]).await.is_none());
        assert_eq!((p.in_use(now).as_str(), p.full_until(now)), (MAIN, Some(now + HOUR)));
        assert_eq!(p.view()["accounts"][1]["signedIn"], json!(true), "unclear isn't signed out");
        // Claude Code answers again: it counts from then on.
        std::fs::write(p.dir("account-2").unwrap().join(".state"), "in two@x\n").unwrap();
        p.refresh(false).await;
        assert_eq!((p.in_use(now).as_str(), p.full_until(now)), ("account-2", None));
    }

    #[test]
    fn a_limit_counts_also_when_it_cant_be_saved_and_a_choice_goes_back() {
        let d = tmp("unsaved");
        let p = two(&d.0, true);
        let file = d.0.join("data").join(FILE);
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir_all(file.join("in the way")).unwrap();
        p.ran_out(MAIN, Why::Limit, Some(NOW + HOUR), "", NOW);
        assert_eq!(p.in_use(NOW), "account-2");
        assert!(p.choose("account-2").is_err());
        assert_eq!(p.view()["accounts"][0]["chosen"], json!(true));
        p.ran_out("account-2", Why::SignedOut, None, "", NOW);
        assert_eq!(p.in_use(NOW), MAIN);
    }

    #[test]
    fn a_list_that_cant_be_used_is_never_written_over() {
        let d = tmp("odd");
        let data = d.0.join("data");
        let kept = || {
            let mut all: Vec<String> = std::fs::read_dir(&data).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".corrupt-")).map(|e| std::fs::read_to_string(e.path()).unwrap()).collect();
            all.sort();
            all
        };
        for odd in ["[1]", r#"{"accounts":{"a":1}}"#, "{oops"] {
            list(&d.0, Value::Null);
            std::fs::write(data.join(FILE), odd).unwrap();
            open(&d.0).set_auto(false).unwrap();
        }
        assert_eq!(kept(), ["[1]", r#"{"accounts":{"a":1}}"#, "{oops"]);
        // Not readable at all: nothing is saved until it is.
        std::fs::write(data.join(FILE), r#"{"accounts":[]}"#).unwrap();
        std::fs::set_permissions(data.join(FILE), std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(open(&d.0).set_auto(false).is_err());
        std::fs::set_permissions(data.join(FILE), std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(std::fs::read_to_string(data.join(FILE)).unwrap(), r#"{"accounts":[]}"#);
    }

    #[test]
    fn a_main_account_found_signed_out_waits_for_a_sign_in() {
        let d = tmp("main-out");
        let p = two(&d.0, true);
        p.ran_out(MAIN, Why::SignedOut, None, "", NOW);
        assert_eq!(p.in_use(NOW + 24.0 * HOUR), "account-2");
        // Claude Code's saved sign-in is still there, so its own check says yes all along: no news.
        p.main_is(Some(true), Who::default());
        assert_eq!(p.in_use(NOW + 24.0 * HOUR), "account-2");
        // Signed in again in a terminal: its usage can be read again.
        let usage = |at: f64| std::fs::write(d.0.join("data/usage-last.json"), json!({ "last": { "windows": [], "fetchedAt": crate::time::iso(at) } }).to_string()).unwrap();
        usage(NOW - HOUR);
        assert_eq!(p.in_use(NOW + 1.0), "account-2");
        usage(NOW + 10.0 * HOUR);
        assert_eq!(p.in_use(NOW + 11.0 * HOUR), MAIN);
        // Or Claude Code said "signed out" in between.
        p.ran_out(MAIN, Why::SignedOut, None, "", NOW + 12.0 * HOUR);
        p.main_is(Some(false), Who::default());
        p.main_is(Some(true), Who::default());
        assert_eq!(p.in_use(NOW + 13.0 * HOUR), MAIN);
    }

    #[tokio::test]
    async fn a_sign_in_and_a_removal_keep_out_of_each_others_way() {
        let d = tmp("signing");
        let p = two(&d.0, true);
        let (dir, hold) = p.old_folder("account-2").unwrap();
        assert_eq!(p.remove("account-2").await.unwrap_err().0, 409);
        drop(hold);
        p.remove("account-2").await.unwrap();
        assert!(p.old_folder("account-2").is_err());
        // A sign-in that ends well all the same doesn't bring it back, and is signed out.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".state"), "in two@x\n").unwrap();
        assert!(p.signed_in("account-2", false, || true).await.is_err());
        assert!(!p.known("account-2"));
        assert_eq!(std::fs::read_to_string(dir.join(".state")).unwrap(), "out\n");
        // One the user stopped meanwhile: not added, signed out, no folder left.
        let (id, dir) = p.new_folder().unwrap();
        std::fs::write(dir.join(".state"), "in three@x\n").unwrap();
        assert!(p.signed_in(&id, true, || false).await.is_err());
        p.forget_new(&id).await;
        assert!(!p.known(&id) && !dir.exists());
        assert!(std::fs::read_to_string(d.0.join("calls")).unwrap().contains(&format!("logout {}", dir.display())));
    }

    #[test]
    fn a_keychain_name_per_folder() {
        assert_eq!(keychain_service(Path::new("/tmp/x")).len(), "Claude Code-credentials-".len() + 8);
        assert_ne!(keychain_service(Path::new("/tmp/x")), keychain_service(Path::new("/tmp/y")));
    }
}

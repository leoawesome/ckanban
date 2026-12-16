//! Several Claude accounts from the board (`/api/claude-signin/accounts*`); the list, folders and which account a
//! run uses are `ckanban_core::claude_accounts`.
//! - `GET accounts`: `{accounts: [{id, name, email, signedIn, usage}], active, chrome}`. Answers from memory at once;
//!   each added account's usage (its own `UsageCache`, the same minute gap and backoff as A's) and sign-in status
//!   (`claude auth status` in its folder) are refreshed in the background, then `claude-accounts.updated` is sent.
//!   `?check=1` (after a sign-in) checks the status now. A's usage is `/api/usage`, as before.
//! - `POST accounts/add`: the next letter, its folder made (`prepare`: links to A's history, nothing deleted); the
//!   sheet then signs it in with `POST claude-signin/start {account}`.
//! - `POST accounts/active {id}`: new runs use it (runs already going keep theirs), and it is the account switching
//!   by itself comes back to. `POST accounts/auto {on}`: switch by itself when the account in use runs out (the board's
//!   limit checks do the switching, `runloop::accounts`). `POST accounts/chrome {id}`: the
//!   account Chrome is paired with. `POST accounts/remove {id}`: off the list only; its folder and Keychain login stay,
//!   so adding it again is quick and nothing of the user's is deleted.
//! - Changes are for the user only (the router's `userOnly`, as the sign-in).
//! - Whether Claude can run at all (`ClaudeLogin`, for `/api/providers`, the hand-off, the gallery and huddles) is
//!   worked out here from every account's last check (`settle`) and kept, so reading it never waits: see `combine`.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ckanban_core::claude_accounts::{self as accounts, Accounts};
use ckanban_core::{UsageCache, UsageClient};
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::{Answer, Call, Emit};

/// A status read this recent is kept (a `claude auth status` takes about a second).
const STATUS_TTL_MS: f64 = 10.0 * 60_000.0;

#[derive(Clone, Default)]
struct Status {
    checked_at: f64,
    signed_in: Option<bool>,
    /// The check after that answer failed or timed out, so it may be out of date (only `seen` minds).
    unsure: bool,
}

/// What the last checks say together (`ClaudeLogin`).
#[derive(Default)]
struct Seen {
    signed_in: Option<bool>,
    account: Option<String>,
    changes: u64,
    /// The clear answers the last `changes` was counted for, by account (a failed check is no news).
    answers: BTreeMap<String, String>,
}

/// Whether Claude can run as far as signing in goes, and the account to use instead of the active one. `state`: an
/// account's last clear answer (None: not known). New runs use the active account; with "switch by itself" on, any
/// other account will do when that one is signed out (one with usage left first).
fn combine(list: &Accounts, state: &dyn Fn(&str) -> Option<bool>, out: &dyn Fn(&str) -> bool) -> (Option<bool>, Option<String>) {
    let active = state(&list.active);
    if active != Some(false) || !list.auto {
        return (active, None);
    }
    let others = || list.list.iter().filter(|a| a.id != list.active);
    let signed_in = || others().filter(|a| state(&a.id) == Some(true));
    if let Some(a) = signed_in().find(|a| !out(&a.id)).or_else(|| signed_in().next()) {
        return (Some(true), Some(a.id.clone()));
    }
    (if others().any(|a| state(&a.id).is_none()) { None } else { Some(false) }, None)
}

pub struct ClaudeAccounts {
    root: PathBuf,
    bin: String,
    emit: Emit,
    usage: Mutex<HashMap<String, Arc<UsageCache>>>,
    status: Mutex<HashMap<String, Status>>,
    refreshing: Mutex<bool>,
    /// One status check of the added accounts at a time.
    checking: tokio::sync::Mutex<()>,
    /// A's last answer (`ClaudeSignIn::check`): signed in, and what else it said (the way in, when it runs out).
    own: Mutex<(Option<bool>, String)>,
    seen: Mutex<Seen>,
    /// Held through one `settle`, so an older one can't write over a newer one.
    settling: Mutex<()>,
}

impl ClaudeAccounts {
    pub fn new(root: PathBuf, bin: String, emit: Emit) -> Arc<Self> {
        Arc::new(ClaudeAccounts { root, bin, emit, usage: Mutex::new(HashMap::new()), status: Mutex::new(HashMap::new()), refreshing: Mutex::new(false), checking: tokio::sync::Mutex::new(()), own: Mutex::new((None, String::new())), seen: Mutex::new(Seen::default()), settling: Mutex::new(()) })
    }

    /// A's own answer, from `claude auth status` (None: the check failed or timed out). `settle` then counts it in.
    pub fn set_own(&self, signed_in: Option<bool>, more: String) {
        *self.own.lock() = (signed_in, more);
    }

    /// Works out `seen` again from the last answers and the accounts list. Blocking, short (a few small files).
    pub fn settle(&self) {
        let _one = self.settling.lock();
        let list = Accounts::load(&self.root);
        let now = ckanban_core::time::now_ms();
        let own = self.own.lock().clone();
        let status = self.status.lock().clone();
        let state = |id: &str| if id == accounts::DEFAULT_ID { own.0 } else { status.get(id).filter(|s| !s.unsure).and_then(|s| s.signed_in) };
        let (signed_in, account) = combine(&list, &state, &|id| list.is_out(&self.root, id, now));
        let mut seen = self.seen.lock();
        for a in &list.list {
            let Some(yes) = state(&a.id) else { continue };
            let answer = format!("{yes} {}", if a.id == accounts::DEFAULT_ID { own.1.as_str() } else { "" });
            if seen.answers.get(&a.id) != Some(&answer) {
                seen.answers.insert(a.id.clone(), answer);
                seen.changes += 1;
            }
        }
        seen.signed_in = signed_in;
        seen.account = account;
    }

    /// The user signed an account in on the board.
    pub fn signed_in_again(&self) {
        self.seen.lock().changes += 1;
    }

    pub fn signed_in(&self) -> Option<bool> {
        self.seen.lock().signed_in
    }

    pub fn account(&self) -> Option<String> {
        self.seen.lock().account.clone()
    }

    pub fn changes(&self) -> u64 {
        self.seen.lock().changes
    }

    /// One account's last clear answer (A's from its own check); None while not known. From memory.
    pub fn account_signed_in(&self, id: &str) -> Option<bool> {
        if id == accounts::DEFAULT_ID {
            return self.own.lock().0;
        }
        self.status.lock().get(id).filter(|s| !s.unsure).and_then(|s| s.signed_in)
    }

    /// Asks each added account whether it is signed in (those whose answer is stale or unsure, all with `force`).
    pub async fn check_added(&self, force: bool) {
        let _one = self.checking.lock().await;
        let list = Accounts::load(&self.root);
        for a in list.list.iter().filter(|a| a.id != accounts::DEFAULT_ID) {
            let stale = self.status.lock().get(&a.id).is_none_or(|s| s.unsure || ckanban_core::time::now_ms() - s.checked_at > STATUS_TTL_MS);
            let Some(dir) = accounts::config_dir(&self.root, &a.id).filter(|_| force || stale) else { continue };
            let Some((signed_in, email)) = self.read_status(dir).await else {
                self.status.lock().entry(a.id.clone()).or_default().unsure = true;
                continue;
            };
            self.status.lock().insert(a.id.clone(), Status { checked_at: ckanban_core::time::now_ms(), signed_in: Some(signed_in), unsure: false });
            if email.is_some() && email != a.email {
                let _ = accounts::update(&self.root, |now| match now.list.iter_mut().find(|x| x.id == a.id) {
                    Some(x) => {
                        x.email = email;
                        (true, ())
                    }
                    None => (false, ()),
                });
            }
        }
    }

    /// An added account's folder, when it is on the list (the sign-in's `account`).
    pub fn folder(&self, id: &str) -> Option<PathBuf> {
        let list = Accounts::load(&self.root);
        list.get(id)?;
        accounts::config_dir(&self.root, id)
    }

    fn cache(&self, id: &str) -> Option<Arc<UsageCache>> {
        let dir = accounts::config_dir(&self.root, id)?;
        let mut m = self.usage.lock();
        Some(
            m.entry(id.to_string())
                .or_insert_with(|| {
                    let client = Arc::new(UsageClient::for_account(dir));
                    let fetcher: ckanban_core::usage_cache::Fetcher = Arc::new(move || {
                        let c = client.clone();
                        Box::pin(async move { c.fetch_usage().await })
                    });
                    let file = self.root.join(accounts::DIR).join(format!("usage-{id}.json"));
                    Arc::new(UsageCache::new(fetcher, Arc::new(ckanban_core::time::now_ms), Some(file)))
                })
                .clone(),
        )
    }

    fn view(&self) -> Value {
        let list = Accounts::load(&self.root);
        let status = self.status.lock().clone();
        let rows: Vec<Value> = list
            .list
            .iter()
            .map(|a| {
                let usage = if a.id == accounts::DEFAULT_ID { Value::Null } else { self.cache(&a.id).map(|c| c.cached()).unwrap_or(Value::Null) };
                json!({
                    "id": a.id, "name": a.name, "email": a.email,
                    "signedIn": status.get(&a.id).and_then(|s| s.signed_in),
                    "usage": usage,
                })
            })
            .collect();
        json!({ "accounts": rows, "active": list.active, "chrome": list.chrome, "home": list.home, "auto": list.auto })
    }

    fn changed(&self) {
        self.settle();
        (self.emit)(json!({ "type": "claude-accounts.updated", "state": self.view() }));
    }

    /// `claude auth status` in an added account's folder: (signed in, email). None when it couldn't be read.
    async fn read_status(&self, dir: PathBuf) -> Option<(bool, Option<String>)> {
        let mut cmd = super::claude_signin::command(&self.bin, &["auth", "status"]);
        cmd.env("CLAUDE_CONFIG_DIR", &dir);
        let out = tokio::time::timeout(Duration::from_secs(20), cmd.spawn().ok()?.wait_with_output()).await.ok()?.ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let v: Value = serde_json::from_str(text[text.find('{')?..].trim_end()).ok()?;
        let email = v.get("email").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        Some((v.get("loggedIn")?.as_bool()?, email))
    }

    /// Each added account's status (when stale, or all with `force`) and usage, then one event. One at a time.
    async fn refresh(self: Arc<Self>, force: bool) {
        {
            let mut r = self.refreshing.lock();
            if *r {
                return;
            }
            *r = true;
        }
        self.check_added(force).await;
        let list = Accounts::load(&self.root);
        for a in list.list.iter().filter(|a| a.id != accounts::DEFAULT_ID) {
            if let Some(c) = self.cache(&a.id) {
                c.get(false).await;
            }
        }
        *self.refreshing.lock() = false;
        self.changed();
    }

    /// Changes the list under the write lock, saves it and tells the pages.
    fn change(&self, f: impl FnOnce(&mut Accounts) -> Result<(), Answer>) -> Result<Value, Answer> {
        accounts::update(&self.root, |list| match f(list) {
            Ok(()) => (true, Ok(())),
            Err(a) => (false, Err(a)),
        })
        .map_err(|e| Answer::error(500, &format!("Could not save the accounts: {e}")))??;
        self.changed();
        Ok(self.view())
    }

    async fn add(self: &Arc<Self>) -> Result<Value, Answer> {
        let next = Accounts::load(&self.root).next();
        let Some(next) = next else { return Err(Answer::error(400, &format!("At most {} accounts", accounts::MAX_ACCOUNTS))) };
        let dir = accounts::config_dir(&self.root, &next.id).expect("an added account has a folder");
        let home = accounts::home_config_dir();
        let made = tokio::task::spawn_blocking(move || accounts::prepare(&dir, &home)).await;
        if let Err(e) = made.unwrap_or_else(|e| Err(std::io::Error::other(e.to_string()))) {
            return Err(Answer::error(500, &format!("Could not make the account's folder: {e}")));
        }
        let id = next.id.clone();
        let view = self.change(move |l| {
            if l.get(&next.id).is_none() {
                l.list.push(next);
            }
            Ok(())
        })?;
        Ok(json!({ "added": id, "state": view }))
    }

    pub async fn answer(self: &Arc<Self>, c: &Call<'_>) -> Answer {
        let sub = c.parts.get(2).map(String::as_str);
        if c.method == "GET" && sub.is_none() {
            let me = self.clone();
            let force = c.query.split('&').any(|p| p == "check=1");
            tokio::spawn(async move { me.refresh(force).await });
            return Answer::Json(200, self.view());
        }
        if c.method != "POST" || c.parts.len() != 3 {
            return Answer::error(404, "not found");
        }
        if let Err(a) = (c.user)("Changing Claude accounts") {
            return a;
        }
        if sub == Some("add") {
            return match self.add().await {
                Ok(v) => {
                    let me = self.clone();
                    tokio::spawn(async move { me.refresh(true).await });
                    Answer::Json(200, v)
                }
                Err(a) => a,
            };
        }
        let b = match super::body_json(c.body) {
            Ok(b) => b,
            Err(a) => return a,
        };
        if sub == Some("auto") {
            let Some(on) = b.get("on").and_then(Value::as_bool) else { return Answer::error(400, "on is required") };
            return match self.change(|l| {
                l.set_auto(on);
                Ok(())
            }) {
                Ok(v) => Answer::Json(200, v),
                Err(a) => a,
            };
        }
        let Some(id) = b.get("id").and_then(Value::as_str).map(str::to_string) else { return Answer::error(400, "id is required") };
        let known = |l: &Accounts| if l.get(&id).is_some() { Ok(()) } else { Err(Answer::error(404, "No such account")) };
        let r = match sub {
            Some("active") => self.change(|l| {
                known(l)?;
                l.pick(&id);
                Ok(())
            }),
            Some("chrome") => self.change(|l| {
                known(l)?;
                l.chrome = id.clone();
                Ok(())
            }),
            Some("remove") => self.change(|l| {
                known(l)?;
                if id == accounts::DEFAULT_ID {
                    return Err(Answer::error(400, "Account A is Claude Code's own sign-in and stays"));
                }
                l.list.retain(|a| a.id != id);
                l.out.remove(&id);
                for k in [&mut l.active, &mut l.chrome, &mut l.home] {
                    if *k == id {
                        *k = accounts::DEFAULT_ID.into();
                    }
                }
                Ok(())
            }),
            _ => return Answer::error(404, "not found"),
        };
        match r {
            Ok(v) => Answer::Json(200, v),
            Err(a) => a,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ckanban-acct-api-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn call<'a>(method: &'a str, parts: &'a [String], body: &'a [u8], user: &'a (dyn Fn(&str) -> Result<(), Answer> + Send + Sync)) -> Call<'a> {
        Call { method, parts, query: "", body, local: true, from_run: false, user }
    }

    fn json_of(a: Answer) -> (u16, Value) {
        match a {
            Answer::Json(s, v) => (s, v),
            _ => panic!("not json"),
        }
    }

    #[tokio::test]
    async fn switch_mark_chrome_and_remove() {
        let root = tmp("flow");
        let acc = ClaudeAccounts::new(root.clone(), "/nonexistent/claude".into(), Arc::new(|_| {}));
        let ok = |_: &str| Ok(());
        let p = |s: &str| s.split('/').map(str::to_string).collect::<Vec<_>>();
        let (_, v) = json_of(acc.answer(&call("GET", &p("claude-signin/accounts"), b"", &ok)).await);
        assert_eq!(v["accounts"].as_array().unwrap().len(), 1);
        // The folder is made under the data folder; A's own folder isn't touched by the test (only read for links).
        let dir = root.join(accounts::DIR).join("b");
        std::fs::create_dir_all(&dir).unwrap();
        let mut l = Accounts::load(&root);
        l.list.push(Accounts::default().next().unwrap());
        l.save(&root).unwrap();
        let (s, v) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/active"), br#"{"id":"b"}"#, &ok)).await);
        assert_eq!((s, v["active"].as_str()), (200, Some("b")));
        assert_eq!(ckanban_core::claude_accounts::for_run(&root, false).unwrap().name, "B");
        assert_eq!(ckanban_core::claude_accounts::for_run(&root, true).unwrap().name, "A");
        let (s, _) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/active"), br#"{"id":"zz"}"#, &ok)).await);
        assert_eq!(s, 404);
        assert_eq!((v["home"].as_str(), v["auto"].as_bool()), (Some("b"), Some(true)));
        let (s, v) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/auto"), br#"{"on":false}"#, &ok)).await);
        assert_eq!((s, v["auto"].as_bool()), (200, Some(false)));
        let (s, _) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/auto"), br#"{}"#, &ok)).await);
        assert_eq!(s, 400);
        let (s, _) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/remove"), br#"{"id":"default"}"#, &ok)).await);
        assert_eq!(s, 400);
        let (_, v) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/remove"), br#"{"id":"b"}"#, &ok)).await);
        assert_eq!((v["active"].as_str(), v["accounts"].as_array().unwrap().len()), (Some("default"), 1));
        // Removing keeps the folder.
        assert!(dir.is_dir());
        let no = |_: &str| Err(Answer::error(403, "no"));
        let (s, _) = json_of(acc.answer(&call("POST", &p("claude-signin/accounts/add"), b"", &no)).await);
        assert_eq!(s, 403);
    }
}

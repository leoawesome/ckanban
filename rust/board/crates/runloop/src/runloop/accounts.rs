//! Switching Claude accounts by itself (`ckanban_core::claude_accounts`, "Switch by itself" in the usage panel).
//! - A run cut off by its account's usage limit marks the account out; when it was the one new runs use, the next
//!   account with usage left takes over (`ran_out`). The run then carries on at once in the same conversation on that
//!   account (history is shared), unless it picked the user's own Chrome (`claude_accounts::chrome_why`: it stays on
//!   Chrome's account and waits for the reset) or the ticket's automatic continue is off.
//! - Every limit-watcher pass (`accounts_tick`, 30 s) forgets limits that reset and moves new runs back to the user's
//!   pick; tickets already waiting on an account that ran out carry on with the one in use (`carry_due`).
//! - Only an account that is signed in is switched to or carried on with (`claude_accounts::signed_in`, asked only
//!   when a switch is decided); with none, runs wait for the reset as when every account is out.
//! Cheap: one small file read per pass, and the saved usage numbers of at most a few accounts only while one is out.
//! Each switch is a `claude-accounts.switched` event with the words the page shows as a toast.
//! - The first Claude in Chrome call of a ticket saves `usedChrome` (`used_chrome`), a whole run that could have used
//!   Chrome and didn't saves `ranWithoutChrome` (`ran_without_chrome`). Neither keeps the ticket on Chrome's account:
//!   only a Chrome pick does. "Continue on B" / "Run on B" (`run_without_chrome`) moves any ticket waiting on a usage
//!   limit onto an account with usage left (without Claude in Chrome when it waits for Chrome's account) for all its
//!   later runs (`noChromeRun`, and its tasks with no choice of their own follow it). It lasts until the user taps
//!   "Use A again" (`use_chrome_account`) or that account runs out (`drop_choice_of`); then today's rules apply again.

use serde_json::{Value, json};

use super::board::{RunLoop, obj};
use super::limit::{CONTINUE_TEXT, clock_time};
use ckanban_core::claude_accounts::{self as accounts, Accounts, Switch};

/// Claude in Chrome's tool names start with this.
const CHROME_TOOLS: &str = "mcp__claude-in-chrome__";

/// A run event (an assistant message) that calls a Claude in Chrome tool. Only tool call blocks' names are read.
pub(super) fn calls_chrome(ev: &Value) -> bool {
    if ev.get("type").and_then(Value::as_str) != Some("assistant") {
        return false;
    }
    let Some(Value::Array(content)) = ev.get("message").and_then(|m| m.get("content")) else { return false };
    content.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use") && b.get("name").and_then(Value::as_str).is_some_and(|n| n.starts_with(CHROME_TOOLS)))
}

/// `limit.chrome` on a ticket waiting for its usage limit: it waits for Chrome's account (by today's rule).
fn waits_for_chrome(t: &crate::index::ticket::Tk) -> bool {
    let l = t.get("limit");
    t.s("outcome") == Some("limit") && l.and_then(|l| l.get("chrome")).and_then(Value::as_bool).unwrap_or(false) && accounts::needs_chrome(&t.json)
}

/// The account the ticket's last run used (`claudeAccount`, written as the run starts): (id, needs Chrome).
fn run_account(t: &crate::index::ticket::Tk) -> Option<(String, bool)> {
    let a = t.get("claudeAccount")?;
    Some((a.get("id")?.as_str()?.to_string(), a.get("chrome").and_then(Value::as_bool).unwrap_or(false)))
}

/// What a switch of the account new runs use says (the page's toast).
pub(crate) fn switch_text(s: &Switch, now: f64) -> String {
    match s {
        Switch::Out { from, to, until } => format!("{from} ran out. New runs use {to} until {from} resets at {}.", clock_time(*until, now)),
        Switch::Reset { name, again: true } => format!("{name} reset. New runs use {name} again."),
        Switch::Reset { name, again: false } => format!("{name} reset. New runs use {name}."),
    }
}

impl RunLoop {
    fn account_switched(&self, s: &Switch, now: f64) {
        let text = switch_text(s, now);
        eprintln!("[board] Claude accounts: {text}");
        self.bus.emit_json(json!({ "type": "claude-accounts.switched", "text": text }));
    }

    /// A run hit its usage limit (resets at `reset`): marks its account out and switches new runs when that is on.
    /// Some(text to resume with) when the run carries on now on the account new runs use.
    pub(super) fn account_ran_out(&self, slug: &str, id: &str, reset: f64, started: bool) -> Option<String> {
        let t = self.get(slug, id)?;
        let (acct, mut chrome) = run_account(&t)?;
        // The run was on a lasting "Run on B" choice and B ran out: every ticket holding it goes back to today's
        // rules. A ticket that needs Chrome then waits for Chrome's account (the limit banner offers its choices again).
        let chosen = self.no_chrome_choice(slug, &t).as_deref() == Some(acct.as_str());
        // Any run on it hitting the limit ends the choice on every ticket (only with several accounts: one account has
        // no choice to drop).
        if Accounts::load(&self.root).list.len() > 1 {
            self.drop_choice_of(&acct, "ran out of usage");
        }
        if chosen {
            // It needs Chrome: the ticket now waits on Chrome's account, as any Chrome ticket does today, so the
            // banner, the card and the wait (`chrome_wait_reset`) name A, not the account that ran out.
            if let Some(why) = accounts::chrome_why(&t.json) {
                let a = Accounts::load(&self.root);
                let c = a.get(&a.chrome).map(|c| (c.id.clone(), c.name.clone())).unwrap_or_else(|| (a.chrome.clone(), "A".into()));
                self.patch_quiet(slug, id, obj(json!({ "claudeAccount": { "id": c.0, "name": c.1, "chrome": true, "chromeWhy": why } })));
                chrome = true;
            }
        }
        let now = self.now();
        let root = self.root.clone();
        // Pinned to its account ("only B", `accountPin`): it marks the account out like any run, then waits for that
        // account's reset instead of carrying on with another.
        // Its teammate's own account is the same; a "Run on B" choice that just ended was not a pin.
        let pinned = super::ai_wait::account_pin(&t).is_some() || (!chosen && self.desk_account(slug, &t).is_some());
        let (switch, to) = accounts::update(&root, |a| {
            if a.list.len() < 2 {
                return (false, (None, None));
            }
            let s = a.ran_out(&root, &acct, reset, now);
            let to = if pinned { None } else { a.carry_on_with(&root, &acct, chrome, now).map(|x| x.name.clone()) };
            (true, (s, to))
        })
        .map_err(|e| eprintln!("[board] Claude accounts: could not save: {e}"))
        .ok()?;
        if let Some(s) = &switch {
            self.account_switched(s, now);
        }
        if t.get("autoContinue") == Some(&Value::Bool(false)) {
            return None;
        }
        let to = to?;
        let from = t.get("claudeAccount").and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or("A").to_string();
        let at = clock_time(now, now);
        self.note(slug, id, &format!("{from} ran out of usage at {at}. Carrying on with {to} in the same conversation."));
        self.patch_quiet(
            slug,
            id,
            obj(json!({ "sessionStarted": started, "error": null, "accountSwap": { "from": from, "to": to, "at": ckanban_core::time::iso(now) }, "lastActivity": format!("Carrying on with {to}…") })),
        );
        Some(CONTINUE_TEXT.to_string())
    }

    /// When a ticket whose run on account `ran_on` just hit its limit waits instead for Chrome's account (its "Run on
    /// B" choice ended and it needs Chrome, `account_ran_out`): when Chrome's account resets (its limit mark or saved
    /// usage), or now when it has usage left (the next run goes back to it at once). None otherwise: the limit's own
    /// reset applies.
    pub(super) fn chrome_wait_reset(&self, slug: &str, id: &str, ran_on: Option<&str>) -> Option<f64> {
        let t = self.get(slug, id)?;
        let (now_on, chrome) = run_account(&t)?;
        let a = Accounts::load(&self.root);
        if !chrome || now_on != a.chrome || ran_on.is_none_or(|r| r == now_on) {
            return None;
        }
        let now = self.now();
        let marked = a.out.get(&now_on).copied().filter(|r| *r > now);
        Some(marked.into_iter().chain(accounts::full_until(&self.root, &now_on, now)).reduce(f64::max).unwrap_or(now))
    }

    /// The account a waiting ticket can carry on with now: the one new runs use, when switching by itself is on and
    /// it has usage left. Read once per pass; whether it is signed in is asked by `limit_tick` only when a ticket
    /// waits to carry on.
    pub(super) fn carry_target(&self) -> Option<Accounts> {
        let a = Accounts::load(&self.root);
        (a.list.len() > 1 && a.auto && !a.is_out(&self.root, &a.active, self.now())).then_some(a)
    }

    /// A ticket waiting on a usage limit whose account ran out can carry on with `to` now (not a Chrome ticket, and
    /// its automatic continue is on).
    pub(super) fn carry_due(t: &crate::index::ticket::Tk, to: &Accounts) -> bool {
        let l = t.get("limit");
        let waits_on = l.and_then(|l| l.get("account")).and_then(Value::as_str);
        // Waits for Chrome's account only if it still needs Chrome by today's rule (an older, wider rule marked
        // tickets that only mention Chrome).
        let chrome = l.and_then(|l| l.get("chrome")).and_then(Value::as_bool).unwrap_or(true) && accounts::needs_chrome(&t.json);
        t.s("outcome") == Some("limit")
            && t.status != "done"
            && !chrome
            && super::ai_wait::account_pin(t).is_none()
            && t.get("autoContinue") != Some(&Value::Bool(false))
            && waits_on.is_some_and(|w| w != to.active && to.out.contains_key(w))
    }

    /// Carries a waiting ticket on with `to` (its account ran out; nothing counts against the daily continues).
    pub(super) fn carry_on(&self, slug: &str, id: &str, to: &Accounts) {
        self.snap_for_go_on(slug, id, None);
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        if !Self::carry_due(&t, to) || self.is_running(slug, id) || self.desk_account(slug, &t).is_some() {
            return;
        }
        let from = t.get("claudeAccount").and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or("A").to_string();
        let name = to.get(&to.active).map(|a| a.name.clone()).unwrap_or_default();
        let at = t.get("limit").and_then(|l| l.get("at")).and_then(Value::as_str).map(super::followup::iso_ms).unwrap_or_else(|| self.now());
        let when = clock_time(at, self.now());
        self.note(slug, id, &format!("{from} ran out of usage at {when}. Carrying on with {name} in the same conversation."));
        self.patch_quiet(slug, id, obj(json!({ "accountSwap": { "from": from, "to": name, "at": ckanban_core::time::iso(at) } })));
        if let Err(e) = self.go_on(slug, id, None) {
            eprintln!("ticket {slug}/{id}: carrying on with account {name} failed: {e}");
        }
    }

    /// A run of the ticket just called a Claude in Chrome tool (the first call of this run): saved once on the ticket.
    /// It doesn't move the ticket to Chrome's account: a limit still carries on with another account.
    pub(super) fn used_chrome(&self, run: &super::board::ActiveRun) {
        run.st.lock().called_chrome = true;
        let Some(t) = self.get(&run.slug, &run.id) else { return };
        if accounts::used_chrome(&t.json) {
            return;
        }
        self.patch_quiet(&run.slug, &run.id, obj(json!({ "usedChrome": true, "usedChromeAt": ckanban_core::time::iso(self.now()) })));
    }

    /// What a work run that ended with its result line adds to the ticket: `ranWithoutChrome` (the time) when it
    /// could have called Claude in Chrome and didn't, and the ticket has no evidence yet. Nothing otherwise.
    pub(super) fn ran_without_chrome(&self, run: &super::board::ActiveRun) -> Option<(String, Value)> {
        let (possible, called) = {
            let st = run.st.lock();
            (st.chrome_possible, st.called_chrome)
        };
        let t = self.get(&run.slug, &run.id)?;
        let has = |k: &str| t.get(k).is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
        (possible && !called && !has("usedChrome") && !has("ranWithoutChrome")).then(|| ("ranWithoutChrome".to_string(), Value::String(ckanban_core::time::iso(self.now()))))
    }

    /// "Continue on B" / "Run on B": a ticket waiting on a usage limit carries on now on an account with usage left
    /// (not the one it waits on), and so do all its later runs (and its tasks' without a choice of their own) until the
    /// user taps "Use A again" or that account runs out. A ticket waiting for Chrome's account because it picked Chrome
    /// runs without Claude in Chrome. Returns the account's name.
    pub fn run_without_chrome(&self, slug: &str, id: &str) -> Result<String, super::board::RunError> {
        use super::board::RunError;
        self.snap_for_go_on(slug, id, None);
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if t.s("outcome") != Some("limit") || t.get("limit").and_then(|l| l.get("account")).and_then(Value::as_str).is_none() {
            return Err(RunError { status: 409, message: "the ticket isn't waiting for a Claude account's usage limit".into() });
        }
        let chrome = waits_for_chrome(&t);
        if self.is_running(slug, id) {
            return Err(RunError { status: 409, message: "the ticket is working right now".into() });
        }
        let a = Accounts::load(&self.root);
        let Some(to) = a.with_usage_left(&self.root, self.now()).filter(|to| t.get("limit").and_then(|l| l.get("account")).and_then(Value::as_str) != Some(to.id.as_str())) else {
            return Err(RunError { status: 409, message: "no other Claude account has usage left and is signed in".into() });
        };
        let name = to.name.clone();
        // The user's own tap: a schedule's account pin (`accountPin`) gives way to it.
        self.patch(slug, id, obj(json!({ "noChromeRun": { "account": to.id, "at": ckanban_core::time::iso(self.now()), "chrome": chrome }, "accountPin": null })))?;
        let a_name = a.get(&a.chrome).map(|c| c.name.clone()).unwrap_or_else(|| "A".into());
        if chrome {
            self.note(slug, id, &format!("Running on {name} from now on, without Claude in Chrome. Tap Use {a_name} again to switch back."));
        } else {
            self.note(slug, id, &format!("Continuing on {name} from now on. Tap Use {a_name} again to switch back."));
        }
        if let Err(e) = self.go_on(slug, id, None) {
            self.patch_quiet(slug, id, obj(json!({ "noChromeRun": null })));
            return Err(e);
        }
        Ok(name)
    }

    /// "Use A again": the ticket's lasting "Run on B" choice ends; its later runs follow today's rules (Chrome's
    /// account when it needs Chrome: if that is still out, the usual limit wait). Nothing starts here.
    pub fn use_chrome_account(&self, slug: &str, id: &str) -> Result<std::sync::Arc<crate::index::ticket::Tk>, super::board::RunError> {
        use super::board::RunError;
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if super::prompt::no_chrome_run(&t).is_none() {
            return Err(RunError { status: 409, message: "the ticket isn't running on another Claude account".into() });
        }
        let t = self.patch(slug, id, obj(json!({ "noChromeRun": null })))?;
        let a = Accounts::load(&self.root);
        let chrome = a.get(&a.chrome).map(|c| c.name.clone()).unwrap_or_else(|| "A".into());
        self.note(slug, id, &format!("Back on Chrome's account {chrome}. Later runs use it with Claude in Chrome."));
        Ok(t)
    }

    /// Account `acct` ran out: every ticket whose lasting "Run on B" choice names it drops it (one pass over the
    /// in-memory ticket lists, only when an account runs out).
    /// `why`: what happened to the account, in the note ("ran out of usage").
    pub(super) fn drop_choice_of(&self, acct: &str, why: &str) {
        let a = Accounts::load(&self.root);
        let name = a.get(acct).map(|x| x.name.clone()).unwrap_or_else(|| "B".into());
        let chrome = a.get(&a.chrome).map(|c| c.name.clone()).unwrap_or_else(|| "A".into());
        for slug in self.boards() {
            let list = self.tickets.list(&slug);
            let ids: Vec<String> = list.tickets.iter().filter(|t| super::prompt::no_chrome_run(t).as_deref() == Some(acct)).map(|t| t.id.clone()).collect();
            for id in ids {
                self.patch_quiet(&slug, &id, obj(json!({ "noChromeRun": null })));
                self.note(&slug, &id, &format!("{name} {why}, so this ticket is back on Chrome's account {chrome}."));
            }
        }
    }

    /// A run of `t` is about to start on its "Run on B" choice (own or its main ticket's) while that account is out
    /// (another ticket's run hit its limit, or its saved usage says it is full) or signed out: the choice is dropped first, so the
    /// run follows today's rules. The ticket as it is now when something changed.
    pub(super) fn drop_spent_choice(&self, slug: &str, t: &crate::index::ticket::Tk) -> Option<std::sync::Arc<crate::index::ticket::Tk>> {
        let acct = self.no_chrome_choice(slug, t)?;
        let a = Accounts::load(&self.root);
        if a.list.len() > 1 && a.get(&acct).is_some() && !a.is_out(&self.root, &acct, self.now()) {
            if accounts::signed_in(&self.root, &acct) {
                return None;
            }
            self.drop_choice_of(&acct, "isn't signed in");
            return self.get(slug, &t.id);
        }
        self.drop_choice_of(&acct, "ran out of usage");
        self.get(slug, &t.id)
    }

    /// A ticket waiting on a usage limit whose "Run on B" choice (own, or its main ticket's) names another account
    /// than the one it waits on: it carries on with that account now, without Chrome, instead of waiting for A.
    /// `usable`: whether an account has usage left and is signed in (asked once per account per pass).
    pub(super) fn choice_due(&self, slug: &str, t: &crate::index::ticket::Tk, usable: &mut dyn FnMut(&str) -> bool) -> bool {
        if t.s("outcome") != Some("limit") || t.status == "done" || t.get("autoContinue") == Some(&Value::Bool(false)) || self.is_running(slug, &t.id) {
            return false;
        }
        if t.get("limit").and_then(|l| l.get("provider")).is_some_and(|p| !p.is_null()) {
            return false;
        }
        // Pinned to its account: only that account's reset carries it on.
        if super::ai_wait::account_pin(t).is_some() {
            return false;
        }
        let Some(c) = self.no_chrome_choice(slug, t) else { return false };
        t.get("limit").and_then(|l| l.get("account")).and_then(Value::as_str) != Some(c.as_str()) && usable(&c)
    }

    /// Carries a waiting ticket on with its "Run on B" choice (`choice_due`).
    pub(super) fn follow_choice(&self, slug: &str, id: &str) {
        self.snap_for_go_on(slug, id, None);
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        if t.s("outcome") != Some("limit") || self.is_running(slug, id) {
            return;
        }
        let Some(c) = self.no_chrome_choice(slug, &t) else { return };
        let name = Accounts::load(&self.root).get(&c).map(|a| a.name.clone()).unwrap_or(c);
        let whose = if super::prompt::no_chrome_run(&t).is_some() { "as chosen" } else { "as its main ticket chose" };
        self.note(slug, id, &format!("Carrying on with {name} without Claude in Chrome, {whose}."));
        if let Err(e) = self.go_on(slug, id, None) {
            eprintln!("ticket {slug}/{id}: carrying on with account {name} failed: {e}");
        }
    }

    /// Forgets limits that reset and moves new runs back (one small file; saved only when something reset).
    pub(super) fn accounts_tick(&self) {
        let root = self.root.clone();
        let now = self.now();
        match accounts::update(&root, |a| a.tick(&root, now)) {
            Ok(Some(s)) => self.account_switched(&s, now),
            Ok(None) => {}
            Err(e) => eprintln!("[board] Claude accounts: could not save: {e}"),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use serde_json::{Map, Value, json};

    use super::super::board::{RunLoop, RunLoopDeps, RunLoopOptions};
    use crate::api::StandIn;
    use crate::core::{Core, Services};
    use crate::families::Families;
    use crate::git::landing::Git;
    use crate::git::ops::mem::MemBoard;

    pub(in crate::runloop) struct Board {
        d: tempfile::TempDir,
        pub core: Arc<Core>,
        pub runs: Arc<RunLoop>,
    }

    /// A board on a plain folder with two Claude accounts: A (Chrome's, in use, out of usage) and B, signed in.
    pub(in crate::runloop) fn board() -> Board {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(d.path().join("project")).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": d.path().join("project"), "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let accounts = json!({ "accounts": [{ "id": "default", "name": "A" }, { "id": "b", "name": "B" }], "active": "default", "chrome": "default", "home": "default", "auto": true, "out": { "default": 4102444800000.0 } });
        std::fs::write(d.path().join("claude-accounts.json"), accounts.to_string()).unwrap();
        std::fs::create_dir_all(d.path().join("claude-accounts/b")).unwrap();
        std::fs::write(d.path().join("claude-accounts/b/.credentials.json"), "{}").unwrap();
        let (core, runs) = open(d.path(), profile);
        Board { d, core, runs }
    }

    /// The board's core and run loop, read from its folder (a restart reads the same files).
    fn open(root: &std::path::Path, profile: Value) -> (Arc<Core>, Arc<RunLoop>) {
        let mem = MemBoard::default();
        mem.profiles.lock().push(profile);
        let late = super::super::wiring::LateRuns::new();
        let mut services = Services::stand_ins();
        services.runs = late.clone();
        let core = Core::new(root, services);
        let runs = RunLoop::new(RunLoopDeps {
            root: root.to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git: Git::new(root, Arc::new(mem)),
            sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("/nonexistent/claude-for-tests"),
        });
        late.set(runs.clone());
        (core, runs)
    }

    pub(in crate::runloop) fn ticket(b: &Board, title: &str, fields: Value) -> String {
        let mut m = Map::new();
        m.insert("title".into(), title.into());
        m.insert("body".into(), "".into());
        let id = b.core.tickets.create("b", m).unwrap().id.clone();
        b.core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
        id
    }

    /// A ticket set to use the user's own Chrome that waits for A (Chrome's account) to reset.
    fn waits_for_a(b: &Board, title: &str, more: Value) -> String {
        let mut f = json!({
            "status": "in_progress", "runCount": 1, "sessionStarted": true, "browsers": [{ "kind": "chrome", "id": "d" }], "outcome": "limit",
            "limit": { "account": "default", "chrome": true, "chromeWhy": "browser", "resetAt": "2099-01-01T00:00:00.000Z", "auto": true },
            "claudeAccount": { "id": "default", "name": "A", "chrome": true, "chromeWhy": "browser" },
        });
        f.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        ticket(b, title, f)
    }

    fn choice(b: &Board, id: &str) -> Option<String> {
        super::super::prompt::no_chrome_run(&b.core.tickets.get("b", id).unwrap())
    }

    async fn wait_for(what: &str, f: impl Fn() -> bool) {
        let t0 = Instant::now();
        while !f() {
            assert!(t0.elapsed() < Duration::from_secs(10), "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn run_on_b_lasts_across_runs_and_restarts() {
        let b = board();
        let id = waits_for_a(&b, "Dashboard", json!({}));
        let runs = b.runs.clone();
        let id2 = id.clone();
        assert_eq!(tokio::task::spawn_blocking(move || runs.run_without_chrome("b", &id2)).await.unwrap().unwrap(), "B");
        assert_eq!(choice(&b, &id).as_deref(), Some("b"));
        // The choice says it was made on a wait for Chrome's account (the UI then says "without Claude in Chrome").
        assert_eq!(b.core.tickets.get("b", &id).unwrap().get("noChromeRun").and_then(|c| c.get("chrome")), Some(&Value::Bool(true)));
        // Every later run is on B without Claude in Chrome and isn't tied to Chrome's account.
        let t = b.core.tickets.get("b", &id).unwrap();
        let setup = b.runs.run_setup("b", &t, &Map::new(), false, "s", true, None, None, None, "out");
        assert_eq!(setup.account.as_deref(), Some("b"));
        assert!(!setup.needs_chrome && !setup.features.chrome);
        // The run the tap started has ended: the choice is still there.
        wait_for("the run's end", || !b.runs.is_running("b", &id)).await;
        assert_eq!(choice(&b, &id).as_deref(), Some("b"));
        // A restart reads it back from the ticket's file.
        let profile: Value = serde_json::from_str(&std::fs::read_to_string(b.d.path().join("profiles/b/profile.json")).unwrap()).unwrap();
        let (core2, runs2) = open(b.d.path(), profile);
        let t2 = core2.tickets.get("b", &id).unwrap();
        assert_eq!(runs2.no_chrome_choice("b", &t2).as_deref(), Some("b"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn continue_on_b_for_a_plain_wait_is_not_a_chrome_choice() {
        let b = board();
        let id = waits_for_a(&b, "Refactor", json!({ "browsers": null,
            "limit": { "account": "default", "resetAt": "2099-01-01T00:00:00.000Z", "auto": true },
            "claudeAccount": { "id": "default", "name": "A", "chrome": false } }));
        let runs = b.runs.clone();
        let id2 = id.clone();
        assert_eq!(tokio::task::spawn_blocking(move || runs.run_without_chrome("b", &id2)).await.unwrap().unwrap(), "B");
        assert_eq!(b.core.tickets.get("b", &id).unwrap().get("noChromeRun").and_then(|c| c.get("chrome")), Some(&Value::Bool(false)));
        wait_for("the run's end", || !b.runs.is_running("b", &id)).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn use_a_again_clears_the_choice() {
        let b = board();
        let id = waits_for_a(&b, "Dashboard", json!({ "noChromeRun": { "account": "b", "at": "2026-12-14T00:00:00.000Z" } }));
        let t = b.runs.use_chrome_account("b", &id).unwrap();
        assert!(super::super::prompt::no_chrome_run(&t).is_none());
        assert!(choice(&b, &id).is_none());
        // Nothing to switch back from now.
        assert_eq!(b.runs.use_chrome_account("b", &id).unwrap_err().status, 409);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn b_running_out_clears_every_ticket_holding_it_and_the_run_waits_for_chrome() {
        let b = board();
        let on_b = json!({ "noChromeRun": { "account": "b", "at": "2026-12-14T00:00:00.000Z" }, "outcome": null, "claudeAccount": { "id": "b", "name": "B", "chrome": false } });
        let id = waits_for_a(&b, "Dashboard", on_b.clone());
        let other = waits_for_a(&b, "Inbox", on_b);
        let plain = ticket(&b, "Plain", json!({ "noChromeRun": { "account": "c" } }));
        let reset = b.runs.now() + 3_600_000.0;
        // Needs Chrome: no carrying on with another account; the limit then waits for Chrome's account.
        assert!(b.runs.account_ran_out("b", &id, reset, true).is_none());
        assert!(choice(&b, &id).is_none());
        assert!(choice(&b, &other).is_none());
        assert_eq!(choice(&b, &plain).as_deref(), Some("c"));
        // The ticket now waits on Chrome's account A, as any Chrome ticket does (the banner and card name A).
        let t = b.core.tickets.get("b", &id).unwrap();
        assert_eq!(t.get("claudeAccount"), Some(&json!({ "id": "default", "name": "A", "chrome": true, "chromeWhy": "browser" })));
        // A is out too: the wait lasts until A resets, not B.
        let a_reset = b.runs.now() + 7_200_000.0;
        ckanban_core::claude_accounts::update(b.d.path(), |a| {
            a.out.insert("default".into(), a_reset);
            (true, ())
        })
        .unwrap();
        let resets = b.runs.chrome_wait_reset("b", &id, Some("b"));
        assert_eq!(resets, Some(a_reset));
        b.runs.limit_hit("b", &id, Map::new(), "You've hit your limit", resets, crate::provider::CLAUDE);
        let t = b.core.tickets.get("b", &id).unwrap();
        assert!(super::waits_for_chrome(&t));
        let l = t.get("limit").unwrap();
        assert_eq!(l.get("account").and_then(Value::as_str), Some("default"));
        assert_eq!(l.get("resetAt").and_then(Value::as_str), Some(ckanban_core::time::iso(a_reset).as_str()));
        // A run that hit A's own limit keeps its own reset time.
        assert!(b.runs.chrome_wait_reset("b", &id, Some("default")).is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn b_running_out_with_a_already_reset_goes_back_to_a_at_once() {
        let b = board();
        let id = waits_for_a(&b, "Dashboard", json!({ "noChromeRun": { "account": "b", "at": "2026-12-14T00:00:00.000Z" }, "outcome": null, "claudeAccount": { "id": "b", "name": "B", "chrome": false } }));
        // A reset already (the board's A starts out of usage).
        ckanban_core::claude_accounts::update(b.d.path(), |a| {
            a.out.remove("default");
            (true, ())
        })
        .unwrap();
        b.runs.account_ran_out("b", &id, b.runs.now() + 3_600_000.0, true);
        let before = b.runs.now();
        let resets = b.runs.chrome_wait_reset("b", &id, Some("b")).unwrap();
        assert!(resets >= before && resets <= b.runs.now() + 1.0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn another_tickets_run_running_out_on_b_clears_the_choice_too() {
        let b = board();
        let held = waits_for_a(&b, "Dashboard", json!({ "noChromeRun": { "account": "b", "at": "2026-12-14T00:00:00.000Z" } }));
        let plain = ticket(&b, "Refactor", json!({ "status": "in_progress", "runCount": 1, "claudeAccount": { "id": "b", "name": "B", "chrome": false } }));
        b.runs.account_ran_out("b", &plain, b.runs.now() + 3_600_000.0, true);
        assert!(choice(&b, &held).is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_task_follows_its_main_tickets_choice() {
        let b = board();
        let main = ticket(&b, "Feature", json!({ "main": true, "status": "in_progress", "noChromeRun": { "account": "b", "at": "2026-12-14T00:00:00.000Z" } }));
        let task = waits_for_a(&b, "Task", json!({ "tool": true, "partOf": main }));
        let own = waits_for_a(&b, "Own task", json!({ "tool": true, "partOf": main, "noChromeRun": { "account": "c" } }));
        let alone = waits_for_a(&b, "Alone", json!({}));
        let get = |id: &str| b.core.tickets.get("b", id).unwrap();
        assert_eq!(b.runs.no_chrome_choice("b", &get(&task)).as_deref(), Some("b"));
        assert_eq!(b.runs.no_chrome_choice("b", &get(&own)).as_deref(), Some("c"));
        assert!(b.runs.no_chrome_choice("b", &get(&alone)).is_none());
        // Waiting for A, the task carries on with B now; one with no choice keeps waiting.
        assert!(b.runs.choice_due("b", &get(&task), &mut |_| true));
        assert!(!b.runs.choice_due("b", &get(&alone), &mut |_| true));
        assert!(!b.runs.choice_due("b", &get(&task), &mut |_| false));
        // B ran out: the main ticket's choice goes, and the task waits for A again.
        b.runs.drop_choice_of("b", "ran out of usage");
        assert!(b.runs.no_chrome_choice("b", &get(&task)).is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_choice_whose_account_is_out_is_dropped_before_a_run() {
        let b = board();
        let id = waits_for_a(&b, "Dashboard", json!({ "noChromeRun": { "account": "b", "at": "2026-12-14T00:00:00.000Z" } }));
        let t = b.core.tickets.get("b", &id).unwrap();
        assert!(b.runs.drop_spent_choice("b", &t).is_none());
        let now = b.runs.now();
        ckanban_core::claude_accounts::update(b.d.path(), |a| {
            a.out.insert("b".into(), now + 3_600_000.0);
            (true, ())
        })
        .unwrap();
        let t = b.runs.drop_spent_choice("b", &t).unwrap();
        assert!(super::super::prompt::no_chrome_run(&t).is_none());
    }
}

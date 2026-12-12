//! Switching Claude accounts by itself (`ckanban_core::claude_accounts`, "Switch by itself" in the usage panel).
//! - A run cut off by its account's usage limit marks the account out; when it was the one new runs use, the next
//!   account with usage left takes over (`ran_out`). The run then carries on at once in the same conversation on that
//!   account (history is shared), unless it needs Chrome (it stays on Chrome's account and waits for the reset) or
//!   the ticket's automatic continue is off.
//! - Every limit-watcher pass (`accounts_tick`, 30 s) forgets limits that reset and moves new runs back to the user's
//!   pick; tickets already waiting on an account that ran out carry on with the one in use (`carry_due`).
//! - Only an account that is signed in is switched to or carried on with (`claude_accounts::signed_in`, asked only
//!   when a switch is decided); with none, runs wait for the reset as when every account is out.
//! Cheap: one small file read per pass, and the saved usage numbers of at most a few accounts only while one is out.
//! Each switch is a `claude-accounts.switched` event with the words the page shows as a toast.
//! - Which tickets need Chrome learns from what runs do: the first Claude in Chrome call saves `usedChrome` on the
//!   ticket (`used_chrome`), a whole run that could have used Chrome and didn't saves `ranWithoutChrome`
//!   (`ran_without_chrome`); `claude_accounts::chrome_why` reads both. "Run on B now" (`run_without_chrome`) starts
//!   one run on an account with usage left, without Chrome, for a ticket waiting for Chrome's account.

use serde_json::{Value, json};

use super::board::{RunLoop, obj};
use super::limit::{CONTINUE_TEXT, clock_time};
use super::types::ChatOptions;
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

impl RunLoop {
    fn account_switched(&self, s: &Switch, now: f64) {
        let text = match s {
            Switch::Out { from, to, until } => format!("{from} ran out. New runs use {to} until {from} resets at {}.", clock_time(*until, now)),
            Switch::Reset { name, again: true } => format!("{name} reset. New runs use {name} again."),
            Switch::Reset { name, again: false } => format!("{name} reset. New runs use {name}."),
        };
        eprintln!("[board] Claude accounts: {text}");
        self.bus.emit_json(json!({ "type": "claude-accounts.switched", "text": text }));
    }

    /// A run hit its usage limit (resets at `reset`): marks its account out and switches new runs when that is on.
    /// Some(text to resume with) when the run carries on now on the account new runs use.
    pub(super) fn account_ran_out(&self, slug: &str, id: &str, reset: f64, started: bool) -> Option<String> {
        let t = self.get(slug, id)?;
        let (acct, chrome) = run_account(&t)?;
        let now = self.now();
        let root = self.root.clone();
        let (switch, to) = accounts::update(&root, |a| {
            if a.list.len() < 2 {
                return (false, (None, None));
            }
            let s = a.ran_out(&root, &acct, reset, now);
            let to = a.carry_on_with(&root, &acct, chrome, now).map(|x| x.name.clone());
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
            && t.get("autoContinue") != Some(&Value::Bool(false))
            && waits_on.is_some_and(|w| w != to.active && to.out.contains_key(w))
    }

    /// Carries a waiting ticket on with `to` (its account ran out; nothing counts against the daily continues).
    pub(super) fn carry_on(&self, slug: &str, id: &str, to: &Accounts) {
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        if !Self::carry_due(&t, to) || self.is_running(slug, id) {
            return;
        }
        let from = t.get("claudeAccount").and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or("A").to_string();
        let name = to.get(&to.active).map(|a| a.name.clone()).unwrap_or_default();
        let at = t.get("limit").and_then(|l| l.get("at")).and_then(Value::as_str).map(super::followup::iso_ms).unwrap_or_else(|| self.now());
        let when = clock_time(at, self.now());
        self.note(slug, id, &format!("{from} ran out of usage at {when}. Carrying on with {name} in the same conversation."));
        self.patch_quiet(slug, id, obj(json!({ "accountSwap": { "from": from, "to": name, "at": ckanban_core::time::iso(at) } })));
        if let Err(e) = self.chat(slug, id, CONTINUE_TEXT, ChatOptions::default()) {
            eprintln!("ticket {slug}/{id}: carrying on with account {name} failed: {e}");
        }
    }

    /// A run of the ticket just called a Claude in Chrome tool (the first call of this run): saved once on the ticket.
    pub(super) fn used_chrome(&self, run: &super::board::ActiveRun) {
        run.st.lock().called_chrome = true;
        let Some(t) = self.get(&run.slug, &run.id) else { return };
        if t.get("usedChrome").is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) {
            return;
        }
        let mut p = obj(json!({ "usedChrome": true, "usedChromeAt": ckanban_core::time::iso(self.now()) }));
        // With several accounts the run is on Chrome's (only there does it have the tools): a limit now waits for it.
        if let Some(Value::Object(a)) = t.get("claudeAccount")
            && a.get("chrome") != Some(&Value::Bool(true))
        {
            let mut a = a.clone();
            a.insert("chrome".into(), Value::Bool(true));
            a.insert("chromeWhy".into(), Value::String("used".into()));
            p.insert("claudeAccount".into(), Value::Object(a));
        }
        self.patch_quiet(&run.slug, &run.id, p);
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

    /// "Run on B now": a ticket waiting for Chrome's account because it needs Chrome runs once now on the account
    /// with usage left, without Claude in Chrome. Later runs still need Chrome. Returns the account's name.
    pub fn run_without_chrome(&self, slug: &str, id: &str) -> Result<String, super::board::RunError> {
        use super::board::RunError;
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if !waits_for_chrome(&t) {
            return Err(RunError { status: 409, message: "the ticket isn't waiting for Chrome's Claude account".into() });
        }
        if self.is_running(slug, id) {
            return Err(RunError { status: 409, message: "the ticket is working right now".into() });
        }
        let a = Accounts::load(&self.root);
        let Some(to) = a.with_usage_left(&self.root, self.now()).filter(|to| t.get("limit").and_then(|l| l.get("account")).and_then(Value::as_str) != Some(to.id.as_str())) else {
            return Err(RunError { status: 409, message: "no other Claude account has usage left and is signed in".into() });
        };
        let name = to.name.clone();
        self.patch(slug, id, obj(json!({ "noChromeRun": { "account": to.id, "at": ckanban_core::time::iso(self.now()) } })))?;
        self.note(slug, id, &format!("Running once on {name} now, without Claude in Chrome. Later runs still use Chrome's account."));
        if let Err(e) = self.chat(slug, id, CONTINUE_TEXT, ChatOptions::default()) {
            self.patch_quiet(slug, id, obj(json!({ "noChromeRun": null })));
            return Err(e);
        }
        Ok(name)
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

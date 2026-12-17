//! Teammates as runs use them: who sits at a ticket's desk and so which model, effort and Claude account its run gets,
//! and the one kept answer to "who can work now".
//!
//! - `at_desk` is `Tickets::at_desk` with the board's teammates (`Team::who`). A run takes what its ticket says first,
//!   then the teammate's row, then the board's older setting (the same value, `team::ai_rows` keeps them equal).
//! - A teammate pinned to a Claude account (`account`) runs on that one only: at its limit the ticket waits for its
//!   reset, as with a schedule's `accountPin`. The ticket's own picks win: `accountPin`, "Run on B" (`noChromeRun`)
//!   and the user's own Chrome, which works on Chrome's account only.
//! - `work`: worked out once per limit-watcher pass (30 s) from what the board already keeps (the AIs' probe, the
//!   accounts' limit marks and saved usage, the sign-in check's last answer), and at once when an AI was probed again
//!   or a sign-in changed. Reading it is a lock and a map look-up, so cards and lists may ask for every teammate.

use std::collections::HashMap;
use std::sync::Arc;

use ckanban_core::claude_accounts::{self as accounts, Accounts};
use serde_json::{Map, Value, json};

use super::board::RunLoop;
use crate::index::ticket::Tk;
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, PROVIDER_IDS};
use crate::team::ai::Work;
use crate::team::ai_rows::runs_on;
use crate::team::presets::{ai_of, own_prompt};
use crate::team::who::Who;

/// Who sits at a ticket's desk, with its row, its AI settled (`runs_on`); None: the ticket names a teammate that was
/// deleted.
#[derive(Debug, Clone, PartialEq)]
pub struct AtDesk {
    pub name: String,
    pub row: Option<Map<String, Value>>,
}

fn text(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn on_ai(row: &Map<String, Value>, ai: &str) -> bool {
    row.get("provider").and_then(Value::as_str) == Some(ai)
}

/// Each AI (Claude: whatever account) and each Claude account: can it work now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WorkNow {
    ais: HashMap<&'static str, Work>,
    accounts: HashMap<String, Work>,
}

/// What a kept `WorkNow` was made from: when the AIs were probed, the sign-in check's change count, and the accounts
/// file's time (a chat or a run just marked an account out, or the user switched).
pub type WorkKey = (Option<std::time::Instant>, u64, Option<std::time::SystemTime>);

/// One Claude account's state: its name, when its limit resets (None: it has usage left) and its sign-in as last
/// checked (None: not known, which counts as signed in).
struct Acct {
    id: String,
    name: String,
    out: Option<f64>,
    signed_in: Option<bool>,
}

impl Acct {
    fn can(&self) -> bool {
        self.out.is_none() && self.signed_in != Some(false)
    }
}

fn accts(a: &Accounts, root: &std::path::Path, now: f64, signed_in: impl Fn(&str) -> Option<bool>) -> Vec<Acct> {
    let out = |id: &str| a.out.get(id).copied().filter(|r| *r > now).into_iter().chain(accounts::full_until(root, id, now)).reduce(f64::max);
    a.list.iter().map(|x| Acct { id: x.id.clone(), name: x.name.clone(), out: out(&x.id), signed_in: signed_in(&x.id) }).collect()
}

/// An unpinned Claude teammate: it rests only when every account it may use is out. Which those are: every one that is
/// signed in, or with "Switch by itself" off only the one in use.
fn claude_any(list: &[Acct], auto: bool, active: &str) -> Work {
    let mine: Vec<&Acct> = list.iter().filter(|a| auto || list.len() < 2 || a.id == active).collect();
    if mine.is_empty() || mine.iter().any(|a| a.can()) {
        return Work::yes();
    }
    let till = mine.iter().filter(|a| a.signed_in != Some(false)).filter_map(|a| a.out).reduce(f64::min);
    match till {
        Some(t) => Work::no("Claude is out of usage.", Some(ckanban_core::time::iso(t))),
        None => Work::no("Claude isn't signed in.", None),
    }
}

fn claude_one(a: &Acct) -> Work {
    if a.signed_in == Some(false) {
        return Work::no(format!("Claude account {} isn't signed in.", a.name), None);
    }
    match a.out {
        Some(t) => Work::no(format!("Claude account {} is out of usage.", a.name), Some(ckanban_core::time::iso(t))),
        None => Work::yes(),
    }
}

/// The answer for every AI and account from their states now.
fn work_now(ais: &[AiInfo], list: &[Acct], auto: bool, active: &str) -> WorkNow {
    let mut out = WorkNow::default();
    for id in PROVIDER_IDS {
        out.ais.insert(id, Work::of(ais.iter().find(|a| a.id == id), id));
    }
    // Not installed or signed in nowhere holds for every account; its limits are per account.
    let claude = ais.iter().find(|a| a.id == CLAUDE).filter(|a| !a.ready).map(|a| Work::of(Some(a), CLAUDE));
    if claude.is_none() {
        out.ais.insert(CLAUDE, claude_any(list, auto, active));
    }
    for a in list {
        out.accounts.insert(a.id.clone(), claude.clone().unwrap_or_else(|| claude_one(a)));
    }
    out
}

impl WorkNow {
    /// `account`: the Claude account a teammate is pinned to; one that was removed counts as no pin, as its runs do.
    pub fn of(&self, ai: &str, account: Option<&str>) -> Work {
        let pinned = account.filter(|_| ai == CLAUDE).and_then(|a| self.accounts.get(a));
        pinned.or_else(|| self.ais.get(ai)).cloned().unwrap_or_else(|| Work::of(None, ai))
    }
}

impl RunLoop {
    /// The board's teammates with its default one, from memory. None without a team (tests) or before the board has
    /// its first teammate.
    pub fn who(&self, slug: &str) -> Option<Arc<Who>> {
        self.team.get().map(|t| t.who(slug)).filter(|w| !w.rows.is_empty())
    }

    /// Who sits at ticket `t`'s desk (`Tickets::at_desk`). None: the board has no teammates yet. For a list of
    /// tickets take `who` once and ask `tickets.at_desk` for each.
    pub fn at_desk(&self, slug: &str, t: &Tk) -> Option<AtDesk> {
        self.at_desk_with(slug, t, self.profile(slug).as_ref())
    }

    /// The handle of who sits at `t`'s desk, from memory; on a board without teammates the AI's id.
    pub fn sits_at(&self, slug: &str, t: &Tk, profile: &Map<String, Value>) -> String {
        self.tickets.index.people(slug).sits(&self.tickets.list(slug), t, profile)
    }

    fn at_desk_with(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> Option<AtDesk> {
        let who = self.who(slug)?;
        self.tickets.at_desk(slug, t, profile, &who).map(|s| AtDesk { name: s.name, row: s.row.map(|r| self.settled(r)) })
    }

    /// The row as it runs now: an older one saved without an AI gets the one the teammates list shows.
    pub(super) fn settled(&self, row: &Map<String, Value>) -> Map<String, Value> {
        if row.get("provider").and_then(Value::as_str).is_some() {
            return row.clone();
        }
        runs_on(row, &self.ai_infos())
    }

    /// The teammate whose model, effort and account a run of `t` on `ai` takes: the one at its desk, or that AI's own
    /// when the desk's runs on another AI (the ticket was handed over) or is gone.
    pub(super) fn desk_row(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>, ai: &str) -> Option<Map<String, Value>> {
        let who = self.who(slug)?;
        let seat = self.tickets.at_desk(slug, t, profile, &who).and_then(|s| s.row).map(|r| self.settled(r)).filter(|r| on_ai(r, ai));
        seat.or_else(|| who.of_ai(ai).cloned())
    }

    /// The Claude account the row (settled) is pinned to, while that account still exists.
    pub(super) fn row_account(&self, row: &Map<String, Value>) -> Option<String> {
        let a = text(row, "account").filter(|_| on_ai(row, CLAUDE))?;
        Accounts::load(&self.root).get(&a).is_some().then_some(a)
    }

    /// The Claude account ticket `t`'s teammate is pinned to, when the ticket itself picked none (see the top).
    pub(super) fn desk_account(&self, slug: &str, t: &Tk) -> Option<String> {
        if super::ai_wait::account_pin(t).is_some() || self.no_chrome_choice(slug, t).is_some() || accounts::needs_chrome(&t.json) {
            return None;
        }
        let profile = self.profile(slug);
        if self.tickets.provider_of(slug, t, profile.as_ref()) != CLAUDE {
            return None;
        }
        self.row_account(&self.desk_row(slug, t, profile.as_ref(), CLAUDE)?)
    }

    /// The run instructions of the teammate at `t`'s desk: who it is, then the prompt saved on the ticket, else its row's
    /// while it has its own (an AI's own teammate has none until the user writes some).
    pub(super) fn desk_instructions(&self, slug: &str, t: &Tk) -> Option<String> {
        if t.s("teammate").is_some_and(|n| !n.is_empty()) {
            return super::prompt::teammate_instructions(t).or_else(|| t.s("teammate").map(super::prompt::desk_words));
        }
        let seat = self.at_desk(slug, t)?;
        Some(match seat.row.as_ref().and_then(own_prompt) {
            Some(p) => super::prompt::teammate_words(&seat.name, &p),
            None => super::prompt::desk_words(&seat.name),
        })
    }

    /// What ticket `t` keeps when its first conversation starts on `ai`: the teammate at its desk with its prompt,
    /// unless that is the AI's own teammate (then the AI alone finds it, also after a rename). Without it, a ticket
    /// that followed the default would change desks once another teammate is the default.
    pub(super) fn desk_mark(&self, slug: &str, t: &Tk, ai: &str) -> Map<String, Value> {
        let mut out = Map::new();
        if t.s("teammate").is_some_and(|n| !n.is_empty()) {
            return out;
        }
        if let Some(AtDesk { name, row: Some(row) }) = self.at_desk(slug, t)
            && on_ai(&row, ai)
            && ai_of(&row) != Some(ai)
        {
            out.insert("teammate".into(), json!(name));
            // A rename after this moment is that teammate's, one before it somebody else's (`Who::at_desk`).
            out.insert("teammateAt".into(), json!(ckanban_core::time::iso(ckanban_core::time::now_ms())));
            out.insert("teammatePrompt".into(), json!(own_prompt(&row)));
        }
        out
    }

    /// Why a run on Claude account `id` can't start now, in words for a guest's line ("Claude B is at its limit till
    /// 14:00"); None when it can. Asked fresh: the answer stays in the chat.
    pub(super) fn account_words(&self, id: &str, now: f64) -> Option<String> {
        let a = Accounts::load(&self.root);
        let login = self.claude_login();
        let list = accts(&a, &self.root, now, |id| login.as_ref().and_then(|l| l.account_signed_in(id)));
        let x = list.iter().find(|x| x.id == id)?;
        match x.out {
            _ if x.signed_in == Some(false) => Some(format!("Claude account {} isn't signed in", x.name)),
            Some(r) => Some(format!("Claude account {} is at its limit till {}", x.name, super::limit::clock_time(r, now))),
            None => None,
        }
    }

    /// When the usage limit of Claude account `id` resets; None while it has usage left or isn't signed in. Asked fresh,
    /// as `account_words`: a message to a guest pinned to it waits till then.
    pub(super) fn account_rests(&self, id: &str, now: f64) -> Option<f64> {
        let a = Accounts::load(&self.root);
        let login = self.claude_login();
        let list = accts(&a, &self.root, now, |id| login.as_ref().and_then(|l| l.account_signed_in(id)));
        list.iter().find(|x| x.id == id && x.signed_in != Some(false))?.out
    }

    /// Whether a teammate on `ai` (pinned to Claude account `account`, or None) can work now, from memory (and one file
    /// stamp).
    pub fn work(&self, ai: &str, account: Option<&str>) -> Work {
        let kept = self.work_now.lock().clone();
        match kept {
            Some((k, w)) if k == self.work_key() => w.of(ai, account),
            _ => self.refresh_work().of(ai, account),
        }
    }

    fn work_key(&self) -> WorkKey {
        let saved = std::fs::metadata(self.root.join(ckanban_core::claude_accounts::FILE)).and_then(|m| m.modified()).ok();
        (self.catalog.get().and_then(|c| c.probed_at()), self.claude_login().map(|c| c.changes()).unwrap_or(0), saved)
    }

    /// Works the kept answer out again (the limit watcher's pass, or the first question after a change). Blocking: the
    /// accounts list and each account's small usage file.
    pub(super) fn refresh_work(&self) -> Arc<WorkNow> {
        let key = self.work_key();
        let a = Accounts::load(&self.root);
        let login = self.claude_login();
        let list = accts(&a, &self.root, self.now(), |id| login.as_ref().and_then(|l| l.account_signed_in(id)));
        let w = Arc::new(work_now(&self.ai_infos(), &list, a.auto, &a.active));
        *self.work_now.lock() = Some((key, w.clone()));
        w
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ai(id: &'static str, ready: bool, at_limit: bool) -> AiInfo {
        AiInfo { id, ready, why: None, at_limit, reset_at: at_limit.then(|| "2030-01-01T14:00:00.000Z".to_string()), models: vec![] }
    }

    fn acct(id: &str, out: Option<f64>, signed_in: Option<bool>) -> Acct {
        Acct { id: id.into(), name: id.to_uppercase(), out, signed_in }
    }

    fn of(list: &[Acct], auto: bool) -> WorkNow {
        work_now(&[ai("claude", true, false), ai("codex", true, true), ai("gemini", false, false)], list, auto, "a")
    }

    #[test]
    fn an_unpinned_teammate_rests_only_when_every_account_is_out() {
        let w = of(&[acct("a", Some(2000.0), None), acct("b", None, None)], true);
        assert_eq!(w.of("claude", None), Work::yes());
        assert_eq!(w.of("claude", Some("a")), Work::no("Claude account A is out of usage.", Some(ckanban_core::time::iso(2000.0))));
        assert_eq!(w.of("claude", Some("b")), Work::yes());
        // A removed account is no pin.
        assert_eq!(w.of("claude", Some("z")), Work::yes());
        let w = of(&[acct("a", Some(2000.0), None), acct("b", Some(1000.0), None)], true);
        assert_eq!(w.of("claude", None), Work::no("Claude is out of usage.", Some(ckanban_core::time::iso(1000.0))));
        // The other account is signed out: nothing is left until A resets.
        let w = of(&[acct("a", Some(2000.0), None), acct("b", None, Some(false))], true);
        assert_eq!(w.of("claude", None), Work::no("Claude is out of usage.", Some(ckanban_core::time::iso(2000.0))));
        assert_eq!(w.of("claude", Some("b")), Work::no("Claude account B isn't signed in.", None));
    }

    #[test]
    fn with_switching_off_only_the_account_in_use_counts() {
        let w = of(&[acct("a", Some(2000.0), None), acct("b", None, None)], false);
        assert_eq!(w.of("claude", None), Work::no("Claude is out of usage.", Some(ckanban_core::time::iso(2000.0))));
        assert_eq!(w.of("claude", Some("b")), Work::yes());
    }

    #[test]
    fn other_ais_rest_at_their_limit_or_say_what_is_missing() {
        let w = of(&[acct("a", None, None)], true);
        assert_eq!(w.of("codex", None), Work::no("Codex is out of usage.", Some("2030-01-01T14:00:00.000Z".into())));
        assert_eq!(w.of("gemini", None), Work::no("Gemini isn't signed in.", None));
        assert_eq!(w.of("grok", None), Work::no("Grok isn't installed on this Mac.", None));
        // Claude not there at all: no account can work.
        let w = work_now(&[ai("claude", false, false)], &[acct("a", None, None)], true, "a");
        assert_eq!(w.of("claude", Some("a")), Work::no("Claude isn't signed in.", None));
    }
}

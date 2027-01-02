//! Who is calling, and how a change is credited. The user, and any run or chat of this board that is working right now,
//! may change every ticket on every board (Leo, 2026-12-23: advice in the prompts, no limits here). What stays: a
//! caller that names a run without being one is refused (`Live`, worked out once in `rust/src/board_mode.rs`), a remote
//! agent keeps its own limits, and tickets can't start each other forever (`start_by`; one family may go on far longer).

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use serde_json::{Value, json};

use super::hooks::BoardHooks;
use super::writer::{Refusal, Tickets};
use crate::index::family::{family_of, family_root};
use crate::index::ticket::Tk;
use crate::runloop::live_pass::{Live, Seat};

/// How often a ticket may be in the chain that starts it again, counted in the chain's last `RUN_CHAIN_RECENT` links.
const MAX_RUN_RETURNS: usize = 2;
const RUN_CHAIN_RECENT: usize = 20;
/// The same between tickets of one family, where a main ticket and its tasks write each other as normal work; counted in
/// the whole saved chain.
const MAX_FAMILY_RETURNS: usize = 30;
/// How many links a ticket saves. Two tickets reach `MAX_FAMILY_RETURNS` after 60 links, three after 90. A loop round
/// more tickets fills the chain first, and a full chain allows a family only `MAX_RUN_RETURNS`.
const RUN_CHAIN_KEEP: usize = 100;

/// The chains of quick chats a run or chat wrote to, by "<board>/<chat>" (a ticket keeps its own in `startedBy`). Only
/// in memory: after a restart a loop through a quick chat gets its two rounds again. One small entry per such chat, gone
/// with the user's next message there.
static CHAT_CHAINS: LazyLock<parking_lot::Mutex<HashMap<String, Value>>> = LazyLock::new(Default::default);

/// A run or chat on another board acting here: its board and ticket.
#[derive(Clone)]
pub struct Guest {
    pub slug: String,
    pub ticket: Arc<Tk>,
}

/// Who is asking, as the daemon worked it out from the request.
#[derive(Clone, Copy, Default)]
pub struct Caller<'a> {
    /// The run it names (`x-ckanban-run`), its word only.
    pub run: Option<&'a str>,
    /// A remote agent's name.
    pub agent: Option<&'a str>,
    /// It names a seat beside the ticket's own run (a huddle).
    pub huddle: bool,
    /// The run or chat it was proven to be.
    pub live: Option<&'a Live>,
}

/// Whose rights a change uses; all empty for the user. Everybody here may change the ticket: the parts only say how it
/// is credited and which run a start counts against.
#[derive(Default, Clone)]
pub struct Rights {
    /// A main ticket (or group) on a ticket of its own family.
    pub planner: Option<Arc<Tk>>,
    /// A run or chat of a ticket on this board (or a teammate beside it).
    pub runner: Option<Arc<Tk>>,
    /// The same, of a ticket on another board.
    pub guest: Option<Guest>,
    /// A remote agent (its name): its key's tool calls through the board's `/mcp` address. It has a working board
    /// run's rights on tickets (any ticket, with the same done, working and unsaved-changes checks), never the user's,
    /// and every change it makes is noted on the ticket (`Who::by_agent`).
    pub agent: Option<String>,
    /// How the change is credited ("by the run of ..."); empty for the user and for a planner.
    pub by: String,
}

impl Rights {
    /// Somebody other than the user.
    pub fn any(&self) -> bool {
        self.planner.is_some() || !self.by.is_empty()
    }
}

/// `isManager`: a main ticket, or a tool group or round.
pub fn is_manager(t: &Tk) -> bool {
    t.main || (t.tool && matches!(t.kind.as_deref(), Some("group" | "round")))
}

/// The run header split like Bun's `h.split("/")`: (board, ticket) with "" for a missing part.
pub fn split_run(h: &str) -> (String, String) {
    let mut p = h.split('/');
    (p.next().unwrap_or("").to_string(), p.next().unwrap_or("").to_string())
}

pub struct Who<'a> {
    pub tickets: &'a Tickets,
    pub hooks: Arc<dyn BoardHooks>,
}

impl Who<'_> {
    /// `userAskedRun`: the ticket's run answers a message the user typed (not a slash command), or one handed to it.
    pub fn user_asked_run(&self, slug: &str, id: &str) -> bool {
        let r = self.hooks.run_state(slug, id);
        r.active && ((r.chat_user && !r.chat_slash) || r.user_steered)
    }

    /// The user picked what the ticket's run does now. Unlike `user_asked_run`, a text the board sent to carry on is no
    /// answer by itself: it counts only when the run it carries on answered the user.
    pub fn user_picked(&self, slug: &str, id: &str) -> bool {
        let r = self.hooks.run_state(slug, id);
        r.active && r.user_asked
    }

    /// `inFamily`: target is below id in id's family.
    pub fn in_family(&self, slug: &str, id: &str, target: &str) -> bool {
        let list = self.tickets.list(slug);
        let rows = family_of(&list, id);
        let Some(at) = rows.iter().position(|r| list.at(r.idx).id == id) else { return false };
        rows.iter().enumerate().any(|(i, r)| i > at && list.at(r.idx).id == target && rows[at + 1..=i].iter().all(|x| x.depth > rows[at].depth))
    }

    /// Both hang under the same top ticket.
    fn same_family(&self, slug: &str, a: &str, b: &str) -> bool {
        let list = self.tickets.list(slug);
        family_root(&list, a).is_some_and(|top| family_root(&list, b) == Some(top))
    }

    /// Whose rights a change to `target` (None: a new ticket) on board `slug` uses. Refused: a caller that names a run,
    /// chat or huddle and isn't one that works now.
    pub fn rights(&self, c: Caller<'_>, slug: &str, target: Option<&Tk>) -> Result<Rights, Refusal> {
        let Some(live) = c.live else {
            if let Some(name) = c.agent {
                return Ok(Rights { agent: Some(name.to_string()), by: Self::by_agent(name), ..Default::default() });
            }
            if c.huddle || c.run.is_some_and(|h| !h.is_empty()) {
                return Err(not_live(c.run));
            }
            return Ok(Rights::default());
        };
        let by = self.by(live, slug);
        let Some(id) = live.ticket() else { return Ok(Rights { by, ..Default::default() }) };
        let ticket = self.tickets.get(&live.board, id).ok_or_else(|| (403, format!("this run's own ticket {id} is gone")))?;
        if live.board != slug {
            return Ok(Rights { guest: Some(Guest { slug: live.board.clone(), ticket }), by, ..Default::default() });
        }
        if live.seat == Seat::Run && is_manager(&ticket) && target.is_none_or(|t| t.id != ticket.id && (t.parent_id.as_deref() == Some(id) || self.in_family(slug, id, &t.id))) {
            return Ok(Rights { planner: Some(ticket), ..Default::default() });
        }
        Ok(Rights { runner: Some(ticket), by, ..Default::default() })
    }

    /// How a change `live` makes on board `slug` is credited.
    pub fn by(&self, live: &Live, slug: &str) -> String {
        let asked = || if self.user_asked_run(&live.board, &live.id) { " (user request)" } else { "" };
        let on = || if live.board == slug { String::new() } else { format!(" on {}", self.board_name(&live.board)) };
        if live.seat != Seat::Run {
            return format!("{}{}", live.by(), on());
        }
        let chat = self.hooks.run_state(&live.board, &live.id).chat_mode;
        if live.board != slug {
            return format!("by the {} of {}{}{}", if chat.is_some() { "chat" } else { "run" }, live.id, on(), asked());
        }
        if chat.as_deref() == Some("refine") {
            return format!("by the Planning chat of {}{}", live.id, asked());
        }
        match self.tickets.get(&live.board, &live.id) {
            Some(t) => Self::by_run(&t),
            None => live.by(),
        }
    }

    /// The one guard for starting a ticket's run: what to write on `target` (None: a ticket being made) as `startedBy`.
    /// None: the user starts it, which ends any chain. Err: a caller that isn't a working run or chat, or a loop.
    /// Every route that starts or restarts a ticket's run comes through here (`starting`, or this directly).
    pub fn start_by(&self, c: Caller<'_>, slug: &str, target: Option<&str>, agent_id: Option<&str>) -> Result<Option<Value>, Refusal> {
        let Some(live) = c.live else {
            return match c.agent {
                Some(name) => Ok(Some(Self::agent_start(name, agent_id))),
                None if c.huddle || c.run.is_some_and(|h| !h.is_empty()) => Err(not_live(c.run)),
                None => Ok(None),
            };
        };
        let mut v = if live.seat == Seat::Quick {
            let before = CHAT_CHAINS.lock().get(&live.owner()).cloned();
            let mut v = Self::next_link(before.as_ref(), &live.id, target, || false)?;
            v["quickChat"] = Value::from(live.id.clone());
            v
        } else {
            self.run_start(&live.board, &live.id, slug, target)?
        };
        // On another board: which one the ids in it are of.
        if live.board != slug {
            v["slug"] = Value::from(live.board.clone());
        }
        // Look around: what a round starts has the user's permission too. The mark stays when a
        // ticket with the same permission writes (a main ticket and its tasks); anybody else's message ends it.
        if let Some(round) = self.tickets.look_round(c.live) {
            let t = target.and_then(|t| self.tickets.get(slug, t));
            v[crate::team::look::MARK] = self.tickets.look_start(&round, slug, t.as_deref())?;
        } else if let Some(mark) = target.and_then(|t| self.tickets.get(slug, t)).and_then(|t| self.tickets.look_kept(c.live, slug, &t)) {
            v[crate::team::look::MARK] = mark;
        }
        Ok(Some(v))
    }

    /// Starts `target` on board `slug` with `act`, through the guard: refuses a loop before anything happens, and saves
    /// who started it. A ticket that works already keeps its chain unless `restarts`. A run's calls on its own ticket
    /// start no other ticket, so they pass as they are.
    pub fn starting<T>(&self, c: Caller<'_>, slug: &str, target: &str, restarts: bool, act: impl FnOnce() -> Result<T, Refusal>) -> Result<T, Refusal> {
        let own = c.live.is_some_and(|l| l.seat == Seat::Run && l.board == slug && l.id == target);
        // Remote agents and callers that aren't who they say: `act` answers them by its own rules.
        if own || c.agent.is_some() || (c.live.is_none() && (c.huddle || c.run.is_some())) {
            return act();
        }
        let by = self.start_by(c, slug, Some(target), None)?;
        let before = self.tickets.get(slug, target).and_then(|t| t.get("startedBy").cloned());
        // The user's own start ends a chain of runs; the mark of a remote agent stays (its ticket list reads it).
        let mark = (restarts || !self.tickets.runs.is_running(slug, target)) && (by.is_some() || before.as_ref().is_some_and(|b| b.get("chain").is_some()));
        // Written first: the new run may start others at once, and they read it.
        if mark {
            self.tickets.mark_started_by(slug, target, by);
        }
        let out = act();
        if mark && out.is_err() {
            self.tickets.mark_started_by(slug, target, before);
        }
        if out.is_ok() {
            self.tickets.handed_out(c.live, slug, target);
        }
        out
    }

    // A round gets a fresh ticket each time. Use the schedule in the chain even
    // when the next link is ordinary work, keeping the real ticket for attribution.
    fn round_id(ticket: &Tk) -> Option<String> {
        ticket.get(crate::team::look::ROUND).and_then(|m| m["bot"].as_str()).map(crate::team::look::schedule_id)
    }

    /// `runStart`: a run of ticket `runner` starts another ticket's run (`target`; None for a ticket it creates). Only a
    /// loop is refused. `slug` is the runner's board, `on` the target's.
    fn run_start(&self, slug: &str, runner: &str, on: &str, target: Option<&str>) -> Result<Value, Refusal> {
        let me = self.tickets.get(slug, runner);
        let family = || slug == on && target.is_some_and(|t| self.same_family(slug, runner, t));
        let round = me.as_deref().and_then(Self::round_id);
        let mut v = Self::next_link(me.as_ref().and_then(|t| t.get("startedBy")), round.as_deref().unwrap_or(runner), target, family)?;
        v["ticketId"] = Value::from(runner);
        Ok(v)
    }

    /// Run now creates a fresh ticket each time. Count a round by its stable schedule id
    /// and carry only the chain, never the caller's Look around permission.
    pub fn round_start(&self, live: &Live, bot: &str) -> Result<Value, Refusal> {
        let target = crate::team::look::schedule_id(bot);
        if live.seat == Seat::Quick {
            let before = CHAT_CHAINS.lock().get(&live.owner()).cloned();
            return Self::next_link(before.as_ref(), &live.id, Some(&target), || false);
        }
        let ticket = self.tickets.get(&live.board, &live.id).ok_or_else(|| not_live(None))?;
        let round = Self::round_id(&ticket);
        Self::next_link(ticket.get("startedBy"), round.as_deref().unwrap_or(&live.id), Some(&target), || false)
    }

    /// The chain of a task that the plan of main ticket `main` starts.
    pub fn plan_start(&self, slug: &str, main: &str) -> Value {
        self.run_start(slug, main, slug, None).unwrap_or(Value::Null)
    }

    /// The chain `before` with `starter` added, unless `target` is in it too often already. `family`: starter and target
    /// are of one family (asked only when it matters).
    fn next_link(before: Option<&Value>, starter: &str, target: Option<&str>, family: impl FnOnce() -> bool) -> Result<Value, Refusal> {
        let by = before.filter(|v| v.is_object());
        let depth = by.and_then(|b| b.get("depth")).and_then(Value::as_f64).unwrap_or(0.0) + 1.0;
        let mut chain: Vec<String> = match by.and_then(|b| b.get("chain")) {
            Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            _ => by.and_then(|b| b.get("ticketId")).and_then(Value::as_str).map(|s| vec![s.to_string()]).unwrap_or_default(),
        };
        chain.push(starter.to_string());
        if chain.len() > RUN_CHAIN_KEEP {
            chain.drain(..chain.len() - RUN_CHAIN_KEEP);
        }
        let recent = &chain[chain.len().saturating_sub(RUN_CHAIN_RECENT)..];
        let times = |links: &[String], t: &str| links.iter().filter(|x| *x == t).count();
        if let Some(t) = target
            && times(&chain, t) >= MAX_RUN_RETURNS
            && if family() { chain.len() == RUN_CHAIN_KEEP || times(&chain, t) >= MAX_FAMILY_RETURNS } else { times(recent, t) >= MAX_RUN_RETURNS }
        {
            return Err((
                409,
                format!(
                    "{t} and this run keep starting each other (runs started by runs: {}): to stop an endless loop, this run can't start it again. Ask the user to start it on the board",
                    recent.join(" → ")
                ),
            ));
        }
        Ok(json!({ "depth": ckanban_core::jsnum::num(depth), "chain": chain }))
    }

    /// A message to a quick chat, through the same guard: who started its reply (None: the user, which ends the chain).
    pub fn chat_starting(&self, live: Option<&Live>, slug: &str, chat: &str) -> Result<(), Refusal> {
        let by = match live {
            Some(l) if l.seat == Seat::Quick && l.board == slug && l.id == chat => return Ok(()),
            Some(_) => self.start_by(Caller { live, ..Default::default() }, slug, Some(chat), None)?,
            None => None,
        };
        let mut chains = CHAT_CHAINS.lock();
        match by {
            Some(v) => chains.insert(format!("{slug}/{chat}"), v),
            None => chains.remove(&format!("{slug}/{chat}")),
        };
        Ok(())
    }

    /// How a change is credited on the changed ticket (`by` picks).
    pub fn by_run(r: &Tk) -> String {
        format!("by the run of {} (\"{}\")", r.id, r.title)
    }
    pub fn by_agent(name: &str) -> String {
        format!("by the remote agent \"{name}\" (its key, through the board's web address)")
    }
    /// `startedBy` for a run a remote agent started (no run chain: an agent isn't a run on this board).
    pub fn agent_start(name: &str, id: Option<&str>) -> Value {
        json!({ "remoteAgent": name, "remoteAgentId": id })
    }
    /// `store.getProfile(slug)?.name ?? slug`.
    pub fn board_name(&self, slug: &str) -> String {
        match ckanban_core::DataDir::new(self.tickets.root()).profile(slug).and_then(|p| p.record.0.get("name").cloned()) {
            Some(Value::String(s)) => s,
            Some(Value::Null) | None => slug.to_string(),
            Some(v) => v.to_string(),
        }
    }
}

/// The refusal for a caller that names a run (or a huddle) without being one that works now.
pub fn not_live(run: Option<&str>) -> Refusal {
    let who = run.map(|h| split_run(h).1).filter(|id| !id.is_empty()).unwrap_or_else(|| "this caller".into());
    (403, format!("{who} has no active run or chat reply: only the user, and a run or chat that is working right now, may change the board"))
}

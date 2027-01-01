//! Hand-off: a ticket whose chat is with one AI goes on with another (`POST .../handoff`, or a PATCH that changes
//! `provider` once a chat exists). One AI can't carry on another's chat, so the new AI starts a new chat whose first
//! message carries a short summary built from the ticket and, from the old chat, only the user's last message when it got
//! no answer (`last_message.rs`; the end of the run log, never the whole transcript). The old chat stays on the ticket in `earlierSessions` (marked with `provider` and `handoff`) where the chat route still opens it.
//!
//! What the ticket gets (one patch): `provider` and `conversationProvider` set to the new AI, a new `sessionId` with
//! `sessionStarted: false` and `freshSession: true`, the old session appended to `earlierSessions` as
//! `{sessionId, endedAt, provider, handoff: {from, to, at, reason, summaryFile}}`, `handoffPending: true` (the next run's
//! prompt carries the summary; cleared once that run starts the new chat), a limit pause cleared (`outcome`, `error`,
//! `limit`: no automatic continue for the old AI any more), and a model or effort the new AI doesn't know reset.
//! With a teammate on either side the hand-off also names them (`fromTeammate`, `toTeammate`): two teammates on the same
//! AI hand over the same way (a new chat, the old one kept). What the ticket held before is kept in `deskUndo` until the
//! user's next message or another hand-over (`undo`).
//! The summary itself is a file in the ticket's folder (`handoff-<n>.md`), so ticket views stay small.
//!
//! Which AIs a ticket can go to (`GET .../handoff`): each AI set up (installed and signed in, from the kept
//! `/api/providers` probe) and at its limit or not (Codex, Gemini and Grok from their kept plan meters; Claude from its saved usage). Nothing here starts a process or reads a transcript.

use std::sync::Arc;

use serde_json::{Value, json};

use super::board::{RunError, RunLoop, now_iso, obj, ts, uuid};
use super::seat::Seat;
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::provider::choice::{self, AiInfo};
use crate::provider::{CLAUDE, CODEX, PROVIDER_IDS, conversation_provider, in_use, known_provider, provider_name};

/// The most words a hand-off summary has (the whole text, its sections capped first).
pub const SUMMARY_WORDS: usize = 2000;
/// Per section: the goal (the ticket's description), the last result, the status, what is left.
const GOAL_WORDS: usize = 400;
const RESULT_WORDS: usize = 350;
const STATUS_WORDS: usize = 500;
const LEFT_WORDS: usize = 200;
/// Changed files listed (the count says how many there are in all).
const FILES_LISTED: usize = 60;
/// Open tasks of a main ticket listed.
const TASKS_LISTED: usize = 15;

/// The chat message a hand-off sends to start the new AI (its prompt then carries the summary). `from`: the old one's
/// name ("Claude", "@designer (Codex)").
pub fn handoff_text(from: &str) -> String {
    format!("Continue the work on this ticket. You take over from {from}: the hand-off summary sent with this message says where it stands.")
}

/// `text` cut to its first `n` words (whitespace kept as written), with "…" when it was longer.
pub fn cap_words(text: &str, n: usize) -> String {
    let mut words = 0;
    let mut in_word = false;
    for (i, c) in text.char_indices() {
        if c.is_whitespace() {
            in_word = false;
        } else if !in_word {
            in_word = true;
            words += 1;
            if words > n {
                return format!("{}…", text[..i].trim_end());
            }
        }
    }
    text.to_string()
}

/// `text` cut to at most `n` characters (on a character boundary), with "…" when it was longer: the word cap
/// misses text without spaces.
pub fn cap_chars(text: &str, n: usize) -> String {
    match text.char_indices().nth(n) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text.to_string(),
    }
}

/// Both caps: `n` words and `n * 8` characters.
fn cap(text: &str, n: usize) -> String {
    cap_chars(&cap_words(text, n), n * 8)
}

/// Board notes written as the AI's comments that aren't a result (the limit pause, its continue, a hand-off).
const NOT_RESULTS: [&str; 7] = ["Usage limit hit", "The usage limit has reset", "Handed off from", "Carrying on with", "Undone: ", "Created by ", "Small job: "];

/// At most this much of `status.md` is read.
const STATUS_BYTES: u64 = 64 * 1024;

/// How many words `text` has.
pub fn word_count(text: &str) -> usize {
    text.split_whitespace().count()
}

/// One AI's state for the hand-off buttons.
#[derive(Debug, Clone, PartialEq)]
pub struct AiState {
    pub id: &'static str,
    /// Installed and signed in (as the last `/api/providers` probe saw it).
    pub ready: bool,
    /// Plain words when it isn't ready.
    pub why: Option<String>,
    pub at_limit: bool,
    /// When its limit resets (ISO), when known.
    pub reset_at: Option<String>,
}

impl AiState {
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "name": provider_name(self.id), "ready": self.ready, "why": self.why, "atLimit": self.at_limit, "resetAt": self.reset_at })
    }
}

/// The AIs in the order hand-off buttons show them: Codex first, then the others in the board's usual order.
pub fn handoff_order() -> Vec<&'static str> {
    std::iter::once(CODEX).chain(PROVIDER_IDS.iter().copied().filter(|p| *p != CODEX)).collect()
}

/// Whether a plan usage (`/api/providers` `usage`, Codex's or the ACP meters' shape) says its limit is reached, and
/// when it resets: the latest reset of a full window, else (a limit reported without a full window) the latest of any.
pub fn usage_limit(usage: &Value) -> (bool, Option<String>) {
    if usage.get("limitReached") != Some(&Value::Bool(true)) {
        return (false, None);
    }
    let windows = usage.get("windows").and_then(Value::as_array).cloned().unwrap_or_default();
    let reset = |full: bool| windows.iter().filter(|w| !full || w.get("full") == Some(&Value::Bool(true))).filter_map(|w| w.get("resetsAt").and_then(Value::as_str)).max().map(str::to_string);
    (true, reset(true).or_else(|| reset(false)))
}

/// An AI's setup entry from `/api/providers` (None: not probed yet): (ready, why not).
pub fn setup_state(id: &str, entry: Option<&Value>) -> (bool, Option<String>) {
    let name = provider_name(id);
    if in_use::removed(id) {
        return (false, Some(in_use::gone_words(id)));
    }
    let Some(e) = entry else { return (true, None) };
    if e.get("installed") != Some(&Value::Bool(true)) {
        return (false, Some(format!("{name} isn't installed on this Mac.")));
    }
    if e.get("signedIn") == Some(&Value::Bool(false)) {
        return (false, Some(format!("{name} isn't signed in.")));
    }
    (true, None)
}

impl RunLoop {
    /// `/api/providers`' kept probe, for the hand-off (set by board mode).
    pub fn set_catalog(&self, c: Arc<crate::provider::catalog::Catalog>) {
        let _ = self.catalog.set(c);
    }

    /// Claude's sign-in as the board's check last saw it (None: no check in this process).
    pub fn claude_login(&self) -> Option<Arc<dyn crate::provider::catalog::ClaudeLogin>> {
        self.catalog.get()?.claude_login().cloned()
    }

    /// `ai`'s setup entry, asked from its program now. Blocking.
    pub fn ai_setup_now(&self, ai: &str) -> Option<Value> {
        let c = self.catalog.get()?;
        let list = self.rt.block_on(c.probed())?;
        list.iter().find(|e| e["id"] == ai).cloned()
    }

    /// Every AI's state for a hand-off, Codex first. Blocking (waits for the first probe if none is kept yet).
    pub fn ai_states(&self) -> Vec<AiState> {
        let setups: Option<Arc<Vec<Value>>> = self.catalog.get().and_then(|c| c.kept().or_else(|| Some(self.rt.block_on(c.first()))));
        self.ai_states_from(setups)
    }

    /// Every AI's state from the probe kept so far, without asking any AI (None: none kept yet). Safe inside the
    /// board's choice: it reads the kept probe and the saved Claude usage.
    pub fn ai_infos_kept(&self) -> Option<Vec<AiInfo>> {
        let setups = self.catalog.get().and_then(|c| c.kept())?;
        Some(self.infos_from(self.ai_states_from(Some(setups.clone())), Some(setups)))
    }

    fn ai_states_from(&self, setups: Option<Arc<Vec<Value>>>) -> Vec<AiState> {
        let now = self.now();
        handoff_order()
            .into_iter()
            .map(|id| {
                let entry = setups.as_ref().and_then(|l| l.iter().find(|e| e.get("id").and_then(Value::as_str) == Some(id)));
                let (ready, why) = setup_state(id, entry);
                let (at_limit, reset_at) = if id == CLAUDE {
                    self.claude_limit(now)
                } else {
                    usage_limit(&self.providers.get(id).map(|p| p.usage()).unwrap_or(Value::Null))
                };
                AiState { id, ready, why, at_limit, reset_at }
            })
            .collect()
    }

    /// Every AI for teammates and the gallery, in the order Claude, Codex, Gemini, Grok: its state as `ai_states` sees
    /// it (one readiness check for the hand-off, huddles and teammates) with the models the kept probe lists. Can run =
    /// installed, signed in and not at its usage limit (`AiInfo::can_run`). Blocking, like `ai_states`.
    pub fn ai_infos(&self) -> Vec<AiInfo> {
        let states = self.ai_states();
        let setups: Option<Arc<Vec<Value>>> = self.catalog.get().and_then(|c| c.kept());
        self.infos_from(states, setups)
    }

    fn infos_from(&self, states: Vec<AiState>, setups: Option<Arc<Vec<Value>>>) -> Vec<AiInfo> {
        PROVIDER_IDS
            .iter()
            .filter_map(|id| states.iter().find(|s| s.id == *id))
            .map(|s| {
                let entry = setups.as_ref().and_then(|l| l.iter().find(|e| e.get("id").and_then(Value::as_str) == Some(s.id)));
                let models = match entry {
                    Some(_) => choice::models_of(entry),
                    // Not probed yet: Claude's own list needs no probe.
                    None if s.id == CLAUDE => crate::provider::catalog::claude_model_choices(None),
                    None => Vec::new(),
                };
                AiInfo { id: s.id, ready: s.ready, why: s.why.clone(), at_limit: s.at_limit, reset_at: s.reset_at.clone(), models }
            })
            .collect()
    }

    /// Whether AI `id` can run now: installed, signed in and not at its usage limit.
    pub fn can_run(&self, id: &str) -> bool {
        choice::can_run(&self.ai_infos(), id)
    }

    /// The first AI that can run, in the order Claude, Codex, Gemini, Grok (None when none can).
    pub fn first_ai_that_can_run(&self) -> Option<&'static str> {
        choice::first_can_run(&self.ai_infos())
    }

    /// The AI a board's huddle helpers use: its `huddleProvider` setting, or when that is empty the first AI that can
    /// run (Claude when none can). `board_pick(.., HUDDLE_AI)` still says Claude for an empty setting: huddle code
    /// asks here instead.
    pub fn huddle_ai(&self, slug: &str) -> &'static str {
        choice::huddle_ai(self.profile(slug).as_ref(), &self.ai_infos())
    }

    fn claude_limit(&self, now: f64) -> (bool, Option<String>) {
        let root = &self.root;
        let reset = ckanban_core::claude_accounts::full_until(root, now);
        (reset.is_some(), reset.map(ckanban_core::time::iso))
    }

    /// Why the ticket can't go to `to` now (status, words), None when it can. `from`: its chat's AI.
    pub fn handoff_refusal(&self, slug: &str, id: &str, from: &str, to: &str) -> Option<(u16, String)> {
        if !known_provider(to) {
            return Some((400, format!("\"{to}\" is not an AI. Use {}.", crate::provider::provider_help())));
        }
        if let Some(why) = in_use::refusal(to) {
            return Some((409, why));
        }
        if from == to {
            return Some((400, format!("This ticket's chat is already with {}.", provider_name(to))));
        }
        if self.is_running(slug, id) {
            return Some((409, format!("{} is working on this ticket right now: stop it first, then hand it to {}.", provider_name(from), provider_name(to))));
        }
        let state = self.ai_states().into_iter().find(|s| s.id == to)?;
        if !state.ready {
            return Some((409, format!("{} Set it up in Settings, then hand the ticket over.", state.why.unwrap_or_default())));
        }
        if state.at_limit {
            let when = state.reset_at.as_deref().and_then(ckanban_core::time::parse_date).map(|r| format!(" until {}", super::limit::clock_time(r, self.now()))).unwrap_or_default();
            return Some((409, format!("{} is at its usage limit{when}: pick another AI.", provider_name(to))));
        }
        None
    }

    /// `GET .../handoff`: the ticket's chat AI, whether it runs, what it used that only Claude has, and every AI's state.
    pub fn handoff_options(&self, slug: &str, id: &str) -> Result<Value, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let profile = self.profile(slug);
        let current = self.tickets.provider_of(slug, &t, profile.as_ref());
        let chat = conversation_provider(&t.json).map(str::to_string);
        // The AI whose limit pauses this ticket is at its limit, whatever its meter last said.
        let paused_on = (t.s("outcome") == Some("limit")).then(|| {
            let l = t.get("limit");
            let ai = l.and_then(|l| l.get("provider")).and_then(Value::as_str).unwrap_or(CLAUDE).to_string();
            let reset = l.and_then(|l| l.get("resetAt")).and_then(Value::as_str).map(str::to_string);
            (ai, reset)
        });
        let ais: Vec<Value> = self
            .ai_states()
            .into_iter()
            .filter(|s| !in_use::removed(s.id) && self.who(slug).is_none_or(|w| !w.personal))
            .map(|mut s| {
                if let Some((ai, reset)) = &paused_on
                    && ai == s.id
                    && !s.at_limit
                {
                    s.at_limit = true;
                    s.reset_at = reset.clone();
                }
                let mut v = s.to_json();
                v["current"] = Value::Bool(s.id == current);
                v
            })
            .collect();
        Ok(json!({
            "provider": current,
            "chat": chat,
            "running": self.is_running(slug, id),
            "paused": t.s("outcome") == Some("limit"),
            "uses": {
                "chrome": chrome_why(&t.json).or_else(|| used_chrome(&t.json).then_some("used")),
                "connections": t.is("usedConnections"),
            },
            "ais": ais,
        }))
    }

    /// The hand-off: the ticket's chat moves from its AI to `to` (see the module), who sits there by the AI's own name. A
    /// model or effort `to` knows stays. `start`: the new AI starts right away. Errors: no chat yet (400),
    /// `handoff_refusal`. Blocking.
    pub fn hand_off(&self, slug: &str, id: &str, to: &str, start: bool) -> Result<(Arc<Tk>, Value), RunError> {
        let t0 = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let Some(from) = conversation_provider(&t0.json).map(str::to_string) else {
            return Err(RunError { status: 400, message: format!("This ticket has no chat yet: pick {} in its settings instead.", provider_name(to)) });
        };
        if let Some((status, msg)) = self.handoff_refusal(slug, id, &from, to) {
            return Err(RunError { status, message: msg });
        }
        let ai = choice::ai_id(to).unwrap_or(CLAUDE);
        if self.who(slug).is_some_and(|w| w.personal) {
            return Err(RunError { status: 409, message: "Choose a teammate at the desk to hand over this ticket.".into() });
        }
        // Model names belong to one AI ("opus" means nothing to Codex): one the new AI doesn't know goes back to its default.
        let seat = Seat {
            model: t0.s("model").filter(|m| crate::tickets::norm::valid_model_for(to, m)).map(str::to_string),
            effort: t0.s("effort").filter(|e| crate::tickets::norm::valid_effort_for(to, e)).map(str::to_string),
            ..self.ai_seat(slug, ai)
        };
        if let Some(e) = self.visits_now(slug, id, &seat) {
            return Err(e);
        }
        self.reseat(slug, &t0, &seat, start)
    }

    /// `POST desk/carry`: `who` carries on at this desk. Every change of who sits there comes through `reseat`. A ticket
    /// with no chat yet just gets its new one, and starts when it was waiting to. In Planning it only hands over: the new
    /// one waits with the summary for Start work (decided here from the column, so an old page can't start it).
    pub fn carry(&self, slug: &str, id: &str, who: &str) -> Result<(Arc<Tk>, Value), RunError> {
        // `who` isn't deleted meanwhile.
        let team = self.team.get().cloned();
        let _n = team.as_ref().map(|t| t.naming());
        let t0 = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let seat = self.seat(slug, who)?;
        let now = self.seat_of(slug, &t0);
        if self.is_running(slug, id) {
            return Err(RunError::conflict(if now.who == seat.who { format!("{} already works at this desk.", self.mention(slug, &now.who)) } else { format!("{} is working at this desk right now: stop it first, then {} can carry on.", self.mention(slug, &now.who), self.mention(slug, &seat.who)) }));
        }
        if now.who == seat.who && now.ai == seat.ai {
            return Err(RunError::conflict(format!("{} already sits at this desk.", self.mention(slug, &seat.who))));
        }
        if let Some(e) = self.visits_now(slug, id, &seat) {
            return Err(e);
        }
        if let Some(b) = self.seat_blocked(slug, &seat, &self.look(), Some(&t0)) {
            return Err(RunError::conflict(format!("{} can't carry on now: {}.", self.mention(slug, &seat.who), b.why.trim_end_matches(", the run waits for it").trim_end_matches(", the run waits"))));
        }
        self.reseat(slug, &t0, &seat, t0.status != "planning")
    }

    /// Puts `seat` at the desk of `t0` (as the caller read it, its checks done): one write with the new conversation, the
    /// hand-off record and what Undo needs. `start`: the new one starts right away, with the messages that waited.
    /// Blocking: the summary asks git for the changed files, outside the board's choice.
    pub(super) fn reseat(&self, slug: &str, t0: &Tk, seat: &Seat, start: bool) -> Result<(Arc<Tk>, Value), RunError> {
        self.reseat_checked(slug, t0, seat, start, None)
    }

    pub(super) fn reseat_checked(&self, slug: &str, t0: &Tk, seat: &Seat, start: bool, chosen: Option<(&Seat, Option<&Value>)>) -> Result<(Arc<Tk>, Value), RunError> {
        let id = t0.id.as_str();
        if t0.s("workdir").is_some() && t0.s("sessionId").is_some() {
            return Err(RunError::conflict("This ticket began as a quick chat and stays with its teammate. Make a new ticket to give the work to someone else."));
        }
        let old = self.seat_of(slug, t0);
        let chat = conversation_provider(&t0.json).map(str::to_string);
        let (from, to) = (chat.clone().unwrap_or_else(|| old.ai.to_string()), seat.ai);
        let reason = if t0.s("outcome") == Some("limit") || desk::waits_to_start(t0) {
            "limit"
        } else if in_use::removed(&from) {
            "removed"
        } else {
            "choice"
        };
        let people = self.who(slug);
        let names = (if old.teammate.is_some() || old.ai == from { old.label(people.as_deref()) } else { provider_name(&from).to_string() }, seat.label(people.as_deref()));
        let summary = chat.is_some().then(|| self.handoff_summary_named(slug, t0, (&from, &names.0), (to, &names.1), reason));
        // Where its version history stands, so Undo can say what the new one changed. Asks git, so before the choice. A desk
        // nobody worked at yet and nobody starts at now has nothing to compare.
        let dir = if start || chat.is_some() { self.work_dir(slug, t0) } else { None };
        let head = dir.and_then(|d| super::guest::snap(&d, false).head);
        // A settings save may have spent time collecting the summary. Check the teammate again
        // after git, before taking the start lock. Carry and team removal handle naming themselves.
        let _n = chosen.and_then(|_| self.team.get()).map(|t| t.naming());
        if let Some((expected, _)) = chosen && self.seat(slug, &expected.who)? != *expected {
            return Err(RunError::conflict("The teammate changed. Reload before saving."));
        }
        // Then one decision: no run may start, and the ticket must still have the one the summary is about.
        let g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let sits = self.seat_of(slug, &t);
        if let Some((_, opening)) = chosen {
            super::desk::check_opening(&t, &sits, opening, false)?;
        }
        let same = t.s("sessionId") == t0.s("sessionId") && conversation_provider(&t.json).map(str::to_string) == chat && sits.who == old.who && sits.ai == old.ai;
        if let Some(e) = self.visits_now(slug, id, seat) {
            return Err(e);
        }
        if !same || (!start && t.json != t0.json) {
            return Err(RunError::conflict(format!("Someone else took over meanwhile: {} sits at this desk now.", self.mention(slug, &sits.who))));
        }
        if self.is_running(slug, id) {
            return Err(RunError::conflict(format!("{} is working on this ticket right now: stop it first, then hand it to {}.", names.0, names.1)));
        }
        let at = now_iso();
        let mut p = seat.fields();
        if chosen.is_some() {
            super::desk::keep_legacy_ultracode(&t, old.ai, to, &mut p);
        }
        p.insert("modelGone".into(), Value::Null);
        // One that waits for the online copy waits on, whoever sits there.
        let waits = t.is("waitsForAi") && !desk::waits_for_online(&t.json);
        if !start && t.status == "ready" && waits {
            p.extend(obj(json!({ "status": "review", "outcome": "stopped" })));
        }
        if waits {
            p.extend(obj(json!({ "waitsForAi": null, "lastActivity": null })));
        }
        let mut handoff = json!({ "from": from, "to": to, "at": at, "reason": reason });
        for (k, s) in [("fromTeammate", &old.teammate), ("toTeammate", &seat.teammate)] {
            if let Some(n) = s {
                handoff[k] = json!(n);
            }
        }
        let mut earlier: Vec<Value> = t.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let index = earlier.len();
        if let Some(summary) = &summary {
            let file = format!("handoff-{index}.md");
            std::fs::write(self.tickets.ticket_dir(slug, id).join(&file), summary).map_err(|e| RunError::other(format!("could not save the hand-off summary: {e}")))?;
            handoff["summaryFile"] = json!(file);
            if let Some(sid) = ts(&t, "sessionId") {
                earlier.push(json!({ "sessionId": sid, "endedAt": at, "provider": from, "handoff": handoff }));
            }
            p.extend(obj(json!({
                "conversationProvider": to,
                "sessionId": uuid(),
                "sessionStarted": false,
                "refineStarted": false,
                "freshSession": true,
                "freshAuto": null,
                "freshFromPlanning": null,
                "earlierSessions": earlier,
                "handoffPending": true,
            })));
        }
        if t.s("outcome") == Some("limit") {
            p.extend(obj(json!({ "outcome": if start { Value::Null } else { json!("stopped") }, "error": null, "limit": null })));
        }
        if to != CLAUDE && t.get("ultracode").is_some_and(|u| !u.is_null()) {
            p.insert("ultracode".into(), Value::Null);
        }
        p.insert(desk::UNDO.into(), super::desk::before(&t, &handoff, &old.who, &seat.who, head));
        if summary.is_some() {
            let why = if reason == "limit" { format!(" ({}'s usage limit)", provider_name(&from)) } else { String::new() };
            self.note(slug, id, &format!("Handed off from {} to {}{why}: {} starts a new chat with a summary of the work. The chat with {} stays on the ticket.", names.0, names.1, names.1, names.0));
        }
        let mut out = self.patch(slug, id, p)?;
        // The ticket is handed over: the chat start below takes its own decisions and a git snapshot (no lock across git).
        drop(g);
        if start && summary.is_some() {
            self.snap_for_go_on(slug, id, None);
            let _g = self.decide.lock();
            // Undo (or the user's own message, which starts the new one itself) may have come while the folder was saved.
            let now = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
            let last = now.get("earlierSessions").and_then(Value::as_array).and_then(|e| e.iter().rev().find_map(|e| e.get("handoff")?.get("at")?.as_str()));
            // By the hand-off, since an AI that names its own conversations changes `sessionId` when it starts.
            if now.s("sessionId") != out.s("sessionId") && last != Some(at.as_str()) {
                return Err(RunError::conflict(format!("This was undone meanwhile: {} sits at this desk.", self.mention(slug, &self.seat_of(slug, &now).who))));
            }
            // A message that came in between started the new one with the summary: it needs no second start, also when
            // that run has ended already.
            let started = self.is_running(slug, id) || now.is("sessionStarted");
            out = if started { now } else { self.go_on_with(slug, id, None, &handoff_text(&names.0))? };
        } else if start && out.status == "ready" {
            self.dispatch(slug);
            out = self.get(slug, id).unwrap_or(out);
        }
        if let Some(summary) = summary {
            handoff["summary"] = Value::String(summary);
            handoff["earlier"] = json!(index);
        }
        Ok((out, handoff))
    }

    /// The folder the ticket's work happens in.
    pub(super) fn work_dir(&self, slug: &str, t: &Tk) -> Option<std::path::PathBuf> {
        let own = ts(t, "workdir").or_else(|| ts(t, "worktree")).map(str::to_string);
        let dir = own.or_else(|| self.profile(slug)?.get("path").and_then(Value::as_str).map(str::to_string)).map(std::path::PathBuf::from)?;
        dir.is_dir().then_some(dir)
    }

    /// The summary a hand-off sends (see `SUMMARY_WORDS`): the ticket's title and goal, its last result, its status file,
    /// what is left (the card's note, open tasks), what only the old AI had, and the changed files; the user's last
    /// message too when it got no answer. Blocking: it reads the end of the run log, so call it with no lock held.
    pub fn handoff_summary(&self, slug: &str, t: &Tk, from: &str, to: &str, reason: &str) -> String {
        self.handoff_summary_named(slug, t, (from, provider_name(from)), (to, provider_name(to)), reason)
    }

    /// `handoff_summary` with the names to call both by (a teammate's handle and its AI).
    fn handoff_summary_named(&self, slug: &str, t: &Tk, (from, f): (&str, &str), (to, n): (&str, &str), reason: &str) -> String {
        let mut s = format!(
            "# Hand-off from {f}\nThis ticket was worked by {f} until now, when {}. You ({n}) take over in a new chat: you don't have {f}'s chat in mind, but can look things up in it with search_chat. This summary says where it stands. Look at the files before you change anything and continue from their current state; don't redo work that is already done.\n\n## Ticket\n{}\n",
            match reason {
                "limit" => format!("{f} reached its usage limit"),
                "removed" => format!("the user removed {} from the board's AIs", provider_name(from)),
                _ => "the user handed it to you".to_string(),
            },
            cap(&t.title, 60)
        );
        // Early: the summary is cut at its end.
        if let Some(m) = super::last_message::unanswered(&self.tickets.ticket_dir(slug, &t.id).join("activity.jsonl"), &super::board::queued_of(t)) {
            s.push_str(&format!("\n{}\n", m.section()));
        }
        let body = crate::runs::js::trim(&t.body);
        if !body.is_empty() {
            s.push_str(&format!("\n## Goal\n{}\n", cap(body, GOAL_WORDS)));
        }
        if let Some(p) = plan_lines(t, f) {
            s.push_str(&format!("\n## {f}'s plan\n{p}\n"));
        }
        let comments = self.comments(slug, &t.id);
        let last = comments.iter().rev().filter(|c| c.get("author").and_then(Value::as_str) == Some("ai")).filter_map(|c| c.get("text").and_then(Value::as_str)).find(|x| crate::index::run_result::is_result(x) && !NOT_RESULTS.iter().any(|n| crate::runs::js::trim(x).starts_with(n)));
        if let Some(l) = last.map(crate::runs::js::trim).filter(|l| !l.is_empty()) {
            s.push_str(&format!("\n## Last result\n{}\n", cap(l, RESULT_WORDS)));
        }
        let status = read_capped(&self.tickets.ticket_dir(slug, &t.id).join("outputs").join("status.md"));
        let status = crate::runs::js::trim(&status);
        if !status.is_empty() {
            s.push_str(&format!("\n## Where it stands (status.md)\n{}\n", cap(status, STATUS_WORDS)));
        }
        let report = read_capped(&self.tickets.ticket_dir(slug, &t.id).join("outputs").join("report.md"));
        let mut left = left_items(&LeftFrom { from: f, outcome: t.s("outcome"), last_result: last, body, status, report: &report });
        if let Some(note) = t.s("runNote").map(crate::runs::js::trim).filter(|x| !x.is_empty()) {
            left.push(format!("- Last step noted on the card: {}", cap(note, LEFT_WORDS)));
        }
        let list = self.tickets.list(slug);
        let open: Vec<String> = list.tickets.iter().filter(|c| (c.parent_id.as_deref() == Some(&t.id) || c.part_of.as_deref() == Some(&t.id)) && c.status != "done").map(|c| format!("- Task {}: {} ({})", c.id, c.title, c.status)).collect();
        let more = open.len().saturating_sub(TASKS_LISTED);
        left.extend(open.into_iter().take(TASKS_LISTED));
        if more > 0 {
            left.push(format!("- and {more} more open tasks"));
        }
        s.push_str("\n## What is left\n");
        s.push_str(&if left.is_empty() { "(not written down: work it out from the goal, the last result and the files)".to_string() } else { left.join("\n") });
        s.push('\n');
        let caps = self.providers.get(to).map(|p| p.capabilities()).unwrap_or_default();
        let mut only = Vec::new();
        if (chrome_why(&t.json).is_some() || used_chrome(&t.json)) && !caps.browser {
            only.push(format!("{f} used Claude in Chrome on this ticket; you can't. Do what you can without it and say in your result what still needs the browser."));
        }
        if t.is("usedConnections") && !caps.connections {
            only.push(format!("{f} used the board's Connections (claude.ai connectors) on this ticket; you can't. Say in your result what still needs them."));
        }
        if !only.is_empty() {
            s.push_str(&format!("\n## What {f} had that you don't\n{}\n", only.join("\n")));
        }
        let files = self.changed_files(slug, t);
        if !files.is_empty() {
            s.push_str(&format!("\n## Changed files ({})\n", files.len()));
            for p in files.iter().take(FILES_LISTED) {
                s.push_str(&format!("- {p}\n"));
            }
            if files.len() > FILES_LISTED {
                s.push_str(&format!("- and {} more\n", files.len() - FILES_LISTED));
            }
        }
        cap_chars(&cap_words(s.trim_end(), SUMMARY_WORDS), SUMMARY_WORDS * 8)
    }

    /// The files the ticket's work changed: its copy of the folder against where it started (names only), else the
    /// files its runs edited (the activity log's digest, read only past what it already read).
    fn changed_files(&self, slug: &str, t: &Tk) -> Vec<String> {
        if !t.is("workdir")
            && let Some(wt) = ts(t, "worktree")
        {
            let base = self.profile(slug).and_then(|p| p.get("baseBranch").and_then(Value::as_str).map(str::to_string)).filter(|b| !b.is_empty()).unwrap_or_else(|| "main".into());
            let dir = std::path::PathBuf::from(wt);
            let pr_base = t.get("pr").and_then(|p| p.get("base")).and_then(Value::as_str).map(str::to_string);
            let got = self.rt.block_on(async { tokio::time::timeout(std::time::Duration::from_secs(10), crate::git::diff::changed_files(&dir, &base, pr_base.as_deref())).await.ok().flatten() });
            if let Some(f) = got {
                return f;
            }
        }
        let file = self.tickets.ticket_dir(slug, &t.id).join("activity.jsonl");
        if !file.exists() {
            return Vec::new();
        }
        self.digests.get_now(&file).edited.clone()
    }

    /// The summary the next run's first prompt carries after a hand-off, while `handoffPending` is set.
    pub(super) fn pending_handoff(&self, slug: &str, t: &Tk) -> Option<String> {
        if !t.is("handoffPending") {
            return None;
        }
        let h = t.get("earlierSessions")?.as_array()?.iter().rev().find_map(|e| e.get("handoff"))?;
        let file = h.get("summaryFile").and_then(Value::as_str).filter(|f| !f.contains('/') && !f.contains(".."))?;
        std::fs::read_to_string(self.tickets.ticket_dir(slug, &t.id).join(file)).ok()
    }
}

/// The steps of the plan the old one wrote (`set_plan`) and where it stopped, so the new one carries on from the same
/// step and can say what was done before it. None: it wrote none.
pub fn plan_lines(t: &Tk, from: &str) -> Option<String> {
    let (at, n, words) = desk::steps(t)?;
    let items = t.get("runPlan")?.get("items")?.as_array()?;
    let s = |i: &Value, k: &str| i.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut k = 0;
    let lines: Vec<String> = items
        .iter()
        .map(|i| {
            let (text, state) = (s(i, "text"), s(i, "state"));
            if state == "dropped" {
                return format!("- (dropped) {text}");
            }
            k += 1;
            format!("{k}. [{}] {text}", match state.as_str() {
                "done" => "done",
                "doing" => "stopped here",
                _ => "not started",
            })
        })
        .collect();
    let open = items.iter().any(|i| matches!(s(i, "state").as_str(), "doing" | "todo"));
    let last = if open {
        format!("{from} stopped at step {at} of {n}: {words}. Write the same steps as your own plan (set_plan, the done ones as done), carry on from that step, and check what it left half done. If the user asks what {from} did, this list says it.")
    } else {
        format!("{from} had ticked every step off.")
    };
    Some(format!("{}\n\n{last}", lines.join("\n")))
}

/// What the summary's "What is left" is built from: things the ticket already has (no transcript).
pub struct LeftFrom<'a> {
    /// The old AI's name.
    pub from: &'a str,
    /// The ticket's `outcome` (how its last run ended).
    pub outcome: Option<&'a str>,
    /// The last run's result summary.
    pub last_result: Option<&'a str>,
    /// The ticket's description (its unchecked items and "Acceptance criteria").
    pub body: &'a str,
    /// outputs/status.md ("Next step", "Waiting on you").
    pub status: &'a str,
    /// outputs/report.md (a section about what is left or next).
    pub report: &'a str,
}

/// Unchecked items of the description listed in "What is left".
const UNCHECKED_LISTED: usize = 15;

/// "What is left", one "- " line each: how the last run ended, the status file's next step and what waits on the user,
/// the description's unchecked items and acceptance criteria, and the last report's section on what is left. Each part
/// is capped (`LEFT_WORDS`), so the whole stays bounded.
pub fn left_items(x: &LeftFrom) -> Vec<String> {
    let mut out = Vec::new();
    let said = x.last_result.map(crate::runs::js::trim).filter(|l| !l.is_empty()).map(|l| format!(": {}", cap(l.lines().next().unwrap_or(l), 60))).unwrap_or_default();
    match x.outcome {
        Some("limit") => out.push(format!("- {}'s last run stopped at its usage limit, maybe mid-step: pick up where the files leave off.", x.from)),
        Some("blocked") => out.push(format!("- The last run was blocked{said}")),
        Some("questions") => out.push(format!("- The last run waited for the user's answers{said}")),
        Some("error") => out.push(format!("- The last run ended with an error{said}")),
        Some("done") => out.push("- The last run reported its work done: check the goal and acceptance criteria against the files and finish what is missing.".into()),
        _ => {}
    }
    for (name, words) in [("Next step", "Next step (status.md)"), ("Waiting on you", "Waiting on the user (status.md)")] {
        if let Some(sec) = md_section(x.status, |h| h.eq_ignore_ascii_case(name)) {
            out.push(format!("- {words}: {}", cap(&one_line(&sec), LEFT_WORDS)));
        }
    }
    let unchecked: Vec<&str> = x.body.lines().map(str::trim).filter(|l| l.starts_with("- [ ]") || l.starts_with("* [ ]")).collect();
    for l in unchecked.iter().take(UNCHECKED_LISTED) {
        out.push(format!("- Not ticked yet: {}", cap(l[5..].trim(), 40)));
    }
    if unchecked.len() > UNCHECKED_LISTED {
        out.push(format!("- and {} more unticked items", unchecked.len() - UNCHECKED_LISTED));
    }
    if let Some(sec) = md_section(x.body, |h| h.to_ascii_lowercase().starts_with("acceptance")) {
        out.push(format!("- Acceptance criteria to meet: {}", cap(&one_line(&sec), LEFT_WORDS)));
    }
    if let Some(sec) = md_section(x.report, |h| {
        let h = h.to_ascii_lowercase();
        h.contains("left") || h.contains("next") || h.contains("todo") || h.contains("to do")
    }) {
        out.push(format!("- The last report says: {}", cap(&one_line(&sec), LEFT_WORDS)));
    }
    out
}

/// The text under the first markdown heading whose title (without its #s) passes `want`, up to the next heading of the
/// same or a higher level; None when there is none or it is empty.
fn md_section(md: &str, want: impl Fn(&str) -> bool) -> Option<String> {
    let level = |l: &str| {
        let n = l.bytes().take_while(|&b| b == b'#').count();
        (n > 0 && n <= 6 && l[n..].starts_with(' ')).then_some(n)
    };
    let mut lines = md.lines();
    let mut at = None;
    for l in lines.by_ref() {
        if let Some(n) = level(l)
            && want(l[n..].trim())
        {
            at = Some(n);
            break;
        }
    }
    let n = at?;
    let body: Vec<&str> = lines.take_while(|l| level(l).is_none_or(|m| m > n)).collect();
    let text = body.join("\n");
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// A section's lines joined into one ("a; b"), list marks dropped.
fn one_line(text: &str) -> String {
    text.lines().map(|l| l.trim().trim_start_matches(['-', '*']).trim()).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("; ")
}

/// The start of a regular file (not a link), at most `STATUS_BYTES`; "" when there is none.
fn read_capped(path: &std::path::Path) -> String {
    use std::io::Read;
    if !std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = std::fs::File::open(path).map(|f| f.take(STATUS_BYTES).read_to_end(&mut buf));
    String::from_utf8_lossy(&buf).into_owned()
}

/// A run event calls one of the account's claude.ai connectors (the board's Connections): only Claude has them.
pub fn calls_connection(ev: &Value) -> bool {
    if ev.get("type").and_then(Value::as_str) != Some("assistant") {
        return false;
    }
    let Some(Value::Array(content)) = ev.get("message").and_then(|m| m.get("content")) else { return false };
    content.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use") && b.get("name").and_then(Value::as_str).is_some_and(|n| n.starts_with("mcp__claude_ai_")))
}

pub use super::handoff_summary::handoff_view;

/// Teammates and the gallery read the AIs' states from the run loop.
impl crate::team::ai::AiSource for RunLoop {
    fn ais(&self) -> Vec<AiInfo> {
        self.ai_infos()
    }
    fn work(&self, ai: &str) -> crate::team::ai::Work {
        RunLoop::work(self, ai)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_words() {
        assert_eq!(cap_words("one two  three", 5), "one two  three");
        assert_eq!(cap_words("one two\nthree four", 2), "one two…");
        assert_eq!(word_count(&cap_words(&"w ".repeat(5000), SUMMARY_WORDS)), SUMMARY_WORDS);
        assert_eq!(cap_chars("héllo", 2), "hé…");
        assert_eq!(cap(&"x".repeat(100_000), 10).chars().count(), 81);
    }

    #[test]
    fn sees_a_connector_call() {
        let call = |name: &str| json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": name }] } });
        assert!(calls_connection(&call("mcp__claude_ai_Slack__send")));
        assert!(!calls_connection(&call("mcp__ckanban__set_note")));
        assert!(!calls_connection(&json!({ "type": "user" })));
    }

    #[test]
    fn what_is_left_comes_from_the_ticket() {
        let body = "Make a list.\n\n- [x] apples\n- [ ] pears\n\n## Acceptance criteria\n- three fruits\n- one per line\n\n## Open questions\nnone";
        let status = "# Where we are\n\n## Next step\n\nFix task: phone picker.\n\n## Waiting on you\n\n- answer the colour question\n";
        let report = "## Changed and why\nstuff\n## What is left\n- add bananas\n## Files\nfruits.md";
        let left = left_items(&LeftFrom { from: "Claude", outcome: Some("limit"), last_result: Some("half done"), body, status, report });
        assert_eq!(left, vec![
            "- Claude's last run stopped at its usage limit, maybe mid-step: pick up where the files leave off.",
            "- Next step (status.md): Fix task: phone picker.",
            "- Waiting on the user (status.md): answer the colour question",
            "- Not ticked yet: pears",
            "- Acceptance criteria to meet: three fruits; one per line",
            "- The last report says: add bananas",
        ]);
        let left = left_items(&LeftFrom { from: "Codex", outcome: Some("blocked"), last_result: Some("Needs the API key.\nMore."), body: "", status: "", report: "" });
        assert_eq!(left, vec!["- The last run was blocked: Needs the API key."]);
        assert!(left_items(&LeftFrom { from: "Codex", outcome: None, last_result: None, body: "", status: "", report: "" }).is_empty());
        // Bounded: a long section is capped, many unticked items are counted.
        let many = "- [ ] x\n".repeat(40);
        let left = left_items(&LeftFrom { from: "Codex", outcome: None, last_result: None, body: &many, status: &format!("## Next step\n{}", "w ".repeat(5000)), report: "" });
        assert!(word_count(&left[0]) <= LEFT_WORDS + 4);
        assert_eq!(left.len(), 1 + UNCHECKED_LISTED + 1);
        assert_eq!(handoff_text("Claude"), "Continue the work on this ticket. You take over from Claude: the hand-off summary sent with this message says where it stands.");
    }

    #[test]
    fn codex_comes_first() {
        assert_eq!(handoff_order(), vec!["codex", "claude", "gemini", "grok"]);
    }

    #[test]
    fn reads_a_limit_from_usage() {
        assert_eq!(usage_limit(&Value::Null), (false, None));
        let u = json!({ "limitReached": true, "windows": [
            { "full": true, "resetsAt": "2026-12-11T10:00:00.000Z" },
            { "full": false, "resetsAt": "2026-12-15T10:00:00.000Z" }
        ] });
        assert_eq!(usage_limit(&u), (true, Some("2026-12-11T10:00:00.000Z".into())));
        let u = json!({ "limitReached": true, "windows": [{ "full": false, "resetsAt": "2026-12-12T10:00:00.000Z" }] });
        assert_eq!(usage_limit(&u), (true, Some("2026-12-12T10:00:00.000Z".into())));
        assert_eq!(usage_limit(&json!({ "limitReached": false, "windows": [] })), (false, None));
    }

    #[test]
    fn setup_words() {
        assert_eq!(setup_state("codex", None), (true, None));
        assert_eq!(setup_state("codex", Some(&json!({ "installed": false }))).0, false);
        let (ok, why) = setup_state("grok", Some(&json!({ "installed": true, "signedIn": false })));
        assert_eq!((ok, why.as_deref()), (false, Some("Grok isn't signed in.")));
        assert_eq!(setup_state("claude", Some(&json!({ "installed": true, "signedIn": null }))), (true, None));
    }
}

pub fn chrome_why(ticket: &serde_json::Map<String, Value>) -> Option<&'static str> {
    let picks = ticket.get("browsers").and_then(Value::as_array);
    if picks.into_iter().flatten().any(|p| p.get("kind").and_then(Value::as_str) == Some("chrome")) {
        return Some("browser");
    }
    ticket.get("chrome").and_then(Value::as_str).is_some_and(|c| !c.is_empty()).then_some("browser")
}
pub fn used_chrome(ticket: &serde_json::Map<String, Value>) -> bool {
    ticket.get("usedChrome").is_some_and(|v| !v.is_null() && v != &Value::Bool(false))
}

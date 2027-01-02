//! The write routes in board mode (R2a), as `src/api/` answers them: a ticket's create (`tickets-list.ts` POST),
//! change and delete (`tickets.ts`), move (`ticket-actions.ts`), comments and the chat's cards (`ticket-cards.ts`),
//! snooze and seen (`ticket-info.ts`), the board routes (`profiles.ts`, in `profiles.rs`), attachments, avatars and
//! snippets. Answers are JSON; the server masks saved keys in their text, as Bun's `json()` does.
//!
//! Blocking: `Writes::answer` runs on the blocking pool (file writes, `git status`, the user check), and calls the
//! async hooks of later steps with `writer::block`.

use std::path::PathBuf;
use std::sync::Arc;

use ckanban_core::DataDir;
use ckanban_core::jsnum::truthy;
use serde_json::{Map, Value, json};

use super::files::{self, js_string};
use super::hooks::{BoardHooks, SelfMove};
use super::huddle_gate;
use super::norm::{STATUSES, TICKET_KINDS, effort_help_for, model_help_for, strings, valid_effort_for, valid_model_for};
use crate::provider::{conversation_provider, known_provider, provider_help, resolve_provider};
use super::rights::{Caller, Rights, Who, is_manager, split_run};
use super::sent_ids::{self, Sent};
use super::writer::{Refusal, Tickets, bad, block, now};
use crate::api::SessionInfo;
use crate::index::Reads;
use crate::index::attention::ticket_attention;
use crate::index::family::feature_root;
use crate::index::routes::{param, path_parts};
use crate::index::text::js_trim;
use crate::index::ticket::Tk;
use crate::index::view::schedule_ids;
use crate::runloop::live_pass::Live;
use crate::team::own_board;

/// Huddles a start closes once the move's checks pass, and the note they close with.
type HuddleCloses = (Vec<String>, Option<&'static str>);

pub const RUN_HEADER: &str = "x-ckanban-run";
pub const HUDDLE_HEADER: &str = "x-ckanban-huddle-agent";
pub const SOURCE_HEADER: &str = "x-ckanban-source";
/// A remote agent's name, percent-encoded: set by the daemon's own `/mcp` endpoint on the board calls its tools make
/// (the key holder never sends headers to the board itself). It only names who did something; it grants nothing.
pub const AGENT_HEADER: &str = "x-ckanban-agent";

/// `SNOOZE_MS` and `SNOOZE_FOREVER` in `src/helper/attention.ts`.
const SNOOZE_HOURS: f64 = 24.0;
const SNOOZE_FOREVER: &str = "9999-12-31T23:59:59.000Z";

/// A request the write routes may answer.
pub struct Req {
    pub method: String,
    pub path: String,
    pub query: String,
    /// `x-ckanban-run` when sent and not empty.
    pub run: Option<String>,
    /// A teammate beside the ticket's own run: in its huddle (`x-ckanban-huddle-agent` sent) or visiting its chat.
    pub huddle: bool,
    /// The run or chat of this board the caller was proven to be (`rust/src/board_mode.rs`, `identify`).
    pub live: Option<Live>,
    pub source: Option<String>,
    /// A remote agent's name (`AGENT_HEADER`, decoded) when one of its tool calls sent this request.
    pub agent: Option<String>,
    pub agent_id: Option<String>,
    /// The content type before any `;`, trimmed, lowercase.
    pub content_type: String,
    pub file_name: Option<String>,
    pub body: Vec<u8>,
    /// `userOnly`'s check of the caller (blocking): the user's own browser, not a run or another program.
    pub user: Arc<dyn Fn() -> bool + Send + Sync>,
    /// The user from any place of theirs (blocking): their browser or phone, or a program on this Mac the board didn't
    /// start (their terminal); never a run, a job or anything they started, whatever its headers say
    /// (`guard::from_user`). For what a terminal may change too, such as which AI works a ticket.
    pub from_user: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Req {
    /// Not the user: a board run, or a remote agent (`agent`: its tool calls through the board's `/mcp` address).
    /// Every "the user's call, not a run's" check tests this, so a remote agent's key never has rights a run lacks.
    pub fn not_user(&self) -> bool {
        self.run.is_some() || self.agent.is_some()
    }

    /// The user themselves: not a run or chat, a huddle seat, a remote agent, or a Claude session outside the board.
    pub fn users_own(&self) -> bool {
        !self.not_user() && !self.huddle && self.live.is_none() && !self.source.as_deref().is_some_and(|s| s.starts_with("outside"))
    }

    /// Who is asking, for `Who::rights`.
    pub fn caller(&self) -> Caller<'_> {
        Caller { run: self.run.as_deref(), agent: self.agent.as_deref(), huddle: self.huddle, live: self.live.as_ref() }
    }

    /// Never the user and not a working run or chat of this board: a remote agent, or somebody who only says it is a
    /// run or a huddle teammate.
    pub fn stranger(&self) -> bool {
        self.agent.is_some() || (self.live.is_none() && (self.run.is_some() || self.huddle))
    }

    /// Refuses a stranger; the user (from anywhere) and every working run or chat of this board pass.
    pub fn no_strangers(&self, what: &str) -> Result<(), Refusal> {
        if self.stranger() { Err(stranger_refusal(what)) } else { Ok(()) }
    }

    /// A run or chat that showed its pass.
    pub fn proven(&self) -> bool {
        self.live.as_ref().is_some_and(Live::proven)
    }

    /// A working run or chat of this board, or the user as `check` finds them (blocking). A caller that only names a run
    /// is checked like the same program without the name.
    pub fn live_or(&self, what: &str, check: &dyn Fn() -> bool) -> Result<(), Refusal> {
        if !self.stranger() && (self.proven() || check()) { Ok(()) } else { Err(stranger_refusal(what)) }
    }

    /// What a run does to its own ticket (its note, checklist, follow-up, files): the ticket's own run passes also just
    /// after it ended. `identify` let such an unproven name through only from the user's own terminal, so this gives it
    /// nothing the user lacks.
    pub fn own_or_live(&self, slug: &str, id: &str, what: &str) -> Result<(), Refusal> {
        if self.agent.is_none() && self.own_run(slug, id) { Ok(()) } else { self.no_strangers(what) }
    }

    /// The ticket's own run (not a teammate beside it).
    pub fn own_run(&self, slug: &str, id: &str) -> bool {
        !self.huddle && self.run.as_deref() == Some(format!("{slug}/{id}").as_str())
    }
}

/// An answer.
pub enum Reply {
    Json(u16, Value),
    Empty(u16),
    /// A stored file with its headers.
    File(PathBuf, Vec<(String, String)>),
}

/// The system's words for a full disk, in the board's own.
fn plain_words(msg: &str) -> String {
    msg.replace(&std::io::Error::from_raw_os_error(libc::ENOSPC).to_string(), "No space left on the disk")
}

fn err((status, msg): Refusal) -> Reply {
    Reply::Json(status, json!({ "error": plain_words(&msg) }))
}

/// Saves a board's keys from a key box (`passes.saveBoardKeys`, the server's pass store): the names saved.
pub type SaveKeys = Arc<dyn Fn(&str, &[(String, Option<Value>, Value)]) -> Result<Vec<String>, Refusal> + Send + Sync>;

/// Keys a colleague filled in on a shared ticket, in the server's pass store. `mark` names the box they came from.
pub trait ColleagueKeys: Send + Sync {
    /// Saves them for the board, only when it has none of these names yet: checked and saved under one lock.
    fn add(&self, slug: &str, mark: &str, keys: &[(String, Option<Value>, Value)]) -> Result<Vec<String>, KeyBoxRefusal>;
    /// Takes out the keys of a box that still have the value it gave them. The names that have another one now stay.
    fn remove(&self, slug: &str, mark: &str) -> Result<Vec<String>, Refusal>;
}

/// Why a colleague's keys weren't saved.
#[derive(Debug, PartialEq)]
pub enum KeyBoxRefusal {
    NotOpen,
    Answered,
    /// The board has these already: nothing was saved.
    Taken(Vec<String>),
    /// These values don't look like a key: nothing was saved.
    Unlike(Vec<String>),
    No(u16, String),
}

impl From<Refusal> for KeyBoxRefusal {
    fn from((status, msg): Refusal) -> KeyBoxRefusal {
        KeyBoxRefusal::No(status, msg)
    }
}

/// A box's place in the pass store.
fn box_mark(id: &str, uuid: &str) -> String {
    format!("{id}/{uuid}")
}

/// The names a key box asks for, each with its label.
fn asked_keys(ask: &Value) -> Vec<(String, Value)> {
    let list = ask.get("keys").and_then(Value::as_array).into_iter().flatten();
    list.filter_map(|k| Some((k.get("envName")?.as_str()?.to_string(), k.get("label").cloned().unwrap_or(Value::Null)))).collect()
}

/// The page keeps the ticket and its id (503 is no refusal).
fn still_saving() -> Refusal {
    (503, "This ticket is still being saved. Try again in a moment.".into())
}

/// `userOnly`'s refusal text.
pub fn user_only_refusal(what: &str) -> Refusal {
    (
        403,
        format!(
            "{what} is for the user only, from the board in a browser: a board run, a check script or another program can't do it. Ask the user to do it in the board."
        ),
    )
}

/// The refusal for a caller that is neither the user nor a working run or chat of this board.
pub fn stranger_refusal(what: &str) -> Refusal {
    (403, format!("{what} works only from the user's own browser or from a run or chat of this board that is working now. This request came from neither, for example from a browser an AI drives. Ask the user to do it in the board."))
}

/// Whether the write routes answer this request (method and path only); the rest goes on (to Bun).
pub fn wanted(method: &str, path: &str) -> bool {
    let Some(parts) = path_parts(path) else { return false };
    let p: Vec<&str> = parts.iter().map(String::as_str).collect();
    match (method, p.as_slice()) {
        ("POST", ["attachments"]) | ("GET", ["attachments", _]) | ("GET", ["attachments", _, "info"]) => true,
        ("PUT", ["avatars", _, "teammate"]) | ("GET", ["avatars"]) | ("PUT" | "DELETE", ["avatars", _]) | ("PUT", ["avatars", "claude" | "codex" | "gemini" | "grok", "name"]) => true,
        ("GET" | "POST", ["snippets"]) | ("PATCH" | "DELETE", ["snippets", _]) => true,
        ("GET", ["sent-messages" | "always-ok"]) | ("DELETE", ["always-ok", _]) => true,
        ("POST", ["tickets", "lookup"]) => true,
        ("POST" | "PUT", ["profiles"]) | ("PATCH" | "DELETE", ["profiles", _]) => true,
        ("POST", ["profiles", _, "tickets"]) | ("PATCH" | "DELETE", ["profiles", _, "tickets", _]) => true,
        ("GET", ["profiles", _, "tickets", _, "move-check" | "runs-on"]) => true,
        ("POST", ["profiles", _, "tickets", _, "move" | "seen"]) => true,
        ("GET" | "POST", ["profiles", _, "tickets", _, "comments"]) => true,
        ("POST" | "DELETE", ["profiles", _, "tickets", _, "snooze"]) => true,
        ("POST", ["profiles", _, "tickets", _, "key-cards" | "connect-cards", _]) => true,
        ("DELETE", ["profiles", _, "tickets", _, "key-cards", _]) => true,
        (m, ["profiles", _, "tickets", _, rest @ ..]) if crate::families::routes::wanted(m, rest) => true,
        (m, ["profiles", _, "tickets", _, rest @ ..]) if super::upper_routes::runloop_wanted(m, rest) => true,
        (m, ["profiles", _, "tickets", _, rest @ ..]) if super::upper_routes::chat_wanted(m, rest) => true,
        (m, ["profiles", _, "tickets", _, rest @ ..]) if super::upper_routes::chat_extras_wanted(m, rest) => true,
        ("GET", ["profiles", _, "commands" | "working"]) | ("GET", ["profiles", _, "new-tickets", _]) => true,
        ("PUT", ["profiles", _, "tickets", _, "automation-cards" | "squad-cards" | "teammate-cards" | "closed-forms" | "schedule-delete-cards" | "helper-rule-cards" | "proposal-cards" | "idea-cards", _]) => {
            true
        }
        ("DELETE", ["profiles", _, "tickets", _, "closed-forms", _]) => true,
        _ => false,
    }
}

pub struct Writes {
    pub tickets: Arc<Tickets>,
    pub reads: Arc<Reads>,
    pub sessions: Arc<dyn SessionInfo>,
    pub save_keys: SaveKeys,
    /// Key boxes being saved right now ("<board>/<ticket>/<box>").
    in_flight: parking_lot::Mutex<std::collections::HashSet<String>>,
    /// Where a colleague's keys go, once the server has made it.
    colleague_keys: std::sync::OnceLock<Arc<dyn ColleagueKeys>>,
    /// Families, plans and the feature status (R2b), once board mode has made them.
    families: std::sync::OnceLock<Arc<crate::families::Families>>,
    /// The run loop (R7a): chat, queue, stop, limits, follow-ups.
    runs: std::sync::OnceLock<Arc<dyn super::upper_routes::RunRoutes>>,
    /// Say it simpler and the Context panel (R7b).
    chat_extras: std::sync::OnceLock<Arc<dyn super::upper_routes::ExtrasRoutes>>,
    /// The helper (P1a): the user opened a ticket (its reminders stop); true when a reminder was pending.
    opened: std::sync::OnceLock<Opened>,
    /// The helper: which urgent questions of a ticket are open now, by their identity.
    urgent: std::sync::OnceLock<UrgentNow>,
}

/// `notifier.opened(slug, id)`; the third argument is true for the page's own automatic "seen" (`{ auto: true }`).
pub type Opened = Arc<dyn Fn(&str, &str, bool) -> bool + Send + Sync>;
pub type UrgentNow = Arc<dyn Fn(&str, &str) -> Vec<String> + Send + Sync>;

/// `body(req)`: the JSON body; 400 when it isn't JSON.
fn body(req: &Req) -> Result<Value, Refusal> {
    serde_json::from_slice::<Value>(&req.body).map(ckanban_core::jsnum::normalize).map_err(|_| bad("invalid JSON body"))
}

/// `(await body(req)) ?? {}` as an object (anything else reads as no fields, like property reads on it).
pub fn body_obj(req: &Req) -> Result<Map<String, Value>, Refusal> {
    Ok(match body(req)? {
        Value::Object(m) => m,
        _ => Map::new(),
    })
}

impl Writes {
    pub fn new(tickets: Arc<Tickets>, reads: Arc<Reads>, sessions: Arc<dyn SessionInfo>, save_keys: SaveKeys) -> Writes {
        Writes { tickets, reads, sessions, save_keys, in_flight: Default::default(), colleague_keys: Default::default(), families: Default::default(), runs: Default::default(), chat_extras: Default::default(), opened: Default::default(), urgent: Default::default() }
    }

    pub fn set_colleague_keys(&self, k: Arc<dyn ColleagueKeys>) {
        let _ = self.colleague_keys.set(k);
    }

    /// The chat extras (R7b): their routes answer from them.
    pub fn set_chat_extras(&self, x: Arc<dyn super::upper_routes::ExtrasRoutes>) {
        let _ = self.chat_extras.set(x);
    }

    /// R2b's families: the family routes answer from them, and a run's ticket is placed in its feature.
    pub fn set_families(&self, f: Arc<crate::families::Families>) {
        let _ = self.families.set(f);
    }

    /// The run loop (R7a): its routes answer from it.
    pub fn set_runs(&self, r: Arc<dyn super::upper_routes::RunRoutes>) {
        let _ = self.runs.set(r);
    }

    /// The helper's `opened` (P1a): opening a ticket stops its reminders.
    pub fn set_opened(&self, f: Opened) {
        let _ = self.opened.set(f);
    }

    pub fn set_urgent(&self, f: UrgentNow) {
        let _ = self.urgent.set(f);
    }

    /// `view(profile, t)` for the run loop's routes.
    pub fn view_pub(&self, slug: &str, t: &Tk) -> Value {
        self.view(slug, t)
    }
    /// The ticket's view now (null when it is gone).
    pub fn view_now_pub(&self, slug: &str, id: &str) -> Value {
        self.view_now(slug, id)
    }

    fn hooks(&self) -> Arc<dyn BoardHooks> {
        self.tickets.hooks()
    }

    /// A move that starts the ticket's work while it hosts a live huddle (`huddle_gate`): Err(409) holds it, Ok is
    /// the huddles to close (and why) once the move's other checks pass (`close_for_start`, just before the update).
    /// `closeHuddle: true` closes every live huddle, unless a hand-in waits; `confirmParallel: true`
    /// starts anyway.
    fn huddle_gate(&self, req: &Req, slug: &str, id: &str, b: &Map<String, Value>) -> Result<Result<HuddleCloses, Reply>, Refusal> {
        let by_claude = req.not_user() || req.huddle;
        let close_all = match b.get("closeHuddle") {
            None | Some(Value::Null | Value::Bool(false)) => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return Err(bad("closeHuddle must be true or false")),
        };
        if close_all {
            req.no_strangers("Closing a huddle to start the work")?;
        }
        let hooks = self.hooks();
        if close_all {
            let live = hooks.live_huddles(slug, id);
            // The box may have shown before the hand-in came in: it would be lost with the close.
            if let Some(h) = live.iter().find(|h| h.hand_in_waiting) {
                return Ok(Err(Reply::Json(409, huddle_gate::body(h, &huddle_gate::hand_in_message(h)))));
            }
            return Ok(Ok((live.into_iter().map(|h| h.id).collect(), None)));
        }
        if !req.stranger() && b.get("confirmParallel") == Some(&Value::Bool(true)) {
            return Ok(Ok(Default::default()));
        }
        let h = match huddle_gate::finished_ids(&*hooks, slug, id) {
            Ok(ids) => return Ok(Ok((ids, Some(huddle_gate::FINISHED_WHY)))),
            Err(h) => h,
        };
        if by_claude {
            return Ok(Err(Reply::Json(409, huddle_gate::body(&h, &huddle_gate::run_message(&h)))));
        }
        // Only the user's browser can answer the box; other programs start as before (closing nothing).
        if req.source.as_deref() == Some("ui") {
            return Ok(Err(Reply::Json(409, huddle_gate::body(&h, &huddle_gate::user_message(&h)))));
        }
        Ok(Ok(Default::default()))
    }

    /// The huddles `huddle_gate` cleared for closing, closed now that the move passed its checks.
    fn close_for_start(&self, slug: &str, (ids, why): &HuddleCloses) -> Result<(), Refusal> {
        huddle_gate::close_each(&*self.hooks(), slug, ids, *why).map_err(|(hid, e)| (409, format!("couldn't close huddle {hid}: {e}")))
    }

    fn who(&self) -> Who<'_> {
        Who { tickets: &self.tickets, hooks: self.hooks() }
    }

    fn root(&self) -> PathBuf {
        self.tickets.root.clone()
    }

    fn profile(&self, slug: &str) -> Option<Map<String, Value>> {
        DataDir::new(self.root()).work_profile(slug).map(|p| p.record.0)
    }

    /// `view(profile, t)`: the ticket as the board shows it.
    pub fn view(&self, slug: &str, t: &Tk) -> Value {
        let p = self.profile(slug).unwrap_or_default();
        let list = self.tickets.list(slug);
        Value::Object(self.reads.viewer.view(slug, &p, &list, &self.reads.index.people(slug), t, &*self.reads.live))
    }

    fn view_now(&self, slug: &str, id: &str) -> Value {
        match self.tickets.get(slug, id) {
            Some(t) => self.view(slug, &t),
            None => Value::Null,
        }
    }

    /// `Tickets::run_choice` of a ticket, with what the call that made it picked (`picked`: "model", "effort").
    fn runs_on(&self, slug: &str, id: &str, picked: &Map<String, Value>) -> Value {
        let Some(t) = self.tickets.get(slug, id) else { return Value::Null };
        let mut v = self.tickets.run_choice(slug, &t, self.profile(slug).as_ref());
        if !picked.is_empty() {
            v["picked"] = picked.keys().cloned().collect::<Vec<_>>().into();
        }
        v
    }

    fn user_only(&self, req: &Req, what: &str) -> Result<(), Refusal> {
        if req.not_user() || req.huddle || !(req.user)() { Err(user_only_refusal(what)) } else { Ok(()) }
    }

    /// The answer; None when this isn't one of these routes (it goes on to Bun).
    pub fn answer(&self, req: &Req) -> Option<Reply> {
        let reply = self.answer_route(req)?;
        Some(self.after_user_act(req, reply))
    }

    /// The user acted on the ticket themselves (`snooze::acts`): its snooze is over, also in the answer they get.
    fn after_user_act(&self, req: &Req, reply: Reply) -> Reply {
        let Reply::Json(status @ 200..300, v) = reply else { return reply };
        let parts = path_parts(&req.path).unwrap_or_default();
        let p: Vec<&str> = parts.iter().map(String::as_str).collect();
        let v = match p.as_slice() {
            ["profiles", slug, "tickets", id, rest @ ..]
                if req.users_own() && super::snooze::acts(&req.method, rest) && self.tickets.end_snooze_by_user(slug, id) && v["id"] == **id && v.get("snooze").is_some() =>
            {
                self.view_now(slug, id)
            }
            _ => v,
        };
        Reply::Json(status, v)
    }

    fn answer_route(&self, req: &Req) -> Option<Reply> {
        if !wanted(&req.method, &req.path) {
            return None;
        }
        let Some(parts) = path_parts(&req.path) else { return Some(err(bad("malformed URL"))) };
        let p: Vec<&str> = parts.iter().map(String::as_str).collect();
        let m = req.method.as_str();
        Some(match p[0] {
            "attachments" => self.attachments(req, &p),
            "avatars" => self.avatars(req, &p),
            "snippets" => self.snippets(req, &p),
            "sent-messages" | "always-ok" => self.sent_messages(req, &p).unwrap_or_else(err),
            "tickets" => match body(req) {
                Ok(b) => {
                    let (status, v) = crate::index::lookup::answer(&self.reads.index, &b);
                    Reply::Json(status, v)
                }
                Err(e) => err(e),
            },
            _ => {
                if p.len() == 1 && m == "PUT" {
                    return Some(super::board_order::save(self, req).unwrap_or_else(err));
                }
                if p.len() == 1 {
                    return Some(super::profiles::create(self, req).unwrap_or_else(err));
                }
                let slug = p[1];
                // A board is a folder under profiles/: a name that leaves it (`..`, a slash) is never one.
                if slug.is_empty() || slug == "." || slug == ".." || slug.contains('/') || slug.contains('\0') || self.profile(slug).is_none() {
                    return Some(err((404, format!("board {slug} not found"))));
                }
                if p.len() == 2 {
                    return Some(super::profiles::routes(self, req, slug).unwrap_or_else(err));
                }
                if p.len() == 3 {
                    if p[2] == "working" {
                        return Some(super::profiles::working(self, slug));
                    }
                    if p[2] == "commands" {
                        return Some(super::upper_routes::board_commands(&self.profile(slug).unwrap_or_default()));
                    }
                    return Some(self.create_once(req, slug).unwrap_or_else(err));
                }
                if p[2] == "new-tickets" {
                    return Some(self.new_ticket_known(slug, p[3]).unwrap_or_else(err));
                }
                let id = p[3];
                let Some(ticket) = self.tickets.get(slug, id) else {
                    return Some(err((404, format!("ticket {id} not found"))));
                };
                if super::upper_routes::runloop_wanted(m, &p[4..]) {
                    return Some(match self.runs.get() {
                        Some(r) => r.clone().runloop_answer(self, req, slug, id, &p[4..]).unwrap_or_else(err),
                        None => err((503, "the board is still starting; try again in a moment".into())),
                    });
                }
                if super::upper_routes::chat_wanted(m, &p[4..]) {
                    return Some(match self.runs.get() {
                        Some(r) => r.clone().chat_answer(self, req, slug, id, &p[4..]).unwrap_or_else(err),
                        None => err((503, "the board is still starting; try again in a moment".into())),
                    });
                }
                if super::upper_routes::chat_extras_wanted(m, &p[4..]) {
                    return Some(match self.chat_extras.get() {
                        Some(x) => x.answer(req, slug, id, &p[4..]).unwrap_or_else(err),
                        None => err((503, "the board is still starting; try again in a moment".into())),
                    });
                }
                if crate::families::routes::wanted(m, &p[4..]) {
                    return Some(match self.families.get() {
                        Some(f) => crate::families::routes::answer(f, req, slug, id, &p[4..]).unwrap_or_else(err),
                        None => err((404, "not found".into())),
                    });
                }
                let r = match (m, p.get(4).copied()) {
                    ("PATCH", None) => self.patch(req, slug, id),
                    ("DELETE", None) => self.delete(req, slug, id),
                    ("GET", Some("move-check")) => {
                        let reason = self.tickets.check_move(slug, &ticket).err().map(|(reason, _)| reason);
                        Ok(Reply::Json(200, json!({ "reason": reason })))
                    }
                    ("GET", Some("runs-on")) => Ok(Reply::Json(200, self.runs_on(slug, id, &Map::new()))),
                    (_, Some("move")) => self.move_to(req, slug, id),
                    (_, Some("comments")) => self.comments(req, slug, id),
                    (_, Some("snooze")) => self.snooze(req, slug, id),
                    (_, Some("seen")) => self.seen(req, slug, id),
                    (_, Some(card)) => self.card(req, slug, id, card, p[5]),
                    _ => Err((404, "not found".into())),
                };
                r.unwrap_or_else(err)
            }
        })
    }

    // ---- Tickets ----

    /// The user's page repeats a new ticket's `requestId` when the answer to its first try never came: that id makes
    /// one ticket, and a repeat gets it back.
    fn create_once(&self, req: &Req, slug: &str) -> Result<Reply, Refusal> {
        let page = req.source.as_deref() == Some("ui") && !req.not_user() && !req.huddle && req.live.is_none();
        let b = if page { body_obj(req)? } else { Map::new() };
        let claim = match self.new_ticket_claim(slug, b.get("requestId").and_then(Value::as_str)) {
            Sent::New(claim) => claim,
            Sent::Before(before) => {
                let Some(t) = self.tickets.get(slug, before.ticket()) else {
                    return Err((410, "This ticket was made, but it isn't on this board any more: it was deleted or moved. Save again to make a new one.".into()));
                };
                let mut v = self.view(slug, &t);
                before.mark(&mut v);
                return Ok(Reply::Json(200, v));
            }
            Sent::Busy => return Err(still_saving()),
        };
        let made = self.create(req, slug)?;
        if let Reply::Json(_, v) = &made
            && let Some(id) = v["id"].as_str()
        {
            claim.accepted(Some(("ticket", id)));
        }
        Ok(made)
    }

    /// `GET /api/profiles/:p/new-tickets/:id`: whether that `requestId` made a ticket (`ticket` null: gone since). Waits
    /// while it is being made.
    fn new_ticket_known(&self, slug: &str, id: &str) -> Result<Reply, Refusal> {
        if !sent_ids::is_id(id) {
            return Err(bad("id must be a UUID"));
        }
        Ok(Reply::Json(200, match self.new_ticket_claim(slug, Some(id)) {
            Sent::New(_) => json!({ "made": false }),
            Sent::Before(before) => json!({ "made": true, "ticket": self.tickets.get(slug, before.ticket()).map(|t| t.id.clone()) }),
            Sent::Busy => return Err(still_saving()),
        }))
    }

    /// Also a copy of a ticket, and a new automation (`requestId` there).
    pub fn new_ticket_claim(&self, slug: &str, id: Option<&str>) -> Sent {
        sent_ids::claim(self.root().join("profiles").join(slug).join(sent_ids::NEW_TICKETS), id)
    }

    /// `POST /api/profiles/:p/tickets`.
    fn create(&self, req: &Req, slug: &str) -> Result<Reply, Refusal> {
        let mut b = body_obj(req)?;
        let mut title = js_trim(&js_string(b.get("title"), "")).to_string();
        let sent = |k: &str| !matches!(b.get(k), None | Some(Value::Null));
        // A picture without a title: it gets a name for now. A typed title or a link wins over the picture.
        let picture = match b.get("fromPicture") {
            None | Some(Value::Null) | Some(Value::Bool(false)) => false,
            Some(Value::Bool(true)) => title.is_empty() && !sent(super::from_link::FIELD),
            Some(_) => return Err(bad("fromPicture must be true or false")),
        };
        if picture {
            title = super::from_link::PICTURE.into();
        }
        if title.is_empty() {
            return Err(bad("title is required"));
        }
        let from_run = req.run.as_deref().map(split_run);
        let want_main = b.get("main") == Some(&Value::Bool(true));
        if !matches!(b.get("main"), None | Some(Value::Null) | Some(Value::Bool(_))) {
            return Err(bad("main must be true or false"));
        }
        let who = self.who();
        // A remote agent never makes a main ticket.
        if want_main && req.agent.is_some() && from_run.is_none() {
            return Err((403, "a remote agent can't create main tickets (leave out main)".into()));
        }
        if want_main {
            if truthy(b.get("parentId")) {
                return Err(bad("a main ticket isn't part of a plan: leave out parentId (use partOf to make it a sub-feature)"));
            }
            if truthy(b.get("sessionId")) {
                return Err(bad("a main ticket can't be made from a linked session: leave out sessionId"));
            }
        } else if !matches!(b.get("gather"), None | Some(Value::Null)) {
            return Err(bad("gather only works with main: true (use gather_tickets to add tickets to an existing feature)"));
        }
        // A ticket the user made from a link or a picture alone: the teammate reads it first, on one plain ticket.
        let link = match b.get(super::from_link::FIELD) {
            None | Some(Value::Null) if !picture => None,
            _ if req.not_user() || req.huddle || want_main || ["partOf", "parentId", "sessionId"].iter().any(|k| truthy(b.get(*k))) => {
                let what = if picture { "fromPicture" } else { "fromLink" };
                return Err(bad(format!("{what} is only for a new ticket the user makes on its own")));
            }
            _ if picture => Some(super::from_link::picture(&js_string(b.get("body"), "")).map_err(bad)?),
            u => Some(super::from_link::field(u.unwrap_or(&Value::Null), &title, &js_string(b.get("body"), "")).map_err(bad)?),
        };
        let mut gather: Option<Vec<(String, Option<String>)>> = None;
        if want_main && !matches!(b.get("gather"), None | Some(Value::Null)) {
            let Some(Value::Array(items)) = b.get("gather") else { return Err(bad("gather must list { id, group } entries")) };
            let text = |v: Option<&Value>| v.and_then(Value::as_str).map(js_trim).filter(|s| !s.is_empty()).map(str::to_string);
            gather = Some(items.iter().filter_map(|x| text(x.get("id")).map(|id| (id, text(x.get("group"))))).collect());
        }
        let rights = who.rights(req.caller(), slug, None)?;
        let mut part_of = b.get("partOf").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        if let Some(po) = &part_of
            && self.tickets.get(slug, po).is_none()
        {
            return Err(bad(format!("ticket {po} not found (partOf)")));
        }
        let mut part_of_via = match (&part_of, &from_run) {
            (Some(po), Some((rs, rid))) if rs == slug && rid == po => Some("chat"),
            _ => None,
        };
        let own_run = match &from_run {
            Some((rs, rid)) if rs == slug && !rid.is_empty() && !req.huddle => self.tickets.get(slug, rid),
            _ => None,
        };
        // Where a run's ticket went instead of the partOf it asked for, and why: told to the run in the reply.
        let mut placed: Vec<String> = Vec::new();
        // A remote agent (a key through /mcp) is held to the same places as a run, with no own feature of its own.
        if let (Some(asked), true, false) = (part_of.clone(), from_run.is_some() || rights.agent.is_some(), want_main) {
            use crate::families::rules::{MAX_LEVEL, fit_parent, groups_of, is_feature};
            use crate::index::family::feature_root;
            let all = self.tickets.list(slug);
            let top = feature_root(&all, &asked);
            // From a run, partOf is any ticket of the run's own feature, or another open feature's top or group.
            let own_family = own_run.as_ref().is_some_and(|o| top.is_some() && feature_root(&all, &o.id) == top);
            let feature = top.is_some_and(|t| is_feature(&all, all.at(t)) && (all.at(t).id == asked || groups_of(&all, &all.at(t).id).into_iter().any(|g| all.at(g).id == asked)));
            if part_of_via.is_none() && !own_family && !feature {
                (part_of, part_of_via) = match &own_run {
                    Some(o) => (Some(o.id.clone()), Some("chat")),
                    None => (None, None),
                };
                let to = own_run.as_ref().map(|o| format!("under this run's own ticket {}", o.id)).unwrap_or_else(|| "to the top level".into());
                let whose = if from_run.is_some() { "this run's own feature or " } else { "" };
                placed.push(format!("partOf {asked} isn't in {whose}an open feature's top ticket or group, so the ticket went {to} instead."));
            }
            if let Some(po) = part_of.clone() {
                let fit = fit_parent(&all, &po);
                if fit != po {
                    let title = all.get(&fit).map(|t| t.title.clone()).unwrap_or_default();
                    placed.push(format!("Under {po} it would be more than {MAX_LEVEL} levels deep, so it went under {fit} (\"{title}\") instead."));
                    part_of_via = if own_run.as_ref().is_some_and(|o| o.id == fit) { Some("chat") } else { None };
                    part_of = Some(fit);
                }
            }
        }
        // A plain ticket's own active run making a card part of itself (partOfThisTicket on its own board): the ticket
        // becomes a main ticket, so the card is its task like any main ticket's (hidden from the board, its questions
        // and result in this chat). Only a ticket in no feature: one inside a feature already hands its cards to that
        // feature's main ticket below. A partOf the run can't use lands here too (it went under the run's own ticket).
        // Planning chats, teammates beside the run, remote agents and other boards never get here. Only decided here: `main: true` is
        // written right before the card is made, once every check below passed.
        let mut promote: Option<Arc<Tk>> = None;
        if !want_main
            && part_of_via == Some("chat")
            && from_run.as_ref().is_some_and(|(rs, rid)| self.hooks().run_state(rs, rid).chat_mode.as_deref() != Some("refine"))
            && let (Some(o), Some(r)) = (&own_run, &rights.runner)
            && r.id == o.id
            && part_of.as_deref() == Some(o.id.as_str())
            && !is_manager(o)
            && !o.tool
            && self.tickets.main_of(slug, o).is_none()
        {
            let mut j = o.json.clone();
            j.insert("main".into(), true.into());
            promote = Some(Arc::new(Tk::from_json(j, o.corrupt)));
        }
        // A ticket a run makes inside its own main ticket's family is a tool ticket of the nearest ticket above it that
        // runs steps (a group or round, else the main ticket).
        let mut step_of: Option<Arc<Tk>> = promote.clone();
        if let (None, false, Some(po), Some(o)) = (&promote, want_main, &part_of, &own_run)
            && rights.planner.as_ref().is_none_or(|p| is_manager(p))
        {
            use crate::families::rules::{MAX_LEVEL, level_of};
            let all = self.tickets.list(slug);
            if let Some(at) = self.tickets.get(slug, po) {
                let main = self.tickets.main_of(slug, &at);
                if let Some(main) = main.filter(|m| self.tickets.main_of(slug, o).is_some_and(|om| om.id == m.id)) {
                    let mut pick = main.clone();
                    let mut cur = Some(at.clone());
                    let mut n = 0;
                    while let Some(c) = cur.filter(|c| c.id != main.id && n < 50) {
                        if is_manager(&c) && level_of(&all, &c.id) < MAX_LEVEL {
                            pick = c.clone();
                            break;
                        }
                        cur = c.parent_link().and_then(|(p, _)| all.get(p).cloned());
                        n += 1;
                    }
                    if pick.id != o.id {
                        placed.push(format!("It is a tool ticket of {} (\"{}\"): the board starts it on its own and its result goes there.", pick.id, pick.title));
                    }
                    step_of = Some(pick);
                }
            }
        }
        let planner = if want_main { None } else { step_of.clone().or_else(|| rights.planner.clone()) };
        let runner = rights.runner.clone().or_else(|| if want_main { rights.planner.clone() } else { None });
        let mut status = b.get("status").and_then(Value::as_str).filter(|s| STATUSES.contains(s)).unwrap_or("backlog").to_string();
        let mut mode = if b.get("mode").and_then(Value::as_str) == Some("auto") && link.is_none() { "auto" } else { "interview" }.to_string();
        let mut parent_id = b.get("parentId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let plan_key = b.get("planKey").and_then(Value::as_str).map(js_trim).filter(|s| !s.is_empty()).map(str::to_string);
        let depends_on = strings(b.get("dependsOn"));
        let needs = strings(b.get("needs"));
        let tags = strings(b.get("tags"));
        if parent_id.is_some() && planner.is_none() {
            return Err(bad(
                "a ticket can't be created under another one: planned tickets are retired. Create it on its own (a new ticket is a main ticket that splits its work into tasks), or with partOf to put it in a feature",
            ));
        }
        if let Some(pl) = &planner {
            let list = self.tickets.list(slug);
            let kids: Vec<&Arc<Tk>> = list.direct_tasks(&pl.id).collect();
            let missing: Vec<&String> = depends_on
                .iter()
                .flatten()
                .filter(|d| !kids.iter().any(|k| k.id == **d || k.get("planKey").and_then(Value::as_str) == Some(d.as_str())))
                .collect();
            if !missing.is_empty() {
                let names: Vec<&str> = missing.iter().map(|s| s.as_str()).collect();
                return Err(bad(format!("unknown dependency {}: use a sibling's ticket id or key", names.join(", "))));
            }
            parent_id = Some(pl.id.clone());
            status = "backlog".into();
            mode = "auto".into();
        }
        let tool = planner.is_some();
        // A model or effort a main ticket names counts for this one task (`task_seat` checks it); an empty one names none.
        if tool {
            b.retain(|k, v| !((k == "model" || k == "effort") && v.as_str().is_some_and(|s| s.trim().is_empty())));
        }
        if let Some(pid) = &parent_id
            && self.tickets.get(slug, pid).is_none()
        {
            return Err(bad(format!("parent ticket {pid} not found")));
        }
        let kind = match b.get("kind") {
            None | Some(Value::Null) => None,
            Some(Value::String(k)) if TICKET_KINDS.contains(&k.as_str()) => Some(k.clone()),
            Some(_) => return Err(bad(format!("kind must be one of {}", TICKET_KINDS.join(", ")))),
        };
        // `teammate`: who sits at the new ticket's desk. Its AI, model and effort come with it; a model or
        // effort the body names still wins, unless it came with another `provider` and the teammate's AI doesn't know it
        // (a named teammate's AI wins over `provider`). A task (tool ticket) always gets somebody, worked out now
        // (`task_who`): the teammate or AI the body names, else the board's "Who does tasks" row, else a copy of whoever
        // is at the desk.
        // A teammate it names isn't deleted between the check and the save (`Team::naming`). Schedules make their tickets
        // through the writer, under their own lock, so this never waits inside one.
        let team = self.tickets.team().cloned();
        let _naming = team.as_ref().map(|t| t.naming());
        let named = match b.get("teammate") {
            None | Some(Value::Null) => None,
            Some(Value::String(n)) if n.trim().is_empty() => None,
            Some(Value::String(n)) => Some(n.as_str()),
            Some(_) => return Err(bad("teammate must be a teammate's name")),
        };
        let own_ai = provider_param(&b)?;
        // Resolve before model validation. A linked chat or a planned task already has its own seat.
        let defaults = team.as_ref().filter(|_| named.is_none() && own_ai.is_none() && planner.is_none() && !truthy(b.get("sessionId"))).map(|t| t.who(slug));
        let roster = team.as_ref().map(|t| t.who(slug));
        let named = if let Some(w) = roster.as_ref().filter(|w| w.personal && planner.is_none()) {
            if truthy(b.get("sessionId")) {
                if own_ai.as_deref().is_some_and(|p| p != "claude") {
                    return Err(bad("A linked Claude conversation keeps its owner"));
                }
                let id = named.ok_or_else(|| (409, "Choose a teammate for this conversation.".into()))?;
                if w.choice(id).is_none_or(|r| r["provider"] != "claude") {
                    return Err(bad("Choose a teammate using Claude Code."));
                }
                Some(id)
            } else {
                let id = match (named, own_ai.as_deref()) {
                    (Some(n), _) => n.trim().trim_start_matches('@'),
                    (_, Some(_)) => return Err((409, "Choose a teammate by ID.".into())),
                    _ => w.starter().ok_or_else(|| (409, "Choose a saved teammate in Team".into()))?,
                };
                let r = w.choice(id).ok_or_else(|| (404, "Choose an available teammate".into()))?;
                if own_ai.as_deref().is_some_and(|a| r["provider"] != a) {
                    return Err((409, "The teammate changed Agent. Reload Team.".into()));
                }
                Some(id)
            }
        } else {
            named.or_else(|| defaults.as_ref()?.starter())
        };
        let profile = self.profile(slug);
        let seat = match (&planner, named) {
            (Some(pl), _) => {
                let text = |k: &str| b.get(k).and_then(Value::as_str);
                let ask = super::task_who::TaskAsk { kind: kind.as_deref(), teammate: named, provider: own_ai.as_deref(), model: text("model"), effort: text("effort") };
                Some(self.tickets.task_seat(slug, pl, profile.as_ref(), ask)?)
            }
            (None, Some(n)) => Some(self.hooks().seat_fields(slug, n)?),
            (None, None) => None,
        };
        let from_seat = |k: &str| seat.as_ref().and_then(|s| s.get(k)).and_then(Value::as_str).map(str::to_string);
        let provider = match from_seat("provider").filter(|_| named.is_some()) {
            Some(p) => {
                if own_ai.as_deref().is_some_and(|a| a != p) {
                    let knows = |k: &str, ok: fn(&str, &str) -> bool| b.get(k).and_then(Value::as_str).is_some_and(|v| ok(&p, v));
                    let (model, effort) = (knows("model", valid_model_for), knows("effort", valid_effort_for));
                    b.retain(|k, _| !(k == "model" && !model || k == "effort" && !effort));
                }
                Some(p)
            }
            // Before setup (no teammate, no AI picked anywhere) a ticket means Claude only where Claude can run.
            None => own_ai.or_else(|| from_seat("provider")).or_else(|| {
                if planner.is_some() || truthy(b.get("sessionId")) { None } else { self.tickets.ai_before_setup(slug, profile.as_ref()) }
            }),
        };
        let board_ai = profile.as_ref().and_then(|p| p.get("provider")).and_then(Value::as_str);
        let ai = provider.clone().unwrap_or_else(|| resolve_provider(None, None, None, board_ai).to_string());
        check_model_effort(&b, &ai)?;
        // What the call itself names for a task: a repeated call is the same task only when these match too.
        let picked: Map<String, Value> = ["model", "effort"].iter().filter(|_| tool).filter_map(|k| b.get(*k).filter(|v| v.is_string()).map(|v| (k.to_string(), v.clone()))).collect();
        let model = b.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).or(from_seat("model"));
        let effort = b.get("effort").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).or(from_seat("effort"));
        let run_ticket = match &from_run {
            Some((rs, rid)) if rs == slug && !rid.is_empty() && !req.huddle => self.tickets.get(slug, rid),
            _ => None,
        };
        let raised_by = run_ticket.as_ref().and_then(|r| {
            r.get("scheduleId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| json!({ "scheduleId": s, "ticketId": r.id }))
        });
        self.tickets.look_create(req.live.as_ref(), slug, &title)?;
        let starts = starts_run(Some(&status));
        let started_by = if starts { who.start_by(req.caller(), slug, None, req.agent_id.as_deref())? } else { None };
        let session = b.get("sessionId").filter(|v| truthy(Some(v))).cloned();
        let main = want_main || (link.is_none() && from_run.is_none() && rights.agent.is_none() && parent_id.is_none() && part_of.is_none() && session.is_none());
        let main_ticket = promote.clone().or_else(|| planner.as_ref().and_then(|pl| self.tickets.main_of(slug, pl)));
        let start_from = if tool {
            main_ticket.as_ref().filter(|m| truthy(m.get("worktree"))).and_then(|m| m.get("branch").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string))
        } else {
            None
        };
        let mut input = Map::new();
        input.insert("title".into(), title.clone().into());
        input.insert("body".into(), js_string(b.get("body"), "").into());
        input.insert("status".into(), if session.is_some() && planner.is_none() { "backlog".into() } else { status.clone().into() });
        input.insert("mode".into(), mode.into());
        let put_opt = |input: &mut Map<String, Value>, k: &str, v: Option<String>| {
            if let Some(v) = v {
                input.insert(k.into(), v.into());
            }
        };
        put_opt(&mut input, "parentId", parent_id.clone());
        put_opt(&mut input, "planKey", plan_key);
        for (k, v) in [("dependsOn", &depends_on), ("needs", &needs), ("tags", &tags)] {
            if let Some(v) = v {
                input.insert(k.into(), json!(v));
            }
        }
        if let Some(po) = part_of.clone().filter(|_| !tool) {
            input.insert("partOf".into(), po.into());
            if let Some(via) = part_of_via {
                input.insert("partOfVia".into(), via.into());
            }
        }
        if let Some(r) = raised_by {
            input.insert("raisedBy".into(), r);
        }
        put_opt(&mut input, "kind", kind);
        put_opt(&mut input, "provider", provider);
        put_opt(&mut input, "model", model);
        put_opt(&mut input, "effort", effort);
        // Written as they are (`NewTicket::extra`): checked by `seat_fields` and `task_seat`.
        let mut seated: Map<String, Value> = super::task_who::EXTRA.iter().filter_map(|k| seat.as_ref()?.get(*k).filter(|v| !v.is_null()).map(|v| (k.to_string(), v.clone()))).collect();
        if let Some(by) = started_by {
            seated.insert("startedBy".into(), by);
        }
        if let Some(p) = parent_id.as_deref().or(part_of.as_deref())
            && !self.tickets.look_makes(req.live.as_ref(), slug, p)
        {
            seated.insert(crate::team::look::OUT.into(), true.into());
        }
        if let Some(l) = &link {
            seated.insert(super::from_link::FIELD.into(), l.clone());
        }
        if !seated.is_empty() {
            input.insert(super::writer::EXTRA_FIELDS.into(), Value::Object(seated));
        }
        if main {
            input.insert("main".into(), true.into());
        }
        if tool {
            input.insert("tool".into(), true.into());
            input.insert(super::writer::PICKED.into(), Value::Object(picked.clone()));
        }
        put_opt(&mut input, "startFrom", start_from);
        put_opt(&mut input, "remoteAgent", req.agent.clone().filter(|_| from_run.is_none()));
        if let Some(o) = &promote {
            let mut p = Map::new();
            p.insert("main".into(), true.into());
            self.tickets.patch(slug, &o.id, p)?;
        }
        let t = match self.tickets.create_with(slug, input, true) {
            Ok((t, true)) => {
                // A crash can leave just the task. Reconcile through the same
                // guarded pass as restart, without un-parking a finished main.
                if t.status == "backlog" && let Some(f) = self.families.get() {
                    f.advance_plans(slug);
                }
                let mut out = self.view_now(slug, &t.id);
                out["reused"] = true.into();
                self.tickets.handed_out(req.live.as_ref(), slug, &t.id);
                out["runsOn"] = self.runs_on(slug, &t.id, &picked);
                return Ok(Reply::Json(200, out));
            }
            Ok((t, false)) => t,
            Err((s, e)) => {
                // No task was made: the ticket goes back to a plain one, as it was before this call.
                if let Some(o) = &promote {
                    let mut p = Map::new();
                    p.insert("main".into(), Value::Null);
                    let _ = self.tickets.patch(slug, &o.id, p);
                }
                return Err((if s == 500 { 500 } else { 400 }, e));
            }
        };
        if let Some(o) = &promote {
            self.tickets.note(slug, &o.id, &format!("Became a main ticket: its run made \"{title}\" as part of it, so that card runs as its task and reports here."));
        }
        let tid = t.id.clone();
        if let Some(pl) = &planner {
            self.tickets.note(slug, &tid, &format!("Tool ticket of {} (\"{}\").", pl.id, pl.title));
        }
        let mut plan_paused = false;
        if let Some(pl) = &planner {
            let top = main_ticket.clone().unwrap_or_else(|| pl.clone());
            plan_paused = self.tickets.get(slug, &top.id).and_then(|x| x.get("plan").and_then(|p| p.get("state")).and_then(Value::as_str).map(|s| s == "paused")).unwrap_or(false);
            plan_paused = self.hooks().new_step(slug, &pl.id, pl.main) || plan_paused;
        }
        if !rights.by.is_empty() {
            self.tickets.note(slug, &tid, &format!("Created {}.", rights.by));
        } else if let Some(r) = &runner {
            self.tickets.note(slug, &tid, &format!("Created {}.", Who::by_run(r)));
        }
        if let (Some(via), Some(po)) = (part_of_via, &part_of)
            && via == "chat"
        {
            let ptitle = self.tickets.get(slug, po).map(|p| p.title.clone()).unwrap_or_default();
            self.tickets.note(slug, &tid, &format!("Linked as part of {po} (\"{ptitle}\"), the ticket whose chat created it."));
        }
        let mut gathered: Option<Value> = None;
        if let Some(items) = gather.filter(|g| !g.is_empty()) {
            let new_group = b.get("newGroup").and_then(Value::as_str);
            gathered = Some(match block(self.hooks().gather(slug, &tid, &items, new_group)) {
                Ok(v) => v,
                Err(e) => json!({
                    "gathered": [], "movedUp": [],
                    "skipped": items.iter().map(|(id, _)| json!({ "id": id, "reason": e })).collect::<Vec<_>>(), "group": null,
                }),
            });
        }
        // A link says nothing yet about which feature it belongs to.
        if from_run.is_none() && parent_id.is_none() && part_of.is_none() && link.is_none() {
            self.hooks().suggest_parent(slug, &tid);
        }
        if let Some(sid) = session.filter(|_| planner.is_none()) {
            let linked = block(self.hooks().link_session(slug, &tid, &js_string(Some(&sid), "")));
            let r = linked.and_then(|()| {
                let mut p = Map::new();
                p.insert("status".into(), status.clone().into());
                self.tickets.update(slug, &tid, &p, true).map(|_| ()).map_err(|(_, e)| e)
            });
            if let Err(e) = r {
                let _ = self.tickets.delete(slug, &tid);
                return Err(bad(e));
            }
        }
        let mut out = match self.view_now(slug, &tid) {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        if let Some(g) = gathered {
            out.insert("gather".into(), g);
        }
        if plan_paused {
            out.insert("planPaused".into(), true.into());
        }
        if tool {
            out.insert("runsOn".into(), self.runs_on(slug, &tid, &picked));
        }
        if !placed.is_empty() {
            out.insert("note".into(), placed.join(" ").into());
        }
        self.tickets.handed_out(req.live.as_ref(), slug, &tid);
        Ok(Reply::Json(201, Value::Object(out)))
    }

    /// `PATCH /api/profiles/:p/tickets/:id`.
    /// The Changes tab's sent line comments (`review`, the user's whole list) and Claude's or the user's answers to
    /// them (`reviewAnswers`, from the ticket's own run or the user). Each goes alone in the body.
    fn patch_review(&self, req: &Req, slug: &str, id: &str, b: &Map<String, Value>) -> Result<Reply, Refusal> {
        if b.len() != 1 {
            return Err(bad("send review or reviewAnswers on its own"));
        }
        let mut unknown = Vec::new();
        let t = if let Some(list) = b.get("review") {
            req.no_strangers("Changing the sent line comments")?;
            let list = super::review::clean_review(list).map_err(bad)?;
            let mut p = Map::new();
            p.insert("review".into(), list);
            self.tickets.patch(slug, id, p)?
        } else {
            req.own_or_live(slug, id, "Answering a ticket's line comments")?;
            let answers = super::review::parse_answers(&b["reviewAnswers"]).map_err(bad)?;
            self.tickets.update_with(slug, id, |fm| {
                let (list, miss) = super::review::apply_answers(fm.get("review"), &answers);
                unknown = miss;
                let mut p = Map::new();
                p.insert("review".into(), list);
                Ok(p)
            })?
        };
        let mut v = match self.view(slug, &t) {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        if !unknown.is_empty() {
            v.insert("reviewUnknown".into(), json!(unknown));
        }
        Ok(Reply::Json(200, Value::Object(v)))
    }

    fn patch(&self, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
        let mut b = body_obj(req)?;
        for k in ["status", "sawStatus"] {
            if let Some(st) = b.get(k).filter(|v| !v.is_null())
                && !st.as_str().is_some_and(|s| STATUSES.contains(&s))
            {
                return Err(bad(format!("invalid {k} {}", js_string(Some(st), ""))));
            }
        }
        let saw = b.shift_remove("sawStatus").filter(Value::is_string);
        let target = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        // A tap on the Chat page counts only for the question it stood under.
        if let Some(asked) = b.shift_remove("answers").filter(|v| !v.is_null()) {
            let asked = asked.as_str().ok_or_else(|| bad("answers must be a question's id"))?;
            let live = &*self.reads.live;
            let session = target.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
            let shown = saw.as_ref().and_then(Value::as_str).unwrap_or(&target.status);
            let asked = if shown == target.status { asked } else { "" };
            if let Some(no) = crate::index::reply_here::moved_on(&target, session.as_ref(), live.running(slug, id), Some(asked)) {
                return Err(no);
            }
        }
        // Before the huddle question: a repeated start has nothing to ask.
        if super::start::repeated(saw.as_ref(), b.get("status"), &target.status) {
            for k in super::start::START_FIELDS {
                b.shift_remove(k);
            }
            // Nothing else to save (the last two only answer the start's question): the ticket as it is.
            if b.keys().all(|k| k == "confirmParallel" || k == "closeHuddle") {
                return Ok(Reply::Json(200, self.view(slug, &target)));
            }
        }
        let own = req.own_run(slug, id);
        if b.contains_key("review") || b.contains_key("reviewAnswers") {
            return self.patch_review(req, slug, id, &b);
        }
        // The run's ask_questions: from now the user answers this ticket itself (`Tk::with_you`).
        if b.get("askedUser") == Some(&Value::Bool(true)) {
            if !own || b.len() != 1 {
                return Err(bad("askedUser comes alone, from the ticket's own run"));
            }
            let t = self.tickets.update_with(slug, id, |_| Ok(Map::from_iter([("askedUserAt".to_string(), now().into())])))?;
            return Ok(Reply::Json(200, self.view(slug, &t)));
        }
        let only_own = !b.is_empty() && b.keys().all(|k| k == "suggestedTags");
        let status_in = b.get("status").and_then(Value::as_str);
        // One session: the ticket's own run asks for it alone (applied when the run ends); the user sends it with the
        // move from Planning to Ready (a proposal card's start), applied before the status is written.
        let one_session = match b.get("oneSession") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return Err(bad("oneSession can only be true")),
        };
        if one_session && own {
            if b.len() != 1 {
                return Err(bad("send oneSession on its own"));
            }
            self.hooks().request_one_session(slug, id).map_err(|e| (409, e))?;
            let mut v = match self.view(slug, &target) {
                Value::Object(m) => m,
                _ => Map::new(),
            };
            v.insert("oneSession".into(), "requested".into());
            return Ok(Reply::Json(200, Value::Object(v)));
        }
        if one_session {
            req.no_strangers("Making a ticket run as one session")?;
        }
        if one_session && status_in != Some("ready") {
            return Err(bad("oneSession goes with status \"ready\" (starting the work)"));
        }
        // Start work pressed on the page (only it says what it showed) with no design settled: what else was sent is
        // saved, and the ticket's teammate settles the design instead of the user reading an error.
        let mut settle = None;
        let who = self.who();
        let mut started_by = if starts_run(status_in) && status_in != Some(target.status.as_str()) && !own {
            Some(who.start_by(req.caller(), slug, Some(id), req.agent_id.as_deref())?)
        } else {
            None
        };
        if matches!(status_in, Some("ready" | "in_progress")) {
            // The design may come with the same request: an own move, or the page's "Apply & start work".
            let mut plan = target.clone();
            if own || saw.is_some() {
                if let Some(title) = b.get("title").and_then(Value::as_str) {
                    Arc::make_mut(&mut plan).title = title.into();
                }
                if let Some(body) = b.get("body").and_then(Value::as_str) {
                    Arc::make_mut(&mut plan).body = body.into();
                }
            }
            // Naming this run without its pass cannot borrow a permission from it.
            let preview = if own && !req.proven() { Some(&None) } else { started_by.as_ref() };
            super::start::preview_starter(&mut plan, preview);
            if let Err(why) = self.tickets.check_start_asked(slug, &plan) {
                if saw.is_none() || target.tool || self.tickets.check_design(slug, &plan).is_ok() {
                    return Err(bad(why));
                }
                started_by = None;
                settle = Some(why);
                for k in super::start::START_FIELDS {
                    b.shift_remove(k);
                }
            }
        }
        // A run's own move to Ready waits for its reply to end (`apply_self_move` closes a finished huddle then); a
        // huddle that still holds the start refuses it now, so Claude hears why.
        let deferred = own_move(req.run.as_deref(), req.huddle, slug, id, &b);
        if matches!(deferred, Some("ready" | "in_progress"))
            && !matches!(target.status.as_str(), "ready" | "in_progress")
            && let Err(reply) = self.huddle_gate(req, slug, id, &b)?
        {
            return Ok(reply);
        }
        if deferred == Some("ready") || deferred == Some("in_progress") {
            let body = b.get("body").and_then(Value::as_str).unwrap_or(&target.body);
            if matches!(target.status.as_str(), "planning" | "backlog")
                && let Some(why) = super::from_link::start_refusal(&target.json, body, who.user_picked(slug, id))
            {
                // A permitted run may pick the step. It still has to record its scope.
                if !req.proven() || self.tickets.look_permit(slug, &target).is_none() {
                    return Err((409, why.into()));
                }
                if let Some(scope) = super::from_link::start_refusal(&target.json, body, true) {
                    return Err((409, scope.into()));
                }
            }
        }
        let rights = if own && only_own { Rights::default() } else { who.rights(req.caller(), slug, Some(&target))? };
        let mut patch = Map::new();
        for k in ["dependsOn", "needs", "tags", "suggestedTags"] {
            if let Some(v) = strings(b.get(k)) {
                patch.insert(k.into(), json!(v));
            }
        }
        if let Some(extra) = strings(b.get("addTags")) {
            if patch.contains_key("tags") {
                return Err(bad("use tags to replace the list or addTags to extend it"));
            }
            patch.insert("addTags".into(), json!(extra));
        }
        match b.get("parentId") {
            Some(Value::Null) => {
                patch.insert("parentId".into(), Value::Null);
            }
            None => {}
            Some(_) => return Err(bad("parentId can only be cleared (null); use adopt to add a ticket to a plan")),
        }
        if let Some(po) = b.get("partOf")
            && !po.is_null()
            && !po.as_str().is_some_and(|s| !s.is_empty())
        {
            return Err(bad("partOf must be a ticket id or null"));
        }
        if b.get("parentSuggestion").is_some_and(|v| !v.is_null()) {
            return Err(bad("parentSuggestion can only be cleared (null)"));
        }
        if b.get("showOnBoard").is_some_and(|v| !v.is_boolean()) {
            return Err(bad("showOnBoard must be true or false"));
        }
        let link_only = !b.is_empty() && b.keys().all(|k| k == "partOf" || k == "parentSuggestion" || k == "showOnBoard");
        if let Some(mo) = b.get("mode").and_then(Value::as_str).filter(|m| *m == "auto" || *m == "interview") {
            patch.insert("mode".into(), mo.into());
        }
        for k in ["expectedBody", "title", "body"] {
            if let Some(Value::String(s)) = b.get(k) {
                patch.insert(k.into(), s.clone().into());
            }
        }
        if patch.contains_key("title") && super::from_link::on(&target.json) {
            // Its own run: the message came when the run started. Another ticket's: the user asked there just now.
            let asked = req.live.as_ref().is_some_and(|l| who.user_asked_run(&l.board, &l.id));
            let at = if own && asked { target.get("runStartedAt").cloned() } else { asked.then(|| now().into()) };
            if let Some(at) = at {
                patch.insert(super::writer::TITLE_ASKED.into(), at);
            }
        }
        if deferred.is_none() && truthy(b.get("status")) {
            patch.insert("status".into(), b["status"].clone());
            // Looked at again under the start's lock (`update_guarded`): the same start may be on its way.
            if let Some(saw) = saw {
                patch.insert(super::start::SAW.into(), saw);
            }
        }
        let working = |s: Option<&str>| matches!(s, Some("ready" | "in_progress"));
        let new_status = patch.get("status").and_then(Value::as_str).map(str::to_string);
        let mut huddle_closes = HuddleCloses::default();
        if working(new_status.as_deref()) && !working(Some(&target.status)) {
            match self.huddle_gate(req, slug, id, &b)? {
                Ok(c) => huddle_closes = c,
                Err(r) => return Ok(r),
            }
        }
        if let Some(o) = b.get("order").filter(|o| o.is_number()) {
            patch.insert("order".into(), o.clone());
        }
        if b.get("notice") == Some(&Value::Null) {
            patch.insert("notice".into(), Value::Null);
        }
        if let Some(v) = b.get("pinned") {
            if !v.is_boolean() {
                return Err(bad("pinned must be true or false"));
            }
            patch.insert("pinned".into(), v.clone());
        }
        if one_session {
            patch.insert("oneSession".into(), true.into());
        }
        if let Some(v) = b.get("freshChat") {
            if !v.is_boolean() {
                return Err(bad("freshChat must be true or false"));
            }
            patch.insert("freshChat".into(), v.clone());
        }
        if let Some(v) = b.get("tracking") {
            if !v.is_boolean() {
                return Err(bad("tracking must be true or false"));
            }
            let asks = || self.tickets.get(slug, id).is_some_and(|t| self.attention(slug, &t).is_some());
            let on = if req.users_own() { json!({ "again": asks() }) } else { json!({ "by": "run" }) };
            patch.insert("tracking".into(), if truthy(Some(v)) { on } else { v.clone() });
        }
        if let Some(v) = b.get("skipDoneCheck") {
            req.no_strangers("Skipping a ticket's done check")?;
            if !v.is_boolean() {
                return Err(bad("skipDoneCheck must be true or false"));
            }
            patch.insert("skipDoneCheck".into(), v.clone());
        }
        if b.contains_key("model") || b.contains_key("effort") || b.contains_key("ultracode") {
            req.no_strangers("Changing a ticket's model or effort")?;
        }
        // The AI. Once the ticket has a conversation (a Planning chat counts) one AI can't carry on another's chat, so
        // a change hands the ticket off (`runloop/handoff.rs`): a new chat with a summary, the old one kept.
        let mut ai = None;
        let mut hand_to: Option<String> = None;
        if b.contains_key("provider") {
            // A program a run or job started that can't say which run it is (`from_user`) stays refused.
            req.live_or("Changing which AI works a ticket", &*req.from_user)?;
            let asked = provider_param(&b)?;
            let profile = self.profile(slug);
            let next = asked.clone().unwrap_or_else(|| self.tickets.inherited_provider(slug, &target, profile.as_ref()));
            if let Some(had) = conversation_provider(&target.json)
                && had != next
            {
                if self.tickets.runs.is_running(slug, id) {
                    return Err((409, super::writer::working_ai_text(had, &next)));
                }
                hand_to = Some(next.clone());
            }
            // A hand-off writes `provider` itself (with the new chat); writing it again after could undo a newer one.
            if hand_to.is_none() {
                // Somebody on another AI does it now: the teammate it had goes, with its instructions and account.
                if target.s("teammate").is_some() && self.tickets.provider_of(slug, &target, profile.as_ref()) != next {
                    patch.extend(super::task_who::EXTRA.iter().filter(|k| target.json.contains_key(**k)).map(|k| (k.to_string(), Value::Null)));
                }
                if self.tickets.team().is_some_and(|t| t.who(slug).personal) {
                    if asked.is_none() || self.tickets.provider_of(slug, &target, profile.as_ref()) != next {
                        return Err((409, "Choose a teammate at the desk to hand over this ticket.".into()));
                    }
                } else {
                    patch.insert("provider".into(), asked.map(Value::String).unwrap_or(Value::Null));
                }
            }
            ai = Some(next);
        }
        let picks_browser = b.contains_key("chrome") || b.contains_key("browsers");
        if picks_browser {
            // The old `chrome` field rewrites the ticket's list too: both need the same check.
            req.live_or("Choosing a ticket's browsers", &*req.user)?;
        }
        if picks_browser {
            let (chrome, browsers) = self.hooks().browsers(slug, false, b.get("browsers"), b.get("chrome"))?;
            if b.contains_key("browsers") {
                patch.insert("browsers".into(), browsers);
                patch.insert("chrome".into(), chrome);
            } else {
                patch.insert("chrome".into(), chrome);
                patch.insert("browsers".into(), browsers);
            }
        }
        // A settings edit after an agent switch belongs to the new agent.
        // Save its defaults first so dispatch keeps the user's explicit edit.
        if ["model", "effort", "ultracode"].iter().any(|k| b.contains_key(*k))
            && target.s("teammate").is_some_and(crate::team::memory::personal_id)
            && let Some(team) = self.tickets.team()
            && let Some(change) = crate::index::desk::agent_change(&target, &team.who(slug))
        {
            patch.extend(change);
        }
        if let Some(u) = b.get("ultracode") {
            if !u.is_null() && !u.is_boolean() {
                return Err(bad("ultracode must be true, false or null"));
            }
            patch.insert("ultracode".into(), u.clone());
            if target.get("effort").and_then(Value::as_str) == Some("ultracode") && !b.contains_key("effort") {
                patch.insert("effort".into(), "xhigh".into());
            }
        }
        if b.contains_key("model") || b.contains_key("effort") {
            let ai = ai.unwrap_or_else(|| self.tickets.provider_of(slug, &target, self.profile(slug).as_ref()));
            check_model_effort(&b, &ai)?;
        }
        if let Some(mo) = b.get("model") {
            patch.insert("model".into(), mo.clone());
        }
        if let Some(e) = b.get("effort") {
            patch.insert("effort".into(), e.clone());
        }
        if rights.any() {
            patch.shift_remove("order");
            patch.shift_remove("notice");
        }
        // A remote agent gets a working run's checks too: it never closes a running ticket or one with unsaved changes.
        // The same for a quick chat and a main ticket: whoever isn't the user.
        if rights.any() && new_status.as_deref() == Some("done") && target.status != "done" {
            if self.tickets.runs.is_running(slug, id) {
                return Err((409, format!("{id} is working right now: stop it first with stop_ticket")));
            }
            if !truthy(target.get("workdir"))
                && let Some(wt) = target.get("worktree").and_then(Value::as_str).filter(|s| !s.is_empty())
                && has_uncommitted_changes(wt)
            {
                let how = if rights.agent.is_some() { "so only the user can close it (on the board)" } else { "so save them there first, or have its run do it" };
                return Err((409, format!("{id} has changes in its copy of the folder that aren't saved in its version history yet; moving it to done could lose them, {how}")));
            }
        }
        if let Some(pl) = &rights.planner
            && new_status.as_deref() == Some("ready")
            && target.status != "ready"
            && target.get("runCount").and_then(Value::as_f64).is_some_and(|n| n > 0.0)
        {
            self.count_retry(slug, &pl.id, id)?;
        }
        // The hand-off writes the new chat before the rest of the PATCH (a start in it then runs on the new AI).
        if let Some(to) = &hand_to {
            self.hooks().hand_off(slug, id, to)?;
        }
        // Every check passed: the huddles the start closes go now, before anything is written.
        self.close_for_start(slug, &huddle_closes)?;
        let mut t = target.clone();
        let hooks = self.hooks();
        if let Some(po) = b.get("partOf") {
            // null unlinks; any other value is looked up as a ticket id, as Bun's setPartOf does ("ticket 123 not found").
            let parent = match po {
                Value::Null => None,
                Value::String(s) => Some(s.as_str()),
                other => return Err(bad(format!("ticket {} not found", crate::runs::js::to_string(other)))),
            };
            block(hooks.set_part_of(slug, id, parent)).map_err(bad)?;
            t = self.tickets.get(slug, id).unwrap_or(t);
        } else if b.get("parentSuggestion") == Some(&Value::Null) {
            let mut p = Map::new();
            p.insert("parentSuggestion".into(), Value::Null);
            p.insert("parentChecked".into(), true.into());
            t = self.tickets.patch(slug, id, p).map_err(|(_, e)| bad(e))?;
        }
        if let Some(Value::Bool(on)) = b.get("showOnBoard")
            && (!b.contains_key("partOf") || t.tool)
        {
            t = self.set_show_on_board(slug, id, *on)?;
        }
        if !link_only && (deferred.is_none() || !patch.is_empty()) {
            t = self.tickets.update_guarded(slug, id, &patch, !req.not_user(), None, started_by.as_ref()).map_err(|(s, e)| (if s == 409 { 409 } else { 400 }, e))?;
        }
        // The title or description now holds a remote agent's words: the ticket's runs are told so (`remoteAgentEdit`,
        // read by `prompts::rules::remote_agent_note`).
        if let Some(name) = &rights.agent
            && !link_only
            && (patch.contains_key("title") || patch.contains_key("body"))
        {
            let mut p = Map::new();
            p.insert("remoteAgentEdit".into(), name.clone().into());
            t = self.tickets.patch(slug, id, p)?;
        }
        let changer = rights.any();
        if !changer && target.status != "done" && t.status == "done" {
            self.tickets.note(slug, id, "Moved it to done by you.");
        }
        if target.status != t.status {
            if !changer {
                self.tickets.user_changed(slug, id);
            } else if started_by.is_some() || t.status == "planning" {
                self.tickets.handed_out(req.live.as_ref(), slug, id);
            } else if t.status == "done" {
                self.tickets.closed(req.live.as_ref(), slug, id);
            }
        }
        if changer {
            let what: Vec<String> = patch
                .iter()
                .filter(|(k, v)| !(k.as_str() == "title" && super::from_link::on(&t.json) && v.as_str() != Some(&t.title)))
                .filter(|(k, _)| k.as_str() != super::writer::TITLE_ASKED && k.as_str() != "freshChat" && k.as_str() != "oneSession" && k.as_str() != super::start::SAW)
                .map(|(k, v)| match k.as_str() {
                    "addTags" => "changed tags".into(),
                    "status" => format!("moved it to {}", js_string(Some(v), "")),
                    "parentId" => format!("released it from plan {}", js_string(target.get("parentId"), "undefined")),
                    "pinned" => if truthy(Some(v)) { "pinned it".into() } else { "unpinned it".into() },
                    _ => format!("changed {k}"),
                })
                .collect();
            let what = what.join(", ");
            let by = &rights.by;
            let was = target.parent_link().map(|(p, _)| p.to_string());
            let linked = match b.get("partOf") {
                None => String::new(),
                Some(po) if po.as_str() == was.as_deref() && (po.is_string() || was.is_none()) => String::new(),
                Some(Value::String(po)) => format!("linked it as part of {po}"),
                Some(_) => format!("unlinked it from {}", was.unwrap_or_else(|| "null".into())),
            };
            let say = |s: &str| {
                if rights.planner.is_some() {
                    format!("Planner {s}.")
                } else {
                    let mut c = s.chars();
                    let first = c.next().map(|f| f.to_uppercase().collect::<String>()).unwrap_or_default();
                    format!("{first}{} {by}.", c.as_str())
                }
            };
            if !linked.is_empty() {
                self.tickets.note(slug, id, &say(&linked));
            }
            if !what.is_empty() {
                self.tickets.note(slug, id, &say(&what));
            }
        }
        if let Some(why) = settle {
            // A page start that goes to Planning has no status write to retire the old mark.
            if req.users_own() && super::look::own_mark(&t).is_some_and(|(_, round)| !round) {
                self.tickets.look_end(slug, id);
            }
            if !hooks.fix_design(slug, id) {
                return Err(bad(why));
            }
            return Ok(Reply::Json(200, self.view_now(slug, id)));
        }
        let mut out = if started_by.is_none() { self.view(slug, &t) } else { self.view_now(slug, id) };
        // Queue after validation and edits so a start is bound to the updated plan.
        if let Some(status) = deferred {
            let column = if status == "in_progress" { "ready" } else { status };
            match hooks.request_self_move(slug, id, column) {
                SelfMove::Asked => out["selfMove"] = column.into(),
                SelfMove::Refused => return Err((409, "The run ended before the move could be queued.".into())),
                SelfMove::NeedsStart => return Err((409, "The plan changed. Check the updated plan before starting work.".into())),
                SelfMove::SaveFailed => return Err((500, "Could not save the start request. Please try again.".into())),
            }
        }
        Ok(Reply::Json(200, out))
    }

    /// `countRetry`: the planner restarts a child that already ran, at most `MAX_RETRIES` times.
    fn count_retry(&self, slug: &str, planner: &str, child: &str) -> Result<(), Refusal> {
        if self.tickets.get(slug, planner).is_none_or(|p| !truthy(p.get("plan"))) {
            return Ok(());
        }
        // Counted from the planner's file under the board's lock: two restarts at once both count.
        self.tickets
            .update_with(slug, planner, |meta| {
                let Some(Value::Object(plan)) = meta.get("plan").filter(|v| truthy(Some(v))) else { return Ok(Map::new()) };
                let n = plan.get("retries").and_then(|r| r.get(child)).and_then(Value::as_f64).unwrap_or(0.0) + 1.0;
                if n > super::norm::MAX_RETRIES {
                    return Err((
                        409,
                        format!("retry limit reached: {child} was already restarted 3 times; skip or split it, or end with \"blocked\" for the user"),
                    ));
                }
                let mut plan = plan.clone();
                let mut retries = plan.get("retries").and_then(Value::as_object).cloned().unwrap_or_default();
                retries.insert(child.into(), ckanban_core::jsnum::num(n));
                plan.insert("retries".into(), Value::Object(retries));
                let mut patch = Map::new();
                patch.insert("plan".into(), Value::Object(plan));
                Ok(patch)
            })
            .map(|_| ())
    }

    /// `setShowOnBoard`.
    fn set_show_on_board(&self, slug: &str, id: &str, on: bool) -> Result<Arc<Tk>, Refusal> {
        let t = self.tickets.get(slug, id).ok_or_else(|| bad(format!("ticket {id} not found")))?;
        let one = |k: &str, v: Value| {
            let mut p = Map::new();
            p.insert(k.into(), v);
            p
        };
        if t.tool {
            return self.tickets.patch(slug, id, one("showOnBoard", if on { true.into() } else { Value::Null })).map_err(|(_, e)| bad(e));
        }
        if on {
            return if t.show_false { self.tickets.patch(slug, id, one("showOnBoard", Value::Null)).map_err(|(_, e)| bad(e)) } else { Ok(t) };
        }
        if t.main {
            let sub = if t.parent_link().is_some() { " (a sub-feature)" } else { "" };
            return Err(bad(format!("\"{}\" is a main ticket{sub}: it keeps its own card on the board", t.title)));
        }
        if matches!(t.kind.as_deref(), Some("group" | "round")) {
            return Err(bad(format!("\"{}\" is a group of its feature: it keeps its own card on the board", t.title)));
        }
        let list = self.tickets.list(slug);
        let top = feature_root(&list, id).map(|i| list.at(i).id.clone());
        if !t.hideable_card() || top.is_none() || top.as_deref() == Some(id) {
            return Err(bad(format!(
                "\"{}\" isn't part of a feature: only a task or a card gathered into a feature can be hidden from the board",
                t.title
            )));
        }
        self.tickets.patch(slug, id, one("showOnBoard", false.into())).map_err(|(_, e)| bad(e))
    }

    /// `DELETE /api/profiles/:p/tickets/:id`.
    fn delete(&self, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
        let doomed = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        if req.agent.is_some() {
            return Err((403, "a remote agent can't delete tickets; ask the user to delete it on the board".into()));
        }
        let rights = self.who().rights(req.caller(), slug, Some(&doomed))?;
        let hooks = self.hooks();
        let main = if doomed.main { Some(doomed.clone()) } else if doomed.tool { self.tickets.main_of(slug, &doomed) } else { None };
        if let Some(m) = main
            && hooks.merging(slug, &m.id)
        {
            return Err((409, "Wait a moment: a merge is running".into()));
        }
        // Waiting jobs the tickets scheduled stay scheduled unless the request asks to cancel them (`cancelJobs`: the
        // query or the JSON body); a list may only name those tickets' waiting jobs, checked before anything goes.
        // Both at once is refused: which one meant it isn't ours to guess.
        let has_body = req.body.iter().any(|b| !b.is_ascii_whitespace());
        let pick = match param(&req.query, "cancelJobs") {
            Some(_) if has_body && body_obj(req).is_ok_and(|b| b.contains_key("cancelJobs")) => {
                return Err(bad("cancelJobs is in both the address and the body: send it in one place".to_string()));
            }
            Some(q) => Some(Value::String(q)),
            None if has_body => body_obj(req)?.get("cancelJobs").cloned(),
            None => None,
        };
        let pick = super::hooks::CancelJobs::parse(pick.as_ref()).map_err(bad)?;
        let tools = if doomed.main { self.tickets.tool_tickets(slug, id) } else { Vec::new() };
        let titles: std::collections::HashMap<String, String> =
            std::iter::once(&doomed).chain(tools.iter()).map(|t| (t.id.clone(), t.title.clone())).collect();
        let going: Vec<Arc<Tk>> = std::iter::once(doomed.clone()).chain(tools.iter().cloned()).collect();
        if rights.any() && !forced(req)? {
            let mut lost = self.would_lose(slug, &going);
            if !tools.is_empty() {
                lost.insert(0, format!("its {}: {}", count(tools.len(), "task"), names(tools.iter().map(|t| (t.id.as_str(), t.title.as_str())))));
            }
            if !lost.is_empty() {
                return Err(ask_force(&format!("{id} (\"{}\")", doomed.title), &lost));
            }
        }
        let ids: Vec<String> = std::iter::once(id.to_string()).chain(tools.iter().map(|t| t.id.clone())).collect();
        let cancel = hooks.jobs_to_cancel(slug, &ids, &pick)?;
        // Written before anything goes: a deletion that takes the caller along, or stops partway, still leaves a trace.
        let gone: Vec<(String, String)> = going.iter().map(|t| (t.id.clone(), t.title.clone())).collect();
        if let Some(live) = &req.live {
            let on = if live.board != slug { format!(" on {}", self.who().board_name(slug)) } else { String::new() };
            let with = if tools.is_empty() { String::new() } else { format!(", with its {}: {}", count(tools.len(), "task"), names(tools.iter().map(|t| (t.id.as_str(), t.title.as_str())))) };
            self.tickets.log_deletion(live, slug, false, &format!("Deleted {id} (\"{}\"){on}{with}", doomed.title), &gone)?;
        }
        for o in &tools {
            hooks.close_huddles(slug, &o.id);
        }
        hooks.close_huddles(slug, id);
        if let Err((_, e)) = self.tickets.delete(slug, id) {
            if let Some(live) = &req.live {
                let left = names(going.iter().filter(|t| self.tickets.get(slug, &t.id).is_some()).map(|t| (t.id.as_str(), t.title.as_str())));
                let _ = self.tickets.log_deletion(live, slug, false, &format!("That deletion stopped partway ({e}); still there: {left}"), &gone);
            }
            return Err((409, e));
        }
        // A copy with changes that aren't saved stays in place (`remove_ticket_worktree`): the caller hears where.
        let kept: Vec<&str> = if rights.any() { going.iter().filter_map(|t| copy_of(t)).filter(|p| std::path::Path::new(p).exists()).collect() } else { Vec::new() };
        if pick == super::hooks::CancelJobs::None {
            return Ok(if kept.is_empty() { Reply::Empty(204) } else { Reply::Json(200, json!({ "keptCopies": kept })) });
        }
        let by = req.run.as_deref().and_then(|h| h.split('/').nth(1)).filter(|x| !x.is_empty());
        let cancelled = hooks.cancel_jobs(slug, &cancel, &titles, by);
        let mut out = json!({ "cancelledJobs": cancelled });
        if !kept.is_empty() {
            out["keptCopies"] = json!(kept);
        }
        Ok(Reply::Json(200, out))
    }

    /// What deleting `going` would end or lose, one line each: work going on now, open huddles, copies of the folder
    /// with changes that aren't saved.
    pub(super) fn would_lose(&self, slug: &str, going: &[Arc<Tk>]) -> Vec<String> {
        let hooks = self.hooks();
        let has = |id: &str| going.iter().any(|t| t.id == id);
        let working: Vec<Value> = hooks.working(slug).into_iter().filter(|w| w["kind"] != "quickChat" && w["id"].as_str().is_some_and(has)).collect();
        let mut out: Vec<String> = working
            .iter()
            .map(|w| {
                let (id, title, who) = (w["id"].as_str().unwrap_or(""), w["title"].as_str().unwrap_or(""), w["who"].as_str().unwrap_or(""));
                match w["kind"].as_str() {
                    Some("visitor") => format!("{who} is answering in the chat of {id} (\"{title}\")"),
                    Some("huddle") => format!("@{} is working in a huddle of {id} (\"{title}\")", who.trim_start_matches('@')),
                    Some("question") => format!("a question about {id} (\"{title}\") is being answered"),
                    _ => format!("{id} (\"{title}\") is working right now"),
                }
            })
            .collect();
        for t in going {
            if !working.iter().any(|w| w["kind"] == "huddle" && w["id"] == t.id.as_str()) && !hooks.live_huddles(slug, &t.id).is_empty() {
                out.push(format!("{} (\"{}\") has an open huddle", t.id, t.title));
            }
            if let Some(dir) = copy_of(t).filter(|d| has_uncommitted_changes(d)) {
                out.push(format!("{} (\"{}\") has changes in its copy of the folder that aren't saved in its version history: {dir}", t.id, t.title));
            }
        }
        out
    }

    /// Work comes to this board: a teammate's own one is made now when it isn't there (`team/own_board.rs`).
    fn own_board(&self, slug: &str) -> Result<(), Refusal> {
        let Some(bot) = own_board::bot_of(slug) else { return Ok(()) };
        if let Some((p, true)) = own_board::ensure(self.tickets.root(), bot).map_err(|e| (500, e.to_string()))? {
            self.tickets.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": p }));
        }
        Ok(())
    }

    /// `POST .../move`: a Backlog ticket to another board.
    fn move_to(&self, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
        req.no_strangers("Moving a ticket to another board")?;
        let b = body_obj(req)?;
        let target = js_string(b.get("board"), "");
        self.own_board(&target)?;
        if target.is_empty() || target == "." || target == ".." || target.contains('/') || self.profile(&target).is_none() {
            return Err((404, "board not found".into()));
        }
        let t = self.tickets.move_to(slug, id, &target).map_err(|(_, e)| bad(e))?;
        self.hooks().close_huddles(slug, id);
        if req.users_own() {
            self.tickets.end_snooze(&target, &t.id);
        }
        let t = self.tickets.get(&target, &t.id).unwrap_or(t);
        if let Some(live) = &req.live {
            self.tickets.note(&target, &t.id, &format!("Moved here from {} {}.", self.who().board_name(slug), self.who().by(live, &target)));
        }
        Ok(Reply::Json(201, self.view(&target, &t)))
    }

    /// `GET`/`POST .../comments`.
    fn comments(&self, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
        if req.method == "GET" {
            let all = self.tickets.comments(slug, id);
            let last = crate::index::routes::js_number(param(&req.query, "last").as_deref());
            if last <= 0.0 {
                return Ok(Reply::Json(200, Value::Array(all)));
            }
            let before = param(&req.query, "before");
            let n = all.len() as f64;
            let end = match before {
                None => n,
                Some(b) => {
                    let x = crate::index::routes::js_number(Some(&b)).floor();
                    let x = if x.is_nan() { 0.0 } else { x };
                    0f64.max(n.min(x))
                }
            };
            let start = 0f64.max(end - last.min(500.0));
            let page: Vec<Value> = all[start as usize..end as usize].to_vec();
            return Ok(Reply::Json(200, json!({ "comments": page, "earlier": start as usize, "total": all.len() })));
        }
        let b = body_obj(req)?;
        let text = js_trim(&js_string(b.get("text"), "")).to_string();
        if text.is_empty() {
            return Err(bad("text is required"));
        }
        let target = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        let who = self.who();
        let r = who.rights(req.caller(), slug, Some(&target))?;
        if let Some(runner) = r.runner.as_ref().filter(|_| !req.huddle) {
            let c = self.tickets.add_comment(slug, id, &format!("Note from ticket {} (\"{}\"): {text}", runner.id, runner.title), Some(&runner.id))?;
            return Ok(Reply::Json(201, c));
        }
        let by = if r.planner.is_some() {
            "Planner: ".to_string()
        } else if let Some(name) = &req.agent {
            format!("From the remote agent \"{name}\": ")
        } else if let Some(who) = r.by.strip_prefix("by ") {
            format!("From {who}: ")
        } else {
            String::new()
        };
        let c = self.tickets.add_comment(slug, id, &format!("{by}{text}"), None)?;
        Ok(Reply::Json(201, c))
    }

    /// What the ticket needs from the user, snoozed or not.
    fn attention(&self, slug: &str, t: &Tk) -> Option<crate::index::attention::Attention> {
        let live = &*self.reads.live;
        let session = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).and_then(|s| live.session(s));
        let host = live.host(slug, &t.id);
        let list = self.tickets.list(slug);
        let root = self.root();
        ticket_attention(&list, t, session.as_ref(), live.running(slug, &t.id), host.as_ref(), &|x| live.running(slug, x), &|| schedule_ids(&root, slug))
    }

    /// `POST`/`DELETE .../snooze`: the Inbox's snooze.
    fn snooze(&self, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
        req.no_strangers("Snoozing")?;
        let one = |v: Value| {
            let mut p = Map::new();
            p.insert("snooze".into(), v);
            p
        };
        if req.method == "DELETE" {
            let t = self.tickets.patch(slug, id, one(Value::Null))?;
            return Ok(Reply::Json(200, self.view(slug, &t)));
        }
        let b = body_obj(req)?;
        let forever = b.get("forever") == Some(&Value::Bool(true));
        let hours = match b.get("hours") {
            None => SNOOZE_HOURS,
            Some(v) => js_to_number(v),
        };
        if !forever && !(hours > 0.0 && hours <= 24.0 * 30.0) {
            return Err(bad("hours must be between 0 and 720"));
        }
        let t = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        if self.attention(slug, &t).is_none() {
            return Err((409, "this ticket doesn't need you, nothing to snooze".into()));
        }
        let until = if forever {
            SNOOZE_FOREVER.to_string()
        } else {
            ckanban_core::time::iso(ckanban_core::time::now_ms() + hours * 3_600_000.0)
        };
        // The urgent questions the user puts off with it: only a new one ends the snooze (`helper/watch.rs`).
        let urgent = self.urgent.get().map(|f| f(slug, id)).unwrap_or_default();
        let t = self.tickets.patch(slug, id, one(json!({ "until": until, "urgent": urgent })))?;
        Ok(Reply::Json(200, self.view(slug, &t)))
    }

    /// `POST .../seen`: the user opened the ticket (`markSeen`, at most every 5 minutes). Opening it stops its
    /// helper reminders (`notifier.opened`); a pending reminder skips the 5-minute throttle.
    fn seen(&self, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
        // Not a permission: a run that reads a ticket hasn't shown it to the user.
        if req.not_user() {
            return Err((403, "only the user's board marks a ticket seen".into()));
        }
        // The open page says "seen" by itself when the ticket changes while it shows (`auto`): that doesn't count as
        // reading an urgent alert the board just sent.
        let auto = body_obj(req).ok().is_some_and(|b| b.get("auto") == Some(&Value::Bool(true)));
        let reminded = self.opened.get().is_some_and(|f| f(slug, id, auto));
        if reminded {
            self.tickets.bus.emit_json(serde_json::json!({ "type": "helper.updated" }));
        }
        let mut t = self.tickets.get(slug, id).ok_or_else(|| bad(format!("ticket {id} not found")))?;
        let now_ms = ckanban_core::time::now_ms();
        // Tracking only: the user opened the follow-up's request, so the ticket goes quiet again.
        if !auto
            && crate::index::attention::tracking_break(&t).is_some()
            && let Some(Value::Object(mut tr)) = t.get("tracking").cloned()
        {
            tr.insert("seenAt".into(), ckanban_core::time::iso(now_ms).into());
            let mut p = Map::new();
            p.insert("tracking".into(), Value::Object(tr));
            t = self.tickets.patch(slug, id, p)?;
        }
        let recent = !reminded && t.get("seenAt").and_then(Value::as_str).and_then(ckanban_core::time::parse_date).is_some_and(|at| now_ms - at < 5.0 * 60_000.0);
        let t = if recent {
            t
        } else {
            let mut p = Map::new();
            p.insert("seenAt".into(), ckanban_core::time::iso(now_ms).into());
            self.tickets.patch(slug, id, p)?
        };
        Ok(Reply::Json(200, self.view(slug, &t)))
    }

    // ---- The chat's cards ----

    fn card(&self, req: &Req, slug: &str, id: &str, card: &str, uuid: &str) -> Result<Reply, Refusal> {
        // The card's answer is merged into the ticket's map under the board's lock (two answers at once both stay).
        let put = |_: &Tk, field: &str, value: Value| -> Result<Reply, Refusal> {
            let t = self.tickets.set_entry(slug, id, field, uuid, value)?;
            Ok(Reply::Json(200, self.view(slug, &t)))
        };
        let current = || self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")));
        match card {
            "automation-cards" => {
                self.user_only(req, "Answering an automation card")?;
                let b = body_obj(req)?;
                let loop_id = js_string(b.get("loopId"), "");
                let exists = DataDir::new(self.root()).loop_file(slug, &loop_id).is_some_and(|f| f.is_file());
                if !exists {
                    return Err(bad("that automation doesn't exist"));
                }
                put(current()?.as_ref(), "automationCards", json!({ "loopId": loop_id, "at": now() }))
            }
            "squad-cards" | "teammate-cards" => {
                req.no_strangers("Answering a squad or teammate card")?;
                let b = body_obj(req)?;
                let state = b.get("state").and_then(Value::as_str);
                if !matches!(state, Some("saved" | "dismissed")) {
                    return Err(bad("state must be saved or dismissed"));
                }
                let scope = b.get("scope");
                if scope.is_some_and(|s| !matches!(s.as_str(), Some("global" | "board"))) {
                    return Err(bad("scope must be global or board"));
                }
                let mut c = Map::new();
                c.insert("state".into(), state.unwrap_or("").into());
                c.insert("at".into(), now().into());
                if state == Some("saved") {
                    if let Some(n) = b.get("name").and_then(Value::as_str).map(js_trim).filter(|s| !s.is_empty()) {
                        c.insert("name".into(), n.into());
                    }
                    if let Some(s) = scope.filter(|s| truthy(Some(s))) {
                        c.insert("scope".into(), s.clone());
                    }
                }
                let field = if card == "squad-cards" { "squadCards" } else { "teammateCards" };
                put(current()?.as_ref(), field, Value::Object(c))
            }
            "closed-forms" => {
                // DELETE is "Answer after all": taking the user's own Skip back is theirs alone.
                let reopen = req.method == "DELETE";
                if reopen {
                    self.user_only(req, "Bringing a skipped question back")?;
                } else {
                    req.live_or("Closing a question", &*req.user)?;
                }
                if uuid.is_empty() || uuid.encode_utf16().count() > 200 {
                    return Err(bad("the question's id is missing"));
                }
                let hooks = self.hooks();
                let done = if reopen { hooks.reopens_form(slug, id, uuid) } else { hooks.closes_form(slug, id, uuid) };
                let t = done.map_err(|(s, e)| (if s == 409 { 409 } else { 404 }, e))?;
                let t = Tk::from_json(t, false);
                self.tickets.emit(slug, &t);
                if req.live.is_none() {
                    self.tickets.user_changed(slug, id);
                }
                Ok(Reply::Json(200, self.view(slug, &t)))
            }
            "schedule-delete-cards" => {
                req.live_or("Deleting a schedule", &*req.user)?;
                if uuid.is_empty() || uuid.encode_utf16().count() > 200 {
                    return Err(bad("the card's id is missing"));
                }
                let b = body_obj(req)?;
                let state = b.get("state").and_then(Value::as_str);
                if !matches!(state, Some("deleted" | "kept")) {
                    return Err(bad("state must be deleted or kept"));
                }
                let t = current()?;
                if let Some(done) = t.get("scheduleDeleteCards").and_then(|c| c.get(uuid)).filter(|v| truthy(Some(v))) {
                    let msg = if done.get("state").and_then(Value::as_str) == Some("deleted") {
                        "this schedule was already deleted from this card"
                    } else {
                        "this card was already answered"
                    };
                    return Err((409, msg.into()));
                }
                let mut c = Map::new();
                c.insert("state".into(), state.unwrap_or("").into());
                c.insert("at".into(), now().into());
                if state == Some("deleted") {
                    let sid = b.get("scheduleId").and_then(Value::as_str).unwrap_or("");
                    let name = if sid.is_empty() { None } else { self.hooks().remove_schedule(slug, sid).map_err(|e| (409, e))? };
                    let Some(name) = name else { return Err((404, "This schedule is no longer on the board.".into())) };
                    if !name.is_empty() {
                        c.insert("name".into(), name.into());
                        c.insert("scheduleId".into(), sid.into());
                    }
                }
                put(current()?.as_ref(), "scheduleDeleteCards", Value::Object(c))
            }
            "helper-rule-cards" => {
                self.user_only(req, "Adding to what a teammate knows about you")?;
                if uuid.is_empty() || uuid.encode_utf16().count() > 200 {
                    return Err(bad("the card's id is missing"));
                }
                let b = body_obj(req)?;
                let state = b.get("state").and_then(Value::as_str);
                if !matches!(state, Some("added" | "dismissed")) {
                    return Err(bad("state must be added or dismissed"));
                }
                let t = current()?;
                let rule = self.chat_entry(&t, uuid, "helperRule").and_then(|r| r.get("text").and_then(Value::as_str).map(str::to_string));
                let Some(rule) = rule else { return Err((404, "This suggestion isn't in this ticket's chat.".into())) };
                if let Some(done) = t.get("helperRuleCards").and_then(|c| c.get(uuid)).filter(|v| truthy(Some(v))) {
                    let msg = if done.get("state").and_then(Value::as_str) == Some("added") {
                        "This line was already added from this card."
                    } else {
                        "This card was already answered."
                    };
                    return Err((409, msg.into()));
                }
                let mut c = json!({ "state": "dismissed", "at": now() });
                if state == Some("added") {
                    if b.get("text").and_then(Value::as_str) != Some(rule.as_str()) {
                        return Err((409, "This suggestion changed since the card was shown; reload the chat and check it again.".into()));
                    }
                    if t.hidden_tool() {
                        return Err((403, "This suggestion came from a step working in the background; ask in the main chat instead.".into()));
                    }
                    let already = block(self.hooks().helper_rule(&rule))?;
                    c = json!({ "state": "added", "at": now(), "text": rule });
                    if already {
                        c["already"] = true.into();
                    }
                }
                put(current()?.as_ref(), "helperRuleCards", c)
            }
            "idea-cards" => {
                // "Ideas I didn't act on": Make a ticket (a new Backlog ticket from the idea), Dismiss, or Check and do
                // it here (doing: the page then sends the ticket's Claude a chat message about it, the way the user's
                // typed message goes). open: back to unanswered, only from doing (that message couldn't be sent).
                req.live_or("Answering an idea", &*req.user)?;
                let b = body_obj(req)?;
                let state = b.get("state").and_then(Value::as_str);
                if !matches!(state, Some("ticket" | "dismissed" | "doing" | "open")) {
                    return Err(bad("state must be ticket, dismissed, doing or open"));
                }
                let t = current()?;
                let Some(idea) = crate::runloop::ideas::find(&t.json, uuid).cloned() else {
                    return Err((404, "This idea isn't on this ticket any more.".into()));
                };
                let done = t.get("ideaCards").and_then(|c| c.get(uuid)).filter(|v| truthy(Some(v)));
                if matches!(state, Some("doing" | "open")) {
                    // Checked and written under the board's lock: of two taps at once only one marks it, so the page
                    // sends its message once.
                    let doing = state == Some("doing");
                    let t = self.tickets.update_with(slug, id, |meta| {
                        let mut map = meta.get("ideaCards").and_then(Value::as_object).cloned().unwrap_or_default();
                        let was = map.get(uuid).filter(|v| truthy(Some(v))).map(|d| d.get("state").and_then(Value::as_str).unwrap_or(""));
                        match (doing, was) {
                            (true, Some("doing")) => return Err((409, "A teammate is already checking this idea.".into())),
                            (true, Some("ticket")) => return Err((409, "A ticket was already made from this idea.".into())),
                            (true, Some(_)) => return Err((409, "This idea was already dismissed.".into())),
                            (false, Some(w)) if w != "doing" => return Err((409, "This idea was already answered.".into())),
                            _ => {}
                        }
                        if doing {
                            map.insert(uuid.to_string(), json!({ "state": "doing", "at": now() }));
                        } else {
                            map.remove(uuid);
                        }
                        let mut p = Map::new();
                        p.insert("ideaCards".into(), Value::Object(map));
                        Ok(p)
                    })?;
                    return Ok(Reply::Json(200, self.view(slug, &t)));
                }
                if done.is_some() {
                    let msg = match done.and_then(|d| d.get("state")).and_then(Value::as_str) {
                        Some("ticket") => "A ticket was already made from this idea.",
                        Some("doing") => "A teammate is already checking this idea.",
                        _ => "This idea was already dismissed.",
                    };
                    return Err((409, msg.into()));
                }
                let mut c = json!({ "state": "dismissed", "at": now() });
                if state == Some("ticket") {
                    let title = idea.get("title").and_then(Value::as_str).unwrap_or("").to_string();
                    let why = idea.get("why").and_then(Value::as_str).unwrap_or("");
                    let mut input = Map::new();
                    input.insert("title".into(), title.clone().into());
                    input.insert("body".into(), crate::runloop::ideas::ticket_body(why, id, &t.title).into());
                    input.insert("status".into(), "backlog".into());
                    input.insert("madeFrom".into(), id.into());
                    if let Some(f) = t.get("partOf").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        input.insert("partOf".into(), f.into());
                    }
                    let made = self.tickets.create(slug, input).map_err(|(s, e)| (if s == 500 { 500 } else { 400 }, e))?;
                    self.tickets.note(slug, &made.id, &format!("Made from an idea a run of {id} (\"{}\") left alone.", t.title));
                    c = json!({ "state": "ticket", "at": now(), "ticketId": made.id });
                }
                put(current()?.as_ref(), "ideaCards", c)
            }
            "key-cards" if req.method == "DELETE" => self.remove_colleague_keys(req, slug, id, uuid),
            "key-cards" => self.key_card(req, slug, id, uuid),
            "connect-cards" => self.connect_card(req, slug, id, uuid),
            "proposal-cards" => {
                // The proposal card's "Update ticket" (action write, with the card's proposal), Start work's write (auto),
                // Undo and Restore original (`tickets::proposal_write`; the card writes by itself in the run loop).
                req.live_or("Updating the ticket from a proposal card", &*req.user)?;
                if uuid.is_empty() || uuid.encode_utf16().count() > 200 {
                    return Err(bad("the card's id is missing"));
                }
                let b = body_obj(req)?;
                let at = now();
                let wrote = match b.get("action").and_then(Value::as_str) {
                    Some("write") => {
                        let p = b.get("proposal").and_then(crate::sessions::markers::parse_proposal).ok_or_else(|| bad("the card's proposal is missing"))?;
                        self.tickets.update_with_file(slug, id, |t| Ok(crate::tickets::proposal_write::user_write(t, &p, uuid, &at)))?
                    }
                    // Start work on a card that hasn't written: the write the card makes by itself (never over a hand edit).
                    Some("auto") => {
                        let p = b.get("proposal").and_then(crate::sessions::markers::parse_proposal).ok_or_else(|| bad("the card's proposal is missing"))?;
                        self.tickets.update_with_file(slug, id, |t| Ok(crate::tickets::proposal_write::start_write(t, &p, uuid, &at)))?
                    }
                    Some("undo") => self.tickets.update_with_file(slug, id, |t| crate::tickets::proposal_write::undo(t, uuid, &at).map_err(|e| (409, e)))?,
                    Some("restore") => self.tickets.update_with_file(slug, id, |t| crate::tickets::proposal_write::restore(t, uuid, &at).map_err(|e| (409, e)))?,
                    // Not now (or an error) after Start work's write: that write taken back exactly.
                    Some("unwrite") => self.tickets.update_with_file(slug, id, |t| crate::tickets::proposal_write::unwrite(t, uuid).map_err(|e| (409, e)))?,
                    _ => return Err(bad("action must be write, auto, undo, restore or unwrite")),
                };
                let t = match wrote {
                    Some(t) => t,
                    None => current()?,
                };
                Ok(Reply::Json(200, self.view(slug, &t)))
            }
            _ => Err((404, "not found".into())),
        }
    }

    /// The chat entry `uuid` that carries `field` (a key box, a helper rule), in any of the ticket's sessions.
    fn chat_entry(&self, t: &Tk, uuid: &str, field: &str) -> Option<Value> {
        let mut sids: Vec<String> = match t.get("earlierSessions") {
            Some(Value::Array(a)) => a.iter().filter_map(|s| s.get("sessionId").and_then(Value::as_str).map(str::to_string)).collect(),
            _ => Vec::new(),
        };
        if let Some(s) = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            sids.push(s.to_string());
        }
        sids.iter()
            .flat_map(|s| self.sessions.entries(s))
            .find(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid) && truthy(e.get(field)))
            .and_then(|e| e.get(field).cloned())
    }

    /// Holds a key box while its answer is saved, so two at once can't both save.
    fn hold_box(&self, slug: &str, id: &str, uuid: &str) -> Option<impl Drop + '_> {
        struct Release<'a>(&'a Writes, String);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                self.0.in_flight.lock().remove(&self.1);
            }
        }
        let flight = format!("{slug}/{id}/{uuid}");
        self.in_flight.lock().insert(flight.clone()).then(|| Release(self, flight))
    }

    /// Keys a colleague filled in on a shared ticket (`share/keybox.rs` in the server, which checked who they are and the
    /// names): saved for the board like the user's own, but never over a key it has. `by`: `{id, name}`. The names
    /// saved, and whether the AI could be told to go on. Blocking.
    pub fn colleague_keys(&self, slug: &str, id: &str, uuid: &str, given: &Map<String, Value>, by: Value) -> Result<(Vec<String>, bool), KeyBoxRefusal> {
        let store = self.colleague_keys.get().ok_or_else(|| KeyBoxRefusal::No(503, "the board is still starting; try again in a moment".into()))?;
        let _release = self.hold_box(slug, id, uuid).ok_or(KeyBoxRefusal::Answered)?;
        let t = self.tickets.get(slug, id).ok_or(KeyBoxRefusal::NotOpen)?;
        if t.get("keyCards").and_then(|c| c.get(uuid)).is_some_and(|v| truthy(Some(v))) {
            return Err(KeyBoxRefusal::Answered);
        }
        // Only the newest box of the current chat is open (as the Inbox counts them).
        let sid = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or(KeyBoxRefusal::NotOpen)?;
        let entries = self.sessions.entries(sid);
        let ask = entries.iter().rev().find(|e| truthy(e.get("keys"))).filter(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid)).ok_or(KeyBoxRefusal::NotOpen)?;
        let asked = asked_keys(&ask["keys"]);
        if given.iter().any(|(k, v)| !v.is_string() || !asked.iter().any(|(n, _)| n == k)) {
            return Err(KeyBoxRefusal::No(400, "send only the keys this box asks for".into()));
        }
        let input: Vec<(String, Option<Value>, Value)> = asked
            .iter()
            .filter_map(|(env, label)| given.get(env).filter(|v| v.as_str().is_some_and(|v| !js_trim(v).is_empty())).map(|v| (env.clone(), Some(label.clone()), v.clone())))
            .collect();
        if input.is_empty() {
            return Err(KeyBoxRefusal::No(400, "paste at least one key".into()));
        }
        // What names something on this ticket (its branch, a file in its chat): hidden as a key, it would be gone from the
        // user's page.
        let mut own = t.json.clone();
        own.retain(|k, _| k != "title" && k != "body");
        let own = Value::Object(own).to_string();
        let chat = serde_json::to_string(&entries).unwrap_or_default();
        let named = |v: &str| own.contains(v) || chat.contains(&format!("/attachments/{v}"));
        let ids: Vec<String> = input.iter().filter(|(.., v)| v.as_str().map(js_trim).is_some_and(named)).map(|(n, ..)| n.clone()).collect();
        if !ids.is_empty() {
            return Err(KeyBoxRefusal::Unlike(ids));
        }
        let saved = store.add(slug, &box_mark(id, uuid), &input)?;
        // No name in it: it is a colleague's own words, and this is the board's message.
        let text = format!("A colleague this ticket is shared with filled in the key box. {}", keys_answer_text(&asked, &saved, false));
        let told = block(self.hooks().chat_next_run(slug, id, &crate::sessions::markers::board_resume(&text)));
        if let Err(e) = &told {
            eprintln!("board: {slug}/{id}: a colleague's keys are saved, but the AI couldn't be told: {e}");
        }
        // The keys are in the store by now: the user hears of them also when this can't be written.
        if let Err((_, e)) = self.tickets.set_entry(slug, id, "keyCards", uuid, json!({ "saved": saved, "at": now(), "by": by })) {
            eprintln!("board: {slug}/{id}: a colleague's keys are saved, but not that the box is answered: {e}");
        }
        Ok((saved, told.is_ok()))
    }

    /// `DELETE .../key-cards/<box>`: "Remove this key" on a box a colleague filled in.
    fn remove_colleague_keys(&self, req: &Req, slug: &str, id: &str, uuid: &str) -> Result<Reply, Refusal> {
        self.user_only(req, "Removing keys")?;
        let _release = self.hold_box(slug, id, uuid).ok_or((409, "This key box is being answered right now".to_string()))?;
        let t = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        let card = t.get("keyCards").and_then(|c| c.get(uuid)).and_then(Value::as_object).filter(|c| truthy(c.get("by")));
        let mut card = card.cloned().ok_or_else(|| (404, "No colleague filled in that key box".to_string()))?;
        if truthy(card.get("removed")) {
            return Err((409, "These keys were removed already".into()));
        }
        let store = self.colleague_keys.get().ok_or_else(|| (503, "the board is still starting; try again in a moment".to_string()))?;
        let kept = store.remove(slug, &box_mark(id, uuid))?;
        card.insert("removed".into(), now().into());
        if !kept.is_empty() {
            card.insert("kept".into(), json!(kept));
        }
        let t = self.tickets.set_entry(slug, id, "keyCards", uuid, Value::Object(card))?;
        Ok(Reply::Json(200, self.view(slug, &t)))
    }

    /// `POST .../key-cards/<box>`: the user's keys saved for the board, then the ticket goes on in a new run.
    fn key_card(&self, req: &Req, slug: &str, id: &str, uuid: &str) -> Result<Reply, Refusal> {
        self.user_only(req, "Saving keys")?;
        let _release = self.hold_box(slug, id, uuid).ok_or((409, "These keys are being saved already".to_string()))?;
        let t = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        if t.get("keyCards").and_then(|c| c.get(uuid)).is_some_and(|v| truthy(Some(v))) {
            return Err((409, "This key box was already answered".into()));
        }
        let Some(ask) = self.chat_entry(&t, uuid, "keys") else { return Err((404, "That key box isn't in this chat any more".into())) };
        let b = body_obj(req)?;
        let self_ = b.get("self") == Some(&Value::Bool(true));
        let given = b.get("keys").and_then(Value::as_object).cloned().unwrap_or_default();
        let asked = asked_keys(&ask);
        let input: Vec<(String, Option<Value>, Value)> = if self_ {
            Vec::new()
        } else {
            asked
                .iter()
                .filter_map(|(env, label)| match given.get(env) {
                    Some(Value::String(v)) if !js_trim(v).is_empty() => Some((env.clone(), Some(label.clone()), Value::String(v.clone()))),
                    _ => None,
                })
                .collect()
        };
        if !self_ && input.is_empty() {
            return Err(bad("Paste at least one key, or pick \"I'll do it myself\""));
        }
        let saved = (self.save_keys)(slug, &input)?;
        let mark = || -> Result<(), Refusal> {
            let mut c = Map::new();
            c.insert("saved".into(), json!(saved));
            if self_ {
                c.insert("self".into(), true.into());
            }
            c.insert("at".into(), now().into());
            self.tickets.set_entry(slug, id, "keyCards", uuid, Value::Object(c)).map(|_| ())
        };
        let text = crate::sessions::markers::board_resume(&keys_answer_text(&asked, &saved, self_));
        if let Err(e) = block(self.hooks().chat_next_run(slug, id, &text)) {
            if saved.is_empty() {
                return Err((500, e));
            }
            mark()?;
            let what = if saved.len() == 1 { "key is" } else { "keys are" };
            return Err((409, format!("The {what} saved, but your teammate couldn't be told right now ({e}). Send it a message to carry on.")));
        }
        mark()?;
        Ok(Reply::Json(202, self.view_now(slug, id)))
    }

    /// `POST .../connect-cards/<box>` `{state: "connected" | "skipped"}`: the connect box's answer, then the ticket goes
    /// on in a new run (a tool connected now reaches only runs that start afterwards).
    fn connect_card(&self, req: &Req, slug: &str, id: &str, uuid: &str) -> Result<Reply, Refusal> {
        self.user_only(req, "Answering a connect box")?;
        if uuid.is_empty() || uuid.encode_utf16().count() > 200 {
            return Err(bad("the box's id is missing"));
        }
        let b = body_obj(req)?;
        let state = match b.get("state").and_then(Value::as_str) {
            Some(s @ ("connected" | "skipped")) => s.to_string(),
            _ => return Err(bad("state must be connected or skipped")),
        };
        let flight = format!("{slug}/{id}/{uuid}");
        if !self.in_flight.lock().insert(flight.clone()) {
            return Err((409, "This connect box is being answered already".into()));
        }
        struct Release<'a>(&'a Writes, String);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                self.0.in_flight.lock().remove(&self.1);
            }
        }
        let _release = Release(self, flight);
        let t = self.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        if t.get("connectCards").and_then(|c| c.get(uuid)).is_some_and(|v| truthy(Some(v))) {
            let carried = t.get("connectCards").and_then(|c| c.get(uuid)).and_then(|c| c.get("state")).and_then(Value::as_str) == Some("carried");
            return Err((409, if carried { "This connect box was already answered: you carried on in the chat" } else { "This connect box was already answered" }.into()));
        }
        let Some(ask) = self.chat_entry(&t, uuid, "connect") else { return Err((404, "That connect box isn't in this chat any more".into())) };
        let service = ask.get("service").and_then(Value::as_str).unwrap_or("the service").to_string();
        let text = crate::sessions::markers::board_resume(&connect_answer_text(&service, &state));
        block(self.hooks().chat_next_run(slug, id, &text)).map_err(|e| (500, e))?;
        self.tickets.set_entry(slug, id, "connectCards", uuid, json!({ "state": state, "service": service, "at": now() }))?;
        Ok(Reply::Json(202, self.view_now(slug, id)))
    }

    /// The user wrote in the ticket's chat while its newest Connect box still waited: the box closes as "carried"
    /// (Claude is told nothing), so a sign-in that finishes later (in this tab, another tab or the phone) can't send
    /// "connected" after the user moved on. A box being answered right now is left to that answer. Blocking (reads
    /// the current session's entries, from the session feed's cache).
    pub fn carry_on_connect(&self, slug: &str, id: &str) {
        let Some(t) = self.tickets.get(slug, id) else { return };
        let Some(sid) = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return };
        let entries = self.sessions.entries(sid);
        let Some(last) = entries.iter().rev().find(|e| truthy(e.get("connect"))) else { return };
        let Some(uuid) = last.get("uuid").and_then(Value::as_str).filter(|u| !u.is_empty()) else { return };
        if t.get("connectCards").and_then(|c| c.get(uuid)).is_some_and(|v| truthy(Some(v))) {
            return;
        }
        let flight = format!("{slug}/{id}/{uuid}");
        if !self.in_flight.lock().insert(flight.clone()) {
            return;
        }
        let service = last.get("connect").and_then(|c| c.get("service")).and_then(Value::as_str).unwrap_or("the service");
        // Read again under the write: an answer that landed meanwhile stays.
        let r = self.tickets.update_with(slug, id, |meta| {
            let mut m = meta.get("connectCards").and_then(Value::as_object).cloned().unwrap_or_default();
            if m.get(uuid).is_some_and(|v| truthy(Some(v))) {
                return Ok(Map::new());
            }
            m.insert(uuid.to_string(), json!({ "state": "carried", "service": service, "at": now() }));
            Ok(Map::from_iter([("connectCards".to_string(), Value::Object(m))]))
        });
        self.in_flight.lock().remove(&flight);
        if let Err((_, e)) = r {
            eprintln!("board: {slug}/{id}: couldn't close the connect box: {e}");
        }
    }

    // ---- Attachments, avatars, snippets ----

    fn attachments(&self, req: &Req, p: &[&str]) -> Reply {
        let dir = files::attachments_dir(&self.root());
        if req.method == "POST" {
            if !files::is_image_type(&req.content_type) && req.content_type != "application/octet-stream" {
                return err((415, files::UNSUPPORTED.clone()));
            }
            let name = req.file_name.as_deref().filter(|n| !n.is_empty());
            let ext = files::upload_ext(&req.content_type, name);
            return match files::save_attachment(&dir, ext.as_deref(), &req.body) {
                Ok(n) => {
                    let mut saved = json!({ "url": format!("/api/attachments/{n}"), "path": dir.join(&n).to_string_lossy() });
                    if ext.is_some_and(|e| files::cut_off(&e, &req.body)) {
                        saved["incomplete"] = json!(true);
                    }
                    Reply::Json(201, saved)
                }
                Err(e) => err(e),
            };
        }
        let Some(file) = files::attachment_file(&dir, p[1]) else { return err((404, "attachment not found".into())) };
        if p.len() == 3 {
            let size = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
            return Reply::Json(200, json!({ "size": size }));
        }
        let shown = param(&req.query, "name");
        let download = req.query.split('&').any(|kv| kv.split('=').next() == Some("download")) || !files::opens_inline(p[1]);
        let mut headers = vec![
            ("content-type".to_string(), files::attachment_type(p[1]).unwrap_or("text/plain; charset=utf-8").to_string()),
            ("x-content-type-options".into(), "nosniff".into()),
            ("content-security-policy".into(), "sandbox".into()),
            ("cache-control".into(), "private, max-age=31536000, immutable".into()),
        ];
        if download || shown.is_some() {
            let disposition = files::attachment_header(&match &shown {
                Some(s) => files::clean_file_name(s),
                None => p[1].to_string(),
            });
            let d = if download { disposition } else { disposition.replacen("attachment", "inline", 1) };
            headers.push(("content-disposition".into(), d));
        }
        Reply::File(file, headers)
    }

    fn avatars(&self, req: &Req, p: &[&str]) -> Reply {
        let root = self.root();
        if req.method == "GET" {
            return match files::list_avatars(&root) { Ok(map) => Reply::Json(200, Value::Object(map)), Err(e) => err(e) };
        }
        if req.stranger() {
            return err(stranger_refusal("Changing a face"));
        }
        if self.tickets.team().is_some_and(|team| team.personal_enabled()) && crate::provider::known_provider(p[1]) {
            return err((409, "Change the face or name on the teammate instead.".into()));
        }
        if p.get(2) == Some(&"teammate") {
            let Some(team) = self.tickets.team() else { return err((409, "Team unavailable".into())) };
            let b = match body(req) { Ok(b) => b, Err(e) => return err(e) };
            let slug = b["slug"].as_str().unwrap_or("");
            let saved = team.with_edit_target(slug, p[1], b.get("editTarget"), || {
                let _faces = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
                let map = files::list_avatars(&root)?;
                if b.get("expectedFace") != Some(map.get(p[1]).unwrap_or(&Value::Null)) {
                    return Err((409, "This face changed. Copy your changes and reopen Edit.".into()));
                }
                let next = match b.get("look") {
                    Some(Value::Null) => files::without_avatar(&map, p[1]),
                    Some(look) => files::with_avatar(&map, p[1], look)?,
                    None => return Err(bad("Choose a face or reset it")),
                };
                files::save_avatars(&root, &next)?;
                Ok(next)
            });
            return match saved {
                Ok(Ok(next)) => {
                    self.tickets.bus.emit_json(serde_json::json!({ "type": "avatars.updated" }));
                    Reply::Json(200, Value::Object(next))
                }
                Ok(Err(e)) => err(e),
                Err(e) => err((e.status, e.message)),
            };
        }
        if req.source.as_deref() == Some("ui") && param(&req.query, "faces").as_deref() != Some("2") {
            return err((409, "Refresh this page before changing a face.".into()));
        }
        // An AI's name is its teammate's: the user, or a run or chat that works now, as on the Team screen.
        if p.len() == 3 && req.live.is_none() && !(req.from_user)() {
            return err(stranger_refusal("Naming a teammate"));
        }
        let r = (|| {
            let sent = if req.method == "PUT" { Some(body(req)?) } else { None };
            let guard = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
            let map = files::list_avatars(&root)?;
            let next = if p.len() == 3 {
                let Some(Value::Object(o)) = &sent else { return Err(bad("send {\"name\": \"...\"}")) };
                if !o.contains_key("name") {
                    return Err(bad("send {\"name\": \"...\"}"));
                }
                files::with_bot_name(&map, p[1], o.get("name"))?
            } else if req.method == "PUT" {
                let look = sent.as_ref().unwrap_or(&Value::Null);
                let next = files::with_avatar(&map, p[1], look)?;
                // A historic copy may race another tab or a manual edit, even for a hidden teammate.
                if let Some(expected) = look.get("expectedFace") {
                    let origin = look.get("origin").and_then(Value::as_str).unwrap_or("");
                    if !expected.is_null() || map.contains_key(p[1]) || files::named_bot(origin).is_none()
                        || look.get("expectedSource") != Some(map.get(origin).unwrap_or(&Value::Null))
                    {
                        return Err((409, "The saved face changed. Refresh before copying it.".into()));
                    }
                }
                next
            } else {
                files::without_avatar(&map, p[1])
            };
            files::save_avatars(&root, &next)?;
            drop(guard);
            self.tickets.bus.emit_json(serde_json::json!({ "type": "avatars.updated" }));
            // An AI's new name is its teammate's plain name too.
            if p.len() == 3
                && let Some(team) = self.tickets.team()
                && let Err(e) = team.ai_renamed(p[1])
            {
                eprintln!("[team] {}: its teammate keeps the old name: {}", p[1], e.message);
            }
            Ok(next)
        })();
        match r {
            Ok(m) => Reply::Json(200, Value::Object(m)),
            Err(e) => err(e),
        }
    }

    /// What went out to other people, a page at a time, and what goes out without asking (`send_cards.rs`). A run may
    /// take an Always OK away; only the user's own tap on a card adds one.
    fn sent_messages(&self, req: &Req, p: &[&str]) -> Result<Reply, Refusal> {
        use super::send_cards as sc;
        let root = self.root();
        match (req.method.as_str(), p) {
            ("GET", ["sent-messages"]) => {
                let n = |k: &str| param(&req.query, k).and_then(|v| v.parse::<u64>().ok());
                let page = sc::record_page(&root, n("before"), n("limit").map_or(sc::PAGE, |l| l.min(1000) as usize));
                page.map(|v| Reply::Json(200, v)).map_err(|e| (500, format!("The sent messages can't be read: {e}")))
            }
            ("GET", _) => Ok(Reply::Json(200, Value::Array(sc::rules(&root)))),
            _ => {
                req.no_strangers("Removing an Always OK")?;
                sc::remove_rule(&self.tickets, &root, p[1]).map(|v| Reply::Json(200, v))
            }
        }
    }

    fn snippets(&self, req: &Req, p: &[&str]) -> Reply {
        let root = self.root();
        let bus = &self.tickets.bus;
        let r = match (req.method.as_str(), p.len()) {
            ("GET", 1) => {
                files::add_starter_snippets(&root, bus);
                Ok(Reply::Json(200, Value::Array(files::list_snippets(&root, param(&req.query, "profile").as_deref()))))
            }
            ("POST", 1) => body(req).and_then(|b| files::create_snippet(&root, &null_obj(b), bus)).map(|s| Reply::Json(201, s)),
            ("PATCH", 2) => body(req).and_then(|b| files::update_snippet(&root, p[1], &null_obj(b), bus)).map(|s| Reply::Json(200, s)),
            ("DELETE", 2) => files::remove_snippet(&root, p[1], bus).map(|()| Reply::Empty(204)),
            _ => Err((404, "not found".into())),
        };
        r.unwrap_or_else(err)
    }
}

/// Defer only the column change, even in a mixed edit. Exclude huddle helpers
/// whose header names the host.
fn own_move<'a>(run: Option<&str>, huddle: bool, slug: &str, id: &str, b: &'a Map<String, Value>) -> Option<&'a str> {
    let own = run == Some(format!("{slug}/{id}").as_str()) && !huddle;
    let status = b.get("status").and_then(Value::as_str)?;
    (own && STATUSES.contains(&status)).then_some(status)
}

/// `?? {}` for a body that is JSON null.
fn null_obj(v: Value) -> Value {
    if v.is_null() { json!({}) } else { v }
}

/// The model and effort checks of create and PATCH, for a ticket worked by `provider` (a Codex ticket takes Codex's
/// model names, a Claude ticket Claude's).
pub fn check_model_effort(b: &Map<String, Value>, provider: &str) -> Result<(), Refusal> {
    if let Some(m) = b.get("model").filter(|v| !v.is_null())
        && !m.as_str().is_some_and(|m| valid_model_for(provider, m))
    {
        return Err(bad(format!("\"{}\" is not a model name. Use {}.", js_string(Some(m), ""), model_help_for(provider))));
    }
    if let Some(e) = b.get("effort").filter(|v| !v.is_null())
        && !e.as_str().is_some_and(|e| valid_effort_for(provider, e))
    {
        return Err(bad(format!("\"{}\" is not an effort level. Use {}.", js_string(Some(e), ""), effort_help_for(provider))));
    }
    Ok(())
}

/// A create or PATCH body's `provider`: Some(id), None for missing, null or "" (inherit); refused when unknown.
fn provider_param(b: &Map<String, Value>) -> Result<Option<String>, Refusal> {
    match b.get("provider") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(p)) if p.is_empty() => Ok(None),
        Some(Value::String(p)) if known_provider(p) => match crate::provider::in_use::refusal(p) {
            Some(why) => Err((409, why)),
            None => Ok(Some(p.clone())),
        },
        Some(v) => Err(bad(format!("\"{}\" is not an AI. Use {}.", js_string(Some(v), ""), provider_help()))),
    }
}

/// `startsRun`: Ready (In progress queues there) and Planning start a Claude run.
pub fn starts_run(st: Option<&str>) -> bool {
    matches!(st, Some("ready" | "in_progress" | "planning"))
}


/// `Number(v)` for a JSON value.
pub fn js_to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => {
            let t = js_trim(s);
            match t {
                "" => 0.0,
                "Infinity" | "+Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                _ if t.len() > 2 && t[..2].eq_ignore_ascii_case("0x") => u64::from_str_radix(&t[2..], 16).map(|n| n as f64).unwrap_or(f64::NAN),
                _ if t.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E' | b'+' | b'-')) => t.parse::<f64>().unwrap_or(f64::NAN),
                _ => f64::NAN,
            }
        }
        _ => f64::NAN,
    }
}

/// `hasUncommittedChanges`: the folder has changes its version history doesn't hold (or git can't say).
/// `force: true` of a deletion, in the query or the JSON body.
pub(super) fn forced(req: &Req) -> Result<bool, Refusal> {
    let sent = param(&req.query, "force").is_some_and(|v| v == "true" || v == "1");
    Ok(sent || (req.body.iter().any(|b| !b.is_ascii_whitespace()) && body_obj(req)?.get("force") == Some(&Value::Bool(true))))
}

/// An AI's first call to delete work in progress: what would go, and how to go on.
pub(super) fn ask_force(what: &str, lost: &[String]) -> Refusal {
    let lines: Vec<String> = lost.iter().map(|l| format!("- {l}")).collect();
    (409, format!("Nothing was deleted yet. Deleting {what} would also end or lose:\n{}\nSave or stop what should stay first. To delete it anyway, make the same call again with force: true", lines.join("\n")))
}

pub(super) fn count(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// `t_1 ("Title"), t_2 ("Other")`.
pub(super) fn names<'a>(list: impl Iterator<Item = (&'a str, &'a str)>) -> String {
    list.map(|(id, title)| format!("{id} (\"{title}\")")).collect::<Vec<_>>().join(", ")
}

/// The ticket's own copy of the folder (never a folder it only shares).
pub(super) fn copy_of(t: &Tk) -> Option<&str> {
    if truthy(t.get("workdir")) { None } else { t.get("worktree").and_then(Value::as_str).filter(|s| !s.is_empty()) }
}

pub fn has_uncommitted_changes(dir: &str) -> bool {
    if !std::path::Path::new(dir).exists() {
        return false;
    }
    match std::process::Command::new(crate::git::cmd::git_bin()).args(["status", "--porcelain"]).current_dir(dir).stdin(std::process::Stdio::null()).output() {
        Ok(o) => !o.status.success() || !String::from_utf8_lossy(&o.stdout).trim().is_empty(),
        Err(_) => true,
    }
}

/// `keysAnswerText`: the message that resumes Claude after a key box was answered (names only, never a value).
pub fn keys_answer_text(asked: &[(String, Value)], saved: &[String], self_: bool) -> String {
    let label = |n: &str| asked.iter().find(|(e, _)| e == n).and_then(|(_, l)| l.as_str().map(str::to_string)).unwrap_or_else(|| n.to_string());
    let list = |names: &[String]| names.iter().map(|n| format!("${n} ({})", label(n))).collect::<Vec<_>>().join(", ");
    let all: Vec<String> = asked.iter().map(|(e, _)| e.clone()).collect();
    if self_ || saved.is_empty() {
        return format!("I'll add {} myself. Carry on without it and tell me what is left for me to do.", list(&all));
    }
    let skipped: Vec<String> = all.iter().filter(|n| !saved.contains(n)).cloned().collect();
    let (it, name) = if saved.len() == 1 { ("It is", "that name") } else { ("They are", "those names") };
    let mut s = format!(
        "Saved on this {} for this board: {}. {it} in your environment under {name}: place them with commands that use the variable, and never print a value.",
        ckanban_core::host::MACHINE,
        list(saved)
    );
    if !skipped.is_empty() {
        s.push_str(&format!(" Left empty, not saved: {}.", list(&skipped)));
    }
    s
}

/// The message a connect box's answer resumes the ticket with, with the name the box shows ("claude.ai Gmail" → "Gmail",
/// as `shortName` in web/src/features/connections/claudeSignIn.ts).
pub fn connect_answer_text(service: &str, state: &str) -> String {
    let service = service.strip_prefix("claude.ai").filter(|r| r.starts_with(char::is_whitespace)).map_or(service, str::trim_start);
    if state == "connected" {
        format!("{service} is connected. Its tools are in this run: carry on with what you needed it for.")
    } else {
        format!("I skipped connecting {service}. Carry on without it: do what you can, and tell me what is left for when it is connected.")
    }
}

#[cfg(test)]
mod connect_card_tests {
    use super::*;

    #[test]
    fn answers_resume_with_plain_messages() {
        assert_eq!(connect_answer_text("claude.ai Gmail", "connected"), "Gmail is connected. Its tools are in this run: carry on with what you needed it for.");
        assert!(connect_answer_text("linear", "skipped").starts_with("I skipped connecting linear. Carry on without it"));
        assert!(connect_answer_text("claude.ai Whimsical", "skipped").starts_with("I skipped connecting Whimsical. Carry on"));
        assert!(connect_answer_text("claude.ai", "skipped").starts_with("I skipped connecting claude.ai. Carry on"));
        assert!(wanted("POST", "/api/profiles/b/tickets/t_1/connect-cards/u1"));
        assert!(!wanted("PUT", "/api/profiles/b/tickets/t_1/connect-cards/u1"));
    }

    use crate::api::{RunControl, SessionInfo};
    use crate::core::{Core, Services};
    use futures_util::future::BoxFuture;
    use parking_lot::Mutex;

    /// The ticket's conversation: a key box and a Connect box.
    struct Convo;
    impl SessionInfo for Convo {
        fn summary(&self, _: &str) -> Option<Value> {
            None
        }
        fn version(&self, _: &str) -> Option<String> {
            None
        }
        fn entries(&self, _: &str) -> Vec<Value> {
            vec![
                json!({ "uuid": "tu_keys", "role": "assistant", "keys": { "keys": [{ "envName": "SENTRY_AUTH_TOKEN", "label": "Sentry token" }], "reason": "r", "replace": false } }),
                json!({ "uuid": "tu_connect", "role": "assistant", "connect": { "service": "claude.ai Enterpret", "reason": "r" } }),
            ]
        }
    }

    /// What the answers told Claude.
    #[derive(Default)]
    struct Told(Mutex<Vec<String>>);
    impl BoardHooks for Told {
        fn chat_next_run(&self, _: &str, _: &str, text: &str) -> BoxFuture<'_, Result<(), String>> {
            self.0.lock().push(text.to_string());
            Box::pin(async { Ok(()) })
        }
    }

    fn board() -> (tempfile::TempDir, Arc<Core>, Writes, Arc<Told>) {
        board_with(Services::stand_ins())
    }

    fn board_with(services: Services) -> (tempfile::TempDir, Arc<Core>, Writes, Arc<Told>) {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let core = Core::new(d.path(), services);
        let told = Arc::new(Told::default());
        core.tickets.set_hooks(told.clone());
        let writes = Writes::new(core.tickets.clone(), core.reads.clone(), Arc::new(Convo), Arc::new(|_: &str, k: &[(String, Option<Value>, Value)]| Ok(k.iter().map(|x| x.0.clone()).collect())));
        (d, core, writes, told)
    }

    fn ticket(core: &Core) -> String {
        let mut m = Map::new();
        m.insert("title".into(), "T".into());
        m.insert("body".into(), "".into());
        m.insert("status".into(), "review".into());
        let id = core.tickets.create("b", m).unwrap().id.clone();
        core.tickets.update_with("b", &id, |_| Ok(Map::from_iter([("sessionId".to_string(), json!("s1"))]))).unwrap();
        id
    }

    #[test]
    fn regression_concurrent_tag_additions() {
        // Both requests have read the ticket before either writes, and the second one checks it after the first one's write.
        struct SyncReads(std::sync::Barrier, parking_lot::ReentrantMutex<()>);
        impl RunControl for SyncReads {
            fn start_guard(&self) -> Option<parking_lot::ReentrantMutexGuard<'_, ()>> {
                self.0.wait();
                Some(self.1.lock())
            }
            fn is_running(&self, _: &str, _: &str) -> bool {
                false
            }
            fn running_key(&self, _: &str, _: &str) -> Option<String> {
                None
            }
            fn holds_slot(&self, _: &str, _: &str) -> bool {
                false
            }
            fn start(&self, _: &str, _: &str) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn stop(&self, _: &str, _: &str) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn chat(&self, _: &str, _: &str, _: &str) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn active_work(&self) -> Vec<String> {
                Vec::new()
            }
            fn busy_boards(&self) -> Vec<String> {
                Vec::new()
            }
            fn running_tickets(&self) -> Vec<(String, String)> {
                Vec::new()
            }
        }
        let mut services = Services::stand_ins();
        services.runs = Arc::new(SyncReads(std::sync::Barrier::new(2), parking_lot::ReentrantMutex::new(())));
        struct AnyBrowser;
        impl BoardHooks for AnyBrowser {
            fn browsers(&self, _: &str, _: bool, _: Option<&Value>, _: Option<&Value>) -> Result<(Value, Value), Refusal> {
                Ok((Value::Null, Value::Null))
            }
        }
        let (_d, core, w, _) = board_with(services);
        core.tickets.set_hooks(Arc::new(AnyBrowser));
        let id = ticket(&core);
        core.tickets.patch("b", &id, json!({"tags":["enquiry"],"suggestedTags":["met","post","later"]}).as_object().unwrap().clone()).unwrap();
        std::thread::scope(|scope| {
            for tag in ["Met", "post"] {
                let req = Req {
                    method: "PATCH".into(), path: format!("/api/profiles/b/tickets/{id}"),
                    query: String::new(), run: None, huddle: false, source: Some("ui".into()),
                    agent: None, agent_id: None, content_type: "application/json".into(), file_name: None,
                    body: json!({"addTags":[tag],"chrome":null}).to_string().into_bytes(),
                    user: Arc::new(|| true), from_user: Arc::new(|| true), live: None,
                };
                let (w, id) = (&w, &id);
                scope.spawn(move || { w.patch(&req, "b", id).unwrap(); });
            }
        });
        let t = core.tickets.get("b", &id).unwrap();
        let mut tags = t.tags.clone();
        tags.sort();
        assert_eq!(tags, ["enquiry", "met", "post"]);
        assert_eq!(t.get("suggestedTags"), Some(&json!(["later"])));
    }

    fn post(w: &Writes, id: &str, what: &str, body: Value) -> (u16, Value) {
        let req = Req {
            method: "POST".into(),
            path: format!("/api/profiles/b/tickets/{id}/{what}"),
            query: String::new(),
            run: None,
            huddle: false,
            source: Some("ui".into()),
            agent: None, agent_id: None,
            content_type: "application/json".into(),
            file_name: None,
            body: body.to_string().into_bytes(),
            user: Arc::new(|| true),
            from_user: Arc::new(|| true),
            live: None,
        };
        match w.answer(&req) {
            Some(Reply::Json(st, v)) => (st, v),
            _ => panic!("no JSON answer"),
        }
    }

    #[test]
    fn box_answers_resume_claude_with_a_hidden_board_message() {
        let (_d, core, w, told) = board();
        let id = ticket(&core);
        let (st, v) = post(&w, &id, "connect-cards/tu_connect", json!({ "state": "connected" }));
        assert_eq!(st, 202, "{v}");
        assert_eq!(v["connectCards"]["tu_connect"]["state"], "connected");
        let (st, v) = post(&w, &id, "key-cards/tu_keys", json!({ "keys": { "SENTRY_AUTH_TOKEN": "v-1" } }));
        assert_eq!(st, 202, "{v}");
        let sent = told.0.lock().clone();
        assert_eq!(sent.len(), 2);
        for text in &sent {
            // Claude reads it, marked as the board's; the chat (and everything that counts the user's messages) never shows it.
            assert!(text.contains(r#"hidden="resume""#) && !text.contains("v-1"), "{text}");
            assert_eq!(crate::sessions::markers::user_text(&json!(text)), None, "{text}");
        }
        assert!(sent[0].contains("Enterpret is connected."));
        assert!(sent[1].contains("$SENTRY_AUTH_TOKEN"));
    }

    #[test]
    fn a_message_while_the_connect_box_waits_closes_it_and_a_late_answer_is_refused() {
        let (_d, core, w, told) = board();
        let id = ticket(&core);
        w.carry_on_connect("b", &id);
        let t = core.tickets.get("b", &id).unwrap();
        assert_eq!(t.get("connectCards").unwrap()["tu_connect"]["state"], "carried");
        assert_eq!(t.get("connectCards").unwrap()["tu_connect"]["service"], "claude.ai Enterpret");
        let (st, v) = post(&w, &id, "connect-cards/tu_connect", json!({ "state": "connected" }));
        assert_eq!(st, 409);
        assert!(v["error"].as_str().unwrap().contains("already answered: you carried on in the chat"), "{v}");
        assert_eq!(post(&w, &id, "connect-cards/tu_connect", json!({ "state": "skipped" })).0, 409);
        assert!(told.0.lock().is_empty(), "Claude is told nothing");
        // The key box stays open after a message: it can still be answered.
        assert_eq!(post(&w, &id, "key-cards/tu_keys", json!({ "self": true })).0, 202);
        // An answered box stays as it was.
        let id2 = ticket(&core);
        assert_eq!(post(&w, &id2, "connect-cards/tu_connect", json!({ "state": "skipped" })).0, 202);
        w.carry_on_connect("b", &id2);
        assert_eq!(core.tickets.get("b", &id2).unwrap().get("connectCards").unwrap()["tu_connect"]["state"], "skipped");
    }
}

#[cfg(test)]
mod refusal_tests {
    use super::*;

    #[test]
    fn a_full_disk_is_said_in_plain_words() {
        let e = std::io::Error::from_raw_os_error(libc::ENOSPC).to_string();
        for (raw, plain) in [(e.clone(), "No space left on the disk"), (format!("Not saved: {e}"), "Not saved: No space left on the disk"), ("ticket not found".into(), "ticket not found")] {
            let Reply::Json(500, v) = err((500, raw)) else { panic!("a JSON answer") };
            assert_eq!(v["error"], plain);
        }
    }
}

#[cfg(test)]
mod own_move_tests {
    use super::*;

    fn body(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn the_tickets_own_run_may_ask_for_done() {
        assert_eq!(own_move(Some("b/t1"), false, "b", "t1", &body(json!({ "status": "done" }))), Some("done"));
    }

    #[test]
    fn a_huddle_helper_never_moves_its_hosts_card() {
        assert_eq!(own_move(Some("b/t1"), true, "b", "t1", &body(json!({ "status": "done" }))), None);
    }

    #[test]
    fn only_own_moves_are_deferred_including_mixed_edits() {
        assert_eq!(own_move(Some("b/t2"), false, "b", "t1", &body(json!({ "status": "done" }))), None);
        assert_eq!(own_move(Some("b/t1"), false, "b", "t1", &body(json!({ "status": "review" }))), Some("review"));
        assert_eq!(own_move(Some("b/t1"), false, "b", "t1", &body(json!({ "status": "done", "title": "x" }))), Some("done"));
        assert_eq!(own_move(None, false, "b", "t1", &body(json!({ "status": "done" }))), None);
    }
}

#[cfg(test)]
mod huddle_gate_route_tests {
    use super::*;
    use crate::api::StandIn;
    use crate::core::{Core, Services};
    use crate::tickets::huddle_gate::{CLOSE_REQUESTED, LiveHuddle, QUIET, WORKING};
    use parking_lot::Mutex;

    /// The ticket's live huddles; a close takes one away and is recorded with its reason.
    struct Huddled {
        live: Mutex<Vec<LiveHuddle>>,
        closed: Mutex<Vec<(String, Option<String>)>>,
    }
    impl BoardHooks for Huddled {
        fn run_state(&self, _: &str, _: &str) -> super::super::hooks::RunState {
            super::super::hooks::RunState { active: true, chat_mode: Some("refine".into()), ..Default::default() }
        }
        fn live_huddles(&self, _slug: &str, _id: &str) -> Vec<LiveHuddle> {
            self.live.lock().clone()
        }
        fn close_huddle(&self, _slug: &str, hid: &str, why: Option<&str>) -> Result<(), String> {
            self.live.lock().retain(|h| h.id != hid);
            self.closed.lock().push((hid.into(), why.map(str::to_string)));
            Ok(())
        }
    }

    struct Board {
        _d: tempfile::TempDir,
        core: Arc<Core>,
        writes: Writes,
        hooks: Arc<Huddled>,
    }

    fn board(state: &'static str, wait: bool) -> (Board, String) {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let core = Core::new(d.path(), Services::stand_ins());
        let hooks = Arc::new(Huddled { live: Mutex::new(vec![LiveHuddle { id: "h1".into(), state, hand_in_waiting: wait, why: "" }]), closed: Mutex::new(vec![]) });
        core.tickets.set_hooks(hooks.clone());
        let writes = Writes::new(core.tickets.clone(), core.reads.clone(), Arc::new(StandIn), Arc::new(|_: &str, _: &[(String, Option<Value>, Value)]| Ok(vec![])));
        let mut m = Map::new();
        m.insert("title".into(), "Host".into());
        m.insert("body".into(), "".into());
        m.insert("status".into(), "backlog".into());
        let id = core.tickets.create("b", m).unwrap().id.clone();
        (Board { _d: d, core, writes, hooks }, id)
    }

    fn patch(b: &Board, id: &str, body: Value, run: Option<&str>, source: Option<&str>) -> (u16, Value) {
        let req = Req {
            method: "PATCH".into(),
            path: format!("/api/profiles/b/tickets/{id}"),
            query: String::new(),
            run: run.map(str::to_string),
            huddle: false,
            source: source.map(str::to_string),
            agent: None, agent_id: None,
            content_type: "application/json".into(),
            file_name: None,
            body: body.to_string().into_bytes(),
            user: Arc::new(|| true),
            from_user: Arc::new(|| true),
            // As `identify` proves it: the ticket's own run works, any other name is forged.
            live: run.filter(|r| *r == format!("b/{id}")).map(|_| Live { board: "b".into(), id: id.into(), seat: crate::runloop::live_pass::Seat::Run, named: false }),
        };
        match b.writes.answer(&req) {
            Some(Reply::Json(st, v)) => (st, v),
            _ => panic!("no JSON answer"),
        }
    }

    #[test]
    fn own_tags_without_a_message() {
        let (b, id) = board(QUIET, false);
        let run = format!("b/{id}");
        let (code, v) = patch(&b, &id, json!({"tags":["enquiry","met"]}), Some(&run), None);
        assert_eq!(code, 200, "{v}");
        assert_eq!(v["tags"], json!(["enquiry","met"]));
        for other in ["b/other", &format!("other/{id}")] {
            assert_eq!(patch(&b, &id, json!({"tags":[]}), Some(other), None).0, 403);
        }
        assert_eq!(patch(&b, &id, json!({"status":"wrong","tags":[]}), Some(&run), None).0, 400);
        assert_eq!(b.core.tickets.get("b", &id).unwrap().tags, ["enquiry", "met"]);
    }

    fn make(b: &Board, body: Value, run: Option<&str>) -> (u16, Value) {
        let req = Req {
            method: "POST".into(),
            path: "/api/profiles/b/tickets".into(),
            query: String::new(),
            run: run.map(str::to_string),
            huddle: false,
            source: None,
            agent: None, agent_id: None,
            content_type: "application/json".into(),
            file_name: None,
            body: body.to_string().into_bytes(),
            user: Arc::new(|| true),
            from_user: Arc::new(|| true),
            live: run.map(|r| split_run(r)).map(|(board, id)| Live { board, id, seat: crate::runloop::live_pass::Seat::Run, named: false }),
        };
        match b.writes.answer(&req) {
            Some(Reply::Json(st, v)) => (st, v),
            _ => panic!("no JSON answer"),
        }
    }

    #[test]
    fn a_link_ticket_gets_its_name_from_the_teammate_until_the_user_gives_one() {
        let (b, _) = board(QUIET, false);
        let url = "https://a.slack.com/archives/D1/p1";
        let link = json!({ "title": "Slack link", "body": format!("{url}\n\nFix the button."), "status": "backlog", "mode": "auto", "fromLink": url });
        let (code, v) = make(&b, link.clone(), None);
        assert_eq!(code, 201, "{v}");
        assert_eq!((&v["mode"], &v["fromLink"]), (&json!("interview"), &json!({ "url": url, "title": "Slack link", "said": true })));
        assert!(!truthy(v.get("main")), "{v}");
        let id = v["id"].as_str().unwrap().to_string();
        let run = format!("b/{id}");
        assert_eq!(make(&b, link, Some(&run)).0, 400);
        let title = |x: &str, run: Option<&str>| patch(&b, &id, json!({ "title": x }), run, None).1["title"].clone();
        assert_eq!(title("Reply to Mei Ling", Some(&run)), "Reply to Mei Ling");
        assert_eq!(title("Reply to Mei Ling about QA", Some(&run)), "Reply to Mei Ling about QA");
        assert_eq!(title("Mei Ling", None), "Mei Ling");
        assert_eq!(title("Reply to Mei Ling", Some(&run)), "Mei Ling");
        // Text behind the link never starts the work: only the user's words do.
        b.hooks.live.lock().clear();
        patch(&b, &id, json!({ "body": url }), None, None);
        let (code, v) = patch(&b, &id, json!({ "body": "## Scope\nScreen changes: no", "status": "ready" }), Some(&run), None);
        assert_eq!(code, 409, "{v}");
        assert!(v["error"].as_str().unwrap().contains("hasn't picked a step"), "{v}");
        // The rest of the same change is still saved.
        let (code, v) = patch(&b, &id, json!({ "title": "Reply", "body": "the plan" }), Some(&run), None);
        assert_eq!((code, &v["title"], &v["body"]), (200, &json!("Mei Ling"), &json!("the plan")));
        // Only a link: a typed title makes the same ticket as before.
        let (_, v) = make(&b, json!({ "title": "Reply", "body": url, "status": "backlog" }), None);
        assert!(truthy(v.get("main")) && v.get("fromLink").is_none(), "{v}");
    }

    #[test]
    fn a_picture_alone_makes_a_ticket_and_its_text_never_starts_work() {
        let (b, _) = board(QUIET, false);
        let url = format!("/api/attachments/{}.png", "a".repeat(32));
        let img = format!("![image]({url})");
        let (code, v) = make(&b, json!({ "title": "", "body": img, "status": "backlog", "mode": "auto", "fromPicture": true }), None);
        assert_eq!((code, &v["title"], &v["mode"]), (201, &json!("Picture"), &json!("interview")), "{v}");
        assert_eq!(v["fromLink"], json!({ "url": url, "title": "Picture", "picture": true }));
        assert!(!truthy(v.get("main")), "{v}");
        let id = v["id"].as_str().unwrap().to_string();
        let run = format!("b/{id}");
        assert_eq!(patch(&b, &id, json!({ "title": "Late bill" }), Some(&run), None).1["title"], "Late bill");
        let (code, v) = patch(&b, &id, json!({ "body": format!("{img}\n\n## Scope\nScreen changes: no"), "status": "ready" }), Some(&run), None);
        assert_eq!(code, 409, "{v}");
        // A run, a missing picture and nothing at all are refused.
        assert_eq!(make(&b, json!({ "body": img, "fromPicture": true }), Some(&run)).0, 400);
        for no in [json!({ "body": "words", "fromPicture": true }), json!({ "body": img }), json!({ "title": " ", "body": "" }), json!({ "body": img, "fromPicture": "yes" })] {
            assert_eq!(make(&b, no.clone(), None).0, 400, "{no}");
        }
        // A typed title and a link win over the picture.
        let (_, v) = make(&b, json!({ "title": "Fix it", "body": img, "status": "backlog", "fromPicture": true }), None);
        assert!(truthy(v.get("main")) && v.get("fromLink").is_none(), "{v}");
        let link = "https://a.b/c";
        let (_, v) = make(&b, json!({ "title": "a.b link", "body": format!("{link}\n\n{img}"), "status": "backlog", "fromLink": link, "fromPicture": true }), None);
        assert_eq!(v["fromLink"], json!({ "url": link, "title": "a.b link" }));
    }

    fn status(b: &Board, id: &str) -> String {
        b.core.tickets.get("b", id).unwrap().status.clone()
    }

    #[test]
    fn the_409_names_the_huddle_and_its_state() {
        for (state, wait) in [(WORKING, false), (QUIET, false), (CLOSE_REQUESTED, true)] {
            let (b, id) = board(state, wait);
            let (st, v) = patch(&b, &id, json!({ "status": "ready" }), None, Some("ui"));
            assert_eq!(st, 409, "{state}");
            assert_eq!((&v["confirm"], &v["huddleId"], &v["huddleState"], &v["handInWaiting"]), (&json!("huddle-open"), &json!("h1"), &json!(state), &json!(wait)));
            assert!(v["error"].as_str().is_some_and(|e| !e.is_empty()));
            assert_eq!(status(&b, &id), "backlog");
            assert!(b.hooks.closed.lock().is_empty());
        }
    }

    #[test]
    fn a_huddle_that_asked_to_close_is_closed_and_the_work_starts() {
        let (b, id) = board(CLOSE_REQUESTED, false);
        let (st, v) = patch(&b, &id, json!({ "status": "ready" }), None, Some("ui"));
        assert_eq!(st, 200, "{v}");
        assert_eq!(status(&b, &id), "ready");
        assert_eq!(*b.hooks.closed.lock(), vec![("h1".to_string(), Some(huddle_gate::FINISHED_WHY.to_string()))]);
    }

    #[test]
    fn the_user_may_close_the_huddle_and_start_or_start_anyway() {
        let (b, id) = board(WORKING, false);
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "closeHuddle": "yes" }), None, Some("ui")).0, 400);
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "closeHuddle": true }), None, Some("ui")).0, 200);
        assert_eq!(status(&b, &id), "ready");
        assert_eq!(*b.hooks.closed.lock(), vec![("h1".to_string(), None)]);

        let (b, id) = board(WORKING, false);
        assert_eq!(patch(&b, &id, json!({ "status": "in_progress", "confirmParallel": true }), None, Some("ui")).0, 200);
        assert_eq!(status(&b, &id), "ready", "nothing runs here, so In progress waits in Ready");
        assert!(b.hooks.closed.lock().is_empty(), "start anyway keeps the huddle");

        // Another program (the CLI) starts as before.
        let (b, id) = board(WORKING, false);
        assert_eq!(patch(&b, &id, json!({ "status": "ready" }), None, None).0, 200);
    }

    /// The page's start sent again (a slow line, a second press): the ticket has moved on, so only the rest is saved.
    #[test]
    fn a_repeated_start_leaves_a_ticket_that_moved_on_as_it_is() {
        for (saw, now) in [("backlog", "review"), ("planning", "in_progress"), ("planning", "ready"), ("backlog", "done")] {
            let (b, id) = board(WORKING, false);
            b.core.tickets.patch("b", &id, Map::from_iter([("status".into(), now.into())])).unwrap();
            let again = json!({ "status": "ready", "sawStatus": saw, "freshChat": true, "oneSession": true, "closeHuddle": true, "title": "Renamed" });
            let (st, v) = patch(&b, &id, again, None, Some("ui"));
            assert_eq!((st, &v["status"], &v["title"]), (200, &json!(now), &json!("Renamed")), "{saw} then {now}: {v}");
            assert_eq!(status(&b, &id), now);
            assert!(b.hooks.closed.lock().is_empty(), "no huddle closes for it");
        }
    }

    #[test]
    fn sent_back_on_purpose_or_without_the_field_a_ticket_starts_again() {
        for body in [json!({ "status": "ready", "sawStatus": "review", "confirmParallel": true }), json!({ "status": "ready", "confirmParallel": true })] {
            let (b, id) = board(WORKING, false);
            b.core.tickets.patch("b", &id, Map::from_iter([("status".into(), "review".into())])).unwrap();
            assert_eq!(patch(&b, &id, body, None, Some("ui")).0, 200);
            assert_eq!(status(&b, &id), "ready");
        }
        // A first start, and a page that saw Backlog moving it anywhere else.
        let (b, id) = board(WORKING, false);
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "sawStatus": "backlog", "confirmParallel": true }), None, Some("ui")).0, 200);
        assert_eq!(status(&b, &id), "ready");
        assert_eq!(patch(&b, &id, json!({ "status": "done", "sawStatus": "backlog" }), None, Some("ui")).0, 200);
        assert_eq!(status(&b, &id), "done");
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "sawStatus": "nowhere" }), None, Some("ui")).0, 400);
    }

    #[test]
    fn a_refused_move_closes_no_huddle() {
        let (b, id) = board(CLOSE_REQUESTED, false);
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "pinned": "yes" }), None, Some("ui")).0, 400);
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "freshChat": 1 }), None, Some("ui")).0, 400);
        assert_eq!(patch(&b, &id, json!({ "status": "ready", "closeHuddle": true, "pinned": "yes" }), None, Some("ui")).0, 400);
        assert_eq!(status(&b, &id), "backlog");
        assert!(b.hooks.closed.lock().is_empty());
    }

    #[test]
    fn close_and_start_is_refused_while_a_hand_in_waits() {
        for state in [WORKING, QUIET, CLOSE_REQUESTED] {
            let (b, id) = board(state, true);
            let (st, v) = patch(&b, &id, json!({ "status": "ready", "closeHuddle": true }), None, Some("ui"));
            assert_eq!(st, 409, "{state}");
            assert_eq!((&v["confirm"], &v["huddleId"], &v["handInWaiting"]), (&json!("huddle-open"), &json!("h1"), &json!(true)));
            assert!(v["error"].as_str().unwrap().contains("hand-in"), "{v}");
            assert_eq!(status(&b, &id), "backlog");
            assert!(b.hooks.closed.lock().is_empty());
        }
    }

    #[test]
    fn a_runs_own_move_to_ready_is_refused_while_the_huddle_holds_it() {
        let (b, id) = board(QUIET, false);
        let run = format!("b/{id}");
        let (st, v) = patch(&b, &id, json!({ "status": "ready" }), Some(&run), None);
        assert_eq!(st, 409);
        assert!(v["error"].as_str().unwrap().starts_with("Not moved: huddle h1"), "{v}");
        assert_eq!(v["huddleState"], "quiet");
        let (st, v) = patch(&b, &id, json!({ "status": "ready", "closeHuddle": true }), Some(&run), None);
        // Past the huddle's gate: a working run may close it. Its own move waits for the run's end, and no run works in
        // this test's board, so the move goes no further and the huddle stays open.
        assert_eq!((st, v["error"].as_str()), (409, Some("The run ended before the move could be queued.")), "{v}");
        assert_eq!(status(&b, &id), "backlog");
        assert!(b.hooks.closed.lock().is_empty());
    }
}

/// A deletion's last check and the name's removal hold `Team::naming_closed`; a new ticket for that teammate waits, then
/// finds it gone, so no open desk is left naming a deleted teammate.
#[cfg(test)]
mod naming_tests {
    use super::*;
    use crate::api::StandIn;
    use crate::core::{Core, Services};
    use serde_json::json;

    /// `seat_fields` as the run loop answers it: the teammate as the board has it now, else 404.
    struct Seats(Arc<crate::team::Team>);
    impl BoardHooks for Seats {
        fn seat_fields(&self, slug: &str, name: &str) -> Result<Map<String, Value>, (u16, String)> {
            let who = self.0.who(slug);
            let row = who.get(name.trim_start_matches('@')).ok_or_else(|| (404, format!("There is no teammate @{name} on this board.")))?;
            Ok(Map::from_iter([("teammate".to_string(), row.get("name").cloned().unwrap_or(Value::Null))]))
        }
    }

    #[test]
    fn guarded_defaults_idea_waits_for_rename() {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(d.path().join("profiles/b/profile.json"), json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" }).to_string()).unwrap();
        let presets = d.path().join("profiles/b/huddle-presets.json");
        std::fs::write(&presets, json!([{ "name": "goner", "prompt": "Help.", "provider": "claude" }]).to_string()).unwrap();
        let core = Core::new(d.path(), Services::stand_ins());
        let team = Arc::new(crate::team::Team::new(d.path()));
        core.tickets.set_team(team.clone());
        core.tickets.set_hooks(Arc::new(Seats(team.clone())));
        std::fs::write(d.path().join("teammates.json"), r#"{"coreAgent":"goner"}"#).unwrap();
        std::fs::write(d.path().join("teammates-moved.json"), "{}").unwrap();
        let closed = team.naming_closed();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let input = json!({"title":"Idea","status":"backlog","madeFrom":"old"});
            tx.send(core.tickets.create("b", input.as_object().unwrap().clone()).unwrap()).unwrap();
        });
        assert!(rx.recv_timeout(std::time::Duration::from_millis(250)).is_err());
        std::fs::write(presets, r#"[{"name":"renamed","prompt":"Help.","provider":"claude"}]"#).unwrap();
        std::fs::write(d.path().join("teammates.json"), r#"{"coreAgent":"renamed"}"#).unwrap();
        drop(closed);
        assert_eq!(rx.recv().unwrap().get("teammate").unwrap(),"renamed");
        worker.join().unwrap();
    }

    #[test]
    fn a_ticket_made_for_a_teammate_being_deleted_waits_and_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(d.path().join("profiles/b/profile.json"), json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" }).to_string()).unwrap();
        let presets = d.path().join("profiles/b/huddle-presets.json");
        std::fs::write(&presets, json!([{ "name": "goner", "prompt": "Help.", "provider": "claude" }]).to_string()).unwrap();
        let core = Core::new(d.path(), Services::stand_ins());
        let team = Arc::new(crate::team::Team::new(d.path()));
        core.tickets.set_team(team.clone());
        core.tickets.set_hooks(Arc::new(Seats(team.clone())));
        let writes = Writes::new(core.tickets.clone(), core.reads.clone(), Arc::new(StandIn), Arc::new(|_: &str, _: &[(String, Option<Value>, Value)]| Ok(vec![])));
        let (tx, rx) = std::sync::mpsc::channel();
        let gate = std::thread::spawn(move || {
            let _closed = team.naming_closed();
            tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(300));
            // As the deletion's last step does.
            std::fs::write(&presets, "[]").unwrap();
        });
        rx.recv().unwrap();
        let t0 = std::time::Instant::now();
        let req = Req {
            method: "POST".into(),
            path: "/api/profiles/b/tickets".into(),
            query: String::new(),
            run: None,
            huddle: false,
            source: Some("ui".into()),
            agent: None, agent_id: None,
            content_type: "application/json".into(),
            file_name: None,
            body: json!({ "title": "For goner", "body": "", "status": "backlog", "teammate": "goner" }).to_string().into_bytes(),
            user: Arc::new(|| true),
            from_user: Arc::new(|| true),
            live: None,
        };
        let Some(Reply::Json(st, v)) = writes.answer(&req) else { panic!("no JSON answer") };
        assert!(t0.elapsed() >= std::time::Duration::from_millis(250), "it waited for the deletion");
        assert_eq!(st, 404, "{v}");
        gate.join().unwrap();
    }
}

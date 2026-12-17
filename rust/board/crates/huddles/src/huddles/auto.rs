//! Chat-requested starts on the existing /auto endpoint and completion of legacy reviews.
//! Everything here runs under the room's lock (`Huddles::op`).

use serde_json::Value;

use super::agents::{Agents, typed_huddle};
use super::model::*;
use super::service::{AutoInput, Huddles, Origin, R, UserStart};
use crate::prompts::deps::USER_HUDDLE_TRIGGER;
use crate::prompts::huddle as hp;
use crate::runloop::types::ChatOptions;
use crate::team::Fail;

const MAX_CHAT_COST_USD: f64 = 100.0;

/// How an auto huddle closed while its host was in In progress (`Agents::go_on`).
pub(super) struct Closed {
    hid: String,
    by_user: bool,
    why: String,
}

fn fail<T>(status: u16, msg: impl Into<String>) -> R<T> {
    Err(Fail::new(status, msg))
}

impl Agents {
    /// `userAskedRun`: the run answers a message the user typed (not a slash command), or one handed to it.
    fn user_asked_run(&self, slug: &str, id: &str) -> bool {
        let Some(r) = self.board.run_of(slug, id) else { return false };
        let st = r.st.lock();
        !st.stop_requested && (st.chat.as_ref().is_some_and(|c| c.user && c.slash.is_none()) || st.user_steered)
    }

    /// `setAutoHuddle`: the ticket's auto huddle state, with `extra` fields.
    fn set_auto_huddle(&self, h: &Huddles, slug: &str, id: &str, auto: Value, extra: Obj) {
        if h.ticket(slug, id).is_none() {
            return;
        }
        let mut patch = obj_of([("autoHuddle", auto)]);
        patch.extend(extra);
        if let Err(e) = self.board.patch(slug, id, patch) {
            eprintln!("[huddle] {slug}/{id}: {}", e.message);
        }
    }

    pub(super) fn start_auto_now(&self, h: &Huddles, slug: &str, host_id: &str, input: &AutoInput) -> R<(Obj, String)> {
        let profile = self.board.profile(slug);
        let host = h.ticket(slug, host_id);
        let (Some(_), Some(host)) = (profile, host) else { return fail(404, format!("ticket {host_id} not found")) };
        let reason: String = crate::prompts::js::trim(&input.reason).split_whitespace().collect::<Vec<_>>().join(" ");
        let reason = crate::prompts::js::slice16(&reason, 200).to_string();
        if reason.is_empty() {
            return fail(400, "reason is required: one line on why the user requested a huddle");
        }
        if let Some(m) = input.max_cost_usd
            && !(m.is_finite() && m > 0.0)
        {
            return fail(400, "maxCostUsd must be a positive amount");
        }
        if input.trigger.as_deref().map(crate::prompts::js::trim) != Some(USER_HUDDLE_TRIGGER) {
            return fail(403, "Automatic huddles are disabled. Only a user request in chat can start a huddle here.");
        }
        self.start_for_user(h, slug, host_id, &host.status, input, &reason)
    }

    /// `startForUser`: trigger "user": the user typed in the ticket's chat that a huddle should start now.
    fn start_for_user(&self, h: &Huddles, slug: &str, host_id: &str, status: &str, input: &AutoInput, reason: &str) -> R<(Obj, String)> {
        let propose = "; call propose_huddle instead so the user can press Start on the card";
        if status == "planning" || status == "backlog" {
            let col = if status == "planning" { "Planning" } else { "Backlog" };
            return fail(403, format!("in {col} a huddle only starts when the user presses Start on a proposal card{propose}"));
        }
        if !self.user_asked_run(slug, host_id) {
            return fail(403, format!("trigger {USER_HUDDLE_TRIGGER} only works while this ticket's run answers a message the user typed in its chat{propose}"));
        }
        let template = input.template.as_deref().map(crate::prompts::js::trim).filter(|t| !t.is_empty()).map(str::to_string);
        let roster = input.roster.clone().unwrap_or_default();
        if roster.is_empty() && template.is_none() {
            return fail(400, "pass a template or a roster: the roles the user asked for, each prompt saying what to do, plus a lead (e.g. qa-lead) when there are 2 or more");
        }
        let max_cost = input.max_cost_usd.map(|m| m.min(MAX_CHAT_COST_USD));
        let origin = Origin { auto: None, by_user: Some(UserStart { reason: reason.to_string(), asked: input.max_cost_usd }), how: Default::default() };
        let topic = input.topic.as_ref().map(|t| Value::from(t.clone()));
        let huddle = h.create_by(slug, host_id, roster, None, max_cost, template.as_deref(), topic.as_ref(), &origin, &input.ais)?;
        let what = template.as_deref().unwrap_or("custom roster");
        self.board.note(slug, host_id, &format!("Huddle started because the user asked in the chat ({what}): {reason}"));
        Ok((huddle, template.unwrap_or_else(|| "custom".into())))
    }

    /// `autoEnded`: closed by @main or because the host is done or deleted; halt: a brake stopped it (the host is
    /// woken to decide whether it may land); user: the user stopped or closed it (a host that only waited for it goes
    /// to Review, see `go_on`).
    pub(super) fn auto_ended_now(&self, h: &Huddles, slug: &str, hid: &str, how: &str, why: &str) {
        let x = h.load(slug, hid);
        let t = x.as_ref().and_then(|x| h.ticket(slug, s(x, "hostTicket")));
        if let (Some(x), Some(t)) = (&x, &t)
            && t.json.get("autoHuddle").and_then(|a| a.get("huddleId")).and_then(Value::as_str) == Some(hid)
        {
            // A halt wakes the host below; after a close, a host left in In progress with no run is moved on. Kept
            // before `go_on` looks for a run: one ending right now then sees it at its end (`on_ticket`).
            if how != "halt" && t.status == "in_progress" {
                self.go_on.lock().insert(format!("{slug}/{}", t.id), Closed { hid: hid.to_string(), by_user: how == "user", why: why.to_string() });
            }
            self.set_auto_huddle(h, slug, &t.id, Value::Null, Obj::new());
            self.go_on(h, slug, &t.id);
            if how == "halt" && t.status != "done" {
                let open = list(x, "findings").iter().filter(|f| s(f, "status") == "open").count();
                let text = hp::auto_huddle_stopped_prompt(&typed_huddle(x), why, open);
                if let Err(e) = self.board.chat(slug, &t.id, &text, ChatOptions { host_wake: true, ..Default::default() }) {
                    self.board.note(slug, &t.id, &format!("Auto huddle stopped ({why}) and the ticket couldn't be woken: {}", e.message));
                }
            }
        }
    }

    /// Moves on a host whose auto huddle closed, once nothing runs on it. A run that goes on after the close normally
    /// ends the ticket itself (Review or Done) and nothing is left to do. But @main's turn may have ended before the
    /// close, or a run that keeps the card where it is may have been going (a reply to another huddle, a main ticket's
    /// chat): then the ticket would stay in In progress with nothing to wait for. The user's close sends it to Review;
    /// after @main's own close it is woken once more to finish its work.
    fn go_on(&self, h: &Huddles, slug: &str, id: &str) {
        if self.board.is_running(slug, id) {
            return; // Looked at again when the run ends (`on_ticket`).
        }
        let Some(c) = self.go_on.lock().remove(&format!("{slug}/{id}")) else { return };
        let Some(t) = h.ticket(slug, id) else { return };
        // Waiting for something else (a newer review, its usage limit, the folder): that carries it on.
        if t.status != "in_progress" || ["autoHuddle", "limit", "slotWait"].iter().any(|k| crate::team::jsv::truthy(t.json.get(*k))) {
            return;
        }
        if c.by_user {
            self.board.note(slug, id, &format!("Auto huddle ended: {}. The work was not landed.", c.why));
            self.set_auto_huddle(h, slug, id, Value::Null, obj_of([("status", "review".into()), ("outcome", "stopped".into()), ("lastActivity", Value::Null)]));
            return;
        }
        let text = hp::auto_huddle_closed_prompt(&c.hid, &c.why);
        if let Err(e) = self.board.chat(slug, id, &text, ChatOptions { host_wake: true, ..Default::default() }) {
            self.board.note(slug, id, &format!("Auto huddle ended ({}) and the ticket couldn't be woken: {}", c.why, e.message));
            self.set_auto_huddle(h, slug, id, Value::Null, obj_of([("status", "review".into()), ("outcome", "stopped".into()), ("lastActivity", Value::Null)]));
        }
    }

    /// Return a legacy host to Review if its room is gone.
    pub(super) fn recover_auto(&self, h: &Huddles, slug: &str) {
        let list = self.board.tickets.list(slug);
        for t in list.tickets.iter() {
            let Some(a) = t.json.get("autoHuddle").filter(|a| a.get("state").and_then(Value::as_str) == Some("live")) else { continue };
            let x = a.get("huddleId").and_then(Value::as_str).and_then(|id| h.load(slug, id));
            if x.as_ref().is_some_and(|x| matches!(s(x, "status"), "live" | "stopped")) {
                continue;
            }
            self.board.note(slug, &t.id, "Its auto huddle is no longer open; the work was not landed.");
            let extra = if self.board.is_running(slug, &t.id) {
                Obj::new()
            } else {
                obj_of([("status", "review".into()), ("outcome", "stopped".into()), ("lastActivity", Value::Null)])
            };
            self.set_auto_huddle(h, slug, &t.id, Value::Null, extra);
        }
    }

    /// Clean up Done hosts and carry on after a legacy review closes during a run.
    pub(super) fn on_ticket(&self, h: &Huddles, slug: &str, t: &Obj) {
        let id = s(t, "id").to_string();
        if s(t, "status") == "done"
            && let Some(done_at) = opt_s(t, "doneAt")
        {
            let key = format!("{slug}/{id}");
            let fresh = {
                let mut d = self.done_cleaned.lock();
                if d.0.get(&key).map(String::as_str) == Some(done_at) {
                    false
                } else if h.files.index(slug).iter().any(|x| s(x, "hostTicket") == id && s(x, "status") == "closed") {
                    d.0.insert(key.clone(), done_at.to_string());
                    d.1.retain(|k| k != &key);
                    d.1.push_back(key.clone());
                    if d.1.len() > 2000
                        && let Some(old) = d.1.pop_front()
                    {
                        d.0.remove(&old);
                    }
                    true
                } else {
                    false
                }
            };
            if fresh {
                let me = self.arc();
                self.chore(me.clean_outputs(slug.to_string(), id.clone(), None));
            }
        }
        self.go_on(h, slug, &id);
    }
}

fn obj_of<const N: usize>(kv: [(&str, Value); N]) -> Obj {
    kv.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

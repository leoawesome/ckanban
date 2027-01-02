//! Look around in the run loop (`team::look`): what a round and the work it started read, a round's answer to a waiting
//! question, the row every end leaves in the teammate's activity, and the word to running work when the user switches
//! the permission off.

use std::sync::Arc;

use serde_json::{Value, json};

use super::board::{ActiveRun, RunEnd, RunError, RunLoop, obj};
use super::types::ChatOptions;
use crate::index::ticket::Tk;
use crate::prompts::look as words;
use crate::runs::js;
use crate::runs::result::RunResult;
use crate::team::look::{self, Look};
use crate::tickets::look::own_mark;

/// How many earlier starts a round reads.
const EARLIER: usize = 40;

impl RunLoop {
    fn look_place(&self, l: &Look) -> String {
        let home = l.home.as_deref().unwrap_or("");
        let name = self.profile(home).and_then(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| home.to_string());
        words::place(l, &name)
    }

    /// What this turn reads about Look around; None for every other ticket. `first`: the round's own work run.
    pub(super) fn look_note(&self, slug: &str, t: &Tk, first: bool) -> Option<(bool, String)> {
        let mark = self.tickets.look_mark(slug, t)?;
        let bot = mark["bot"].as_str()?;
        let Some(l) = look::permits(&self.root, slug, &mark) else { return Some((false, words::ended_note())) };
        let (who, place) = (look::handle(&self.root, bot), self.look_place(&l));
        if t.get(look::ROUND).is_none() {
            return Some((true, words::work_note(&who, &place, &l.instructions, mark["how"] == "continued")));
        }
        let rows = if first { look::started(&self.root, bot) } else { Vec::new() };
        let earlier: Vec<String> = rows
            .iter()
            .take(EARLIER)
            .map(|r| {
                let now = self.get(r["board"].as_str().unwrap_or(""), r["id"].as_str().unwrap_or(""));
                words::earlier_line(r, now.as_ref().map(|t| (t.status.as_str(), t.s("outcome").unwrap_or(""))))
            })
            .collect();
        Some((true, words::round_note(&who, &place, &l.instructions, &earlier)))
    }

    /// The round did something to another ticket, so its chat is kept whatever it says of itself.
    pub(super) fn look_busy(&self, t: &Tk) -> bool {
        let Some(bot) = t.get(look::ROUND).and_then(|m| m["bot"].as_str()) else { return false };
        look::started(&self.root, bot).iter().any(|r| r["round"] == t.id.as_str())
    }

    /// A finished round, and work Look around started that is done and has nothing left to look at, goes to Done by itself.
    pub(super) fn look_closes(&self, slug: &str, t: &Tk, r: Option<&RunResult>) -> bool {
        let Some((mark, round)) = own_mark(t) else { return false };
        if mark[look::OVER] == true || t.tool || t.is("prUrl") || t.is("followUp") || t.is("autoHuddle") || r.is_none_or(|r| r.status != "done" || !r.pr_urls.is_empty()) || !self.waiting(slug, &t.id).is_empty() {
            return false;
        }
        if round {
            return true;
        }
        // Work in its own copy of the folder may still have to go in: then only its run's own move closes it.
        !t.is("worktree") && self.tickets.list(slug).direct_tasks(&t.id).next().is_none() && look::permits(&self.root, slug, mark).is_some()
    }

    /// The end of a run of a round, or of work a round started: its row in the activity.
    pub(super) fn look_ended(&self, run: &ActiveRun) {
        let Some(t) = self.get(&run.slug, &run.id) else { return };
        let Some((mark, round)) = own_mark(&t).filter(|(m, _)| m[look::OVER] != true) else { return };
        let Some(bot) = mark["bot"].as_str() else { return };
        let (end, chat, stopped) = {
            let st = run.st.lock();
            (st.end.clone().unwrap_or_default(), st.chat.clone(), st.stop_requested)
        };
        if let Some(c) = &chat {
            // The user's own talk in that chat is no round, unless it answered what the round was stuck on.
            let was_stuck = c.from.as_ref().is_some_and(|(_, o)| matches!(o.as_str(), Some("needs_input" | "blocked")));
            if c.quiet || c.refine() || (c.user && !was_stuck) {
                return;
            }
        }
        // A finished round is over: whoever opens its chat later goes on with the normal rules.
        if round && !stopped && t.s("outcome") == Some("done") && !t.is("followUp") {
            self.tickets.look_end(&run.slug, &run.id);
        }
        let error = t.s("error").unwrap_or("");
        // Saved keys go before anything is cut: the start of a cut key would stay.
        let said = self.tickets.masked(&end.summary);
        let kind = match t.s("outcome") {
            _ if stopped => "stopped",
            Some("done") => if round { "did" } else { "finished" },
            Some("needs_input" | "blocked") => "stuck",
            Some("limit") => "limit",
            _ if !error.is_empty() => "error",
            _ => return,
        };
        let (kind, title, text) = match kind {
            "stopped" => ("error", "Stopped".to_string(), "Somebody stopped it.".to_string()),
            "limit" => ("error", "Reached the usage limit".into(), "It goes on by itself after the limit.".into()),
            "error" => ("error", "The run failed".into(), error.to_string()),
            k if round => (k, first_sentence(&said), said),
            k => (k, t.title.clone(), said),
        };
        self.look_row(bot, &run.slug, kind, &title, &text, end.cost, Some(&t.id), &end.acted);
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn look_row(&self, bot: &str, slug: &str, kind: &str, title: &str, text: &str, cost: f64, ticket: Option<&str>, acted: &[String]) {
        let mut row = obj(json!({ "at": super::board::now_iso(), "mode": "act", "kind": kind, "title": look::short(&self.tickets.masked(title), 120) }));
        let text = look::short(&self.tickets.masked(text), 600);
        if !text.is_empty() && text != title {
            row.insert("text".into(), text.into());
        }
        if !acted.is_empty() {
            row.insert("acted".into(), acted.iter().map(|a| look::short(&self.tickets.masked(a), 120)).collect());
        }
        if cost > 0.0 {
            row.insert("costUsd".into(), ckanban_core::jsnum::num((cost * 10_000.0).round() / 10_000.0));
        }
        if let Some(id) = ticket {
            row.insert("board".into(), slug.into());
            row.insert("ticket".into(), id.into());
        }
        look::log(&self.root, bot, &Value::Object(row));
    }

    /// A round that did nothing: its card is gone, its row stays.
    pub(super) fn look_nothing(&self, slug: &str, t: &Tk, end: &RunEnd) {
        if let Some(bot) = t.get(look::ROUND).and_then(|m| m["bot"].as_str()) {
            self.look_row(bot, slug, "nothing", "Nothing to do", &end.summary, end.cost, None, &[]);
        }
    }

    /// The permission of `bot` ended or its place changed: every ticket that lost it and works right now hears it at once,
    /// its tasks too. What starts later reads it in its prompt (`look_note`). Blocking.
    pub fn look_stopped(&self, bot: &str, round: Option<(String, String)>) {
        // Off in the settings: switching on again starts a new permission anyway, so resting tickets need no write.
        let off = look::of(&self.root, bot).is_some_and(|l| !(l.on && l.act));
        let working: Vec<(String, String)> = self.state.lock().runs.values().map(|r| (r.slug.clone(), r.id.clone())).collect();
        // As far back as `started` goes: its last 300.
        let started = look::started(&self.root, bot).into_iter().filter_map(|r| Some((r["board"].as_str()?.to_string(), r["id"].as_str()?.to_string())));
        let all: std::collections::BTreeSet<_> = round.into_iter().chain(started).chain(working).collect();
        // All looked at before any is ended: a task reads its main ticket's mark.
        let lost: Vec<_> = all
            .into_iter()
            .map(|(slug, id)| (self.is_running(&slug, &id), slug, id))
            .filter(|(running, slug, id)| {
                (*running || !off)
                    && self.get(slug, id).and_then(|t| self.tickets.look_mark(slug, &t)).is_some_and(|m| m["bot"] == bot && m[look::OVER] != true && look::permits(&self.root, slug, &m).is_none())
            })
            .collect();
        for (running, slug, id) in lost {
            self.tickets.look_end(&slug, &id);
            if running && let Err(e) = self.chat(&slug, &id, words::ENDED_MESSAGE, ended_opts()) {
                eprintln!("[look around] can't tell {slug}/{id} that the permission ended: {}", e.message);
            }
        }
    }

    /// A round answers the question that waits in ticket `id`, for the user who lets it decide. Blocking.
    pub fn look_decide(self: &Arc<Self>, live: Option<&crate::runloop::live_pass::Live>, slug: &str, id: &str, text: &str, by: Value) -> Result<Arc<Tk>, RunError> {
        let no = |status: u16, m: &str| RunError { status, message: m.to_string() };
        let (Some(live), Some(round)) = (live, self.tickets.look_round(live)) else {
            return Err(no(403, "Only a Look around round in Decide and do may answer for the user here. Leave the question to them."));
        };
        let t = self.get(slug, id).ok_or_else(|| no(404, &format!("ticket {id} not found")))?;
        if live.board == slug && live.id == id {
            return Err(no(409, "That is this round's own ticket."));
        }
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| self.sessions.summary(s));
        if self.is_running(slug, id) || crate::index::attention::user_wait_reason(&t, session.as_ref()).is_none() {
            return Err(no(409, "That ticket asks the user nothing right now."));
        }
        if self.keys_open(&t) {
            return Err(no(409, "That ticket waits for a key or a sign-in: only the user can give it. Leave it to them."));
        }
        let text = js::trim(text);
        if text.is_empty() || text.chars().count() > 4000 {
            return Err(no(400, "answer must be 1 to 4000 characters"));
        }
        let who = look::handle(&self.root, &round.bot);
        let words = format!("Message from {who}, on a Look around round: I answer this for the user. Go on within the limits of the user’s Look around instructions.\n\n{text}");
        let t = self.decision(slug, id, text, &who, &words, "on a Look around round", by, true)?;
        self.tickets.look_decided(live, slug, id);
        Ok(t)
    }
}

/// How the board's word that the permission ended goes into a chat.
pub(super) fn ended_opts() -> ChatOptions {
    ChatOptions { from_planner: true, writer: super::writer::By::Board.into(), ..Default::default() }
}

fn first_sentence(s: &str) -> String {
    let line = s.trim().lines().next().unwrap_or("").trim();
    let end = line.char_indices().find(|(i, c)| matches!(c, '.' | '!' | '?') && line[i + c.len_utf8()..].chars().next().is_none_or(char::is_whitespace));
    let cut = end.map_or(line, |(i, _)| &line[..i]);
    if cut.is_empty() { "Did some work".into() } else { look::short(cut, 90) }
}

#[cfg(test)]
mod tests {
    use super::first_sentence;

    #[test]
    fn a_row_is_titled_by_the_first_sentence() {
        assert_eq!(first_sentence("Started the v1.2 release. It waits."), "Started the v1.2 release");
        assert_eq!(first_sentence(" "), "Did some work");
    }
}

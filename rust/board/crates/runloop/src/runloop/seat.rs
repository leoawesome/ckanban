//! Who can sit at a desk (`Seat`: a teammate, or an AI by its own name) and whether it can work now. The one place that
//! turns a name into an AI, a model, an effort and a prompt for a ticket; `handoff.rs` seats it. Who sits
//! at a ticket now is `RunLoop::at_desk`, who can work `RunLoop::work` (`teammate.rs`).

use serde_json::{Map, Value, json};

use super::ai_wait::Blocked;
use super::board::{RunError, RunLoop, now_iso};
use crate::index::desk;
use crate::index::ticket::Tk;
use crate::provider::choice::{self, AiInfo};
use crate::provider::{CLAUDE, provider_name};
use crate::team::ai::Work;
use crate::team::presets::{ai_of, own_prompt};
use crate::team::who::Who;

/// Somebody who can work at a desk.
#[derive(Debug, Clone, PartialEq)]
pub struct Seat {
    /// The handle without "@": a teammate's name; an AI's id on a board without teammates.
    pub who: String,
    /// What the ticket keeps as its `teammate`: the teammate's name. None for an AI's own teammate, which the ticket finds
    /// by its AI alone (also after a rename), and whose model, effort and words its runs read when they start.
    pub teammate: Option<String>,
    pub ai: &'static str,
    /// The teammate's instructions.
    pub prompt: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The model an AI's own teammate is set to, for lists (its ticket keeps none, so `model` is None).
    pub own_model: Option<String>,
}

impl Seat {
    /// The AI by its own name, on the board's model and effort for it.
    pub fn of_ai(ai: &'static str) -> Seat {
        Seat { who: ai.to_string(), teammate: None, ai, prompt: None, model: None, effort: None, own_model: None }
    }

    /// A teammate with its AI settled (`RunLoop::settled`).
    pub fn of_row(p: &Map<String, Value>) -> Option<Seat> {
        let s = |k: &str| p.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let who = s("name")?;
        let ai = s("provider").as_deref().and_then(choice::ai_id).unwrap_or(CLAUDE);
        let own = ai_of(p) == Some(ai);
        Some(Seat {
            teammate: (!own).then(|| who.clone()),
            who,
            ai,
            prompt: own_prompt(p).filter(|_| !own).map(str::to_string),
            model: s("model").filter(|_| !own),
            effort: s("effort").filter(|_| !own),
            own_model: s("model").filter(|_| own),
        })
    }

    /// What a ticket with this one at its desk holds (a missing value is null, so the last one's goes).
    pub fn fields(&self) -> Map<String, Value> {
        let kept = self.teammate.is_some();
        super::board::obj(json!({
            // `teammateAt`: a rename after this moment is this teammate's, one before it somebody else's (`Who::at_desk`).
            "teammate": self.teammate, "teammateAt": kept.then(now_iso), "teammatePrompt": self.prompt, "provider": self.ai,
            "model": self.model, "effort": self.effort,
        }))
    }

    /// "@designer (Codex)", or just "Codex".
    pub fn label(&self, team: Option<&Who>) -> String {
        match &self.teammate {
            Some(n) => format!("{} ({})", mention(team, n), provider_name(self.ai)),
            None if self.who != self.ai => format!("{} ({})", mention(team, &self.who), provider_name(self.ai)),
            None => provider_name(self.ai).to_string(),
        }
    }

}

/// A teammate's handle by its key, also of a deleted one; "" when nobody ever had it or it has none. A permanent key is only for routing. Older boards
/// already use handles as keys.
pub fn display_handle(team: Option<&Who>, key: &str) -> String {
    let handle = if crate::team::memory::personal_id(key) {
        team.and_then(|w| w.known(key)).and_then(|r| r.get("handle")?.as_str()).unwrap_or("")
    } else {
        key
    };
    if handle.trim().is_empty() || crate::team::memory::personal_id(handle) {
        String::new()
    } else {
        handle.into()
    }
}

pub(super) fn mention(team: Option<&Who>, key: &str) -> String {
    let handle = display_handle(team, key);
    if handle.is_empty() { "the teammate".into() } else { format!("@{handle}") }
}

pub struct Look {
    pub ais: Vec<AiInfo>,
}

impl RunLoop {
    pub(super) fn mention(&self, slug: &str, key: &str) -> String {
        mention(self.who(slug).as_deref(), key)
    }

    /// The seat `name` means among a board's teammates: the teammate of that name, else the AI's own by the AI's id (by
    /// its id alone on a board without them).
    pub fn seat_in(&self, who: Option<&Who>, name: &str) -> Option<Seat> {
        let name = name.trim().trim_start_matches('@').to_lowercase();
        if name.is_empty() || name == crate::team::presets::MAIN_PRESET {
            return None;
        }
        if let Some(w) = who.filter(|w| w.personal) {
            let r = w.choice(&name)?;
            return Seat::of_row(r);
        }
        let ai = choice::ai_id(&name);
        let row = who.and_then(|w| w.get(&name).or_else(|| w.of_ai(ai?)));
        row.and_then(|r| Seat::of_row(&self.settled(r))).or_else(|| ai.map(Seat::of_ai))
    }

    /// AI `ai` by its own name on this board: its own teammate, or the AI alone.
    pub fn ai_seat(&self, slug: &str, ai: &'static str) -> Seat {
        let row = self.who(slug).and_then(|w| w.of_ai(ai).map(|r| self.settled(r)));
        row.and_then(|r| Seat::of_row(&r)).filter(|s| s.ai == ai).unwrap_or_else(|| Seat::of_ai(ai))
    }

    /// The seat `name` means on this board, or the words for a name nobody has.
    pub fn seat(&self, slug: &str, name: &str) -> Result<Seat, RunError> {
        let n = name.trim().trim_start_matches('@');
        self.seat_in(self.who(slug).as_deref(), name).ok_or_else(|| {
            let message = if crate::team::memory::personal_id(n) {
                "This teammate is unavailable on this board.".into()
            } else {
                format!("There is no teammate @{n} on this board.")
            };
            RunError { status: 404, message }
        })
    }

    /// Who sits at this desk now, including the saved name of a deleted teammate.
    pub fn seat_of(&self, slug: &str, t: &Tk) -> Seat {
        let ai = choice::ai_id(&self.tickets.provider_of(slug, t, self.profile(slug).as_ref())).unwrap_or(CLAUDE);
        let change = (t.s("teammate").is_some_and(crate::team::memory::personal_id) || crate::index::desk::names_removed(t)).then(|| self.who(slug)).flatten()
            .and_then(|w| crate::index::desk::agent_change(t, &w));
        let s = |k: &str| change.as_ref().and_then(|m| m.get(k)).or_else(|| t.get(k))
            .and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let seat = self.at_desk(slug, t);
        let own = seat.as_ref().and_then(|s| s.row.as_ref()).is_some_and(|r| ai_of(r) == Some(ai));
        let who = seat.map(|s| s.name).or_else(|| s("teammate"));
        Seat { teammate: who.clone().filter(|_| !own), who: who.unwrap_or_else(|| if self.who(slug).is_some_and(|w| w.personal) { String::new() } else { ai.to_string() }), ai, prompt: s("teammatePrompt"), model: s("model"), effort: s("effort"), own_model: None }
    }

    pub fn look(&self) -> Look {
        Look { ais: self.ai_infos() }
    }

    /// A desk waiting for a reset also counts as out of usage.
    pub fn seat_blocked(&self, _slug: &str, seat: &Seat, look: &Look, at: Option<&Tk>) -> Option<Blocked> {
        let now = self.now();
        if self.providers.get(seat.ai).is_none() {
            return Some(Blocked { why: format!("{} isn't available on this board", provider_name(seat.ai)), reset: None, limit: false });
        }
        if let Some(b) = self.cant_work(seat, &look.ais, now) {
            return Some(b);
        }
        let t = at.filter(|t| desk::waits_for_limit(t))?;
        let l = t.get("limit");
        let s = |k: &str| l.and_then(|l| l.get(k)).and_then(Value::as_str);
        if s("provider").unwrap_or(CLAUDE) != seat.ai {
            return None;
        }
        let reset = s("resetAt").map(super::followup::iso_ms).filter(|r| *r > now)?;
        Some(Blocked { why: format!("{} is at its limit until {}", provider_name(seat.ai), super::limit::clock_time(reset, now)), reset: Some(reset), limit: true })
    }

    /// Whether a new task can start on `ai` now.
    pub fn can_take(&self, ai: &str) -> bool {
        let Some(ai) = choice::ai_id(ai) else { return false };
        let seat = Seat::of_ai(ai);
        self.seat_blocked("", &seat, &self.look(), None).is_none()
    }

    /// `work` for `seat`, as a wait needs it: rests (`limit`, with its reset when known) or isn't there at all.
    pub(super) fn cant_work(&self, seat: &Seat, ais: &[AiInfo], now: f64) -> Option<Blocked> {
        // Another AI's meter moves with every turn: from its state now, not the kept answer (up to 30 s old).
        let w = Work::of(ais.iter().find(|i| i.id == seat.ai), seat.ai);
        if w.can {
            return None;
        }
        let reset = w.rests_till.as_deref().map(super::followup::iso_ms).filter(|r| r.is_finite());
        if reset.is_some_and(|r| r <= now) {
            // The kept answer is from just before its reset.
            return None;
        }
        let limit = reset.is_some() || ais.iter().any(|i| i.id == seat.ai && i.ready && i.at_limit);
        let why = w.why.unwrap_or_else(|| format!("{} can't work now", provider_name(seat.ai)));
        let why = why.trim_end_matches('.').to_string();
        Some(Blocked { why: reset.map(|r| format!("{why} until {}", super::limit::clock_time(r, now))).unwrap_or(why), reset, limit })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn a_missing_handle_never_exposes_a_permanent_key() {
        let key = "a".repeat(32);
        assert_eq!(mention(None, &key), "the teammate");
        let team = Who::new(vec![row(json!({"name": key, "handle": "mira"}))], None, None);
        assert_eq!(mention(Some(&team), &key), "@mira");
    }

    #[test]
    fn a_teammate_brings_its_ai_model_effort_and_words() {
        let d = Seat::of_row(&row(json!({ "name": "designer", "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "prompt": "You design.", "account": "b" }))).unwrap();
        assert_eq!((d.who.as_str(), d.teammate.as_deref(), d.ai, d.model.as_deref(), d.effort.as_deref()), ("designer", Some("designer"), "codex", Some("gpt-6.1-sol"), Some("high")));
        assert_eq!(d.label(None), "@designer (Codex)");
        let mut f = d.fields();
        let at = f.remove("teammateAt").unwrap();
        assert!(ckanban_core::time::parse_date(at.as_str().unwrap()).is_some());
        assert_eq!(Value::Object(f), json!({ "teammate": "designer", "teammatePrompt": "You design.", "provider": "codex", "model": "gpt-6.1-sol", "effort": "high" }));
    }

    #[test]
    fn an_ai_s_own_teammate_is_found_by_its_ai() {
        let c = Seat::of_row(&row(json!({ "name": "hoot", "aiOf": "claude", "provider": "claude", "model": "opus", "account": "b" }))).unwrap();
        assert_eq!((c.who.as_str(), c.teammate.as_deref(), c.own_model.as_deref(), c.label(None).as_str()), ("hoot", None, Some("opus"), "@hoot (Claude)"));
        // The ticket keeps only the AI, so a later change to the teammate counts, and what the last one set goes.
        let none = |ai: &str| json!({ "teammate": null, "teammateAt": null, "teammatePrompt": null, "provider": ai, "model": null, "effort": null });
        assert_eq!(Value::Object(c.fields()), none("claude"));
        assert_eq!(Value::Object(Seat::of_ai("codex").fields()), none("codex"));
    }
}

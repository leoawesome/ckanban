//! Twin reviewers: one tap on a helper's seat adds a "twin" of it, the same teammate on another AI, as a new seat of
//! the running huddle (`POST /huddles/:hid/twins`). The twin is a saved teammate (`twinOf` = the teammate it copies,
//! `Team::twin`): made on the first use, reused after. The twin's participant carries `twinOf` = the seat's handle, so
//! whoever writes the summary groups the findings "Both found", "Only @x", "Only @x-codex" (`prompts::huddle`).
//!
//! The board setting `twinReviewers` (Automations, off by default) adds a twin of each reviewer seat to automatic
//! reviews on the first other AI that can run (`add_auto_twins`).
//!
//! Everything here runs under the room's lock (`Huddles::op`).

use serde_json::{Value, json};

use super::model::*;
use super::service::{Huddles, R};
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, PROVIDER_IDS, provider_name};
use crate::team::Fail;

fn fail<T>(status: u16, msg: impl Into<String>) -> R<T> {
    Err(Fail::new(status, msg))
}

/// The AI a seat's teammate is saved on (`savedAi.provider`, set when it joined).
fn seat_ai(p: &Obj) -> &str {
    p.get("savedAi").and_then(|a| a.get("provider")).and_then(Value::as_str).unwrap_or(CLAUDE)
}

/// The AIs of the twins of seat `handle` already in the huddle.
fn seated(h: &Obj, handle: &str) -> Vec<String> {
    participants(h).into_iter().filter(|p| opt_s(p, "twinOf") == Some(handle)).map(|p| seat_ai(p).to_string()).collect()
}

/// Why seat `p` can't have a twin at all (whatever the AI), in plain words; None: it can.
pub fn twin_refusal(p: &Obj) -> Option<String> {
    let handle = s(p, "handle");
    if s(p, "kind") != "agent" {
        return Some(format!("@{handle} is a ticket's own session or a person, not a teammate; only a teammate's seat can have a twin"));
    }
    if let Some(of) = opt_s(p, "twinOf") {
        return Some(format!("@{handle} is a twin of @{of}; a twin has no twin of its own"));
    }
    if opt_s(p, "preset").is_none_or(str::is_empty) {
        return Some(format!("@{handle} is a one-off seat, not a saved teammate; save it as a teammate first"));
    }
    None
}

/// The AI to name first for a twin of a seat on `own_ai` with twins on `taken` already: the first AI in the board's
/// order (Claude, Codex, Gemini, Grok) that isn't one of those and can run now.
pub fn first_other_ai(ais: &[AiInfo], own_ai: &str, taken: &[String]) -> Option<&'static str> {
    PROVIDER_IDS.iter().copied().find(|id| *id != own_ai && !taken.iter().any(|t| t == id) && ais.iter().any(|a| a.id == *id && a.can_run()))
}

/// The `twin` field of a helper's seat in the huddle view: whether it can have a twin, why not, whose twin it is and
/// the AIs its twins in this huddle run on. The AIs that can run come from `GET /teammate-gallery` (`ais`).
pub fn twin_view(h: &Obj, p: &Obj) -> Value {
    json!({
        "of": opt_s(p, "twinOf"),
        "can": twin_refusal(p).is_none(),
        "why": twin_refusal(p),
        "seated": seated(h, s(p, "handle")),
    })
}

/// Who may add a twin: the user, @main or a lead, as for any new seat.
fn may_add(h: &Obj, by: &Obj) -> R<()> {
    if !can_manage(h, by) {
        return fail(403, "only a lead or @main can add participants; ask them (or the user) in the huddle");
    }
    Ok(())
}

impl Huddles {
    /// `POST /huddles/:hid/twins` `{ handle, provider? }`: adds a twin of seat `handle` on `provider` (None: the first
    /// other AI that can run). Answers the twin teammate, whether it was saved just now, and the new seat.
    pub fn add_twin(&self, slug: &str, hid: &str, by: &Obj, handle: &str, provider: Option<&str>) -> R<(Obj, bool, Obj)> {
        let h = self.get(slug, hid)?;
        Self::assert_open(&h)?;
        may_add(&h, by)?;
        let handle = handle.trim().trim_start_matches('@');
        let Some(seat) = participants(&h).into_iter().find(|p| s(p, "handle") == handle).cloned() else {
            return fail(404, format!("no @{handle} in this huddle"));
        };
        if let Some(why) = twin_refusal(&seat) {
            return fail(400, why);
        }
        let ais = self.team.ais();
        let own = seat_ai(&seat).to_string();
        let taken = seated(&h, handle);
        let ai = match provider.map(str::trim).filter(|p| !p.is_empty()) {
            Some(p) => match crate::provider::choice::ai_id(p) {
                Some(id) => id,
                None => return fail(400, format!("provider must be one of {}", PROVIDER_IDS.join(", "))),
            },
            None => match first_other_ai(&ais, &own, &taken) {
                Some(id) => id,
                None => return fail(409, format!("No other AI can run now, so @{handle} can't have a twin. {}", why_not(&ais, &own))),
            },
        };
        if ai == own {
            return fail(400, format!("@{handle} already runs on {}; pick another AI for its twin", provider_name(ai)));
        }
        if let Some(a) = ais.iter().find(|a| a.id == ai).filter(|a| !a.can_run()) {
            return fail(409, format!("{} can't run now: {}", provider_name(ai), ai_why(a)));
        }
        if ai == CLAUDE && b(&h, "claudeCapped") {
            return fail(409, "This huddle's budget for Claude is spent; resume it with more budget first, or pick another AI");
        }
        if taken.iter().any(|t| t == ai) {
            let who = participants(&h).into_iter().find(|p| opt_s(p, "twinOf") == Some(handle) && seat_ai(p) == ai).map(|p| s(p, "handle").to_string()).unwrap_or_default();
            return fail(409, format!("@{who}, the twin of @{handle} on {}, already sits in this huddle", provider_name(ai)));
        }
        let teammate = s(&seat, "preset").to_string();
        let grow = s(by, "kind") == "human" || is_auto(&h);
        self.room_for_one(slug, hid, &h, grow)?;
        let (twin, made) = self.team.twin(slug, &teammate, ai)?;
        let name = s(&twin, "name").to_string();
        if participants(&h).iter().any(|p| s(p, "handle") == name) {
            return fail(409, format!("@{name} already sits in this huddle"));
        }
        if made {
            self.copy_look(&teammate, &name);
        }
        let p = self.seat_twin(slug, hid, by, &seat, &name, ai, &ais)?;
        Ok((twin, made, p))
    }

    /// Room for one more seat: a full huddle grows by one for the user and for an automatic review (the user turned
    /// twins on); a helper is told to ask the user, as for any new seat.
    fn room_for_one(&self, slug: &str, hid: &str, h: &Obj, grow: bool) -> R<()> {
        let max = f(h, "maxParticipants");
        if (non_human(h) as f64) < max {
            return Ok(());
        }
        if !grow || max >= 32.0 {
            return fail(409, format!("the huddle is full: {} of {} participants. Don't work around the limit: ask the user (tag @you) to raise it or stop someone.", non_human(h), crate::prompts::js::num(max)));
        }
        self.update(slug, hid, |x| {
            x.insert("maxParticipants".into(), num(max + 1.0));
        })?;
        Ok(())
    }

    /// The twin's seat: the teammate's own settings (`expand`), `twinOf` = the seat it copies, one line in the chat.
    fn seat_twin(&self, slug: &str, hid: &str, by: &Obj, seat: &Obj, name: &str, ai: &str, ais: &[AiInfo]) -> R<Obj> {
        let h = self.get(slug, hid)?;
        let presets = self.preset_map(slug);
        let planning = self.ticket(slug, s(&h, "hostTicket")).is_some_and(|t| t.status == "planning");
        let entry: Obj = [("preset".to_string(), Value::from(name)), ("handle".to_string(), Value::from(name))].into_iter().collect();
        let Some(mut p) = self.expand(&entry, &Self::handles(&h), &presets, s(by, "kind") == "human", planning, ais).into_iter().next() else {
            return fail(500, "the twin's seat couldn't be made");
        };
        let of = s(seat, "handle").to_string();
        p.insert("twinOf".into(), Value::from(of.clone()));
        if let Some(fc) = opt_s(seat, "focus") {
            p.insert("focus".into(), fc.into());
        }
        let add = p.clone();
        self.update(slug, hid, |x| list_mut(x, "participants").push(Value::Object(add)))?;
        let handle = s(&p, "handle").to_string();
        self.system(slug, hid, &format!("Added @{handle}, a twin of @{of} on {}.", provider_name(ai)), &[])?;
        if s(&h, "status") == "live" {
            self.runner().kickoff(self, slug, hid, &handle);
        }
        Ok(p)
    }

    /// A new twin wears the copied teammate's saved look (`avatars.json`), when it has one and the twin none.
    fn copy_look(&self, from: &str, to: &str) {
        use crate::tickets::files::{list_avatars, save_avatars, with_avatar};
        let root = self.files.root().to_path_buf();
        let map = list_avatars(&root);
        let Some(look) = map.get(from).cloned() else { return };
        if map.contains_key(to) {
            return;
        }
        match with_avatar(&map, to, &look) {
            Ok(next) => {
                if let Err((_, e)) = save_avatars(&root, &next) {
                    eprintln!("[huddle] couldn't give @{to} the look of @{from}: {e}");
                }
            }
            Err((_, e)) => eprintln!("[huddle] couldn't give @{to} the look of @{from}: {e}"),
        }
    }

    /// The board setting "Second opinion" (`twinReviewers`) on: each reviewer seat of a new automatic review (a
    /// teammate's seat that isn't a lead or the host) gets a twin on the first other AI that can run, reusing a saved
    /// twin. With no other AI that can run: no twin, one note in the huddle.
    pub fn add_auto_twins(&self, slug: &str, hid: &str) {
        let Some(h) = self.load(slug, hid) else { return };
        if !twin_reviewers_on(&self.profile_settings(slug)) {
            return;
        }
        let host = opt_s(&h, "host").map(str::to_string);
        let seats: Vec<Obj> = participants(&h)
            .into_iter()
            .filter(|p| twin_refusal(p).is_none() && !b(p, "lead") && opt_s(p, "handle") != host.as_deref())
            .cloned()
            .collect();
        if seats.is_empty() {
            return;
        }
        let ais = self.team.ais();
        let by = json!({ "handle": "system", "kind": "human" }).as_object().cloned().unwrap_or_default();
        let mut none: Vec<String> = Vec::new();
        for seat in &seats {
            let handle = s(seat, "handle");
            if first_other_ai(&ais, seat_ai(seat), &[]).is_none() {
                none.push(format!("@{handle}"));
                continue;
            }
            if let Err(e) = self.add_twin(slug, hid, &by, handle, None) {
                eprintln!("[huddle] {slug}/{hid}: no twin for @{handle}: {}", e.message);
                if let Err(e) = self.system(slug, hid, &format!("Second opinion: no twin for @{handle}: {}", e.message), &[]) {
                    eprintln!("[huddle] {slug}/{hid}: {}", e.message);
                }
            }
        }
        if !none.is_empty() {
            let who = none.join(", ");
            let text = format!("Second opinion is on, but no other AI can run now, so {who} has no twin in this review. {}", why_not(&ais, ""));
            if let Err(e) = self.system(slug, hid, &text, &[]) {
                eprintln!("[huddle] {slug}/{hid}: {}", e.message);
            }
        }
    }

    /// The board's settings (`profile.json`).
    fn profile_settings(&self, slug: &str) -> Option<serde_json::Map<String, Value>> {
        ckanban_core::DataDir::new(self.files.root().to_path_buf()).profile(slug).map(|p| p.record.0)
    }
}

/// Why the AIs other than `own` ("" for none left out) can't run, in one line: "Codex: isn't signed in. Gemini: isn't installed."
fn why_not(ais: &[AiInfo], own: &str) -> String {
    ais.iter().filter(|a| a.id != own && !a.can_run()).map(|a| format!("{}: {}", provider_name(a.id), ai_why(a))).collect::<Vec<_>>().join(" ")
}

fn ai_why(a: &AiInfo) -> String {
    if a.at_limit {
        return match &a.reset_at {
            Some(r) => format!("at its usage limit until {r}."),
            None => "at its usage limit.".into(),
        };
    }
    a.why.clone().unwrap_or_else(|| "can't run now.".into())
}

/// The board setting "Second opinion: add a twin of each reviewer on another AI" (`twinReviewers`): off unless set.
pub fn twin_reviewers_on(profile: &Option<serde_json::Map<String, Value>>) -> bool {
    profile.as_ref().and_then(|p| p.get("twinReviewers")) == Some(&Value::Bool(true))
}

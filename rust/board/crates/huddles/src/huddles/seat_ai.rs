//! A helper seat's AI in a huddle: what it is saved with, what it runs on now, and what happens when that AI can't
//! run (the feature's decisions). Plain functions over the participant and the AIs' states (`AiInfo`); `agents.rs`
//! applies them before every helper run, when a run ends on a usage limit or signed out and when a wait or pause timer fires.
//!
//! - Saved (`savedAi` on the participant, set when it joins): the teammate's AI, model and effort (seats name
//!   teammates only); for a one-off seat the gallery's AI (Claude when it can run, else the first AI that can), model
//!   and effort left to the board.
//! - A saved model the AI no longer lists runs on that AI's default model, with one note.
//! - The AI can't run (not installed, signed out, at its usage limit, or Claude once the huddle's budget is spent):
//!   - a gallery default (`picked` false) falls back at once to the board's AI for huddle helpers, else the first
//!     other AI that can run, and stays on it for the rest of the huddle (`aiState.state` "fallback");
//!   - an AI the user picked by hand waits only when it is back within 30 minutes (a known reset), else falls back at
//!     once; the user gets one alert per seat per huddle (`aiAlerted`); a wait whose huddle has nothing else going on
//!     falls back (the stall rule, checked by the wait timer);
//!   - no other AI can run: the seat pauses until the earliest known reset and wakes by itself (`agents.rs` timers).
//! - No loops: a run only ever starts on an AI that can run now; a fallen-back seat never goes back to its saved AI
//!   in the same huddle; a wait or pause that is already on keeps its note (one note per change, one alert per seat).

use serde_json::{Map, Value, json};

use super::model::{Obj, b, opt_s};
use crate::provider::choice::{self, AiInfo};
use crate::provider::{CLAUDE, provider_name};

/// A hand-picked AI is waited for only when it is back within this long.
pub const WAIT_MAX_MS: f64 = 30.0 * 60_000.0;
/// A pause with no known reset checks the AIs again after this long.
pub const RECHECK_MS: f64 = 15.0 * 60_000.0;
/// A reset that passed while the AI still says it is at its limit: check again after this long.
pub const MIN_RECHECK_MS: f64 = 60_000.0;

/// The seat's saved AI, model and effort (`savedAi`).
#[derive(Debug, Clone, PartialEq)]
pub struct Saved {
    pub provider: &'static str,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The user picked this AI by hand (the teammate's `providerPicked`).
    pub picked: bool,
    /// Where it came from: "teammate" or "gallery" (a one-off seat).
    pub from: &'static str,
}

impl Saved {
    pub fn to_json(&self) -> Value {
        json!({ "provider": self.provider, "model": self.model, "effort": self.effort, "picked": self.picked, "from": self.from })
    }
}

fn text<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty())
}

/// The saved AI of a seat made from teammate `preset` (resolved: its AI settled); None: a one-off seat. A roster
/// entry's own model is ignored (seats name teammates only).
pub fn saved_for(preset: Option<&Obj>, ais: &[AiInfo]) -> Saved {
    if let Some(p) = preset
        && let Some(ai) = text(p, "provider").and_then(choice::ai_id)
    {
        let get = |k: &str| text(p, k).map(str::to_string);
        return Saved { provider: ai, model: get("model"), effort: get("effort"), picked: b(p, "providerPicked"), from: "teammate" };
    }
    Saved { provider: choice::gallery_ai(ais), model: None, effort: None, picked: false, from: "gallery" }
}

/// How recently a teammate added from the gallery by itself (a squad or an auto huddle naming one the board didn't
/// have) still counts as new when it joins.
const NEW_FOR_MS: f64 = 10.0 * 60_000.0;

/// Whether teammate `preset` was just added from the gallery by the board (`addedBy`, `addedAt` within 10 minutes).
pub fn new_from_gallery(preset: &Obj, now: f64) -> bool {
    text(preset, "addedBy").is_some() && text(preset, "addedAt").and_then(ckanban_core::time::parse_date).is_some_and(|at| now - at <= NEW_FOR_MS)
}

/// The seat's saved AI as stored; a seat from before `savedAi` keeps the AI its conversation is on (else the
/// gallery's) and counts as a gallery default.
pub fn saved_of(p: &Obj, ais: &[AiInfo]) -> Saved {
    if let Some(sv) = p.get("savedAi").and_then(Value::as_object)
        && let Some(ai) = text(sv, "provider").and_then(choice::ai_id)
    {
        let from = if text(sv, "from") == Some("teammate") { "teammate" } else { "gallery" };
        return Saved { provider: ai, model: text(sv, "model").map(str::to_string), effort: text(sv, "effort").map(str::to_string), picked: b(sv, "picked"), from };
    }
    // Before seats kept their AI, a started conversation with no AI named was a Claude one.
    let started_on_claude = b(p, "sessionStarted").then_some(CLAUDE);
    let ai = text(p, "provider").and_then(choice::ai_id).or(started_on_claude).unwrap_or_else(|| choice::gallery_ai(ais));
    Saved { provider: ai, model: text(p, "model").map(str::to_string), effort: None, picked: false, from: "gallery" }
}

/// What a run uses.
#[derive(Debug, Clone, PartialEq)]
pub struct RunOn {
    pub ai: &'static str,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl RunOn {
    pub fn to_json(&self) -> Value {
        json!({ "provider": self.ai, "model": self.model, "effort": self.effort })
    }
}

/// What the seat does now.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Run(RunOn),
    /// Waits for its hand-picked AI until then (ms).
    Wait(f64),
    /// No AI can run: paused until then (ms), or until a check later when no reset is known.
    Pause(Option<f64>),
}

/// The outcome of `decide`: the step, the seat's `aiState` after it (None: none), one note line for the huddle
/// (None: nothing changed worth saying), whether this is the seat's one alert to the user, and a note about its model.
#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub step: Step,
    pub state: Option<Value>,
    pub note: Option<String>,
    pub alert: bool,
    pub model_note: Option<String>,
    /// "@qa: Codex can run again. Back on …": posted once a run on that AI has worked (`aiBack` on the participant
    /// until then), so a retry that fails the same way again says nothing new.
    pub back: Option<String>,
}

/// What `decide` reads besides the participant.
pub struct Ctx<'a> {
    pub profile: Option<&'a Map<String, Value>>,
    pub ais: &'a [AiInfo],
    pub now: f64,
    /// Nothing else in the huddle is going on: a wait would stall it.
    pub stalled: bool,
    /// "14:20" for a time (ms), as notes show it.
    pub clock: &'a dyn Fn(f64) -> String,
}

fn info<'a>(ais: &'a [AiInfo], id: &str) -> Option<&'a AiInfo> {
    ais.iter().find(|a| a.id == id)
}

fn reset_ms(i: Option<&AiInfo>) -> Option<f64> {
    i.filter(|i| i.at_limit).and_then(|i| i.reset_at.as_deref()).and_then(ckanban_core::time::parse_date)
}

/// Why `ai` can't run, in a few plain words: "Codex hit its usage limit", "Codex isn't signed in".
pub fn why_not(ais: &[AiInfo], ai: &str) -> String {
    let name = provider_name(ai);
    match info(ais, ai) {
        Some(i) if i.ready && i.at_limit => i.why.clone().filter(|w| !w.is_empty()).unwrap_or_else(|| format!("{name} hit its usage limit")),
        Some(i) => i.why.as_deref().map(|w| w.trim_end_matches('.').to_string()).unwrap_or_else(|| format!("{name} can't run here")),
        None => format!("{name} can't run here"),
    }
}

/// "Claude Opus", "Codex GPT-6.1 Sol" (no model named: the AI's default model, else just "Claude").
pub fn ai_label(ais: &[AiInfo], ai: &str, model: Option<&str>) -> String {
    let name = provider_name(ai);
    let Some(m) = model.or_else(|| info(ais, ai).and_then(AiInfo::default_model).map(|d| d.id.as_str())) else { return name.to_string() };
    let label = info(ais, ai).and_then(|i| i.model(m)).map(|x| x.label.clone()).unwrap_or_else(|| m.to_string());
    // One plain form for every AI's model ("GPT-6.1 Sol"); a Claude id is left as Claude names it.
    let label = if ai == CLAUDE { label } else { crate::provider::catalog::plain_model_name(&label) };
    if label.to_lowercase().starts_with(&name.to_lowercase()) { label } else { format!("{name} {label}") }
}

/// The model and effort a run on `ai` uses: the saved ones on the saved AI (a model it no longer lists becomes its
/// default, with a note; an effort it doesn't offer, the closest it does), the board's on another AI with the closest
/// effort to the saved one. No model named: the board's model for that AI (Claude: the board's `model`).
pub fn run_on(ai: &'static str, saved: &Saved, profile: Option<&Map<String, Value>>, ais: &[AiInfo], handle: &str) -> (RunOn, Option<String>) {
    let i = info(ais, ai);
    let board = || -> (Option<String>, Option<String>) {
        if ai == CLAUDE {
            (profile.and_then(|p| p.get("model")).and_then(Value::as_str).filter(|m| !m.is_empty()).map(str::to_string), None)
        } else {
            crate::provider::board_model(profile, ai)
        }
    };
    let mut note = None;
    let (mut model, mut effort) = if ai == saved.provider { (saved.model.clone(), saved.effort.clone()) } else { (None, saved.effort.clone()) };
    if let (Some(m), Some(i)) = (model.clone(), i)
        && !i.models.is_empty()
        && !i.knows_model(&m)
    {
        let to = i.default_model().map(|d| d.id.clone());
        note = Some(format!(
            "@{handle}: {} no longer lists the model \"{m}\", so it runs on {} (its default).",
            provider_name(ai),
            to.as_deref().map(|t| ai_label(ais, ai, Some(t))).unwrap_or_else(|| format!("{}'s default model", provider_name(ai)))
        ));
        model = to;
    }
    let (bm, be) = board();
    if model.is_none() && (ai != saved.provider || saved.model.is_none()) {
        model = bm;
    }
    if effort.is_none() {
        effort = be;
    }
    if let (Some(e), Some(i)) = (effort.clone(), i) {
        let offered = i.efforts(model.as_deref());
        if !offered.is_empty() && !offered.iter().any(|o| *o == e) {
            effort = choice::closest_effort(Some(&e), &offered);
        }
    }
    (RunOn { ai, model, effort }, note)
}

fn state_of(p: &Obj) -> Option<&Obj> {
    p.get("aiState").and_then(Value::as_object)
}

/// `aiState` as stored: `{ state, since, until, reason, from, to }`.
fn state(kind: &str, since: &str, until: Option<f64>, reason: &str, from: &str, to: Option<&str>) -> Value {
    json!({
        "state": kind, "since": since, "until": until.map(ckanban_core::time::iso), "reason": reason, "from": from, "to": to,
    })
}

/// What the seat does now, before a run starts or when its timer fires. `p`: the participant.
pub fn decide(p: &Obj, c: &Ctx) -> Decision {
    let handle = opt_s(p, "handle").unwrap_or("");
    let saved = saved_of(p, c.ais);
    let st = state_of(p);
    let kind = st.and_then(|s| text(s, "state")).unwrap_or("");
    let since = st.and_then(|s| text(s, "since")).map(str::to_string).unwrap_or_else(|| ckanban_core::time::iso(c.now));
    let fell_to = st.filter(|_| kind == "fallback").and_then(|s| text(s, "to")).and_then(choice::ai_id);
    let cur: &'static str = fell_to.unwrap_or(saved.provider);
    let on_saved = fell_to.is_none();
    if choice::can_run(c.ais, cur) {
        let (run, model_note) = run_on(cur, &saved, c.profile, c.ais, handle);
        let back = match kind {
            "waiting" | "paused" => Some(format!("@{handle}: {} can run again. Back on {}.", provider_name(cur), ai_label(c.ais, cur, run.model.as_deref()))),
            _ => None,
        };
        let keep = (kind == "fallback").then(|| st.map(|s| Value::Object(s.clone()))).flatten();
        return Decision { step: Step::Run(run), state: keep, note: None, alert: false, model_note, back };
    }
    let reason = why_not(c.ais, cur);
    // This reason's wait or pause note is out and no run has worked since (`aiHeld`): a retry that ends the same way
    // says nothing new.
    let told = text(p, "aiHeld") == Some(reason.as_str());
    let picked = on_saved && saved.picked;
    let alert = picked && !b(p, "aiAlerted");
    let reset = reset_ms(info(c.ais, cur));
    // A hand-picked AI back within 30 minutes: wait for it, unless the huddle would stall.
    if picked
        && let Some(r) = reset.filter(|r| *r - c.now <= WAIT_MAX_MS)
        && !c.stalled
    {
        // A reset that already passed while the AI still says it is out: look again a minute later.
        let until = if r > c.now { r } else { c.now + MIN_RECHECK_MS };
        let note = (kind != "waiting" && !told).then(|| {
            format!("@{handle}: {reason}. Waiting for it until {} (you picked {} for @{handle}); if nothing else is going on meanwhile, it carries on with another AI.", (c.clock)(until), provider_name(cur))
        });
        return Decision { step: Step::Wait(until), state: Some(state("waiting", &since, Some(until), &reason, cur, None)), note, alert, model_note: None, back: None };
    }
    if let Some(next) = choice::stand_in(c.profile, c.ais, cur) {
        let (run, model_note) = run_on(next, &saved, c.profile, c.ais, handle);
        let note = format!("@{handle}: {reason}. On {} for the rest of this huddle.", ai_label(c.ais, next, run.model.as_deref()));
        let since = ckanban_core::time::iso(c.now);
        return Decision { step: Step::Run(run), state: Some(state("fallback", &since, None, &reason, saved.provider, Some(next))), note: Some(note), alert, model_note, back: None };
    }
    // No AI can run: until the earliest reset any AI names.
    let earliest = c.ais.iter().filter_map(|i| reset_ms(Some(i))).fold(None, |m: Option<f64>, r| Some(m.map_or(r, |m| m.min(r))));
    let until = match earliest {
        Some(r) if r > c.now => Some(r),
        Some(_) => Some(c.now + MIN_RECHECK_MS),
        None => None,
    };
    let note = (kind != "paused" && !told).then(|| match until.filter(|_| earliest.is_some_and(|r| r > c.now)) {
        Some(u) => format!("@{handle}: {reason}, and no other AI can run. Paused until {}; it carries on by itself then.", (c.clock)(u)),
        None => format!("@{handle}: {reason}, and no other AI can run. Paused; it carries on by itself once one can (set one up in Settings)."),
    });
    Decision { step: Step::Pause(until), state: Some(state("paused", &since, until, &reason, cur, None)), note, alert, model_note: None, back: None }
}

/// When a paused or waiting seat is due to look again (ms): its `until`, else a check `RECHECK_MS` after it paused.
pub fn due(p: &Obj, now: f64) -> Option<f64> {
    let st = state_of(p)?;
    if !matches!(text(st, "state"), Some("waiting" | "paused")) {
        return None;
    }
    let until = text(st, "until").and_then(ckanban_core::time::parse_date);
    Some(until.unwrap_or_else(|| text(st, "since").and_then(ckanban_core::time::parse_date).unwrap_or(now) + RECHECK_MS))
}

/// The AI a seat runs on now (or would at its next run): `runsOn`, else its conversation's, else its saved one, else
/// Claude.
pub fn now_ai(p: &Obj) -> &str {
    p.get("runsOn").and_then(|v| v.get("provider")).and_then(Value::as_str)
        .or_else(|| text(p, "provider"))
        .or_else(|| p.get("savedAi").and_then(|v| v.get("provider")).and_then(Value::as_str))
        .unwrap_or(CLAUDE)
}

/// A usage limit a helper's run hit, as `Agents::limits` keeps it: (the reset shown, the AI counted as out until).
/// A reset not in the future becomes `MIN_RECHECK_MS` from now (so the seat doesn't rerun on it at once); a
/// long one is trusted only `RECHECK_MS`, then the AI's own meter decides (one Claude account at its limit doesn't
/// keep every seat off Claude while another has usage left).
pub fn limit_hold(reset: f64, now: f64) -> (f64, f64) {
    let reset = if reset > now { reset } else { now + MIN_RECHECK_MS };
    (reset, reset.min(now + RECHECK_MS))
}

/// Helpers' Claude runs that ended because Claude isn't signed in, though the board's own check doesn't (yet) say so:
/// seats count Claude as signed out for a while. What the check sees next ends it (`changes`, as when the user signs
/// in again). With no such news the first one counts for `MIN_RECHECK_MS` only (a passing error, such as two runs
/// renewing the sign-in at once), the next for `RECHECK_MS`, and each failed retry then doubles it, up to 4 hours.
#[derive(Debug, Clone, PartialEq)]
pub struct SignedOut {
    until: f64,
    times: u32,
    /// `ClaudeLogin::changes` when the run ended.
    changes: u64,
}

impl SignedOut {
    pub fn after(prev: Option<&SignedOut>, changes: u64, now: f64) -> SignedOut {
        let prev = prev.filter(|p| p.changes == changes);
        // Several seats failing together count once.
        if let Some(p) = prev.filter(|p| p.holds(changes, now)) {
            return p.clone();
        }
        let times = prev.map_or(0, |p| p.times) + 1;
        let hold = if times == 1 { MIN_RECHECK_MS } else { RECHECK_MS * f64::from(1u32 << (times - 2).min(4)) };
        SignedOut { until: now + hold, times, changes }
    }

    pub fn holds(&self, changes: u64, now: f64) -> bool {
        self.changes == changes && now < self.until
    }
}

/// A seat paused with no known time to carry on (no AI can run and none names a reset): it doesn't hold the huddle's
/// quiet or idle checks, since nothing says when it comes back.
pub fn paused_open_ended(p: &Obj) -> bool {
    state_of(p).is_some_and(|st| text(st, "state") == Some("paused") && text(st, "until").is_none())
}

/// Whether the seat waits or is paused now (no run may start, messages to it wait).
pub fn held(p: &Obj) -> bool {
    state_of(p).and_then(|s| text(s, "state")).is_some_and(|k| k == "waiting" || k == "paused")
}

/// The seat's AI as the API shows it (`ai` on each helper in a huddle's participants): saved, now, its state with the
/// reason and one status line, whether its AI is on the user's plan (not counted in the dollar cap) and whether its
/// teammate came from the gallery for this huddle.
pub fn view(p: &Obj, ais: Option<&[AiInfo]>, clock: &dyn Fn(f64) -> String) -> Value {
    let none: Vec<AiInfo> = Vec::new();
    let list = ais.unwrap_or(&none);
    let saved = saved_of(p, list);
    let st = state_of(p);
    let kind = st.and_then(|s| text(s, "state")).unwrap_or("saved");
    let now_v = p.get("runsOn").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({ "provider": saved.provider, "model": saved.model, "effort": saved.effort }));
    let now_ai = now_v.get("provider").and_then(Value::as_str).unwrap_or(saved.provider).to_string();
    let until = st.and_then(|s| text(s, "until")).map(str::to_string);
    let reason = st.and_then(|s| text(s, "reason")).map(str::to_string);
    let at = until.as_deref().and_then(ckanban_core::time::parse_date).map(clock);
    let line = match (kind, reason.as_deref()) {
        ("fallback", Some(r)) => Some(format!("{r}. On {} for the rest of this huddle.", provider_name(&now_ai))),
        ("waiting", Some(r)) => Some(format!("{r}. Waiting for it until {}.", at.clone().unwrap_or_default())),
        ("paused", Some(r)) => Some(match &at {
            Some(t) => format!("{r}. Paused until {t}."),
            None => format!("{r}. Paused until an AI can run."),
        }),
        _ => None,
    };
    json!({
        "saved": saved.to_json(),
        "now": now_v,
        "state": kind,
        "until": until,
        "reason": reason,
        "line": line,
        "onPlan": now_ai != CLAUDE,
        "newFromGallery": b(p, "galleryNew"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{CODEX, GEMINI, ModelChoice};

    fn m(id: &str, label: &str, efforts: &[&str], default: bool) -> ModelChoice {
        ModelChoice { id: id.into(), label: label.into(), efforts: efforts.iter().map(|e| e.to_string()).collect(), default, default_effort: None }
    }

    fn claude(ok: bool, reset: Option<f64>) -> AiInfo {
        AiInfo { id: CLAUDE, ready: true, why: None, at_limit: !ok, reset_at: reset.map(ckanban_core::time::iso), models: vec![m("opus", "Opus", &["low", "medium", "high", "xhigh", "max"], false), m("sonnet", "Sonnet", &["low", "medium", "high", "max"], false)] }
    }

    fn codex(ok: bool, reset: Option<f64>) -> AiInfo {
        AiInfo {
            id: CODEX,
            ready: true,
            why: None,
            at_limit: !ok,
            reset_at: reset.map(ckanban_core::time::iso),
            models: vec![m("gpt-6.1-sol", "GPT-6.1 Sol", &["low", "medium", "high", "xhigh"], true), m("gpt-6.1-mini", "GPT-6.1 Mini", &["low", "medium"], false)],
        }
    }

    fn gemini_missing() -> AiInfo {
        AiInfo { id: GEMINI, ready: false, why: Some("Gemini isn't installed on this Mac.".into()), at_limit: false, reset_at: None, models: vec![] }
    }

    const NOW: f64 = 1_800_000_000_000.0;

    fn clock(at: f64) -> String {
        format!("+{}m", ((at - NOW) / 60_000.0).round())
    }

    fn seat(saved: Value, extra: Value) -> Obj {
        let mut p = json!({ "handle": "qa", "kind": "agent", "savedAi": saved }).as_object().cloned().unwrap();
        for (k, v) in extra.as_object().cloned().unwrap() {
            p.insert(k, v);
        }
        p
    }

    fn ctx<'a>(ais: &'a [AiInfo], stalled: bool) -> Ctx<'a> {
        Ctx { profile: None, ais, now: NOW, stalled, clock: &clock }
    }

    #[test]
    fn a_limit_hit_with_a_past_reset_holds_the_ai_a_minute_and_a_long_one_only_a_while() {
        // A reset already over (or none in the future): the AI counts as out for at least a minute, so the seat
        // doesn't rerun on it at once.
        let (reset, until) = limit_hold(NOW - 5_000.0, NOW);
        assert!(reset >= NOW + MIN_RECHECK_MS && until >= NOW + MIN_RECHECK_MS);
        // A reset seconds away is kept: the seat carries on right then.
        assert_eq!(limit_hold(NOW + 12_000.0, NOW), (NOW + 12_000.0, NOW + 12_000.0));
        // A reset hours away is shown as it is, but the hit itself is trusted only RECHECK_MS: then the AI's own
        // meter decides (another Claude account may have usage left).
        let (reset, until) = limit_hold(NOW + 2.0 * 3_600_000.0, NOW);
        assert_eq!((reset, until), (NOW + 2.0 * 3_600_000.0, NOW + RECHECK_MS));
    }

    #[test]
    fn a_sign_in_error_holds_claude_longer_each_time_until_the_check_sees_something_new() {
        let a = SignedOut::after(None, 1, NOW);
        assert!(a.holds(1, NOW + MIN_RECHECK_MS - 1.0) && !a.holds(1, NOW + MIN_RECHECK_MS));
        // Another seat failing meanwhile changes nothing.
        assert_eq!(SignedOut::after(Some(&a), 1, NOW + 1_000.0), a);
        // Signed in again (the check saw a change): over at once, and a later error starts small again.
        assert!(!a.holds(2, NOW + 1_000.0));
        assert_eq!(SignedOut::after(Some(&a), 2, NOW), SignedOut::after(None, 2, NOW));
        // Still failing after each hold: 15 min, 30, 60, 120, then 4 hours at most.
        let (mut s, mut at) = (a, NOW);
        for times in [1.0, 2.0, 4.0, 8.0, 16.0, 16.0] {
            at += 16.0 * RECHECK_MS;
            s = SignedOut::after(Some(&s), 1, at);
            assert!(s.holds(1, at + times * RECHECK_MS - 1.0) && !s.holds(1, at + times * RECHECK_MS));
        }
    }

    #[test]
    fn a_signed_out_claude_seat_moves_once_even_when_the_user_picked_it() {
        let mut c = claude(true, None);
        (c.ready, c.why) = (false, Some("Claude isn't signed in.".into()));
        let ais = [c, codex(true, None)];
        let p = seat(json!({ "provider": "claude", "picked": true, "from": "teammate" }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert!(matches!(&d.step, Step::Run(on) if on.ai == CODEX) && d.alert);
        assert_eq!(d.note.as_deref(), Some("@qa: Claude isn't signed in. On Codex GPT-6.1 Sol for the rest of this huddle."));
        let p = seat(json!({ "provider": "claude", "picked": true, "from": "teammate" }), json!({ "aiState": d.state, "aiAlerted": true }));
        let d = decide(&p, &ctx(&ais, false));
        assert!(matches!(&d.step, Step::Run(on) if on.ai == CODEX) && d.note.is_none() && !d.alert);
    }

    #[test]
    fn an_old_seat_with_a_started_claude_conversation_stays_on_claude() {
        let ais = [claude(true, None), codex(true, None)];
        let p = json!({ "handle": "qa", "kind": "agent", "sessionStarted": true }).as_object().cloned().unwrap();
        assert_eq!(saved_of(&p, &ais).provider, CLAUDE);
        let ais = [claude(false, None), codex(true, None)];
        assert_eq!(saved_of(&p, &ais).provider, CLAUDE);
    }

    #[test]
    fn a_wait_for_a_reset_that_already_passed_checks_again_a_minute_later() {
        let ais = [claude(true, None), codex(false, Some(NOW - 10_000.0))];
        let p = seat(json!({ "provider": "codex", "model": "gpt-6.1-sol", "picked": true, "from": "teammate" }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Wait(NOW + MIN_RECHECK_MS));
    }

    #[test]
    fn a_codex_helper_runs_on_its_gpt_model_at_its_effort_and_a_claude_one_gets_its_effort() {
        let ais = [claude(true, None), codex(true, None)];
        let p = seat(json!({ "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "picked": true, "from": "teammate" }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Run(RunOn { ai: CODEX, model: Some("gpt-6.1-sol".into()), effort: Some("high".into()) }));
        assert_eq!((d.note, d.alert, d.state), (None, false, None));
        let p = seat(json!({ "provider": "claude", "model": "opus", "effort": "max", "picked": false, "from": "teammate" }), json!({}));
        assert_eq!(decide(&p, &ctx(&ais, false)).step, Step::Run(RunOn { ai: CLAUDE, model: Some("opus".into()), effort: Some("max".into()) }));
    }

    #[test]
    fn a_model_the_ai_no_longer_lists_runs_on_its_default_with_one_note() {
        let ais = [claude(true, None), codex(true, None)];
        let p = seat(json!({ "provider": "codex", "model": "gpt-5-old", "effort": "xhigh", "picked": true, "from": "teammate" }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Run(RunOn { ai: CODEX, model: Some("gpt-6.1-sol".into()), effort: Some("xhigh".into()) }));
        assert_eq!(d.model_note.as_deref(), Some("@qa: Codex no longer lists the model \"gpt-5-old\", so it runs on Codex GPT-6.1 Sol (its default)."));
    }

    #[test]
    fn a_gallery_default_falls_back_at_once_and_stays_on_the_fallback() {
        let ais = [claude(true, None), codex(false, Some(NOW + 2.0 * 3_600_000.0))];
        let p = seat(json!({ "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "picked": false, "from": "teammate" }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Run(RunOn { ai: CLAUDE, model: None, effort: Some("high".into()) }));
        assert_eq!(d.note.as_deref(), Some("@qa: Codex hit its usage limit. On Claude for the rest of this huddle."));
        assert!(!d.alert);
        let st = d.state.unwrap();
        assert_eq!((st["state"].clone(), st["from"].clone(), st["to"].clone()), (json!("fallback"), json!("codex"), json!("claude")));
        // Codex comes back: the seat stays on Claude for the rest of this huddle, with no new note.
        let p = seat(json!({ "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "picked": false }), json!({ "aiState": st }));
        let back = [claude(true, None), codex(true, None)];
        let d = decide(&p, &ctx(&back, false));
        assert_eq!(d.step, Step::Run(RunOn { ai: CLAUDE, model: None, effort: Some("high".into()) }));
        assert_eq!((d.note, d.state.unwrap()["state"].clone()), (None, json!("fallback")));
    }

    #[test]
    fn the_fallback_uses_the_boards_helper_ai_and_board_model() {
        let ais = [claude(false, None), codex(true, None)];
        let profile: Map<String, Value> = serde_json::from_value(json!({ "codexModel": "gpt-6.1-mini", "codexEffort": "low" })).unwrap();
        let p = seat(json!({ "provider": "claude", "model": "opus", "effort": "max", "picked": false }), json!({}));
        let d = decide(&p, &Ctx { profile: Some(&profile), ais: &ais, now: NOW, stalled: false, clock: &clock });
        // Max is closest to xhigh, but GPT-6.1 Mini offers only low and medium.
        assert_eq!(d.step, Step::Run(RunOn { ai: CODEX, model: Some("gpt-6.1-mini".into()), effort: Some("medium".into()) }));
        assert_eq!(d.note.as_deref(), Some("@qa: Claude hit its usage limit. On Codex GPT-6.1 Mini for the rest of this huddle."));
    }

    #[test]
    fn a_hand_picked_ai_back_within_30_minutes_is_waited_for_with_one_alert() {
        let ais = [claude(true, None), codex(false, Some(NOW + 20.0 * 60_000.0))];
        let p = seat(json!({ "provider": "codex", "picked": true, "from": "teammate" }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Wait(NOW + 20.0 * 60_000.0));
        assert!(d.alert);
        assert_eq!(d.note.as_deref(), Some("@qa: Codex hit its usage limit. Waiting for it until +20m (you picked Codex for @qa); if nothing else is going on meanwhile, it carries on with another AI."));
        // Still waiting at the next look: no second note, no second alert.
        let st = d.state.unwrap();
        let p = seat(json!({ "provider": "codex", "picked": true }), json!({ "aiState": st, "aiAlerted": true }));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!((d.note, d.alert), (None, false));
        // The huddle would stall: it falls back now.
        let d = decide(&p, &ctx(&ais, true));
        assert!(matches!(d.step, Step::Run(RunOn { ai: CLAUDE, .. })));
        assert!(!d.alert);
        // Codex is back at the reset: back on it, with a note.
        let back = [claude(true, None), codex(true, None)];
        let d = decide(&p, &ctx(&back, false));
        assert!(matches!(d.step, Step::Run(RunOn { ai: CODEX, .. })));
        assert_eq!(d.back.as_deref(), Some("@qa: Codex can run again. Back on Codex GPT-6.1 Sol."));
        assert_eq!(d.note, None);
        assert_eq!(d.state, None);
    }

    #[test]
    fn a_hand_picked_ai_whose_reset_is_over_30_minutes_away_falls_back_at_once_with_one_alert() {
        let ais = [claude(true, None), codex(false, Some(NOW + 45.0 * 60_000.0))];
        let p = seat(json!({ "provider": "codex", "picked": true }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert!(matches!(d.step, Step::Run(RunOn { ai: CLAUDE, .. })));
        assert!(d.alert);
        // No known reset either: at once.
        let ais = [claude(true, None), codex(false, None)];
        assert!(matches!(decide(&p, &ctx(&ais, false)).step, Step::Run(RunOn { ai: CLAUDE, .. })));
        let p = seat(json!({ "provider": "codex", "picked": true }), json!({ "aiAlerted": true }));
        assert!(!decide(&p, &ctx(&ais, false)).alert);
    }

    #[test]
    fn every_ai_at_its_limit_pauses_until_the_earliest_reset_then_carries_on() {
        let ais = [claude(false, Some(NOW + 90.0 * 60_000.0)), codex(false, Some(NOW + 50.0 * 60_000.0)), gemini_missing()];
        let p = seat(json!({ "provider": "claude", "picked": false }), json!({}));
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Pause(Some(NOW + 50.0 * 60_000.0)));
        assert_eq!(d.note.as_deref(), Some("@qa: Claude hit its usage limit, and no other AI can run. Paused until +50m; it carries on by itself then."));
        let st = d.state.unwrap();
        assert_eq!(st["state"], "paused");
        let p2 = seat(json!({ "provider": "claude", "picked": false }), json!({ "aiState": st }));
        assert_eq!(due(&p2, NOW), Some(NOW + 50.0 * 60_000.0));
        assert!(held(&p2));
        // Codex reset first: the seat carries on there, for the rest of the huddle.
        let later = [claude(false, Some(NOW + 90.0 * 60_000.0)), codex(true, None), gemini_missing()];
        let d = decide(&p2, &ctx(&later, false));
        assert!(matches!(d.step, Step::Run(RunOn { ai: CODEX, .. })));
        assert_eq!(d.state.unwrap()["state"], "fallback");
        // Its own AI reset first: back on it.
        let own = [claude(true, None), codex(false, Some(NOW + 50.0 * 60_000.0)), gemini_missing()];
        let d = decide(&p2, &ctx(&own, false));
        assert!(matches!(d.step, Step::Run(RunOn { ai: CLAUDE, .. })));
        assert_eq!(d.state, None);
        assert!(d.back.unwrap().contains("can run again"));
    }

    #[test]
    fn a_fallback_that_hits_its_limit_too_never_goes_back_and_forth() {
        // On Claude after Codex; now Claude is out too and nothing else can run: it pauses (a run never starts on an
        // AI that can't run, and the note names the AI it was on).
        let st = json!({ "state": "fallback", "from": "codex", "to": "claude", "reason": "Codex hit its usage limit" });
        let p = seat(json!({ "provider": "codex", "picked": false }), json!({ "aiState": st }));
        let ais = [claude(false, None), codex(false, None), gemini_missing()];
        let d = decide(&p, &ctx(&ais, false));
        assert_eq!(d.step, Step::Pause(None));
        assert_eq!(d.state.as_ref().unwrap()["from"], "claude");
    }

    #[test]
    fn one_off_seats_use_the_gallery_ai() {
        let ais = [claude(false, None), codex(true, None)];
        assert_eq!(saved_for(None, &ais), Saved { provider: CODEX, model: None, effort: None, picked: false, from: "gallery" });
        let preset = json!({ "name": "qa", "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "providerPicked": true }).as_object().cloned().unwrap();
        assert_eq!(saved_for(Some(&preset), &ais), Saved { provider: CODEX, model: Some("gpt-6.1-sol".into()), effort: Some("high".into()), picked: true, from: "teammate" });
    }

    #[test]
    fn the_view_says_saved_against_now_with_a_status_line() {
        let st = json!({ "state": "fallback", "from": "codex", "to": "claude", "reason": "Codex hit its usage limit" });
        let p = seat(json!({ "provider": "codex", "model": "gpt-6.1-sol", "effort": "high", "picked": false, "from": "teammate" }), json!({ "aiState": st, "runsOn": { "provider": "claude", "model": "opus", "effort": "high" } }));
        let v = view(&p, None, &clock);
        assert_eq!(v["saved"]["provider"], "codex");
        assert_eq!(v["now"]["provider"], "claude");
        assert_eq!(v["state"], "fallback");
        assert_eq!(v["line"], "Codex hit its usage limit. On Claude for the rest of this huddle.");
        assert_eq!(v["onPlan"], false);
    }
}

//! What the desk screens need of a meeting (contracts/api.md "Huddles: a meeting called from a desk").
//!
//! - `GET /tickets/:id/meeting/options` (`Huddles::meeting_options`): the squads with a plain purpose line and their
//!   people, who can come now, who rests till when, and a likely share of the 5-hour credit (an estimate from what
//!   these teammates cost in earlier meetings).
//! - The user's own start may name who goes in now (`only`; the others are kept as `leftOut`) or a time to start at
//!   (`waitUntil`). A meeting that waits has every seat paused with the pause and timer a seat already has
//!   (`seat_ai`), marked `meeting: true`; at the time it starts, or waits on when someone still has no credit and it
//!   is known when they are back (`Agents::meeting_wait`). Automatic reviews have neither.
//! - `progress` ("4 of 6 done"), `doing` (a few words per seat) and `merged` (the answer: one numbered list without
//!   repeats, each line with who found it), read from what the meeting already writes.

use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

use super::agents::Agents;
use super::model::*;
use super::seat_account::{self, Acct};
use super::seat_ai;
use super::service::{HuddleRunner, Huddles, R};
use crate::prompts::js;
use crate::provider::choice::AiInfo;
use crate::provider::CLAUDE;
use crate::team::{Fail, seats as squad_seats, templates};

/// How the user's own start goes in (`Origin::how`): with these people now, or at a time.
#[derive(Clone, Debug, Default)]
pub struct MeetingStart {
    /// Keep @main in charge instead of automatically appointing the first squad lead.
    pub owner_hosts: bool,
    /// The names (or seat handles) that go in now; the rest of the roster is left out.
    pub only: Option<Vec<String>>,
    /// Start at this time (ms), once everyone has credit.
    pub wait_until: Option<f64>,
    /// The Claude accounts as they are now (for why someone who is left out rests), read before the huddles lock.
    pub accts: Vec<Acct>,
}

/// Furthest ahead a meeting may wait: a weekly limit resets within a week.
pub const WAIT_AHEAD_MS: f64 = 8.0 * 86_400_000.0;
/// A reset that is over while the AI still says it is out: the meeting looks again for this long, then starts by the
/// ordinary seat rules (`seat_ai`).
const LATE_MS: f64 = 10.0 * 60_000.0;
/// Newest huddles looked at for what a teammate costs: the list is in memory, but it only grows.
const COST_HUDDLES: usize = 300;
/// Newest meetings of one teammate its average is made of.
const COST_LAST: usize = 10;
/// Most of a summary file read for the merged list.
const SUMMARY_MAX: usize = 256 * 1024;
/// Longest "what it is doing" text.
const DOING_MAX: usize = 60;
const WAITS: &str = "the meeting waits until everyone can come";

fn text<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty())
}

// ---- waiting ----

/// The meeting hasn't started: it waits until everyone can come (`waitUntil`).
pub fn waiting(h: &Obj) -> bool {
    text(h, "waitUntil").is_some() && s(h, "status") != "closed"
}

/// The pause of a seat in a meeting that waits (the seat's `aiState`, with `meeting`).
fn wait_state(p: &mut Obj, until: f64, now: f64) {
    let ai = p.get("savedAi").and_then(|v| v.get("provider")).cloned().unwrap_or(Value::Null);
    let state = json!({ "state": "paused", "since": ckanban_core::time::iso(now), "until": ckanban_core::time::iso(until), "reason": WAITS, "from": ai, "to": null, "meeting": true });
    p.insert("aiState".into(), state);
    if !matches!(s(p, "status"), "stopped" | "done") {
        p.insert("status".into(), "paused".into());
    }
    p.insert("statusReason".into(), format!("{WAITS}, {}", crate::runloop::limit::clock_time(until, now)).into());
}

/// Puts the meeting (and every helper in it) on hold until `until`.
pub fn hold(h: &mut Obj, until: f64, now: f64) {
    h.insert("waitUntil".into(), ckanban_core::time::iso(until).into());
    for p in list_mut(h, "participants").iter_mut().filter_map(Value::as_object_mut).filter(|p| s(p, "kind") == "agent") {
        wait_state(p, until, now);
    }
}

/// Ends the hold: the seats are idle again, as if they had just joined.
pub(super) fn release(h: &mut Obj, now: f64) {
    h.shift_remove("waitUntil");
    h.insert("waitedUntil".into(), ckanban_core::time::iso(now).into());
    for p in list_mut(h, "participants").iter_mut().filter_map(Value::as_object_mut) {
        if p.get("aiState").and_then(|a| a.get("meeting")) == Some(&Value::Bool(true)) {
            p.insert("aiState".into(), Value::Null);
            p.insert("statusReason".into(), Value::Null);
            p.insert("idleAt".into(), ckanban_core::time::iso(now).into());
            if s(p, "status") == "paused" {
                p.insert("status".into(), "idle".into());
            }
        }
    }
}

/// When a waiting meeting looks again (ms), or None: it starts now. `rests`: until when each helper rests on its own
/// AI (None inside: not known, which holds nothing back).
pub fn next_look(wait_until: f64, rests: &[Rest], now: f64) -> Option<f64> {
    if wait_until > now {
        return Some(wait_until);
    }
    let known = rests.iter().filter_map(|r| r.until).reduce(f64::max)?;
    if known > now {
        return Some(known);
    }
    (now - wait_until < LATE_MS).then_some(now + seat_ai::MIN_RECHECK_MS)
}

impl Agents {
    /// A seat of a meeting that waits is due: Some(when it looks again), or None once the meeting started (every seat
    /// was started here) or no longer waits for its seats (stopped, closed).
    pub(super) async fn meeting_wait(&self, slug: &str, hid: &str, h: &Obj) -> Option<f64> {
        if s(h, "status") != "live" {
            return None;
        }
        let ais = self.ais_now(h).await;
        let seats: Vec<Obj> = participants(h).into_iter().filter(|p| s(p, "kind") == "agent" && s(p, "status") != "stopped").cloned().collect();
        let accts = if seats.iter().any(|p| seat_account::saved_account(p).is_some()) { self.accounts_now().await } else { Vec::new() };
        let now = ckanban_core::time::now_ms();
        let was = text(h, "waitUntil").and_then(ckanban_core::time::parse_date).unwrap_or(now);
        let rests: Vec<Rest> = seats.iter().filter_map(|p| seat_rest(p, &ais, &accts)).collect();
        let next = next_look(was, &rests, now);
        let me = self.arc();
        let (slug, hid) = (slug.to_string(), hid.to_string());
        self.op(move |h| {
            let Some(x) = h.load(&slug, &hid).filter(|x| waiting(x) && s(x, "status") == "live") else { return None };
            // One at a time at a desk: an automatic review that started meanwhile is finished first.
            if next.is_none() && h.files.open(&slug).iter().any(|o| s(o, "hostTicket") == s(&x, "hostTicket") && !waiting(o)) {
                return Some(now + seat_ai::MIN_RECHECK_MS);
            }
            let Some(until) = next else {
                let _ = h.update(&slug, &hid, |x| release(x, now));
                let _ = h.system(&slug, &hid, "The meeting starts now.", &[]);
                for p in participants(&x).into_iter().filter(|p| s(p, "kind") == "agent" && !matches!(s(p, "status"), "stopped" | "done")) {
                    me.kickoff(h, &slug, &hid, s(p, "handle"));
                }
                return None;
            };
            // Only a later start worth saying: a look a minute later keeps the time it shows.
            if until - was > seat_ai::MIN_RECHECK_MS * 2.0 {
                let _ = h.update(&slug, &hid, |x| hold(x, until, now));
                let who: Vec<String> = seats.iter().filter(|p| seat_rest(p, &ais, &accts).is_some_and(|r| r.until.is_some())).map(|p| format!("@{}", s(p, "handle"))).collect();
                let at = crate::runloop::limit::clock_time(until, now);
                let _ = h.system(&slug, &hid, &format!("{} still {} no credit, so the meeting starts at {at} instead.", names(&who), if who.len() == 1 { "has" } else { "have" }), &[]);
            }
            Some(until)
        })
        .await
        .flatten()
    }
}

/// "@a", "@a and @b", "@a, @b and @c".
fn names(who: &[String]) -> String {
    match who.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => who.join(""),
    }
}

// ---- who can come ----

/// Why someone can't come on its own AI now, and until when (ms; None: nobody knows, such as a missing sign-in).
#[derive(Clone, Debug, PartialEq)]
pub struct Rest {
    pub until: Option<f64>,
    pub why: String,
}

/// Whether `ai` (and the Claude `account` a teammate picked) can't run now. None: it can.
pub fn rest_of(ai: &str, account: Option<&str>, ais: &[AiInfo], accts: &[Acct]) -> Option<Rest> {
    let parse = ckanban_core::time::parse_date;
    let info = ais.iter().find(|a| a.id == ai);
    if !info.is_some_and(AiInfo::can_run) {
        let until = info.filter(|a| a.at_limit).and_then(|a| a.reset_at.as_deref()).and_then(parse);
        return Some(Rest { until, why: seat_ai::why_not(ais, ai) });
    }
    if ai != CLAUDE || accts.len() < 2 {
        return None;
    }
    let a = accts.iter().find(|a| Some(a.id.as_str()) == account)?;
    if a.usable() {
        return None;
    }
    let why = if a.out_until.is_some() { format!("Claude account {} hit its usage limit", a.name) } else { format!("Claude account {} isn't signed in", a.name) };
    Some(Rest { until: a.out_until, why })
}

/// `rest_of` a seat's saved AI and account.
fn seat_rest(p: &Obj, ais: &[AiInfo], accts: &[Acct]) -> Option<Rest> {
    rest_of(seat_ai::saved_of(p, ais).provider, seat_account::saved_account(p), ais, accts)
}

fn rests_till(r: Option<&Rest>) -> Value {
    r.and_then(|r| r.until).map(|u| ckanban_core::time::iso(u).into()).unwrap_or(Value::Null)
}

/// What a teammate's seat cost on average in its last meetings (Claude only: other AIs report no dollars).
/// `huddles`: newest first.
pub fn average_costs<'a>(huddles: impl Iterator<Item = &'a Obj>) -> HashMap<String, f64> {
    let mut seen: HashMap<String, Vec<f64>> = HashMap::new();
    for h in huddles.take(COST_HUDDLES) {
        for p in participants(h).into_iter().filter(|p| s(p, "kind") == "agent" && f(p, "costUsd") > 0.0) {
            if let Some(name) = text(p, "preset") {
                let list = seen.entry(name.to_string()).or_default();
                if list.len() < COST_LAST {
                    list.push(f(p, "costUsd"));
                }
            }
        }
    }
    seen.into_iter().map(|(k, v)| (k, v.iter().sum::<f64>() / v.len() as f64)).collect()
}

/// The likely share of the 5-hour credit of people who each used `known` percent before (None: no history for that
/// one, counted as the average of the others). Null when nobody has history.
fn credit(known: &[Option<f64>]) -> Value {
    let have: Vec<f64> = known.iter().flatten().copied().collect();
    if have.is_empty() {
        return Value::Null;
    }
    let sum = have.iter().sum::<f64>() / have.len() as f64 * known.len() as f64;
    json!({ "fiveHourPct": num(sum.round().max(1.0)), "estimate": true })
}

/// What a built-in squad is for, in a few plain words (its description is written for the AIs).
fn purpose(t: &Obj) -> String {
    let plain = match s(t, "name") {
        "design-review" => "Looks at every side of the design and says what to change first",
        "plan-review" => "Checks the plan before any work starts",
        "auto-review" => "Finds bugs before it lands",
        "auto-review-important" => "Finds bugs and security holes before it lands",
        "plan-critique-debate" => "Argues about a big plan until the weak spots are clear",
        _ => "",
    };
    let own = js::trim(s(t, "description"));
    let builtin = templates::builtins().iter().find(|b| s(b, "name") == s(t, "name")).map(|b| js::trim(s(b, "description")));
    if !plain.is_empty() && builtin == Some(own) {
        return plain.into();
    }
    let first = own.split_inclusive(['.', '\n']).next().map(|x| js::trim(x).trim_end_matches('.')).unwrap_or("");
    if first.is_empty() { "Looks at your question together".into() } else { cut(first, 120) }
}

/// `t` on one line, at most `max` characters.
fn cut(t: &str, max: usize) -> String {
    let t = squash(t);
    if js::len16(&t) > max { format!("{}…", js::trim_end(js::slice16(&t, max - 1))) } else { t }
}

/// The people as they can come now: the AIs' states and the Claude accounts.
pub struct Now {
    pub ais: Vec<AiInfo>,
    pub accts: Vec<Acct>,
}

/// The Claude accounts from their files: `seats.rs` adds what helpers' runs hit since.
pub fn accounts_of(root: &Path, limits: &HashMap<String, (f64, f64)>, off: &[String], now: f64) -> Vec<Acct> {
    use ckanban_core::claude_accounts as ca;
    let a = ca::Accounts::load(root);
    a.list
        .iter()
        .map(|x| {
            let marked = a.out.get(&x.id).copied().filter(|r| *r > now);
            let out = [marked, ca::full_until(root, &x.id, now), limits.get(&x.id).map(|(r, _)| *r)].into_iter().flatten().reduce(f64::max);
            let signed_in = !off.contains(&x.id) && ca::signed_in(root, &x.id);
            Acct { id: x.id.clone(), name: x.name.clone(), out_until: out, signed_in }
        })
        .collect()
}

impl Huddles {
    /// The AIs and accounts now, as helper runs see them. Blocking (the first read waits for each AI's probe): never
    /// under the huddles lock.
    pub fn people_now(&self) -> Now {
        self.runner().people_now().unwrap_or_else(|| Now { ais: self.team.ais(), accts: accounts_of(self.files.root(), &HashMap::new(), &[], ckanban_core::time::now_ms()) })
    }

    /// The seats a roster entry gives, with who fills them, without adding anyone to the board.
    fn seats_of(&self, entry: &Value, own: &[Obj], presets: &[Obj], taken: &[String], ais: &[AiInfo]) -> Vec<Obj> {
        let mut e = entry.as_object().cloned().unwrap_or_default();
        let pick = e.shift_remove("teammate");
        if let Some(seat) = text(&e, "preset").map(str::to_string)
            && let squad_seats::Fill::Teammate(t) = squad_seats::fill(own, &seat, pick.as_ref().and_then(Value::as_str))
        {
            // The handle stays the seat's (as `Team::fill_roster` leaves it): a filling teammate sits under its name.
            e.insert("preset".into(), t.into());
        }
        self.expand(&e, taken, presets, true, true, ais)
    }

    /// Splits a roster by `only`: the entries that go in, and the seats left out. A name matches a seat by its handle,
    /// its teammate or the seat's own name in the squad.
    pub(super) fn split_roster(&self, slug: &str, roster: Vec<Value>, only: &[String], ais: &[AiInfo]) -> R<(Vec<Value>, Vec<Obj>)> {
        let want: Vec<String> = only.iter().map(|n| n.trim().trim_start_matches('@').to_lowercase()).filter(|n| !n.is_empty()).collect();
        if want.is_empty() {
            return Err(Fail::new(400, "only must name at least one person who goes in"));
        }
        let (own, presets) = (self.team.own_teammates(slug), self.preset_map(slug));
        let (mut inside, mut out, mut taken, mut found) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for e in roster {
            let seats = self.seats_of(&e, &own, &presets, &taken, ais);
            taken.extend(seats.iter().map(|p| s(p, "handle").to_string()));
            let asked = e.get("preset").and_then(Value::as_str).unwrap_or("").to_lowercase();
            let is = |p: &Obj, n: &str| s(p, "handle") == n || s(p, "preset") == n || asked == n;
            let hit: Vec<&String> = want.iter().filter(|n| seats.iter().any(|p| is(p, n))).collect();
            if hit.is_empty() {
                out.extend(seats);
            } else {
                found.extend(hit.into_iter().cloned());
                inside.push(e);
            }
        }
        if let Some(n) = want.iter().find(|n| !found.contains(n)) {
            return Err(Fail::new(400, format!("@{n} isn't one of the people of this meeting")));
        }
        Ok((inside, out))
    }

    /// `GET /tickets/:id/meeting/options`.
    pub fn meeting_options(&self, slug: &str, ticket: &str) -> R<Value> {
        if self.ticket(slug, ticket).is_none() {
            return Err(Fail::new(404, format!("ticket {ticket} not found")));
        }
        let Now { ais, accts } = self.people_now();
        let index = self.files.index(slug);
        let mut newest: Vec<&Obj> = index.iter().map(|h| h.as_ref()).collect();
        newest.sort_by(|a, b| s(b, "createdAt").cmp(s(a, "createdAt")));
        let costs = average_costs(newest.into_iter());
        let rate = crate::extras::plan::meter().and_then(|m| m.usd_to_plan(1.0, ckanban_core::time::now_ms()).pointer("/claude/fiveHour").and_then(Value::as_f64));
        Ok(self.options_with(slug, ticket, &Now { ais, accts }, &costs, rate))
    }

    /// `meeting_options` from what was read. `rate`: percent of the 5-hour credit per dollar, None without history.
    pub fn options_with(&self, slug: &str, ticket: &str, now: &Now, costs: &HashMap<String, f64>, rate: Option<f64>) -> Value {
        let (own, presets) = (self.team.own_teammates(slug), self.preset_map(slug));
        // Its share before; Some(None): on Claude with no history; None: its AI has no such credit.
        let share = |p: &Obj| -> Option<Option<f64>> { (seat_ai::saved_of(p, &now.ais).provider == CLAUDE).then(|| costs.get(s(p, "preset")).zip(rate).map(|(c, r)| c * r)) };
        let person = |p: &Obj| -> Value {
            let rest = seat_rest(p, &now.ais, &now.accts);
            let ai = seat_ai::saved_of(p, &now.ais).provider;
            json!({
                "handle": p["handle"], "name": text(p, "preset").unwrap_or(s(p, "handle")), "ai": ai, "lead": b(p, "lead"),
                "canCome": rest.is_none(), "restsTill": rests_till(rest.as_ref()), "why": rest.as_ref().map(|r| r.why.clone()),
                "credit": share(p).map(|x| credit(&[x])).unwrap_or(Value::Null),
            })
        };
        let group = |ps: &[Obj]| -> Value {
            let rests: Vec<Option<Rest>> = ps.iter().map(|p| seat_rest(p, &now.ais, &now.accts)).collect();
            let out: Vec<&Rest> = rests.iter().flatten().collect();
            // When all of them can come: only when everyone who rests has a known time.
            let all_at = if !out.is_empty() && out.iter().all(|r| r.until.is_some()) { out.iter().filter_map(|r| r.until).reduce(f64::max) } else { None };
            let shares = |free: bool| credit(&ps.iter().zip(&rests).filter(|(_, r)| !free || r.is_none()).filter_map(|(p, _)| share(p)).collect::<Vec<_>>());
            json!({
                "people": ps.iter().map(person).collect::<Vec<_>>(), "of": ps.len(), "canCome": rests.iter().filter(|r| r.is_none()).count(),
                "allAt": all_at.map(ckanban_core::time::iso), "credit": shares(false), "creditNow": shares(true),
            })
        };
        let squads: Vec<Value> = self
            .team
            .templates(slug)
            .iter()
            .map(|t| {
                let mut taken: Vec<String> = Vec::new();
                let mut ps: Vec<Obj> = Vec::new();
                for e in t.get("roster").and_then(Value::as_array).into_iter().flatten() {
                    let seats = self.seats_of(e, &own, &presets, &taken, &now.ais);
                    taken.extend(seats.iter().map(|p| s(p, "handle").to_string()));
                    ps.extend(seats);
                }
                let mut v = json!({ "name": t["name"], "label": t["label"], "purpose": purpose(t) });
                v.as_object_mut().expect("an object").extend(group(&ps).as_object().cloned().unwrap_or_default());
                v
            })
            .collect();
        let all: Vec<Obj> = own.iter().flat_map(|t| self.seats_of(&json!({ "preset": t["name"] }), &own, &presets, &[], &now.ais)).collect();
        let open = self.files.open(slug).iter().rev().find(|h| s(h, "hostTicket") == ticket).map(|h| json!({ "id": s(h, "id"), "waitUntil": text(h, "waitUntil") }));
        json!({ "ticketId": ticket, "squads": squads, "teammates": all.iter().map(person).collect::<Vec<_>>(), "open": open })
    }

    /// Who was left out of a meeting that went ahead, and the line that says so.
    pub(super) fn left_out(out: &[Obj], now: &Now) -> (Value, String) {
        let at = ckanban_core::time::now_ms();
        let mut list = Vec::new();
        let mut who = Vec::new();
        for p in out {
            let rest = seat_rest(p, &now.ais, &now.accts);
            let handle = s(p, "handle");
            who.push(match rest.as_ref().and_then(|r| r.until) {
                Some(u) => format!("@{handle} (rests till {})", crate::runloop::limit::clock_time(u, at)),
                None => format!("@{handle}"),
            });
            list.push(json!({ "handle": handle, "name": text(p, "preset").unwrap_or(handle), "restsTill": rests_till(rest.as_ref()), "why": rest.map(|r| r.why) }));
        }
        (Value::Array(list), format!("Went ahead without {}.", names(&who)))
    }

    /// Every seat a teammate has in the board's open meetings (`HuddleInfo::seats`): what it does there in a few words,
    /// and how far the meeting is. No message is read, so a seat that is done says just that.
    pub fn seats(&self, slug: &str) -> Vec<Value> {
        let now = ckanban_core::time::now_ms();
        let mut out = Vec::new();
        for h in self.files.open(slug).iter() {
            let (done, total) = progress(h);
            for p in participants(h).into_iter().filter(|p| s(p, "kind") == "agent" && s(p, "status") != "stopped") {
                let works = self.working(slug, h, p);
                let till = p.get("aiState").and_then(|a| a.get("until")).cloned().unwrap_or(Value::Null);
                let state = match s(p, "status") {
                    "done" => "done",
                    "paused" => "rest",
                    "blocked" | "failed" => "need",
                    _ if works => "working",
                    _ => "idle",
                };
                out.push(json!({
                    "huddleId": s(h, "id"), "ticketId": s(h, "hostTicket"), "who": text(p, "preset").unwrap_or(s(p, "handle")), "state": state,
                    "note": doing(p, &[], works, now), "restsTill": if state == "rest" { till } else { Value::Null }, "done": done, "total": total,
                }));
            }
        }
        out
    }

    /// Open seats whose teammate the user deleted since (`gone`): the seat keeps its own copy of the job and the AI, so
    /// it works on. None for a closed meeting, whose seats keep what they were at the end.
    pub(super) fn gone_names(&self, slug: &str, h: &Obj) -> Option<Vec<String>> {
        if s(h, "status") == "closed" {
            return None;
        }
        // The user's own only: the gallery still has the one a deleted teammate was made from.
        let have: Vec<String> = self.team.own_teammates(slug).iter().map(|p| s(p, "name").to_string()).collect();
        Some(participants(h).into_iter().filter(|p| s(p, "kind") == "agent").filter_map(|p| text(p, "preset")).filter(|n| !have.iter().any(|x| x == n)).map(str::to_string).collect())
    }

    /// A teammate was renamed (on `boards`; None inside: every board): seats of open meetings name it by its new name,
    /// so they don't look deleted. Queued: the team's write lock is held by the caller and a huddle change may wait
    /// for it.
    pub fn teammate_renamed(&self, old: &str, new: &str, boards: &[String]) {
        let Some(me) = self.weak().upgrade() else { return };
        let (old, new, boards) = (old.to_string(), new.to_string(), boards.to_vec());
        super::service::spawn_blocking(move || {
            me.op(|me| {
                for slug in &boards {
                    for h in me.files.open(slug).iter().filter(|h| participants(h).iter().any(|p| text(p, "preset") == Some(old.as_str()))) {
                        let _ = me.update(slug, s(h, "id"), |x| {
                            for p in list_mut(x, "participants").iter_mut().filter_map(Value::as_object_mut).filter(|p| text(p, "preset") == Some(old.as_str())) {
                                p.insert("preset".into(), new.clone().into());
                            }
                        });
                    }
                }
            });
        });
    }

    /// The meeting's answer, once there is one: it is closed or asks to close, everyone is done, or its summary is
    /// written. Null before. Reads the summary file (cut at `SUMMARY_MAX`): only for one huddle at a time.
    pub fn result(&self, slug: &str, h: &Obj) -> Value {
        if text(h, "cancelledAt").is_some() {
            return Value::Null;
        }
        let summary = self.summary_of(slug, h);
        let (done, total) = progress(h);
        let ended = s(h, "status") == "closed" || h.get("closeRequest").is_some_and(|c| !c.is_null()) || (total > 0 && done == total);
        if !ended && summary.is_none() {
            return Value::Null;
        }
        let file = summary.as_ref().and_then(|f| read_head(&self.files.outputs_path(slug, s(h, "hostTicket")).join(f)));
        let items = merged(h, &self.files.messages(slug, s(h, "id")), file.as_deref());
        json!({ "items": items.iter().enumerate().map(|(i, x)| x.to_json(i + 1)).collect::<Vec<_>>(), "summary": summary })
    }
}

fn read_head(path: &Path) -> Option<String> {
    use std::io::Read;
    let mut buf = Vec::new();
    std::fs::File::open(path).ok()?.take(SUMMARY_MAX as u64).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

// ---- how far it is ----

/// Helpers that are done, and all of them (one the user stopped doesn't count). Everyone is done in a closed meeting.
pub fn progress(h: &Obj) -> (usize, usize) {
    let ps: Vec<&Obj> = participants(h).into_iter().filter(|p| s(p, "kind") == "agent").collect();
    if s(h, "status") == "closed" {
        return (if text(h, "cancelledAt").is_some() { 0 } else { ps.len() }, ps.len());
    }
    // A meeting the user or the budget stopped has every seat stopped: count them all then.
    let on: Vec<&&Obj> = ps.iter().filter(|p| s(h, "status") == "stopped" || s(p, "status") != "stopped").collect();
    (on.iter().filter(|p| s(p, "status") == "done").count(), on.len())
}

/// `progress` as the view sends it: `{done, total, line}`.
pub fn progress_view(h: &Obj, now: f64) -> Value {
    let (done, total) = progress(h);
    let line = match text(h, "waitUntil").filter(|_| waiting(h)).and_then(ckanban_core::time::parse_date) {
        Some(u) => format!("Starts at {}, when everyone can come", crate::runloop::limit::clock_time(u, now)),
        None if text(h, "cancelledAt").is_some() => "Called off before it started".into(),
        None => format!("{done} of {total} done"),
    };
    json!({ "done": done, "total": total, "line": line })
}

/// What a helper is doing, in a few words; null when there is nothing to say.
pub fn doing(p: &Obj, msgs: &[Value], running: bool, now: f64) -> Value {
    let till = || p.get("aiState").and_then(Value::as_object).and_then(|a| text(a, "until")).and_then(ckanban_core::time::parse_date).map(|u| crate::runloop::limit::clock_time(u, now));
    let line = match s(p, "status") {
        "done" => {
            let mut own: Vec<Item> = Vec::new();
            for m in msgs.iter().filter_map(Value::as_object).filter(|m| s(m, "from") == s(p, "handle")) {
                found_lines(s(m, "text")).into_iter().for_each(|i| add(&mut own, i));
            }
            match own.len() {
                0 => "Done".into(),
                1 => "Found 1 thing".into(),
                n => format!("Found {n} things"),
            }
        }
        "paused" if p.get("aiState").and_then(|a| a.get("meeting")) == Some(&Value::Bool(true)) => "Waits for the others".into(),
        "paused" => till().map_or("Rests until its AI can run".into(), |t| format!("Rests till {t}")),
        "blocked" => text(p, "statusReason").map_or("Needs help".into(), |r| format!("Needs help: {r}")),
        "failed" => "Ran into a problem".into(),
        "stopped" => "Stopped".into(),
        _ if running => text(p, "lastActivity").map_or("Getting ready".into(), str::to_string),
        _ if b(p, "sessionStarted") => "Waits for the others".into(),
        _ => "Getting ready".into(),
    };
    cut(&line, DOING_MAX).into()
}

// ---- the merged list ----

/// One line of the answer.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    /// "must", "should" or "could"; None: no tag.
    pub level: Option<String>,
    pub text: String,
    pub by: Vec<String>,
}

impl Item {
    fn to_json(&self, n: usize) -> Value {
        json!({ "n": n, "level": self.level, "text": self.text, "by": self.by })
    }
}

/// A finding's tag at the start of its line, after a list mark and whom the post is for ("@qa-lead 1. **[MUST]** …").
/// Without the brackets only in capitals: "Should I …" is a question.
static LEVEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(?:@[A-Za-z0-9][A-Za-z0-9_-]*[\s,:]+)*[\s*_`#\d.):-]*(?:\[(?P<a>(?i:must|should|could))\]|\b(?P<b>MUST|SHOULD|COULD)\b)[\s*_`]*(?:\[[SML]\])?[\s*_`:.-]*").unwrap());
static MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s{0,3}(?:\d+[.)]|[-*+])\s+(?:\[[ xX]\]\s+)?(.+)$").unwrap());
static FOUND_BY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[\s,;-]*\(?\b(?:found|raised|reported)\s+by:?\s+((?:@[A-Za-z0-9][A-Za-z0-9_-]*(?:\s*(?:,|and|&|\+)\s*)*)+)\)?").unwrap());
static HANDLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"@([A-Za-z0-9][A-Za-z0-9_-]*)").unwrap());
static PLACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\w./-]+\.\w+:\d+").unwrap());
static FINDINGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^#{1,4}\s+(?:the\s+)?(?:merged\s+)?findings\b").unwrap());
/// The headings a summary had while twins existed ("### Both found: @a and @b", "### Only @a"): old meetings read as
/// one list too.
static OLD_PAIR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^###\s+(?:Both found:|Only)\s+(@.+)$").unwrap());
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{1,4}\s").unwrap());

fn handles_in(t: &str) -> Vec<String> {
    HANDLE.captures_iter(t).map(|c| c[1].to_lowercase().trim_end_matches(['-', '_']).to_string()).collect()
}

/// A finding's text taken apart: its tag, its words, and who the line says found it.
fn item(line: &str) -> Item {
    let line = squash(line);
    let by = FOUND_BY.captures(&line).map(|c| handles_in(&c[1])).unwrap_or_default();
    let line = FOUND_BY.replace(&line, "").into_owned();
    let level = LEVEL.captures(&line).and_then(|c| c.name("a").or_else(|| c.name("b"))).map(|m| m.as_str().to_lowercase());
    let words = if level.is_some() { LEVEL.replace(&line, "").into_owned() } else { line };
    Item { level, text: js::trim(&words).trim_start_matches('*').to_string(), by }
}

fn is_none(t: &str) -> bool {
    matches!(t.trim().trim_end_matches('.').to_lowercase().as_str(), "" | "none" | "-" | "nothing" | "none pinned")
}

fn words(t: &str) -> Vec<String> {
    let mut w: Vec<String> = t.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|x| !x.is_empty()).map(str::to_string).collect();
    w.sort();
    w.dedup();
    w
}

/// The same problem: the same words, or the same file and line with at least half the words shared. Whoever writes the
/// summary merges what is said in other words; this only catches what is plainly a repeat.
fn same(a: &Item, b: &Item) -> bool {
    let (x, y) = (words(&a.text), words(&b.text));
    if x == y {
        return true;
    }
    let place = |t: &str| PLACE.find(t).map(|m| m.as_str().to_lowercase());
    let shared = x.iter().filter(|w| y.contains(w)).count();
    place(&a.text).is_some_and(|p| place(&b.text) == Some(p)) && shared * 2 >= x.len().min(y.len())
}

/// Adds a finding, or only who found it when the list has it already (the higher tag wins).
fn add(list: &mut Vec<Item>, i: Item) {
    if is_none(&i.text) {
        return;
    }
    let rank = |l: &Option<String>| ["must", "should", "could"].iter().position(|x| Some(*x) == l.as_deref()).unwrap_or(3);
    match list.iter_mut().find(|x| same(x, &i)) {
        Some(x) => {
            if rank(&i.level) < rank(&x.level) {
                x.level = i.level;
            }
            for who in i.by {
                if !x.by.contains(&who) {
                    x.by.push(who);
                }
            }
        }
        None => list.push(i),
    }
}

/// The findings a post holds: its lines that start with a MUST, SHOULD or COULD tag.
fn found_lines(post: &str) -> Vec<Item> {
    post.lines().filter(|l| LEVEL.is_match(l)).map(item).collect()
}

/// The list of a summary file: its `## Findings` part (`prompts::huddle::MERGED_LIST_RULE` asks for it), else the parts
/// an old summary had for twins. None: it has neither (a "None." under the heading is an empty list).
fn from_summary(md: &str) -> Option<Vec<Item>> {
    let mut old: Vec<Item> = Vec::new();
    let mut new: Vec<Item> = Vec::new();
    // The part the line is in: nothing, the findings, or an old part with who found what is in it.
    let mut part: Option<Vec<String>> = None;
    let mut fenced = false;
    let mut nothing = false;
    for l in md.lines() {
        if l.trim_start().starts_with("```") || l.trim_start().starts_with("~~~") {
            fenced = !fenced;
        }
        if fenced {
            continue;
        }
        if HEADING.is_match(l) {
            part = if FINDINGS.is_match(l) { Some(Vec::new()) } else { OLD_PAIR.captures(l).map(|c| handles_in(&c[1])) };
            continue;
        }
        let Some(who) = &part else { continue };
        nothing |= !l.trim().is_empty() && is_none(l);
        let Some(c) = MARK.captures(l) else { continue };
        let mut i = item(&c[1]);
        if who.is_empty() {
            add(&mut new, i);
        } else {
            i.by = who.clone();
            add(&mut old, i);
        }
    }
    if new.is_empty() { (!old.is_empty() || nothing).then_some(old) } else { Some(new) }
}

/// One list without repeats, each line with who found it: the summary's, else the pinned findings, else the findings
/// the helpers posted. The board's own stand-in summary (nobody wrote one) only repeats the pinned ones.
pub fn merged(h: &Obj, msgs: &[Value], summary: Option<&str>) -> Vec<Item> {
    let seats: Vec<&Obj> = participants(h).into_iter().filter(|p| s(p, "kind") == "agent").collect();
    let mut posted: Vec<Item> = Vec::new();
    // Helpers first: a lead's list repeats theirs.
    for lead in [false, true] {
        for m in msgs.iter().filter_map(Value::as_object).filter(|m| s(m, "kind") != "system") {
            let from = s(m, "from");
            if !seats.iter().any(|p| s(p, "handle") == from && b(p, "lead") == lead) {
                continue;
            }
            for mut i in found_lines(s(m, "text")) {
                if i.by.is_empty() {
                    i.by.push(from.to_string());
                }
                add(&mut posted, i);
            }
        }
        if !posted.is_empty() {
            break;
        }
    }
    let written = summary.filter(|t| !t.contains("_Written by the board: huddle")).and_then(from_summary);
    let said = written.is_some();
    let mut out = written.unwrap_or_default();
    if !said {
        for x in list(h, "findings") {
            let mut i = item(s(x, "text"));
            if i.by.is_empty() && seats.iter().any(|p| s(p, "handle") == s(x, "by") && !b(p, "lead")) {
                i.by.push(s(x, "by").to_string());
            }
            add(&mut out, i);
        }
    }
    if out.is_empty() && !said {
        return posted;
    }
    // A line that names nobody: whoever posted it, or the only one who was there.
    for i in out.iter_mut().filter(|i| i.by.is_empty()) {
        if let Some(p) = posted.iter().find(|p| same(p, i)) {
            i.by = p.by.clone();
        } else if let [only] = seats.as_slice() {
            i.by.push(s(only, "handle").to_string());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::CODEX;
    use crate::provider::choice;

    const NOW: f64 = 1_800_000_000_000.0;
    const HOUR: f64 = 3_600_000.0;

    fn o(v: Value) -> Obj {
        v.as_object().cloned().unwrap()
    }
    fn items(list: &[Item]) -> Vec<(Option<&str>, &str, Vec<&str>)> {
        list.iter().map(|i| (i.level.as_deref(), i.text.as_str(), i.by.iter().map(String::as_str).collect())).collect()
    }
    fn room() -> Obj {
        o(json!({ "id": "h_1", "status": "live", "participants": [
            { "handle": "you", "kind": "human" }, { "handle": "main", "kind": "ticket-main" },
            { "handle": "reviewer", "kind": "agent", "status": "done" }, { "handle": "checker", "kind": "agent", "status": "working" },
            { "handle": "qa-lead", "kind": "agent", "lead": true, "status": "idle" } ] }))
    }

    #[test]
    fn the_summary_gives_one_numbered_list_with_who_found_each_thing() {
        let md = "# Summary\n1. [MUST] not a finding\n\n## Findings\n\n1. [MUST] src/a.ts:3 - going back skips page 2 - reset it (found by @reviewer and @checker)\n2. **[SHOULD]** The list repeats rows (found by @checker)\n3. [must] src/a.ts:3 - going back skips page 2 - reset it (found by @qa)\n\n## Next\n- nothing else\n";
        assert_eq!(
            items(&merged(&room(), &[], Some(md))),
            vec![(Some("must"), "src/a.ts:3 - going back skips page 2 - reset it", vec!["reviewer", "checker", "qa"]), (Some("should"), "The list repeats rows", vec!["checker"])]
        );
        // An answer to a question has no tags; "None." is an empty list, whatever was posted.
        assert_eq!(items(&merged(&room(), &[], Some("## Findings\n1. Keep the old name (found by @reviewer)"))), vec![(None, "Keep the old name", vec!["reviewer"])]);
        let posted = vec![json!({ "seq": 1, "from": "reviewer", "kind": "message", "text": "[COULD] x.rs:1 - rename" })];
        assert!(merged(&room(), &posted, Some("## Findings\n\nNone.\n")).is_empty());
    }

    #[test]
    fn a_tag_counts_at_the_start_of_a_line_whoever_it_is_for() {
        let found = |t: &str| found_lines(t).into_iter().map(|i| (i.level.unwrap(), i.text)).collect::<Vec<_>>();
        let x = |l: &str, t: &str| vec![(l.to_string(), t.to_string())];
        assert_eq!(found("@qa-lead @main: MUST: the guard is open"), x("must", "the guard is open"));
        assert_eq!(found("@qa-lead [should] say why"), x("should", "say why"));
        assert_eq!(found("2. **[MUST]** [S] close it"), x("must", "close it"));
        assert!(found("Should I fix it?\n@main could you look\nIt MUST hold").is_empty());
    }

    #[test]
    fn an_old_summary_with_twin_headings_reads_as_one_list() {
        let md = "# Review\n### Both found: @reviewer and @reviewer-codex\n- [MUST] The guard is open\n### Only @reviewer\nNone.\n### Only @reviewer-codex\n- [COULD] No test\n## Landed\n- yes\n";
        assert_eq!(items(&merged(&room(), &[], Some(md))), vec![(Some("must"), "The guard is open", vec!["reviewer", "reviewer-codex"]), (Some("could"), "No test", vec!["reviewer-codex"])]);
    }

    #[test]
    fn without_a_list_in_the_summary_the_pinned_findings_count_then_the_posts() {
        let mut h = room();
        let posts = vec![
            json!({ "seq": 1, "from": "reviewer", "kind": "message", "text": "@qa-lead\n1. [MUST] a.rs:4 - the guard is open for all - close it\nok" }),
            json!({ "seq": 2, "from": "checker", "kind": "finding", "text": "[MUST] a.rs:4 - the guard is open - close it now" }),
            json!({ "seq": 3, "from": "qa-lead", "kind": "message", "text": "@main\n[MUST] a.rs:4 - something else entirely here said by lead" }),
        ];
        // Two reviewers on the same line with mostly the same words: once, naming both.
        assert_eq!(items(&merged(&h, &posts, Some("# Notes without a list"))), vec![(Some("must"), "a.rs:4 - the guard is open for all - close it", vec!["reviewer", "checker"])]);
        // A pinned one that names nobody gets the helpers who posted it, not the lead who pinned it.
        h.insert("findings".into(), json!([{ "id": "f1", "text": "[MUST] a.rs:4 - the guard is open for all - close it", "by": "qa-lead", "status": "open" }]));
        assert_eq!(merged(&h, &posts, None)[0].by, vec!["reviewer", "checker"]);
        // The board's own stand-in summary isn't a list.
        assert_eq!(merged(&h, &posts, Some("# Huddle summary\n\n_Written by the board: huddle h_1 closed_\n## Findings\n\n- [ ] odd (pinned by @you)"))[0].text, "a.rs:4 - the guard is open for all - close it");
    }

    #[test]
    fn progress_counts_who_is_done() {
        let mut h = room();
        assert_eq!(progress(&h), (1, 3));
        assert_eq!(progress_view(&h, NOW)["line"], "1 of 3 done");
        participant_mut(&mut h, "checker").unwrap().insert("status".into(), "stopped".into());
        assert_eq!(progress(&h), (1, 2));
        h.insert("status".into(), "closed".into());
        assert_eq!(progress(&h), (3, 3));
        h.insert("cancelledAt".into(), "2026-12-17T10:00:00Z".into());
        assert_eq!(progress_view(&h, NOW), json!({ "done": 0, "total": 3, "line": "Called off before it started" }));
    }

    #[test]
    fn doing_says_it_in_a_few_words() {
        let p = |v: Value| o(v);
        let msgs = vec![json!({ "from": "a", "text": "[MUST] one thing\n[COULD] another thing" })];
        assert_eq!(doing(&p(json!({ "handle": "a", "status": "done" })), &msgs, false, NOW), "Found 2 things");
        assert_eq!(doing(&p(json!({ "handle": "b", "status": "done" })), &msgs, false, NOW), "Done");
        assert_eq!(doing(&p(json!({ "handle": "b", "status": "working", "lastActivity": "Reading\n a.rs" })), &msgs, true, NOW), "Reading a.rs");
        assert_eq!(doing(&p(json!({ "handle": "b", "status": "blocked", "statusReason": "no login" })), &msgs, false, NOW), "Needs help: no login");
        assert_eq!(doing(&p(json!({ "handle": "b", "status": "idle" })), &msgs, false, NOW), "Getting ready");
    }

    #[test]
    fn a_waiting_meeting_starts_once_nobody_rests_to_a_known_time() {
        let r = |u: Option<f64>| Rest { until: u, why: "x".into() };
        // Its own time first.
        assert_eq!(next_look(NOW + HOUR, &[], NOW), Some(NOW + HOUR));
        // At its time: someone's credit is back only later, or nobody knows when (that holds nothing back).
        assert_eq!(next_look(NOW, &[r(Some(NOW + HOUR)), r(None)], NOW), Some(NOW + HOUR));
        assert_eq!(next_look(NOW, &[r(None)], NOW), None);
        assert_eq!(next_look(NOW, &[], NOW), None);
        // A reset that is over while the AI still says it is out: a minute at a time, for ten minutes.
        assert_eq!(next_look(NOW - 1.0, &[r(Some(NOW - 1.0))], NOW), Some(NOW + seat_ai::MIN_RECHECK_MS));
        assert_eq!(next_look(NOW - 11.0 * 60_000.0, &[r(Some(NOW - 1.0))], NOW), None);
    }

    #[test]
    fn a_hold_pauses_every_seat_and_its_release_leaves_no_trace_on_them() {
        let mut h = room();
        participant_mut(&mut h, "reviewer").unwrap().insert("status".into(), "idle".into());
        h.insert("host".into(), "qa-lead".into());
        hold(&mut h, NOW + HOUR, NOW);
        assert!(waiting(&h));
        assert!(participants(&h).iter().filter(|p| s(p, "kind") == "agent").all(|p| seat_ai::held(p) && s(p, "status") == "paused" && seat_ai::due(p, NOW) == Some(NOW + HOUR)));
        // The host is paused with everyone else: @main doesn't take over.
        assert_eq!(active_host(&h), "qa-lead");
        assert_eq!(doing(participant(&h, "checker").unwrap(), &[], false, NOW), "Waits for the others");
        release(&mut h, NOW + HOUR);
        assert!(!waiting(&h));
        assert!(participants(&h).iter().filter(|p| s(p, "kind") == "agent").all(|p| !seat_ai::held(p) && s(p, "status") == "idle"));
        assert_eq!(active_host(&h), "qa-lead");
    }

    #[test]
    fn who_rests_follows_the_ai_and_the_picked_account() {
        let mut ais = choice::offline_ais();
        ais[0].ready = true;
        ais[0].why = None;
        let codex = ais.iter_mut().find(|a| a.id == CODEX).unwrap();
        (codex.ready, codex.why, codex.at_limit, codex.reset_at) = (true, None, true, Some(ckanban_core::time::iso(NOW + HOUR)));
        let acct = |id: &str, out: Option<f64>| Acct { id: id.into(), name: id.to_uppercase(), out_until: out, signed_in: true };
        let accts = [acct("a", None), acct("b", Some(NOW + 2.0 * HOUR))];
        assert_eq!(rest_of(CLAUDE, None, &ais, &accts), None);
        assert_eq!(rest_of(CLAUDE, Some("a"), &ais, &accts), None);
        assert_eq!(rest_of(CLAUDE, Some("b"), &ais, &accts).unwrap().until, Some(NOW + 2.0 * HOUR));
        assert_eq!(rest_of(CODEX, None, &ais, &accts).unwrap(), Rest { until: Some(NOW + HOUR), why: "Codex hit its usage limit".into() });
    }

    #[test]
    fn the_share_of_credit_is_an_estimate_from_earlier_meetings() {
        let h = |cost: f64| o(json!({ "participants": [{ "kind": "agent", "preset": "qa", "costUsd": cost }, { "kind": "agent", "preset": "new", "costUsd": 0 }] }));
        let hs = [h(1.0), h(3.0)];
        let costs = average_costs(hs.iter());
        assert_eq!(costs.get("qa"), Some(&2.0));
        assert!(!costs.contains_key("new"));
        assert_eq!(credit(&[Some(4.0), None]), json!({ "fiveHourPct": 8, "estimate": true }));
        assert_eq!(credit(&[Some(0.2)])["fiveHourPct"], 1);
        assert_eq!(credit(&[None]), Value::Null);
        assert_eq!(credit(&[]), Value::Null);
    }
}

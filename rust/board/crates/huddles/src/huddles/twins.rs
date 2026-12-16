//! Twin reviewers: one tap on a helper's seat adds a "twin" of it, the same teammate on another AI, as a new seat of
//! the running huddle (`POST /huddles/:hid/twins`). The twin is a saved teammate (`twinOf` = the teammate it copies,
//! `Team::twin`): made on the first use, reused after. The twin's participant carries `twinOf` = the seat's handle, so
//! whoever writes the summary groups the findings "Both found", "Only @x", "Only @x-codex" (`prompts::huddle`).
//!
//! The board setting `twinReviewers` (Automations, off by default) adds a twin of each reviewer seat to automatic
//! reviews on the first other AI that can run (`add_auto_twins`).
//!
//! A twin is a second opinion only when it forms its own: a seat and its twins (`kept_apart`) don't get each other's
//! posts until each has posted its own first report (`hidden`); the posts held back meanwhile come with its next
//! delivery after that (`Huddles::take_unread`), and `huddle_read` leaves them out too. Other seats see everything.
//!
//! Everything here runs under the room's lock (`Huddles::op`).

use serde_json::{Value, json};

use super::model::*;
use super::service::{Huddles, R};
use crate::provider::choice::AiInfo;
use crate::provider::{CLAUDE, PROVIDER_IDS, provider_name};
use crate::team::Fail;

/// Who adds the twins of automatic reviews (`add_auto_twins`), as the seat's `addedBy`.
const SECOND_OPINION: &str = "second-opinion";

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
        // The same job: the seat's own task (the teammate's prompt plus what this huddle asked of it, such as whom to
        // report to), not only the teammate's saved prompt.
        // An automatic review's one reviewer is told it is the only one: both seats now hear of the other instead.
        if let Some(task) = opt_s(seat, "prompt") {
            p.insert("prompt".into(), super::auto::with_twin(task, &of, name, true).into());
            if task.contains(super::auto::ONLY_REVIEWER) {
                let own = super::auto::with_twin(task, &of, name, false);
                self.update(slug, hid, |x| {
                    if let Some(q) = list_mut(x, "participants").iter_mut().filter_map(Value::as_object_mut).find(|q| s(q, "handle") == of) {
                        q.insert("prompt".into(), own.into());
                    }
                })?;
            }
        }
        // Added by the Second opinion switch (`add_auto_twins`), not by a tap: the seat sheet says so.
        if s(by, "handle") == SECOND_OPINION {
            p.insert("addedBy".into(), SECOND_OPINION.into());
        }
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
        let by = json!({ "handle": SECOND_OPINION, "kind": "human" }).as_object().cloned().unwrap_or_default();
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

/// The seats kept apart from seat `handle` until it has posted its own report: the other seats of its twin group (the
/// teammate's seat and every twin of it). Empty for a seat with no twin.
pub fn kept_apart(h: &Obj, handle: &str) -> Vec<String> {
    let Some(me) = participant(h, handle) else { return Vec::new() };
    let root = opt_s(me, "twinOf").unwrap_or(handle);
    participants(h)
        .into_iter()
        .map(|p| s(p, "handle"))
        .filter(|x| *x != handle)
        .filter(|x| *x == root || participant(h, x).and_then(|p| opt_s(p, "twinOf")) == Some(root))
        .map(str::to_string)
        .collect()
}

/// The seq of seat `handle`'s first own post (a message or a finding); None: it hasn't reported yet.
pub fn first_post(msgs: &[Value], handle: &str) -> Option<f64> {
    msgs.iter().filter_map(Value::as_object).find(|m| s(m, "from") == handle && matches!(s(m, "kind"), "message" | "finding")).map(|m| f(m, "seq"))
}

/// Whether message `m` is held back from seat `handle` now: `handle` has a twin group (`apart`) and hasn't posted its
/// own report yet, and `m` comes from a seat of that group or is a line about the pinned findings list (which @main may
/// fill from one side's report).
pub fn hidden(m: &Value, apart: &[String], first: Option<f64>) -> bool {
    first.is_none() && !apart.is_empty() && (m.get("from").and_then(Value::as_str).is_some_and(|from| apart.iter().any(|a| a == from)) || pin_line(m))
}

/// A system line the findings list writes ("@main pinned finding f1: ...", "@main resolved finding f1.").
fn pin_line(m: &Value) -> bool {
    let text = m.get("text").and_then(Value::as_str).unwrap_or("");
    m.get("kind").and_then(Value::as_str) == Some("system") && text.starts_with('@') && (text.contains(" pinned finding f") || text.contains(" resolved finding f"))
}

/// Whether seat `handle` doesn't see the pinned findings list yet: it has a twin group and hasn't posted its own report.
pub fn findings_held(h: &Obj, msgs: &[Value], handle: &str) -> bool {
    !kept_apart(h, handle).is_empty() && first_post(msgs, handle).is_none()
}

#[cfg(test)]
mod apart_tests {
    use super::*;

    fn h() -> Obj {
        json!({ "participants": [
            { "handle": "main", "kind": "ticket-main" },
            { "handle": "reviewer", "kind": "agent" },
            { "handle": "reviewer-codex", "kind": "agent", "twinOf": "reviewer" },
            { "handle": "reviewer-gemini", "kind": "agent", "twinOf": "reviewer" },
            { "handle": "qa", "kind": "agent" }
        ] })
        .as_object()
        .cloned()
        .unwrap()
    }

    #[test]
    fn a_seat_and_its_twins_are_kept_apart_from_each_other_only() {
        let h = h();
        assert_eq!(kept_apart(&h, "reviewer"), vec!["reviewer-codex", "reviewer-gemini"]);
        assert_eq!(kept_apart(&h, "reviewer-codex"), vec!["reviewer", "reviewer-gemini"]);
        assert!(kept_apart(&h, "qa").is_empty());
        assert!(kept_apart(&h, "main").is_empty());
    }

    #[test]
    fn the_twin_posts_are_hidden_until_the_seat_reports() {
        let msgs = vec![
            json!({ "seq": 1, "from": "main", "kind": "message", "text": "go" }),
            json!({ "seq": 2, "from": "reviewer", "kind": "message", "text": "#1 MUST" }),
            json!({ "seq": 3, "from": "reviewer-codex", "kind": "system", "text": "note" }),
        ];
        let apart = kept_apart(&h(), "reviewer-codex");
        let first = first_post(&msgs, "reviewer-codex");
        assert_eq!(first, None);
        assert!(hidden(&msgs[1], &apart, first));
        assert!(!hidden(&msgs[0], &apart, first));
        let mut after = msgs.clone();
        after.push(json!({ "seq": 4, "from": "reviewer-codex", "kind": "message", "text": "mine" }));
        assert_eq!(first_post(&after, "reviewer-codex"), Some(4.0));
        assert!(!hidden(&after[1], &apart, Some(4.0)));
    }
}

#[cfg(test)]
mod board_tests {
    use std::sync::Arc;

    use serde_json::{Map, Value, json};

    use super::*;
    use crate::provider::choice::{self, AiInfo};
    use crate::provider::{CODEX, ModelChoice};
    use crate::team::Team;
    use crate::team::ai::AiSource;

    struct Ready;
    impl AiSource for Ready {
        fn ais(&self) -> Vec<AiInfo> {
            let mut list = choice::offline_ais();
            list[0].ready = true;
            list[1] = AiInfo {
                id: CODEX,
                ready: true,
                why: None,
                at_limit: false,
                reset_at: None,
                models: vec![ModelChoice { id: "gpt-6.1-sol".into(), label: "GPT-6.1 Sol".into(), efforts: vec!["medium".into()], default: true, default_effort: None }],
            };
            list
        }
    }

    struct Board {
        _d: tempfile::TempDir,
        tickets: Arc<crate::tickets::writer::Tickets>,
        hs: Arc<Huddles>,
    }

    /// A board with a teammate @reviewer on Claude; `second_opinion`: the board setting on.
    fn board(second_opinion: bool) -> Board {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("data");
        let project = d.path().join("project");
        std::fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "createdAt": "2026-11-01T00:00:00.000Z", "twinReviewers": second_opinion });
        std::fs::write(root.join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let tickets = crate::tickets::writer::Tickets::new(
            crate::index::Index::new(&root),
            Arc::new(crate::bus::Bus::new()),
            Arc::new(crate::api::StandIn),
            Arc::new(|s: &str| s.to_string()),
        );
        let team = Arc::new(Team::new(&root));
        team.set_ais(Arc::new(Ready));
        team.save_preset("b", Some(&json!({ "name": "reviewer", "prompt": "Review the change.", "provider": "claude" })), Some(&json!("board"))).unwrap();
        let hs = Huddles::new(&root, team);
        hs.attach(tickets.clone(), Arc::new(crate::api::StandIn));
        Board { _d: d, tickets, hs }
    }

    /// A huddle with @reviewer (its seat's own task: `task`).
    fn huddle(b: &Board, task: &str) -> String {
        let mut m = Map::new();
        m.insert("title".into(), "Host".into());
        m.insert("body".into(), "Host.".into());
        let t = b.tickets.create("b", m).unwrap().id.clone();
        let h = b.hs.create("b", &t, vec![json!({ "preset": "reviewer", "prompt": task })], None, None, None, None).unwrap();
        h["id"].as_str().unwrap().to_string()
    }

    fn you() -> Obj {
        json!({ "handle": "you", "kind": "human" }).as_object().cloned().unwrap()
    }

    fn seat(b: &Board, hid: &str, handle: &str) -> Obj {
        participant(&b.hs.get("b", hid).unwrap(), handle).cloned().unwrap()
    }

    fn post(b: &Board, hid: &str, handle: &str, text: &str) {
        let me = seat(b, hid, handle);
        b.hs.post("b", hid, &me, text, "message", None, "mcp").unwrap();
    }

    /// The texts seat `handle` gets with its next delivery.
    fn delivered(b: &Board, hid: &str, handle: &str) -> Vec<String> {
        match b.hs.take_unread("b", hid, handle, true).unwrap() {
            Some((msgs, _, _)) => msgs.iter().filter(|m| m["kind"] != "system").map(|m| m["text"].as_str().unwrap_or("").to_string()).collect(),
            None => Vec::new(),
        }
    }

    #[test]
    fn a_twin_and_its_seat_get_each_others_posts_only_after_each_posted_its_own() {
        let b = board(false);
        let hid = huddle(&b, "Report your findings to @main.");
        b.hs.add_twin("b", &hid, &you(), "reviewer", Some(CODEX)).unwrap();
        post(&b, &hid, "main", "@reviewer @reviewer-codex please review");
        post(&b, &hid, "reviewer", "@main #1 MUST: the guard is open");
        // The twin hasn't reported: it gets @main's post, never @reviewer's.
        assert_eq!(delivered(&b, &hid, "reviewer-codex"), vec!["@reviewer @reviewer-codex please review"]);
        // Nor through huddle_read.
        let page = b.hs.messages_seen_by("b", &hid, "reviewer-codex", None, None, None).unwrap();
        assert!(!page["messages"].as_array().unwrap().iter().any(|m| m["from"] == "reviewer"), "{page}");
        // Another seat sees everything.
        let all = b.hs.messages("b", &hid, None, None, None).unwrap();
        assert!(all["messages"].as_array().unwrap().iter().any(|m| m["from"] == "reviewer"));

        post(&b, &hid, "reviewer-codex", "@main #1 MUST: the guard is open; #2 SHOULD: no test");
        // Now its next delivery brings what was held back, once.
        assert_eq!(delivered(&b, &hid, "reviewer-codex"), vec!["@main #1 MUST: the guard is open"]);
        assert!(delivered(&b, &hid, "reviewer-codex").is_empty());
        let page = b.hs.messages_seen_by("b", &hid, "reviewer-codex", None, None, None).unwrap();
        assert!(page["messages"].as_array().unwrap().iter().any(|m| m["from"] == "reviewer"), "{page}");
        // @reviewer had already reported: it gets the twin's report at once.
        assert!(delivered(&b, &hid, "reviewer").contains(&"@main #1 MUST: the guard is open; #2 SHOULD: no test".to_string()));
    }

    #[test]
    fn a_twin_added_later_does_not_get_the_seats_earlier_report() {
        let b = board(false);
        let hid = huddle(&b, "Report your findings to @main.");
        post(&b, &hid, "reviewer", "@main #1 MUST: the guard is open");
        b.hs.add_twin("b", &hid, &you(), "reviewer", Some(CODEX)).unwrap();
        assert!(!delivered(&b, &hid, "reviewer-codex").iter().any(|t| t.contains("guard")));
        // A held message put back (the delivery never arrived) comes again.
        post(&b, &hid, "reviewer-codex", "@main mine");
        let (_, _, prev) = b.hs.take_unread("b", &hid, "reviewer-codex", true).unwrap().unwrap();
        b.hs.undo_unread("b", &hid, "reviewer-codex", prev);
        assert!(delivered(&b, &hid, "reviewer-codex").iter().any(|t| t.contains("guard")));
    }

    #[test]
    fn a_twin_does_the_seats_own_task() {
        let b = board(false);
        let hid = huddle(&b, "Report your findings to @main.");
        b.hs.add_twin("b", &hid, &you(), "reviewer", Some(CODEX)).unwrap();
        assert_eq!(s(&seat(&b, &hid, "reviewer-codex"), "prompt"), s(&seat(&b, &hid, "reviewer"), "prompt"));
        assert!(s(&seat(&b, &hid, "reviewer-codex"), "prompt").contains("Report your findings to @main."));
        // Added by a tap: no Second opinion mark.
        assert!(seat(&b, &hid, "reviewer-codex").get("addedBy").is_none());
    }

    #[test]
    fn a_twin_the_second_opinion_switch_adds_says_so_and_is_kept_apart_too() {
        let b = board(true);
        let hid = huddle(&b, "Report your findings to @main.");
        b.hs.add_auto_twins("b", &hid);
        let twin = seat(&b, &hid, "reviewer-codex");
        assert_eq!(twin.get("addedBy"), Some(&Value::from("second-opinion")));
        post(&b, &hid, "reviewer", "@main #1 MUST: the guard is open");
        assert!(!delivered(&b, &hid, "reviewer-codex").iter().any(|t| t.contains("guard")));
    }

    /// The texts of the system lines seat `handle` may read now (`huddle_read`).
    fn read_lines(b: &Board, hid: &str, handle: &str) -> Vec<String> {
        let page = b.hs.messages_seen_by("b", hid, handle, None, None, None).unwrap();
        page["messages"].as_array().unwrap().iter().filter(|m| m["kind"] == "system").map(|m| m["text"].as_str().unwrap_or("").to_string()).collect()
    }

    #[test]
    fn a_twin_does_not_see_what_main_pinned_until_it_reported() {
        let b = board(false);
        let hid = huddle(&b, "Report your findings to @main.");
        b.hs.add_twin("b", &hid, &you(), "reviewer", Some(CODEX)).unwrap();
        post(&b, &hid, "reviewer", "@main #1 MUST: the guard is open");
        let main = seat(&b, &hid, "main");
        b.hs.findings("b", &hid, &main, "add", Some("the guard is open"), None).unwrap();
        let pinned = |lines: &[String]| lines.iter().any(|t| t.contains("pinned finding"));
        // Not in its delivery, its read, nor the findings list or the huddle it reads.
        let got = match b.hs.take_unread("b", &hid, "reviewer-codex", true).unwrap() {
            Some((msgs, _, _)) => msgs.iter().map(|m| m["text"].as_str().unwrap_or("").to_string()).collect::<Vec<_>>(),
            None => Vec::new(),
        };
        assert!(!pinned(&got), "{got:?}");
        assert!(!pinned(&read_lines(&b, &hid, "reviewer-codex")));
        let twin = seat(&b, &hid, "reviewer-codex");
        assert_eq!(b.hs.findings("b", &hid, &twin, "list", None, None).unwrap(), json!([]));
        assert_eq!(b.hs.huddle_seen_by("b", &b.hs.get("b", &hid).unwrap(), "reviewer-codex")["findings"], json!([]));
        // Others see it.
        assert!(pinned(&read_lines(&b, &hid, "reviewer")));
        assert_eq!(b.hs.findings("b", &hid, &seat(&b, &hid, "reviewer"), "list", None, None).unwrap().as_array().unwrap().len(), 1);

        post(&b, &hid, "reviewer-codex", "@main #1 MUST: the guard is open");
        assert!(pinned(&read_lines(&b, &hid, "reviewer-codex")));
        assert_eq!(b.hs.findings("b", &hid, &twin, "list", None, None).unwrap().as_array().unwrap().len(), 1);
        assert_eq!(b.hs.huddle_seen_by("b", &b.hs.get("b", &hid).unwrap(), "reviewer-codex")["findings"].as_array().unwrap().len(), 1);
        let got = match b.hs.take_unread("b", &hid, "reviewer-codex", true).unwrap() {
            Some((msgs, _, _)) => msgs.iter().map(|m| m["text"].as_str().unwrap_or("").to_string()).collect::<Vec<_>>(),
            None => Vec::new(),
        };
        assert!(pinned(&got), "{got:?}");
    }

    #[test]
    fn an_auto_review_twin_is_not_told_it_is_the_only_reviewer() {
        let b = board(true);
        let task = super::super::auto::one_reviewer("reviewer", true)["prompt"].as_str().unwrap().to_string();
        let hid = huddle(&b, &task);
        b.hs.add_auto_twins("b", &hid);
        let twin = s(&seat(&b, &hid, "reviewer-codex"), "prompt").to_string();
        assert!(!twin.contains("only reviewer"), "{twin}");
        assert!(twin.contains("You are the twin of @reviewer: it does the same review on another AI. Report to @main directly."), "{twin}");
        let own = s(&seat(&b, &hid, "reviewer"), "prompt").to_string();
        assert!(!own.contains("only reviewer"), "{own}");
        assert!(own.contains("@reviewer-codex is your twin: it does the same review on another AI. Report to @main directly."), "{own}");
    }
}

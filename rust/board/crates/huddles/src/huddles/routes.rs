//! The huddle routes of board mode (`huddleApi` in `src/api/huddles.ts`): `/api/profiles/:p/huddles...`, with Bun's
//! checks, answers and statuses. The sender of a message is never taken from the body: a request from a board run is
//! that run's participant (its token for agents), anything else is the user (@you). Starting, stopping, resuming and
//! closing a huddle are for the user and for every run or chat that works now (`rust/src/identify.rs`), also one that
//! takes no part in the huddle; each such change is noted on the huddle's ticket and on the caller's.
//!
//! Auto huddles (`POST /huddles/auto`) and a participant's own session go to the `HuddleRunner` (R11c).
//!
//! Calls block (file reads and writes): the server runs `answer` on the blocking pool.

use serde_json::{Map, Value, json};

use super::model::{Obj, s};
use super::service::{Caller, Huddles};
use crate::team::{Fail, jsv};

pub struct Req<'a> {
    pub method: &'a str,
    /// The path parts after `/api/` (decoded): `profiles`, slug, `huddles`, ...
    pub parts: &'a [String],
    pub query: &'a str,
    pub run: Option<String>,
    pub agent: Option<String>,
    pub source: Option<String>,
    pub body: &'a [u8],
    /// The extra caller check of a user-only route: on the phone access port, whether the request really came through
    /// Tailscale from another device (`guard::phone_user`); None on the board's own port (the headers only, as before).
    pub user: Option<&'a (dyn Fn() -> bool + Sync)>,
    /// The run or chat the caller was proven to be.
    pub live: Option<crate::runloop::live_pass::Live>,
}

/// `/profiles/:p/tickets/:id/meeting/options`.
fn is_options(parts: &[String]) -> bool {
    parts.len() == 6 && parts[2] == "tickets" && parts[4] == "meeting" && parts[5] == "options"
}

/// Whether the huddle routes take this request.
pub fn claims(parts: &[String]) -> bool {
    parts.len() >= 3 && parts[0] == "profiles" && (parts[2] == "huddles" || is_options(parts))
}

type Out = Result<(u16, Value), Fail>;

fn body(r: &Req) -> Result<Value, Fail> {
    ckanban_core::datafile::parse_json(&String::from_utf8_lossy(r.body)).map(ckanban_core::jsnum::normalize).ok_or_else(|| Fail::new(400, "invalid JSON body"))
}

fn get<'a>(b: &'a Value, k: &str) -> Option<&'a Value> {
    jsv::field(Some(b), k)
}

fn text_of(b: &Value, k: &str) -> Option<String> {
    get(b, k).and_then(Value::as_str).map(str::to_string)
}

/// `Number(v)` for a body field: undefined or null stay None.
fn number(v: Option<&Value>) -> Option<f64> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::String(t)) => {
            let t = crate::prompts::js::trim(t);
            if t.is_empty() { Some(0.0) } else { Some(t.parse::<f64>().unwrap_or(f64::NAN)) }
        }
        Some(_) => Some(f64::NAN),
    }
}

fn query(q: &str, k: &str) -> Option<String> {
    url::form_urlencoded::parse(q.as_bytes()).find(|(n, _)| n == k).map(|(_, v)| v.into_owned())
}

/// `num(k)`: a finite number from the query, else None.
fn qnum(q: &str, k: &str) -> Option<f64> {
    let v = query(q, k)?;
    if v.is_empty() {
        return None;
    }
    v.trim().parse::<f64>().ok().filter(|x| x.is_finite())
}

// Reject a verbatim role echo before writing any shared text. Done lessons
// are handled separately by set_status and never forwarded for a role seat.
fn quotes_job(v: &Value, job: &str) -> bool {
    match v {
        Value::String(text) => text.contains(job),
        Value::Array(a) => a.iter().any(|item| quotes_job(item, job)),
        Value::Object(o) => o.iter().any(|(key, value)| {
            matches!(key.as_str(), "text" | "summary" | "reason" | "name" | "role" | "label" | "prompt" | "focus" | "description" | "why" | "hostRules" | "report" | "roster")
                && quotes_job(value, job)
        }),
        _ => false,
    }
}

/// The seat of a run or chat that takes no part in the huddle: it manages as the user may, under its own name.
fn outsider(r: &Req) -> Obj {
    let handle = r.live.as_ref().map(|l| if l.beside() { l.by().split_whitespace().nth(1).unwrap_or("").trim_start_matches('@').to_string() } else { l.id.clone() }).unwrap_or_default();
    [("handle", Value::from(handle)), ("kind", "human".into()), ("outside", true.into())].into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

fn no_token(p: &Obj) -> Value {
    let mut p = p.clone();
    p.shift_remove("token");
    p.shift_remove("prompt");
    Value::Object(p)
}



/// The answer: (status, JSON); errors as `{ error }`.
pub fn answer(hs: &Huddles, r: &Req) -> (u16, Value) {
    // Reads go without the lock (a list of every huddle takes a while); changes one at a time.
    let out = if r.method == "GET" {
        route(hs, r, &[])
    } else {
        // Starting a huddle or adding a helper needs the AIs' states, and the first read waits for each AI's probe:
        // read them before the lock, so other huddles don't wait with it.
        let ais = if needs_ais(r) { hs.team.ais() } else { Vec::new() };
        hs.op(|hs| route(hs, r, &ais))
    };
    match out {
        Ok(x) => x,
        Err(e) => {
            let mut v = json!({ "error": e.message });
            if e.status == 409 && (e.message == "This ticket's run is already working on it." || e.message == "A huddle is already working on this ticket.") {
                v["confirm"] = Value::from(if e.message.starts_with("A huddle") { "huddle-open" } else { "run-active" });
            }
            (e.status, v)
        }
    }
}

/// Whether the request may start a huddle or add a helper: `POST /huddles`, `/huddles/auto`, `/huddles/:id/participants`.
fn needs_ais(r: &Req) -> bool {
    let rest = r.parts.get(3..).unwrap_or(&[]);
    r.method == "POST" && (rest.is_empty() || rest == ["auto"] || (rest.len() == 2 && rest[1] == "participants"))
}

/// `only` and `waitUntil` of a start (the user's own only).
fn meeting_start(b: &Value) -> Result<super::meeting::MeetingStart, Fail> {
    let only = match get(b, "only") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => Some(a.iter().map(|x| x.as_str().map(str::to_string).ok_or_else(|| Fail::new(400, "only must be a list of names"))).collect::<Result<Vec<_>, _>>()?),
        Some(_) => return Err(Fail::new(400, "only must be a list of names")),
    };
    let wait_until = match get(b, "waitUntil") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let at = v.as_str().and_then(ckanban_core::time::parse_date).filter(|t| t.is_finite()).ok_or_else(|| Fail::new(400, "waitUntil must be a time, like 2026-12-17T16:00:00Z"))?;
            if at - ckanban_core::time::now_ms() > super::meeting::WAIT_AHEAD_MS {
                return Err(Fail::new(400, "waitUntil is too far ahead: a meeting waits at most 8 days"));
            }
            Some(at)
        }
    };
    let owner_hosts = match get(b, "ownerHosts") {
        None | Some(Value::Null) => false,
        Some(v) => v.as_bool().ok_or_else(|| Fail::new(400, "ownerHosts must be true or false"))?,
    };
    Ok(super::meeting::MeetingStart { owner_hosts, only, wait_until })
}

fn route(hs: &Huddles, r: &Req, ais: &[crate::provider::choice::AiInfo]) -> Out {
    let slug = r.parts[1].as_str();
    if !hs.team.has_board(slug) {
        return Err(Fail::new(404, format!("board {slug} not found")));
    }
    if is_options(r.parts) {
        if r.method != "GET" {
            return Err(Fail::new(404, "not found"));
        }
        return Ok((200, hs.meeting_options(slug, &r.parts[3])?));
    }
    let rest = &r.parts[3..];
    let m = r.method;
    let who = Caller { run: r.run.clone(), agent: r.agent.clone() };
    let named = who.run.is_some() || who.agent.is_some();
    // The user, or a run or chat that works now.
    let allowed = |what: &str| -> Result<(), Fail> {
        if r.live.is_none() && (named || r.user.is_some_and(|user| !user())) {
            return Err(Fail::new(403, format!("only the user, or a run or chat that works now, can {what}")));
        }
        Ok(())
    };
    // Who did it, on the huddle's ticket and on the caller's own.
    let noted = |host: &str, what: &str| {
        let (Some(l), Some(tickets)) = (&r.live, hs.tickets()) else { return };
        let by = crate::tickets::rights::Who { tickets: &tickets, hooks: tickets.hooks() }.by(l, slug);
        tickets.note(slug, host, &format!("{what} {by}."));
        if l.board != slug || l.id != host {
            tickets.log_change(Some(l), &format!("{what} (ticket {host}, board {slug})"));
        }
    };
    // A huddle puts AIs to work on its ticket: a start like any other, through the same guard (never for the user).
    let start = |host: &str, act: &mut dyn FnMut() -> Result<Obj, Fail>| -> Result<Obj, Fail> {
        let (Some(live), Some(tickets)) = (&r.live, hs.tickets()) else { return act() };
        if live.board == slug && live.id == host {
            return act();
        }
        let who = crate::tickets::rights::Who { tickets: &tickets, hooks: tickets.hooks() };
        let caller = crate::tickets::rights::Caller { live: Some(live), ..Default::default() };
        // `act`'s own answer comes back as it was; the pair is only for the guard.
        let mut failed = None;
        who.starting(caller, slug, host, false, || act().map_err(|e| { let pair = (e.status, e.message.clone()); failed = Some(e); pair }))
            .map_err(|(status, message)| failed.take().unwrap_or_else(|| Fail::new(status, message)))
    };
    if rest.len() == 1 && rest[0] == "auto" && m == "POST" {
        let Some(live) = r.live.as_ref().filter(|l| l.proven()) else {
            return Err(Fail::new(403, "only a run or chat that works now starts a huddle this way"));
        };
        let b = body(r)?;
        let str_of = |k: &str| get(&b, k).and_then(Value::as_str).map(str::to_string);
        let template = [str_of("squad"), str_of("template")].into_iter().flatten().find(|v| !crate::prompts::js::trim(v).is_empty()).map(|v| crate::prompts::js::trim(&v).to_string());
        let by = hs.tickets().map(|t| crate::tickets::rights::Who { tickets: &t, hooks: t.hooks() }.by(live, slug)).unwrap_or_else(|| live.by());
        let input = super::service::AutoInput {
            reason: str_of("reason").unwrap_or_default(),
            by,
            trigger: str_of("trigger"),
            template,
            roster: get(&b, "roster").and_then(Value::as_array).cloned(),
            max_cost_usd: match get(&b, "maxCostUsd") {
                None | Some(Value::Null) => None,
                v => Some(number(v).unwrap_or(f64::NAN)),
            },
            topic: str_of("topic"),
            ais: ais.to_vec(),
        };
        let ticket = match str_of("ticketId").filter(|t| !t.trim().is_empty()).or_else(|| live.ticket().filter(|_| live.board == slug).map(str::to_string)) {
            Some(t) => t,
            None => return Err(Fail::new(400, "ticketId is required: the ticket the huddle works on")),
        };
        let mut template = None;
        let h = start(&ticket, &mut || {
            let (h, t) = hs.runner.read().clone().start_auto(hs, slug, &ticket, &input)?;
            template = Some(t);
            Ok(h)
        })?;
        if (live.board.as_str(), live.id.as_str()) != (slug, ticket.as_str())
            && let Some(tickets) = hs.tickets()
        {
            tickets.log_change(Some(live), &format!("Started a huddle on {ticket} (board {slug})"));
        }
        return Ok((201, json!({ "waiting": false, "template": template, "huddle": hs.view(slug, &h) })));
    }
    if rest.is_empty() {
        if m == "GET" {
            let ticket = query(r.query, "ticket");
            return Ok((200, Value::Array(hs.list(slug, ticket.as_deref(), query(r.query, "open").as_deref() == Some("1"), query(r.query, "limit").and_then(|n| n.parse().ok())))));
        }
        if m == "POST" {
            allowed("start a huddle")?;
            let b = body(r)?;
            let ticket = match get(&b, "ticketId") {
                None | Some(Value::Null) => String::new(),
                Some(v) => jsv::js_string(Some(v)),
            };
            if ticket.is_empty() {
                return Err(Fail::new(400, "ticketId is required"));
            }
            if let Some(host) = hs.ticket(slug, &ticket)
                && (host.status == "ready" || host.status == "in_progress")
                && hs.is_ticket_running(slug, &ticket)
                && r.source.as_deref() == Some("ui")
                && !jsv::is_true(get(&b, "confirmParallel"))
            {
                return Err(Fail::new(409, "This ticket's run is already working on it."));
            }
            let squad = [get(&b, "squad"), get(&b, "template")].into_iter().flatten().filter_map(Value::as_str).find(|v| !crate::prompts::js::trim(v).is_empty()).map(str::to_string);
            let roster = get(&b, "roster").and_then(Value::as_array).cloned().unwrap_or_default();
            let max_p = number(get(&b, "maxParticipants")).filter(|x| *x != 0.0 && !x.is_nan());
            let max_c = number(get(&b, "maxCostUsd"));
            // `question` is what the meeting should answer: the huddle's topic.
            let question = get(&b, "question").filter(|q| !q.is_null()).or(get(&b, "topic"));
            let origin = super::service::Origin { how: meeting_start(&b)?, ..Default::default() };
            let h = start(&ticket, &mut || hs.create_by(slug, &ticket, roster.clone(), max_p, max_c, squad.as_deref(), question, &origin, ais))?;
            noted(&ticket, "Huddle started");
            return Ok((201, hs.view(slug, &h)));
        }
        return Err(Fail::new(404, "not found"));
    }
    let (h, me) = match hs.identify(slug, &rest[0], &who) {
        // A run or chat that takes no part in this huddle reads and manages it by its own name, as the user would; it
        // speaks there only once it was invited.
        Err(e) if e.status == 403 && r.live.is_some() && rest[0] != "current" => (hs.get(slug, &rest[0])?, outsider(r)),
        Ok(x) if !named && r.live.is_some() => (x.0, outsider(r)),
        x => x?,
    };
    let hid = s(&h, "id").to_string();
    let at = |i: usize| rest.get(i).map(String::as_str);
    let (action, handle, sub, part, part_id) = (at(1), at(2), at(3), at(4), at(5));
    let view = |hs: &Huddles| -> Result<Value, Fail> { Ok(hs.view(slug, &hs.get(slug, &hid)?)) };
    if m == "POST" && s(&me, "kind") == "human" && me.contains_key("outside") && matches!(action, Some("messages" | "status" | "close-request" | "teammates" | "squads" | "findings" | "hand-ins")) && sub.is_none() || (m == "PUT" && me.contains_key("outside")) {
        return Err(Fail::new(403, format!("you take no part in huddle {hid}: write to its ticket {} with chat_ticket, or invite your ticket first", s(&h, "hostTicket"))));
    }
    let submission = || -> Result<Value, Fail> {
        let v = body(r)?;
        let job = s(&me, "prompt").trim();
        if s(&me, "kind") == "agent" && !job.is_empty() && quotes_job(&v, job) {
            return Err(Fail::new(400, "Keep the temporary role instructions private. Share the result instead."));
        }
        Ok(v)
    };
    if action.is_none() && m == "GET" {
        let page = hs.messages(slug, &hid, qnum(r.query, "before"), qnum(r.query, "since"), qnum(r.query, "limit"))?;
        let mut out = Map::new();
        out.insert("huddle".into(), hs.view(slug, &h));
        // The meeting's answer, with the newest page only (a page further back changes nothing about it).
        if qnum(r.query, "before").is_none() && qnum(r.query, "since").is_none() {
            out.insert("result".into(), hs.result(slug, &h));
        }
        out.insert("you".into(), me.get("handle").cloned().unwrap_or(Value::Null));
        if let Value::Object(p) = page {
            out.extend(p);
        }
        return Ok((200, Value::Object(out)));
    }
    if m == "POST" && action == Some("messages") && handle.is_none() {
        let b = submission()?;
        let kind = if get(&b, "kind").and_then(Value::as_str) == Some("finding") { "finding" } else { "message" };
        let status = get(&b, "status").filter(|v| jsv::truthy(Some(v))).map(|st| (st.clone(), text_of(&b, "reason"), get(&b, "lessons").cloned()));
        let src = match r.source.as_deref() {
            Some("ui") => "ui",
            Some("mcp") => "mcp",
            _ => "none",
        };
        let text = match get(&b, "text") {
            None | Some(Value::Null) => String::new(),
            Some(v) => jsv::js_string(Some(v)),
        };
        let msg = hs.post(slug, &hid, &me, &text, kind, status, src)?;
        // The user's own words in it: what the huddle asked them is dealt with.
        if !named && r.live.is_none() && s(&me, "kind") == "human" && let Some(tickets) = hs.tickets() {
            tickets.end_snooze_by_user(slug, s(&h, "hostTicket"));
        }
        return Ok((201, Value::Object(msg)));
    }
    if m == "PUT" && action == Some("brief") && handle.is_none() {
        let b = submission()?;
        let text = get(&b, "text").filter(|v| !v.is_null()).map(|v| jsv::js_string(Some(v))).unwrap_or_default();
        let h = hs.set_brief(slug, &hid, &me, &text)?;
        return Ok((200, hs.view(slug, &h)));
    }
    if m == "POST" && action == Some("status") && handle.is_none() {
        let b = submission()?;
        let st = get(&b, "status").cloned().unwrap_or(Value::Null);
        let p = hs.set_status(slug, &hid, &me, &st, text_of(&b, "reason").as_deref(), get(&b, "lessons"))?;
        return Ok((200, no_token(&p)));
    }
    if m == "POST" && action == Some("close-request") && handle.is_none() {
        let b = submission()?;
        let h = hs.request_close(slug, &hid, &me, &text_of(&b, "reason").unwrap_or_default())?;
        return Ok((200, hs.view(slug, &h)));
    }
    if action == Some("participants") {
        if m == "POST" && handle.is_none() {
            let b = submission()?;
            let e = if b.is_null() { json!({}) } else { b };
            let added = hs.add_participants(slug, &hid, &me, &e, ais)?;
            return Ok((201, json!({ "added": added.iter().map(no_token).collect::<Vec<_>>(), "huddle": view(hs)? })));
        }
        if let Some(handle) = handle {
            if m == "PATCH" && sub.is_none() {
                let b = submission()?;
                hs.set_mode(slug, &hid, &me, handle, get(&b, "mode"))?;
                return Ok((200, view(hs)?));
            }
            if m == "POST" && sub == Some("stop") {
                allowed("stop a participant")?;
                hs.stop_participant(slug, &hid, handle)?;
                noted(s(&h, "hostTicket"), &format!("@{handle} stopped in the huddle"));
                return Ok((200, view(hs)?));
            }
            if sub == Some("session") {
                allowed("read a participant's session")?;
                let runner = hs.runner.read().clone();
                if m == "GET" && part.is_none() {
                    let q = super::service::SessionQuery { before: qnum(r.query, "before"), since: qnum(r.query, "since"), limit: qnum(r.query, "limit") };
                    return Ok((200, runner.session(hs, slug, &hid, handle, &q)?));
                }
                if m == "GET" && part == Some("tool") && let Some(tool) = part_id {
                    return match runner.session_tool(hs, slug, &hid, handle, tool)? {
                        Some(d) => Ok((200, d)),
                        None => Err(Fail::new(404, "tool call not found")),
                    };
                }
                if m == "POST" && part == Some("reveal") && part_id.is_none() {
                    return Ok((200, runner.reveal_session(hs, slug, &hid, handle)?));
                }
            }
            if m == "POST" && sub == Some("restart") {
                allowed("restart a participant")?;
                hs.restart_participant(slug, &hid, handle)?;
                noted(s(&h, "hostTicket"), &format!("@{handle} started again in the huddle"));
                return Ok((200, view(hs)?));
            }
        }
    }
    if m == "POST" && handle.is_none() && matches!(action, Some("stop" | "resume" | "close" | "keep-open")) {
        let a = action.unwrap_or("");
        allowed(&format!("{a} the huddle"))?;
        let out = match a {
            "stop" => hs.stop_all(slug, &hid)?,
            "resume" => {
                let b = submission()?;
                let add = match get(&b, "addBudgetUsd") {
                    None | Some(Value::Null) => 0.0,
                    v => number(v).unwrap_or(f64::NAN),
                };
                hs.resume(slug, &hid, add)?
            }
            "keep-open" => hs.keep_open(slug, &hid)?,
            _ => hs.close_by_user(slug, &hid)?,
        };
        noted(s(&h, "hostTicket"), match a {
            "stop" => "Huddle stopped",
            "resume" => "Huddle resumed",
            "keep-open" => "Huddle kept open",
            _ => "Huddle closed",
        });
        return Ok((200, hs.view(slug, &out)));
    }
    if m == "POST" && action == Some("seen") && handle.is_none() {
        allowed("mark the huddle seen")?;
        let b = submission()?;
        let seq = number(get(&b, "seq")).or(Some(f64::NAN));
        let h = hs.mark_seen(slug, &hid, seq)?;
        return Ok((200, hs.view(slug, &h)));
    }
    if m == "POST" && action == Some("teammates") && handle.is_none() {
        let b = submission()?;
        return Ok((201, Value::Object(hs.propose_teammate(slug, &hid, &me, &b)?)));
    }
    if m == "POST" && action == Some("squads") && handle.is_none() {
        let b = submission()?;
        return Ok((201, Value::Object(hs.propose_squad(slug, &hid, &me, &b)?)));
    }
    if m == "POST" && action == Some("generic-squad") && handle.is_none() {
        allowed("make a squad from a huddle")?;
        use crate::team::squad;
        let templates = hs.team.templates(slug);
        let template = templates.iter().find(|t| s(t,"name") == s(&h,"template"));
        // Historical combined prompts may include private instructions. Keep
        // the named job, and require the user to re-enter any old free text.
        let mut room = h.clone();
        for p in room.get_mut("participants").and_then(Value::as_array_mut).into_iter().flatten().filter_map(Value::as_object_mut) {
            p.shift_remove("focus");
            if !p.contains_key("botId") { p.shift_remove("prompt"); }
        }
        let setup = squad::squad_setup(&Value::Object(room), &hs.team.presets(slug), template);
        let proposal = json!({"squad":setup,"why":"Reuse these roles on another ticket.","newTeammates":[]});
        return Ok((200,json!({"proposal":proposal,"setup":setup,"error":null,"costUsd":0})));
    }
    if action == Some("learnings")
        && let Some(id) = handle
    {
        allowed("save, edit or discard learnings")?;
        if m == "POST" && sub == Some("discard") {
            return Ok((200, hs.discard_learning(slug, &hid, id)?));
        }
        let patch = || -> Result<Obj, Fail> {
            let raw = String::from_utf8_lossy(r.body);
            let b = if crate::prompts::js::trim(&raw).is_empty() {
                Value::Object(Map::new())
            } else {
                ckanban_core::datafile::parse_json(&raw).map(ckanban_core::jsnum::normalize).ok_or_else(|| Fail::new(400, "invalid JSON body"))?
            };
            let mut out = Map::new();
            for k in ["text", "scope", "target", "replace"] {
                if let Some(v) = get(&b, k) {
                    out.insert(k.into(), v.clone());
                }
            }
            Ok(out)
        };
        if m == "PATCH" && sub.is_none() {
            return Ok((200, Value::Object(hs.edit_learning(slug, &hid, id, &patch()?)?)));
        }
        if m == "POST" && sub == Some("save") {
            return Ok((200, hs.save_learning(slug, &hid, id, &patch()?)?));
        }
    }
    if m == "POST" && action == Some("invite") && handle.is_none() {
        let b = submission()?;
        let ticket = match get(&b, "ticketId") {
            None | Some(Value::Null) => String::new(),
            Some(v) => jsv::js_string(Some(v)),
        };
        if ticket.is_empty() {
            return Err(Fail::new(400, "ticketId is required"));
        }
        let p = hs.invite(slug, &hid, &me, &ticket, text_of(&b, "handle").as_deref())?;
        return Ok((201, no_token(&p)));
    }
    if m == "POST" && action == Some("hand-ins") && handle.is_none() {
        let b = submission()?;
        return Ok((201, hs.hand_in(slug, &hid, &me, &text_of(&b, "summary").unwrap_or_default())?));
    }
    if m == "POST"
        && action == Some("hand-ins")
        && let Some(id) = handle
        && matches!(sub, Some("accept" | "reject"))
        && part.is_none()
    {
        let b = submission()?;
        return Ok((200, hs.review_hand_in(slug, &hid, &me, id, sub == Some("accept"), &text_of(&b, "reason").unwrap_or_default())?));
    }
    if m == "POST"
        && action == Some("participants")
        && let Some(handle) = handle
        && sub == Some("allow-changes")
        && part.is_none()
    {
        let p = hs.allow_changes(slug, &hid, &me, handle)?;
        return Ok((200, no_token(&p)));
    }
    if m == "POST" && action == Some("findings") && handle.is_none() {
        let b = submission()?;
        let act = match get(&b, "action").and_then(Value::as_str) {
            Some("add") => "add",
            Some("resolve") => "resolve",
            _ => "list",
        };
        return Ok((200, hs.findings(slug, &hid, &me, act, text_of(&b, "text").as_deref(), text_of(&b, "id").as_deref())?));
    }
    Err(Fail::new(404, "not found"))
}

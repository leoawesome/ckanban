//! Moving work along (src/mcp/workflow-tools.ts): follow-ups, notifications, devices, moves, feature status,
//! gathering and plans.

use serde_json::{Map, Value, json};

use super::client::{HUDDLE_AGENT_ENV, R, err};
use super::js::{self, get, s, sh, t, trim};
use super::text::{device_take_text, gather_text, message_result_text};
use super::tickets::parse_status;
use super::{Ctx, opt_str, req_str};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "follow_up" => follow_up(a, cx).await,
        "cancel_follow_up" => cancel_follow_up(a, cx).await,
        "notify_user" => notify_user(a, cx).await,
        "take_devices" => take_devices(a, cx).await,
        "release_devices" => release_devices(a, cx).await,
        "move_ticket" => move_ticket(a, cx).await,
        "update_status" => update_status(a, cx).await,
        "set_note" => set_note(a, cx).await,
        "set_plan" => set_plan(a, cx).await,
        "gather_tickets" => gather_tickets(a, cx).await,
        "plan_control" => plan_control(a, cx).await,
        _ => return None,
    })
}

/// urgencyError in src/mcp/form-tools.ts: urgent / why input the board refuses.
pub fn urgency_error(a: &Value) -> Option<&'static str> {
    if get(a, "urgent").is_some_and(|v| !v.is_boolean()) {
        return Some("urgent must be true or false");
    }
    if get(a, "why").is_some_and(|v| !v.is_string()) {
        return Some("why must be one line of text");
    }
    if s(a, "why").is_some_and(|w| js::utf16_len(w) > 300) {
        return Some("why is too long: keep it to one line");
    }
    None
}

/// deviceArg: names as a list of strings.
fn device_arg(a: &Value) -> R<Vec<String>> {
    match get(a, "names").and_then(Value::as_array) {
        Some(n) if n.iter().all(Value::is_string) => Ok(n.iter().filter_map(Value::as_str).map(str::to_string).collect()),
        _ => err("names must be a list of device names, e.g. [\"chrome-whatsapp\"]"),
    }
}

async fn follow_up(a: &Value, cx: &Ctx) -> R<String> {
    let Some(own) = cx.run_ticket() else { return err("follow_up works inside a board run or ticket chat, on its own ticket") };
    let slug = cx.slug(a).await?;
    let mut input = Map::new();
    input.insert("note".into(), json!(req_str(a, "note")?));
    if let Some(after) = opt_str(a, "after") {
        input.insert("after".into(), json!(after));
    }
    if let Some(at) = opt_str(a, "at") {
        input.insert("at".into(), json!(at));
    }
    if let Some(b) = js::bool_of(a, "cancelOnReply") {
        input.insert("cancelOnReply".into(), json!(b));
    }
    if let Some(w) = get(a, "waitsFor").filter(|w| !w.is_null()) {
        input.insert("waitsFor".into(), w.clone());
    }
    let tk = cx.client.set_follow_up(&slug, own, &Value::Object(input), cx.run_env()).await?;
    if let Some(what) = js::s(&tk, "already") {
        return Ok(format!("It has happened already: {what}. No follow-up was set and an earlier one is unchanged: go on with your work now."));
    }
    let f = get(&tk, "followUp").cloned().unwrap_or(Value::Null);
    let cancel = if t(&f, "cancelOnReply") { " A message from the user in this chat cancels it: if the check is still needed after that message, set it again in the same reply." } else { "" };
    let at = js::local_time_of(get(&f, "dueAt"));
    if get(&f, "wait").is_none_or(Value::is_null) {
        return Ok(format!("Follow-up set: the board wakes this conversation at {at} (local time).{cancel}"));
    }
    let note = js::s(&tk, "waitNote").map(|n| format!(" {n}")).unwrap_or_default();
    Ok(format!("Follow-up set: the board wakes this conversation as soon as what you wait for happens, at the latest at {at} (local time).{cancel}{note}"))
}

async fn cancel_follow_up(a: &Value, cx: &Ctx) -> R<String> {
    let Some(own) = cx.run_ticket() else { return err("cancel_follow_up works inside a board run or ticket chat, on its own ticket") };
    let slug = cx.slug(a).await?;
    cx.client.cancel_follow_up(&slug, own, req_str(a, "reason")?, cx.run_env()).await?;
    Ok("Stopped following up. The card says so with your reason.".into())
}

async fn notify_user(a: &Value, cx: &Ctx) -> R<String> {
    let Some(own) = cx.run_ticket() else { return err("notify_user works inside a board run or ticket chat, on its own ticket") };
    let slug = cx.slug(a).await?;
    if let Some(u) = urgency_error(a) {
        return err(u);
    }
    let mut body = Map::new();
    body.insert("message".into(), json!(req_str(a, "message")?));
    if js::is_true(a, "urgent") {
        body.insert("urgent".into(), json!(true));
    }
    if let Some(why) = s(a, "why").map(trim).filter(|w| !w.is_empty()) {
        body.insert("why".into(), json!(why));
    }
    let r = cx.client.notify_user(&slug, own, &Value::Object(body), cx.run_env()).await?;
    Ok(message_result_text(&r))
}

async fn take_devices(a: &Value, cx: &Ctx) -> R<String> {
    let own = cx.run_ticket();
    if own.is_none() {
        return err("take_devices works inside a board run or ticket chat, for its own ticket");
    }
    let slug = cx.slug(a).await?;
    let names = device_arg(a)?;
    Ok(device_take_text(&cx.client.take_devices(&slug, own.unwrap_or_default(), &names, cx.run_env()).await?))
}

async fn release_devices(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    // Another ticket's device: each named one is taken away from it.
    if let Some(other) = opt_str(a, "ticket").map(trim).filter(|t| cx.run_ticket() != Some(*t) || cx.run_profile() != Some(slug.as_str())) {
        let names = device_arg(a)?;
        if names.is_empty() {
            return err(format!("names is required: the devices to take from {other}"));
        }
        for n in &names {
            cx.client.free_device(n, &slug, other, cx.run_env()).await?;
        }
        return Ok(format!("Took {} from {other}. Its run may still be using it: tell that ticket with chat_ticket.", names.join(", ")));
    }
    let own = cx.run_ticket();
    if own.is_none() {
        return err("outside a board run, say which ticket holds the device (ticket)");
    }
    // Only a missing `names` means all of them (`args.names === undefined`); null is checked like any other value.
    let names = if js::has(a, "names") { Some(device_arg(a)?) } else { None };
    let r = cx.client.release_devices(&slug, own.unwrap_or_default(), names.as_deref(), cx.run_env()).await?;
    let released = js::arr(&r, "released");
    if released.is_empty() {
        return Ok("You weren't holding any of those, so nothing changed.".into());
    }
    Ok(format!("Let go of {}.", released.iter().map(|x| js::show(Some(x))).collect::<Vec<_>>().join(", ")))
}

async fn move_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    let status = parse_status(Some(&json!(req_str(a, "status")?)))?;
    let tk = cx.client.update_ticket(&slug, id, &json!({ "status": status }), cx.run_env()).await?;
    if t(&tk, "selfMove") {
        return Ok(format!("{} moves to {} once this reply ends. Tell the user.", sh(&tk, "id"), sh(&tk, "selfMove")));
    }
    let running = if t(&tk, "running") { format!(" ({} is working on it)", ckanban_board::provider::ticket_ai_name(&tk)) } else { String::new() };
    Ok(format!("Moved {} to {}{running}.", sh(&tk, "id"), sh(&tk, "status")))
}

/// The feature a status or gather call is about: `id`, else the run's own ticket on its own board.
fn feature_id(a: &Value, cx: &Ctx, slug: &str) -> R<String> {
    if let Some(id) = s(a, "id").map(trim).filter(|x| !x.is_empty()) {
        return Ok(id.to_string());
    }
    match cx.run_profile().filter(|p| *p == slug).and(cx.run_ticket()) {
        Some(id) => Ok(id.to_string()),
        None => err("id is required outside a board run and for another board's feature"),
    }
}

async fn update_status(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = feature_id(a, cx, &slug)?;
    let mut patch = Map::new();
    for (from, to) in [("goal", "goal"), ("done", "done"), ("broken", "broken"), ("waitingOnYou", "waiting"), ("nextStep", "next")] {
        if let Some(v) = s(a, from) {
            patch.insert(to.into(), json!(v));
        }
    }
    if let Some(n) = get(a, "prNotes").filter(|n| js::truthy(Some(n)) && (n.is_object() || n.is_array())) {
        patch.insert("prNotes".into(), n.clone());
    }
    if let Some(p) = get(a, "prs").filter(|p| p.is_array()) {
        patch.insert("prs".into(), p.clone());
    }
    if patch.is_empty() {
        return err("nothing to update: pass goal, done, broken, waitingOnYou, nextStep, prNotes or prs");
    }
    let r = cx.client.update_status(&slug, &id, &Value::Object(patch), cx.run_env()).await?;
    Ok(format!("Updated the status of \"{}\" ({}). The whole status now:\n\n{}", sh(&r, "title"), sh(&r, "topId"), sh(&r, "markdown")))
}

/// set_note: one short line on this run's own card ("did X, next is Y"); an empty text clears it.
async fn set_note(a: &Value, cx: &Ctx) -> R<String> {
    let Some(own) = cx.run_ticket() else { return err("set_note works inside a board run or ticket chat, on its own ticket") };
    if cx.env.get(HUDDLE_AGENT_ENV).is_some() {
        return err("teammates in a huddle don't have a card note; tell @main what you found");
    }
    let slug = cx.slug(a).await?;
    let text = match get(a, "text") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(t)) => t.clone(),
        Some(_) => return err("text must be one short line of text"),
    };
    let r = cx.client.set_note(&slug, own, &text, cx.run_env()).await?;
    let mut out = match s(&r, "note") {
        Some(n) => format!("The card of {own} now shows: {n}"),
        None => format!("Cleared the note on the card of {own}."),
    };
    if let Some(line) = s(&r, "planReminder") {
        out.push('\n');
        out.push_str(line);
    }
    Ok(out)
}

/// The steps of a `set_plan` call under the names the board knows. An AI that calls the tool before it has seen its
/// input format guesses `steps`, `title`, `status`, the usual to-do words, or sends the list as JSON text. The correct
/// name wins when both are there, and what isn't known here goes on as it came, for the board to refuse.
fn plan_items(a: &Value) -> Value {
    let named = |v: &Value, name: &str, other: &str| [name, other].iter().find_map(|k| get(v, k).filter(|x| !x.is_null()).cloned());
    let mut items = named(a, "items", "steps").unwrap_or(Value::Null);
    if let Some(list) = items.as_str().and_then(|text| serde_json::from_str::<Value>(text).ok()).filter(Value::is_array) {
        items = list;
    }
    for step in items.as_array_mut().into_iter().flatten().filter(|step| step.is_object()) {
        let mut fixed = Map::new();
        if let Some(text) = named(step, "text", "title") {
            fixed.insert("text".into(), text);
        }
        if let Some(state) = named(step, "state", "status") {
            let known = match state.as_str().map(str::trim) {
                Some("pending") => Some("todo"),
                Some("in_progress") => Some("doing"),
                Some("completed") => Some("done"),
                _ => None,
            };
            fixed.insert("state".into(), known.map_or(state, Value::from));
        }
        *step = Value::Object(fixed);
    }
    items
}

/// set_plan: this run's live checklist on its own ticket, the whole list each call.
async fn set_plan(a: &Value, cx: &Ctx) -> R<String> {
    let Some(own) = cx.run_ticket() else { return err("set_plan works inside a board run or ticket chat, on its own ticket") };
    if cx.env.get(HUDDLE_AGENT_ENV).is_some() {
        return err("teammates in a huddle don't keep a plan; tell @main what you found");
    }
    let slug = cx.slug(a).await?;
    let items = plan_items(a);
    let r = cx.client.set_plan(&slug, own, &items, cx.run_env()).await?;
    let list = r.get("runPlan").and_then(|p| p.get("items")).and_then(Value::as_array).cloned().unwrap_or_default();
    let count = |st: &str| list.iter().filter(|i| i.get("state").and_then(Value::as_str) == Some(st)).count();
    let (done, dropped) = (count("done"), count("dropped"));
    let doing: Vec<&str> = list.iter().filter(|i| i.get("state").and_then(Value::as_str) == Some("doing")).filter_map(|i| i.get("text").and_then(Value::as_str)).collect();
    let mut out = format!("Saved the plan of {own}: {done} of {} steps done", list.len() - dropped);
    if !doing.is_empty() {
        out.push_str(&format!(", now: {}", doing.join("; ")));
    }
    out.push('.');
    Ok(out)
}

async fn gather_tickets(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = feature_id(a, cx, &slug)?;
    let tickets = match get(a, "tickets") {
        Some(Value::Array(x)) if !x.is_empty() => Value::Array(x.clone()),
        _ => return err("tickets must list { id, group } entries"),
    };
    let r = cx.client.gather(&slug, &id, &tickets, s(a, "newGroup"), cx.run_env(), js::is_true(a, "hide")).await?;
    Ok(gather_text(&r))
}

async fn plan_control(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = match opt_str(a, "id").or(cx.run_ticket()) {
        Some(id) => id.to_string(),
        None => return err("id is required outside a board run"),
    };
    let action = match s(a, "action") {
        Some("resume") => "resume",
        Some("start") => "start",
        Some("pause") => "pause",
        Some("done") => "done",
        _ => return err("action must be start, resume, pause or done"),
    };
    let tk = cx.client.plan_action(&slug, &id, action, cx.run_env()).await?;
    let state = get(&tk, "plan").filter(|p| !p.is_null()).and_then(|p| get(p, "state")).filter(|s| !s.is_null()).map_or("not started".into(), |s| js::show(Some(s)));
    if action == "pause" {
        return Ok(format!("Paused the plan of {}: no more of its tool tickets start until plan_control resume. The ones that work now go on; stop_ticket stops one.", sh(&tk, "id")));
    }
    if action == "done" {
        return Ok(format!("The plan of {} is marked done: {state}.", sh(&tk, "id")));
    }
    Ok(format!(
        "Tool tickets of {}: {state}. The board starts them itself and wakes this ticket with their results; end your reply now.",
        sh(&tk, "id")
    ))
}

//! Huddles (src/mcp/huddle-tools.ts): read, post, status, close, brief, mode, findings, hand-ins, allowing
//! changes, adding participants, proposing and starting huddles, listing, saving and deleting teammates; and
//! propose_teammate and propose_squad (src/mcp/form-tools.ts). The checks are the board's own (ckanban_board::team).

use serde_json::{Map, Value, json};

use ckanban_board::sessions::{cards, js as sjs};
use ckanban_board::provider::choice::AiInfo;
use ckanban_board::provider::provider_name;
use ckanban_board::team::{ai, gallery, presets, proposal, roster, squad, templates};

use super::SHOWN;
use super::client::{HUDDLE_AGENT_ENV, R, RUN_ENV, err};
use super::js::{self, arr, get, s, sh, t};
use super::{Ctx, opt_str, req_str};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "huddle_post" => huddle_post(a, cx).await,
        "huddle_status" => huddle_status(a, cx).await,
        "huddle_close" => huddle_close(a, cx).await,
        "huddle_read" => huddle_read(a, cx).await,
        "huddle_brief" => huddle_brief(a, cx).await,
        "huddle_mode" => huddle_mode(a, cx).await,
        "huddle_findings" => huddle_findings(a, cx).await,
        "huddle_hand_in" => huddle_hand_in(a, cx).await,
        "huddle_review_changes" => huddle_review_changes(a, cx).await,
        "huddle_allow_changes" => huddle_allow_changes(a, cx).await,
        "delete_huddle_preset" => delete_huddle_preset(a, cx).await,
        "huddle_add_participant" => huddle_add_participant(a, cx).await,
        "propose_huddle" => propose_huddle(a, cx).await,
        "start_huddle" => start_huddle(a, cx).await,
        "create_teammate" | "manage_teammate" => teammate_action(name == "manage_teammate", a, cx).await,
        "list_huddle_presets" => list_huddle_presets(a, cx).await,
        "save_huddle_preset" => save_huddle_preset(a, cx).await,
        "propose_teammate" => propose_teammate(a, cx).await,
        "propose_squad" => propose_squad(a, cx).await,
        _ => return None,
    })
}

/// huddleId: inside a run its own huddle unless one is named; outside, the named one.
fn huddle_id(a: &Value, cx: &Ctx) -> R<String> {
    if let Some(id) = opt_str(a, "huddle") {
        return Ok(js::trim(id).to_string());
    }
    if cx.env.get(RUN_ENV).is_none() {
        return err("huddle is required outside a board run");
    }
    Ok("current".into())
}

/// huddleLine in src/huddle/huddle-roster.ts: one message; no line of it can pass for another entry.
pub fn huddle_line(m: &Value) -> String {
    let raw = sh(m, "text");
    let mut lines: Vec<String> = vec![];
    let mut cur = String::new();
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                lines.push(std::mem::take(&mut cur));
            }
            '\n' | '\u{2028}' | '\u{2029}' => lines.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    lines.push(cur);
    let text = lines.iter().enumerate().map(|(i, l)| format!("{}{}", if i > 0 { "    " } else { "" }, escape_marker(l))).collect::<Vec<_>>().join("\n");
    let kind = s(m, "kind").unwrap_or("");
    if kind == "system" {
        return format!("[#{}] (system) {text}", sh(m, "seq"));
    }
    let tag = match kind {
        "finding" => " (finding)",
        "handin" => " (hand-in)",
        _ => "",
    };
    format!("[#{}] @{}{tag}: {text}", sh(m, "seq"), sh(m, "from"))
}

/// `l.replace(/^(\s*)(\[#\d+\]|\(system\))/i, "$1\\$2")`.
fn escape_marker(l: &str) -> String {
    let lead_len = l.len() - l.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}').len();
    let (lead, rest) = l.split_at(lead_len);
    let marker = if rest.len() >= 8 && rest[..8].eq_ignore_ascii_case("(system)") {
        true
    } else if let Some(after) = rest.strip_prefix("[#") {
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        digits > 0 && after.as_bytes().get(digits) == Some(&b']')
    } else {
        false
    };
    if marker { format!("{lead}\\{rest}") } else { l.to_string() }
}

fn finding_line(f: &Value) -> String {
    let by = if t(f, "resolvedBy") { format!(" by @{}", sh(f, "resolvedBy")) } else { String::new() };
    format!("- {} [{}{by}] {} (by @{})", sh(f, "id"), sh(f, "status"), sh(f, "text"), sh(f, "by"))
}

fn files_text(x: &Value) -> String {
    arr(x, "files").iter().map(|f| format!("{} {}", sh(f, "change"), sh(f, "path"))).collect::<Vec<_>>().join(", ")
}

/// huddlePageText: with `since`, only the new messages.
fn huddle_page_text(p: &Value, since: Option<i64>) -> String {
    let h = get(p, "huddle").cloned().unwrap_or(Value::Null);
    let title = if t(&h, "hostTitle") { format!(" \"{}\"", sh(&h, "hostTitle")) } else { String::new() };
    let head = format!("Huddle {} on ticket {}{title}: {}. You are @{}.", sh(&h, "id"), sh(&h, "hostTicket"), sh(&h, "status"), sh(p, "you"));
    let messages = arr(p, "messages");
    let more = || format!("More messages: call huddle_read with since={}.", messages.last().map_or("0".into(), |m| match get(m, "seq") {
        None | Some(Value::Null) => "0".into(),
        x => js::show(x),
    }));
    if let Some(since) = since {
        let mut lines = vec![head, String::new(), if messages.is_empty() { format!("No messages after #{since}.") } else { format!("Messages after #{since}:") }];
        lines.extend(messages.iter().map(huddle_line));
        if t(p, "hasMore") {
            lines.push(String::new());
            lines.push(more());
        }
        return lines.join("\n");
    }
    let mut lines = vec![head];
    if let Some(brief) = get(&h, "brief").filter(|b| t(b, "text")) {
        lines.push(String::new());
        lines.push(format!("Pinned brief (by @{}):", sh(brief, "by")));
        lines.extend(sh(brief, "text").split('\n').map(|l| format!("    {l}")));
    }
    let people = arr(&h, "participants");
    let agents = people.iter().filter(|x| s(x, "kind") != Some("human")).count();
    lines.push(String::new());
    lines.push(format!("Participants ({agents}/{}):", sh(&h, "maxParticipants")));
    for x in people {
        let host = if t(&h, "host") && get(&h, "host") == get(x, "handle") { ", runs the huddle" } else { "" };
        let lead = if t(x, "lead") { ", lead" } else { "" };
        let why = if t(x, "statusReason") { format!(" ({})", sh(x, "statusReason")) } else { String::new() };
        let focus = if t(x, "focus") { format!(" (focus: {})", sh(x, "focus")) } else { String::new() };
        lines.push(format!("- @{}: {}{host}{lead}, {}, {}{why}{focus}", sh(x, "handle"), sh(x, "role"), sh(x, "mode"), sh(x, "status")));
    }
    if t(&h, "quiet") {
        let since = if t(&h, "idleSince") { format!(" since {}", sh(&h, "idleSince")) } else { String::new() };
        lines.push(String::new());
        lines.push(format!("The huddle is quiet{since}: nobody is working, no tag is unanswered and no finding is open."));
    }
    if let Some(c) = get(&h, "closeRequest").filter(|c| js::truthy(Some(c))) {
        lines.push(String::new());
        lines.push(format!("@{} asked the user to close the huddle: {}", sh(c, "by"), sh(c, "reason")));
    }
    let waiting: Vec<&Value> = arr(&h, "handIns").iter().filter(|x| s(x, "status") == Some("waiting")).collect();
    if !waiting.is_empty() {
        lines.push(String::new());
        lines.push("Hand-ins waiting for a decision (huddle_review_changes):".into());
        lines.extend(waiting.iter().map(|x| format!("- {} from @{}: {} ({})", sh(x, "id"), sh(x, "from"), sh(x, "summary"), files_text(x))));
    }
    let findings = arr(&h, "findings");
    if !findings.is_empty() {
        let open = findings.iter().filter(|f| s(f, "status") == Some("open")).count();
        lines.push(String::new());
        lines.push(format!("Findings ({open} open of {}):", findings.len()));
        lines.extend(findings.iter().map(finding_line));
    }
    lines.push(String::new());
    lines.push(if messages.is_empty() { "No messages.".into() } else { "Messages:".into() });
    lines.extend(messages.iter().map(huddle_line));
    if t(p, "hasMore") {
        lines.push(String::new());
        lines.push(more());
    }
    lines.join("\n")
}

async fn huddle_post(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let status = s(a, "status").filter(|x| *x == "done" || *x == "blocked");
    let hid = huddle_id(a, cx)?;
    let mut body = Map::new();
    body.insert("text".into(), json!(req_str(a, "text")?));
    body.insert("kind".into(), json!(if s(a, "kind") == Some("finding") { "finding" } else { "message" }));
    if let Some(st) = status {
        body.insert("status".into(), json!(st));
        if let Some(r) = opt_str(a, "reason") {
            body.insert("reason".into(), json!(r));
        }
        if let Some(l) = get(a, "lessons").filter(|l| js::truthy(Some(l))) {
            body.insert("lessons".into(), l.clone());
        }
    }
    let m = cx.client.huddle_post(&slug, &hid, &Value::Object(body), &cx.caller()).await?;
    let woke = arr(&m, "mentions");
    let woke = if woke.is_empty() {
        String::new()
    } else {
        format!("; woke {}", woke.iter().map(|x| format!("@{}", js::show(Some(x)))).collect::<Vec<_>>().join(", "))
    };
    let now = status.map(|st| format!(" You are now {st}.")).unwrap_or_default();
    Ok(format!("Posted #{} as @{}{woke}.{now}", sh(&m, "seq"), sh(&m, "from")))
}

async fn huddle_status(a: &Value, cx: &Ctx) -> R<String> {
    let Some(status) = s(a, "status").filter(|x| ["done", "blocked", "active"].contains(x)) else {
        return err("status must be done, blocked or active");
    };
    let slug = cx.slug(a).await?;
    let lessons = get(a, "lessons").and_then(Value::as_array);
    let hid = huddle_id(a, cx)?;
    let mut body = Map::new();
    body.insert("status".into(), json!(status));
    if let Some(r) = opt_str(a, "reason") {
        body.insert("reason".into(), json!(r));
    }
    if let Some(l) = lessons.filter(|l| !l.is_empty()) {
        body.insert("lessons".into(), Value::Array(l.clone()));
    }
    let p = cx.client.huddle_status(&slug, &hid, &Value::Object(body), &cx.caller()).await?;
    let n = lessons.map_or(0, Vec::len);
    let why = if t(&p, "statusReason") { format!(" ({})", sh(&p, "statusReason")) } else { String::new() };
    let noted = if n > 0 {
        format!(
            " {n} lesson{} noted; the board saves {} once {} up again.",
            if n == 1 { "" } else { "s" },
            if n == 1 { "it" } else { "them" },
            if n == 1 { "it comes" } else { "they come" }
        )
    } else {
        String::new()
    };
    Ok(format!("@{} is now {}{why}.{noted}", sh(&p, "handle"), sh(&p, "status")))
}

async fn huddle_close(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let h = cx.client.huddle_close_request(&slug, &hid, req_str(a, "reason")?, &cx.caller()).await?;
    if s(&h, "status") == Some("closed") {
        return Ok("Closed the auto huddle. Finish the run as usual (land the work if you haven't, then the result line).".into());
    }
    if h.get("closeRequest").and_then(|c| c.get("closeAt")).is_some_and(|v| !v.is_null()) {
        return Ok("Asked to close the huddle. It closes by itself in a few minutes once nothing waits for the user (a hand-in, an open finding, a learning to review, an unread message for them), unless the user keeps it open; they can also close it now.".into());
    }
    Ok("Asked the user to close the huddle. Only they close it; until then the huddle stays open.".into())
}

async fn huddle_read(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    // Number.isInteger(args.since).
    let since = js::num(a, "since").filter(|f| f.fract() == 0.0 && f.is_finite()).map(|f| f as i64);
    let hid = huddle_id(a, cx)?;
    let page = cx.client.huddle_read(&slug, &hid, since, Some(60), &cx.caller()).await?;
    Ok(huddle_page_text(&page, since))
}

async fn huddle_brief(a: &Value, cx: &Ctx) -> R<String> {
    let Some(text) = s(a, "text") else { return err("text is required (empty text clears the brief)") };
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let h = cx.client.huddle_brief(&slug, &hid, text, &cx.caller()).await?;
    match get(&h, "brief").filter(|b| js::truthy(Some(b))) {
        Some(b) => Ok(format!("Pinned brief updated ({} characters).", js::utf16_len(&sh(b, "text")))),
        None => Ok("Pinned brief cleared.".into()),
    }
}

async fn huddle_mode(a: &Value, cx: &Ctx) -> R<String> {
    let Some(mode) = s(a, "mode").filter(|m| *m == "monitor" || *m == "tagged") else { return err("mode must be tagged or monitor") };
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let me = cx.client.huddle_read(&slug, &hid, None, Some(1), &cx.caller()).await?;
    let you = sh(&me, "you");
    if you == "you" {
        return err("outside a board run you are the user; change a participant's mode on the board");
    }
    let real_id = get(&me, "huddle").map(|h| sh(h, "id")).unwrap_or_else(|| "undefined".into());
    cx.client.huddle_mode(&slug, &real_id, &you, mode, &cx.caller()).await?;
    Ok(format!("@{you} is now in {mode} mode."))
}

async fn huddle_findings(a: &Value, cx: &Ctx) -> R<String> {
    let Some(action) = s(a, "action").filter(|x| ["add", "resolve", "list"].contains(x)) else { return err("action must be add, resolve or list") };
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let mut body = Map::new();
    body.insert("action".into(), json!(action));
    if let Some(x) = opt_str(a, "text") {
        body.insert("text".into(), json!(x));
    }
    if let Some(x) = opt_str(a, "id") {
        body.insert("id".into(), json!(x));
    }
    let fs = cx.client.huddle_findings(&slug, &hid, &Value::Object(body), &cx.caller()).await?;
    let fs = fs.as_array().cloned().unwrap_or_default();
    if fs.is_empty() {
        return Ok("No findings yet.".into());
    }
    Ok(fs.iter().map(finding_line).collect::<Vec<_>>().join("\n"))
}

async fn huddle_hand_in(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let x = cx.client.huddle_hand_in(&slug, &hid, req_str(a, "summary")?, &cx.caller()).await?;
    let n = js::len(&x, "files");
    Ok(format!(
        "Handed in {} ({n} file{}: {}). @main is tagged to accept or reject it; end your turn.",
        sh(&x, "id"),
        if n == 1 { "" } else { "s" },
        files_text(&x)
    ))
}

async fn huddle_review_changes(a: &Value, cx: &Ctx) -> R<String> {
    let Some(accept) = js::bool_of(a, "accept") else { return err("accept must be true or false") };
    let reason = opt_str(a, "reason").unwrap_or("");
    if !accept && js::trim(reason).is_empty() {
        return err("say why you reject it (reason), so the teammate knows what to change");
    }
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let x = cx.client.huddle_review_hand_in(&slug, &hid, req_str(a, "id")?, accept, reason, &cx.caller()).await?;
    match s(&x, "status") {
        Some("accepted") => {
            let n = js::len(&x, "files");
            Ok(format!("Accepted {}: {n} file{} now in the ticket's folder ({}).", sh(&x, "id"), if n == 1 { "" } else { "s" }, files_text(&x)))
        }
        Some("conflict") => {
            let c = arr(&x, "conflicts").iter().map(|c| js::show(Some(c))).collect::<Vec<_>>().join(", ");
            Ok(format!(
                "Conflict on {}: the ticket's folder also changed {c}. Nothing was applied; @{} redoes it on a fresh copy and hands it in again.",
                sh(&x, "id"),
                sh(&x, "from")
            ))
        }
        _ => Ok(format!("Rejected {}; @{} was told why.", sh(&x, "id"), sh(&x, "from"))),
    }
}

async fn huddle_allow_changes(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let handle = req_str(a, "handle")?;
    let handle = handle.strip_prefix('@').unwrap_or(handle);
    let p = cx.client.huddle_allow_changes(&slug, &hid, handle, &cx.caller()).await?;
    Ok(format!("@{} can change files now; it was tagged and works in its own copy of the folder from its next turn.", sh(&p, "handle")))
}

/// presetName in src/huddle/huddle-presets.ts: lowercase letters, digits and dashes, at most 24 characters.
fn preset_name(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    js::slice(out.trim_matches('-'), 0, Some(24))
}

/// Open jobs and desks named in an answer.
const OPEN_SHOWN: usize = 40;

async fn delete_huddle_preset(a: &Value, cx: &Ctx) -> R<String> {
    if floating_chat(cx) {
        return Ok(TEAM_TAB_INSTEAD.replace("{what}", "deleted"));
    }
    let slug = cx.slug(a).await?;
    let name = js::trim(req_str(a, "name")?).to_string();
    let scope = s(a, "scope").filter(|x| *x == "global" || *x == "board");
    let caller = cx.caller();
    let (takers, default) = (get(a, "takers").filter(|t| t.as_object().is_some_and(|t| !t.is_empty())), opt_str(a, "default"));
    if takers.is_none() && default.is_none() {
        let r = match cx.client.delete_huddle_preset(&slug, &name, &caller, scope).await {
            Ok(r) => r,
            Err(e) => return still_open(cx, &slug, &name, scope, None, e).await,
        };
        let want = preset_name(&name);
        let now = arr(&r, "presets").iter().find(|p| s(p, "name") == Some(want.as_str()));
        return match now {
            Some(p) if t(&r, "reset") => {
                let which = if s(p, "source") == Some("builtin") { "built-in" } else { "all-boards" };
                Ok(format!("Reset \"{name}\": board {slug} now uses the {which} version."))
            }
            _ => Ok(format!("Deleted preset \"{name}\".")),
        };
    }
    let body = json!({ "takers": takers.cloned().unwrap_or(json!({})), "default": default, "scope": scope });
    match cx.client.delete_teammate(&slug, &name, &body, &caller).await {
        Ok(r) => {
            let n = |k: &str| r["deleted"]["moved"][k].as_u64().unwrap_or(0);
            let many = |k: &str| format!("{} {}", n(k), if n(k) == 1 { k.trim_end_matches('s') } else { k });
            Ok(format!("Deleted @{name}: {} and {} went to the ones you named. What it learned is kept for 30 days.", many("desks"), many("jobs")))
        }
        Err(e) => still_open(cx, &slug, &name, scope, takers, e).await,
    }
}

/// A deletion turned down: the reason, and who could take each job and desk that `given` names nobody for.
async fn still_open(cx: &Ctx, slug: &str, name: &str, scope: Option<&str>, given: Option<&Value>, e: super::client::Fail) -> R<String> {
    let caller = cx.caller();
    // A run isn't asked to name anyone: it can't delete at all.
    if caller.run.is_some() || caller.agent.is_some() {
        return Err(e);
    }
    let Ok(h) = cx.client.teammate_handover(slug, name, scope, &caller).await else { return Err(e) };
    let super::client::Fail::Msg(why) = &e;
    let mut lines: Vec<String> = Vec::new();
    let names = |v: &Value| arr(v, "takers").iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
    let pick = |v: &Value| format!("suggested {}; can be {}", s(v, "suggested").unwrap_or("nobody"), names(v));
    if let Some(d) = get(&h, "default").filter(|d| d.is_object()) {
        lines.push(format!("- default: it is the default teammate ({})", pick(d)));
    }
    let asked = |i: &&Value| given.is_none_or(|g| g.get(s(i, "key").unwrap_or("")).is_none());
    let open: Vec<&Value> = arr(&h, "jobs").iter().chain(arr(&h, "desks")).filter(asked).collect();
    for i in open.iter().take(OPEN_SHOWN) {
        let board = s(i, "boardName").map(|b| format!(" on {b}")).unwrap_or_default();
        lines.push(format!("- {}: \"{}\"{board} ({})", s(i, "key").unwrap_or(""), s(i, "title").unwrap_or(""), pick(i)));
    }
    if lines.is_empty() || h["canDelete"] == false {
        return Err(e);
    }
    if open.len() > OPEN_SHOWN {
        lines.push(format!("- and {} more", open.len() - OPEN_SHOWN));
    }
    err(format!("{why}\nAsk the user who takes over, then call delete_huddle_preset again with all of takers: {{ \"<key>\": \"<teammate>\" }}{}. Still open:\n{}", if h["default"].is_object() { " and default" } else { "" }, lines.join("\n")))
}

// ---- Starting huddles, teammates and squads (P3: were on Bun) ----

/// `USER_HUDDLE_TRIGGER` in src/core/types.ts.
const USER_HUDDLE_TRIGGER: &str = "user";
/// `PLAN_REVIEW` in src/huddle/huddle-templates.ts.
const PLAN_REVIEW: &str = "plan-review";

/// BACKLOG_HUDDLE in src/mcp/shared.ts.
fn backlog_huddle() -> String {
    format!(
        "this ticket is in Backlog, so no huddle starts before its work: put it in the proposed ticket's description as a \"## Review huddle\" section \
(Template: auto-review or another template, or a short roster; what it should check; Budget: ~$N). The ticket's run does the work first, then starts that huddle itself. \
Only in Planning, and only when the user asks for one, can the chat propose a {PLAN_REVIEW} huddle that reviews the plan."
    )
}

/// PROPOSE_INSTEAD in src/mcp/form-tools.ts.
const PROPOSE_INSTEAD: &str = "Nothing was saved: inside a board or huddle run only the user saves teammates. Call propose_teammate with the same fields and a one-line why; \
the user saves it with one click (in a ticket chat it shows as a card, in a huddle under Learnings).";

/// A floating chat (`CKANBAN_QUICK_CHAT`, no board run): the board started it, so the daemon refuses its changes to the
/// teammates (only the user makes them), and it shows no cards, so propose_teammate can't help either.
fn floating_chat(cx: &Ctx) -> bool {
    cx.env.get(super::client::QUICK_CHAT_ENV).is_some() && cx.env.get(RUN_ENV).is_none() && cx.env.get(HUDDLE_AGENT_ENV).is_none()
}

/// What save_huddle_preset, delete_huddle_preset and propose_teammate answer in a floating chat ({what}: saved or
/// deleted).
const TEAM_TAB_INSTEAD: &str = "Nothing was {what}: only the user saves, changes or deletes teammates, and a floating chat can't show them a card for it. \
Tell the user in plain words what to do instead: open the Team tab at the top of the board, then Teammates, and make the change there. \
Give them what to fill in (name, what the teammate does, which AI runs it, its instructions), or offer to put it in a ticket chat, where you can show it as a card they save with one tap.";

/// `const { a: _, b: _, ...rest } = args ?? {}`: the arguments without those keys (an object, in their order).
fn without(a: &Value, keys: &[&str]) -> Value {
    let mut m = match a {
        Value::Object(m) => m.clone(),
        _ => Map::new(),
    };
    for k in keys {
        m.shift_remove(*k);
    }
    Value::Object(m)
}

/// The board's names from a presets or templates list.
fn names_of(list: &Value) -> Vec<String> {
    list.as_array().map(|l| l.iter().map(|p| sh(p, "name")).collect()).unwrap_or_default()
}

/// The teammate names a roster may use: the board's Team list, then every gallery entry it doesn't have (a huddle still
/// finds a built-in by its name).
fn teammate_names(list: &Value) -> Vec<String> {
    let mut names = names_of(list);
    for g in gallery_names() {
        if !names.contains(&g) {
            names.push(g);
        }
    }
    names
}

/// The gallery's entry names, in their usual order.
fn gallery_names() -> Vec<String> {
    gallery::entries().iter().filter_map(|e| e.get("name").and_then(Value::as_str).map(str::to_string)).collect()
}

/// `args?.squad ?? args?.template`, and the trimmed name when it is non-blank text.
fn squad_arg(a: &Value) -> (Option<&Value>, Option<String>) {
    let given = match get(a, "squad") {
        None | Some(Value::Null) => get(a, "template"),
        x => x,
    };
    let name = given.and_then(Value::as_str).map(js::trim).filter(|x| !x.is_empty()).map(str::to_string);
    (given, name)
}

/// `Number(v)` for a tool argument, as JSON.stringify writes it (NaN and Infinity become null).
fn js_number(v: &Value) -> Value {
    let n = match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::String(x) => {
            let t = js::trim(x);
            if t.is_empty() { Some(0.0) } else { t.parse::<f64>().ok() }
        }
        Value::Array(l) if l.is_empty() => Some(0.0),
        Value::Array(l) if l.len() == 1 => match &l[0] {
            Value::Array(_) | Value::Object(_) => None,
            x => match js_number(x) {
                Value::Number(n) => n.as_f64(),
                _ => None,
            },
        },
        _ => None,
    };
    n.filter(|f| f.is_finite()).map(sjs::num).unwrap_or(Value::Null)
}

async fn huddle_add_participant(a: &Value, cx: &Ctx) -> R<String> {
    let entry = without(a, &["huddle", "profile"]);
    if let Some(e) = roster::roster_entry_error(&entry, "", None) {
        return err(format!("{e}. Fix it and call huddle_add_participant again."));
    }
    let slug = cx.slug(a).await?;
    let hid = huddle_id(a, cx)?;
    let r = cx.client.huddle_add(&slug, &hid, &entry, &cx.caller()).await?;
    let added = arr(&r, "added").iter().map(|p| format!("@{} ({}, {})", sh(p, "handle"), sh(p, "role"), sh(p, "mode"))).collect::<Vec<_>>().join(", ");
    let h = get(&r, "huddle").cloned().unwrap_or(Value::Null);
    let people = arr(&h, "participants").iter().filter(|p| s(p, "kind") != Some("human")).count();
    Ok(format!("Added {added}; they start now. {people}/{} participants.", sh(&h, "maxParticipants")))
}

async fn propose_huddle(a: &Value, cx: &Ctx) -> R<String> {
    // The board's presets when the daemon is reachable; otherwise only the shape is checked here and the daemon
    // checks names at Start.
    let slug = cx.slug(a).await.ok();
    if let (Some(slug), Some(own)) = (slug.as_deref(), cx.run_ticket()) {
        // In Backlog the work hasn't started: a huddle started now would run alongside the ticket's own run.
        if let Ok(host) = cx.client.get_ticket(slug, own).await
            && s(&host, "status") == Some("backlog")
        {
            return err(backlog_huddle());
        }
    }
    if cards::proposed_budget(get(a, "maxCostUsd")).is_some_and(|b| b.is_null()) {
        return err("maxCostUsd must be a positive amount in USD. Fix it and call propose_huddle again.");
    }
    let names = match slug.as_deref() {
        Some(slug) => cx.client.list_huddle_presets(slug).await.ok().map(|ps| teammate_names(&ps)),
        None => None,
    };
    let (given, template) = squad_arg(a);
    if given.is_some_and(|g| !g.is_null()) && template.is_none() {
        return err("squad must be a squad name");
    }
    if let Err(e) = templates::topic_input(get(a, "topic")) {
        return err(format!("{e}. Fix it and call propose_huddle again."));
    }
    if let Some(template) = template {
        // Checked here when the daemon is reachable; otherwise the daemon checks it at Start.
        let known = match slug.as_deref() {
            Some(slug) => cx.client.list_huddle_templates(slug).await.ok().map(|ts| names_of(&ts)),
            None => None,
        };
        if let Some(known) = known
            && !known.contains(&template)
        {
            return err(format!("unknown squad \"{template}\" (squads: {}). Fix it and call propose_huddle again.", known.join(", ")));
        }
        if get(a, "roster").is_none() {
            return Ok(SHOWN.into());
        }
    }
    if let Some(e) = roster::roster_error(get(a, "roster"), roster::DEFAULT_MAX_PARTICIPANTS, names.as_deref()) {
        return err(format!("{e}. Fix it and call propose_huddle again."));
    }
    Ok(SHOWN.into())
}

async fn start_huddle(a: &Value, cx: &Ctx) -> R<String> {
    if cx.env.get(RUN_ENV).is_none() {
        return err("start_huddle only works inside an unattended board run; propose a huddle with propose_huddle instead (with the same maxCostUsd)");
    }
    let reason = req_str(a, "reason")?;
    let (_, template) = squad_arg(a);
    if let Some(r) = get(a, "roster")
        && let Some(e) = roster::roster_error(Some(r), roster::DEFAULT_MAX_PARTICIPANTS, None)
    {
        return err(format!("{e}. Fix it and call start_huddle again."));
    }
    let topic = match templates::topic_input(get(a, "topic")) {
        Ok(t) => t,
        Err(e) => return err(format!("{e}. Fix it and call start_huddle again.")),
    };
    let slug = cx.slug(a).await?;
    let trigger = s(a, "trigger");
    // JSON.stringify leaves out the undefined ones.
    let mut body = Map::new();
    body.insert("reason".into(), json!(reason));
    if let Some(t) = trigger {
        body.insert("trigger".into(), json!(t));
    }
    if let Some(t) = &template {
        body.insert("template".into(), json!(t));
    }
    if let Some(r) = get(a, "roster") {
        body.insert("roster".into(), r.clone());
    }
    match get(a, "maxCostUsd") {
        None | Some(Value::Null) => {}
        Some(v) => {
            body.insert("maxCostUsd".into(), js_number(v));
        }
    }
    if let Some(t) = topic {
        body.insert("topic".into(), json!(t));
    }
    let r = cx.client.start_auto_huddle(&slug, &Value::Object(body), &cx.caller()).await?;
    if t(&r, "waiting") {
        return Ok("Another auto huddle is running on this board, so this ticket waits for the huddle slot. End your turn now with a short note (no landing); \
the board keeps the ticket In Progress and wakes you when the slot frees."
            .into());
    }
    let h = get(&r, "huddle").cloned().unwrap_or(Value::Null);
    let budget = match js::num(&h, "maxCostUsd") {
        Some(b) => format!(", budget ${}", js::to_fixed(b, 2)),
        None => String::new(),
    };
    let who = arr(&h, "participants").iter().filter(|p| s(p, "kind") == Some("agent")).map(|p| format!("@{}", sh(p, "handle"))).collect::<Vec<_>>().join(", ");
    let host = if t(&h, "host") {
        let host = sh(&h, "host");
        format!("@{host} runs it: it hands out the tasks and sends you the final report. If it needs something only you know, brief it now in one huddle_post that tags @{host}. ")
    } else {
        String::new()
    };
    let template = sh(&r, "template");
    if trigger == Some(USER_HUDDLE_TRIGGER) {
        return Ok(format!(
            "Huddle {} started as the user asked ({template}{budget}) with {who}; you are @main. {host}\
Tell the user in one or two sentences that it started, who is in it and its budget; they follow it in the ticket's Huddle tab. The board wakes you in this chat with huddle messages.",
            sh(&h, "id")
        ));
    }
    Ok(format!(
        "Auto huddle {} started ({template}{budget}) with {who}; you are @main. {host}\
Don't land yet: end your turn now with a short note. The board keeps the ticket In Progress and wakes you with the consolidated findings.",
        sh(&h, "id")
    ))
}

/// A board answer item as the team code reads it.
fn obj(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// What propose_teammate can check when the board's AIs can't be read: the AI is one the board knows and the effort
/// one of that AI's effort names (the model waits for the user's save, which checks it).
fn offline_choice_check(input: &Value) -> Result<(), String> {
    let mut p = presets::preset_from_input(Some(input), None)?;
    ai::settle_account(&mut p, &obj(input), &claude_accounts())?;
    let Some(ai) = p.get("provider").and_then(Value::as_str) else { return Ok(()) };
    ckanban_board::provider::choice::check_choice(None, ai, None, p.get("effort").and_then(Value::as_str))
}

/// The Claude accounts on this Mac (a small file), for a teammate's `account`.
fn claude_accounts() -> ckanban_core::claude_accounts::Accounts {
    ckanban_core::claude_accounts::Accounts::load(&ckanban_core::DataDir::from_env().root)
}

/// The AIs a gallery answer lists (`GET /teammate-gallery` `ais`).
fn ais_of(g: &Value) -> Vec<AiInfo> {
    arr(g, "ais").iter().filter_map(AiInfo::from_json).collect()
}

/// "Codex gpt-6.1-sol, effort medium": an AI, model and effort in words (no model: "its default model").
fn runs_on(ai: &str, model: Option<&str>, effort: Option<&str>) -> String {
    let mut out = format!("{} {}", provider_name(ai), model.unwrap_or("(its default model)"));
    if let Some(e) = effort {
        out.push_str(&format!(", effort {e}"));
    }
    out
}

/// The gallery and the AIs for list_huddle_presets: each entry with the teammate the user made from it, the AI a new one
/// runs on and why, and each AI's models and efforts (what save_huddle_preset and propose_teammate accept).
fn gallery_text(g: &Value) -> String {
    let d = get(g, "default").cloned().unwrap_or(Value::Null);
    let ai = s(&d, "provider").unwrap_or("claude");
    let new_on = runs_on(ai, s(&d, "model"), s(&d, "effort"));
    let entries = arr(g, "entries")
        .iter()
        .map(|e| {
            let have = get(e, "have").filter(|h| !h.is_null()).map(|h| format!(" (the user's @{} fills it)", sh(h, "name"))).unwrap_or_default();
            format!("- {}: {}{have}", sh(e, "name"), sh(e, "about"))
        })
        .collect::<Vec<_>>()
        .join("\n");
    let ais = ais_of(g)
        .iter()
        .map(|i| {
            let state = if i.can_run() {
                "can run".to_string()
            } else if i.at_limit {
                format!("at its usage limit{}", i.reset_at.as_ref().map(|r| format!(" until {r}")).unwrap_or_default())
            } else {
                i.why.clone().unwrap_or_else(|| "can't run here".into())
            };
            let models = if i.models.is_empty() {
                "no models listed".to_string()
            } else {
                i.models
                    .iter()
                    .map(|m| format!("{}{} [{}]", m.id, if m.default { " (default)" } else { "" }, m.efforts.join(", ")))
                    .collect::<Vec<_>>()
                    .join("; ")
            };
            format!("- {} ({}): {state}. Models: {models}", provider_name(i.id), i.id)
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "\n\nGallery (built-in teammates; a roster or squad may name them: a teammate the user made from one fills its seat, and the board adds one it doesn't have when the huddle starts). New ones run on {new_on} {}:\n{entries}\n\nAIs on this board (provider, model and effort for save_huddle_preset and propose_teammate, in each AI's own names):\n{ais}",
        sh(&d, "reason")
    )
}

async fn list_huddle_presets(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let (ps, ts, g) = tokio::join!(cx.client.list_huddle_presets(&slug), cx.client.list_huddle_templates(&slug), cx.client.teammate_gallery(&slug));
    let ps = ps?;
    let ts = ts.ok().and_then(|t| t.as_array().cloned()).unwrap_or_default();
    let lines = ps.as_array().map(|l| l.iter().map(|p| presets::preset_line(&obj(p))).collect::<Vec<_>>().join("\n")).unwrap_or_default();
    let squads = if ts.is_empty() {
        String::new()
    } else {
        format!(
            "\n\nSquads (saved huddles: a roster with its rules; use with propose_huddle squad and a topic):\n{}",
            ts.iter().map(|t| templates::template_line(&obj(t))).collect::<Vec<_>>().join("\n")
        )
    };
    let shelf = match g {
        Ok(g) => gallery_text(&g),
        Err(_) => format!("\n\nGallery (built-in teammates; a roster may name them too): {}", gallery_names().join(", ")),
    };
    Ok(format!("Teammates (huddle presets) on board {slug}:\n{lines}{shelf}{squads}"))
}

async fn teammate_action(manage: bool, a: &Value, cx: &Ctx) -> R<String> {
    if !cx.can_create_teammate() {
        return err("Only a user chat or standalone local MCP session can create teammates.");
    }
    let slug = if let Some(board) = cx.run_profile().or_else(|| cx.quick_chat().map(|q| q.0)) {
        if a.get("profile").is_some_and(|p| p != board) {
            return err("Create teammates only on this chat's board.");
        }
        board.to_owned()
    } else {
        cx.slug(a).await?
    };
    let result = cx.client.teammate_action(manage, &slug, &without(a, &["profile"]), &cx.caller(), cx.env.get("CKANBAN_TEAM_TOKEN")).await?;
    if manage { return Ok(result.to_string()); }
    let verb = if result["created"] == true { "Created" } else { "Reused" };
    let p = &result["teammate"];
    let name = sh(p, "name");
    let place = if p["source"] == "global" { "on all boards".to_string() } else { format!("on board {slug}") };
    Ok(format!("{verb} @{name} {place}. Tag @{name} in chat. Settings: {p}"))
}

async fn save_huddle_preset(a: &Value, cx: &Ctx) -> R<String> {
    if cx.can_create_teammate() && cx.outside_source().is_none() {
        return Ok("Nothing was saved. Use create_teammate for an approved new teammate. Use manage_teammate for explicitly requested changes.".into());
    }
    if cx.env.get(RUN_ENV).is_some() || cx.env.get(HUDDLE_AGENT_ENV).is_some() {
        return Ok(PROPOSE_INSTEAD.into());
    }
    if floating_chat(cx) {
        return Ok(TEAM_TAB_INSTEAD.replace("{what}", "saved"));
    }
    let input = without(a, &["profile"]);
    let slug = cx.slug(a).await?;
    let p = cx.client.save_huddle_preset(&slug, &input, &cx.caller()).await?;
    let place = if s(&p, "source") == Some("global") { "for all boards".to_string() } else { format!("on board {slug}") };
    // A built-in's name makes the user's own teammate (built-ins are the gallery); only a board one over an all-boards
    // one overrides anything.
    let base = if s(&p, "base") == Some("global") { " (overrides the all-boards version)".to_string() } else { String::new() };
    Ok(format!("Saved preset \"{}\" {place}{base}:\n{}", sh(&p, "name"), presets::preset_line(&obj(&p))))
}

async fn propose_teammate(a: &Value, cx: &Ctx) -> R<String> {
    if floating_chat(cx) && cx.can_create_teammate() {
        return Ok("Nothing was saved. Suggest in words. Use create_teammate for an approved new teammate. Use manage_teammate for explicitly requested changes.".into());
    }
    let input = without(a, &["profile"]);
    if let Err(e) = proposal::teammate_proposal(Some(&input)) {
        return err(format!("{e}. Fix it and call propose_teammate again."));
    }
    // The AI, model and effort are checked against what this board's AIs have now, as the save will check them.
    if ["provider", "model", "effort", "account"].iter().any(|k| get(&input, k).is_some_and(|v| !v.is_null())) {
        let g = match cx.slug(a).await {
            Ok(slug) => cx.client.teammate_gallery(&slug).await.ok(),
            Err(_) => None,
        };
        let checked = match g {
            Some(g) => {
                let given = obj(&input);
                presets::preset_from_input(Some(&input), None).and_then(|mut p| {
                    ai::settle(&mut p, None, &given, &ais_of(&g))?;
                    ai::settle_account(&mut p, &given, &claude_accounts())
                })
            }
            None => offline_choice_check(&input),
        };
        if let Err(e) = checked {
            return err(format!("{} Fix it and call propose_teammate again.", if e.ends_with('.') { e } else { format!("{e}.") }));
        }
    }
    if floating_chat(cx) {
        return Ok(TEAM_TAB_INSTEAD.replace("{what}", "saved"));
    }
    if cx.env.get(HUDDLE_AGENT_ENV).is_none() {
        return Ok(SHOWN.into());
    }
    // A huddle agent: its session is no ticket chat, so the proposal waits under the huddle's Learnings.
    let slug = cx.slug(&json!({})).await?;
    let l = cx.client.huddle_propose_teammate(&slug, "current", &input, &cx.caller()).await?;
    let name = match get(&l, "teammate").and_then(|t| get(t, "name")) {
        None | Some(Value::Null) => sh(&input, "name"),
        x => js::show(x),
    };
    Ok(format!(
        "Proposed teammate @{name}: the user reviews it under the huddle's Learnings and saves it with one click. Nothing is saved until then; carry on with your work."
    ))
}

async fn propose_squad(a: &Value, cx: &Ctx) -> R<String> {
    let input = without(a, &["profile"]);
    let slug = cx.slug(a).await.ok();
    // The board's presets when the daemon is reachable; otherwise only the shape is checked here.
    let names = match slug.as_deref() {
        Some(slug) => cx.client.list_huddle_presets(slug).await.ok().map(|ps| teammate_names(&ps)),
        None => None,
    };
    if let Err(e) = squad::squad_proposal(Some(&input), names.as_deref()) {
        return err(format!("{e}. Fix it and call propose_squad again."));
    }
    if cx.env.get(HUDDLE_AGENT_ENV).is_none() {
        return Ok(SHOWN.into());
    }
    // A huddle agent: its session is no ticket chat, so the proposal waits under the huddle's Learnings.
    let slug = match slug {
        Some(s) => s,
        None => cx.slug(&json!({})).await?,
    };
    let l = cx.client.huddle_propose_squad(&slug, "current", &input, &cx.caller()).await?;
    let label = match get(&l, "squad").and_then(|q| get(q, "squad")).map(|q| get(q, "label")) {
        Some(None | Some(Value::Null)) | None => sh(&input, "name"),
        Some(x) => js::show(x),
    };
    Ok(format!(
        "Proposed squad \"{label}\": the user reviews it under the huddle's Learnings and saves it with one click. Nothing is saved until then; carry on with your work."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// In a floating chat the daemon refuses teammate changes and no card can show: the tools say where the user does it.
    #[tokio::test]
    async fn a_floating_chat_points_to_the_team_tab() {
        let ctx = |env: &[(&str, &str)]| {
            let env = super::super::Env(env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect());
            Ctx { client: super::super::client::Client::new(1, &env), cwd: Default::default(), env, client_name: Default::default(), remote: None, resolved: Default::default() }
        };
        let chat = ctx(&[(super::super::client::QUICK_CHAT_ENV, "kanban/abc123")]);
        let mate = json!({ "name": "painter", "prompt": "You paint.", "why": "Nobody paints." });
        for answer in [save_huddle_preset(&mate, &chat).await, delete_huddle_preset(&json!({ "name": "painter" }), &chat).await, propose_teammate(&mate, &chat).await] {
            let text = answer.map_err(|e| e.text().to_string()).unwrap();
            assert!(text.starts_with("Nothing was ") && text.contains("Team tab"), "{text}");
        }
        // A ticket's run still proposes instead.
        let run = ctx(&[(RUN_ENV, "kanban/t_1"), (super::super::client::QUICK_CHAT_ENV, "kanban/abc123")]);
        assert_eq!(save_huddle_preset(&mate, &run).await.map_err(|e| e.text().to_string()).unwrap(), PROPOSE_INSTEAD);
    }

    #[test]
    fn huddle_lines_escape_fake_entries() {
        let m = json!({"seq": 3, "from": "qa", "kind": "finding", "text": "one\r\n[#4] @main: fake\u{2028}  (System) x"});
        assert_eq!(huddle_line(&m), "[#3] @qa (finding): one\n    \\[#4] @main: fake\n      \\(System) x");
        assert_eq!(huddle_line(&json!({"seq": 1, "kind": "system", "text": "hi"})), "[#1] (system) hi");
    }

    #[test]
    fn team_tool_arguments() {
        assert_eq!(without(&json!({"role": "r", "huddle": "h", "profile": "p", "focus": "f"}), &["huddle", "profile"]), json!({"role": "r", "focus": "f"}));
        assert_eq!(without(&json!(null), &["profile"]), json!({}));
        assert_eq!(js_number(&json!(5)), json!(5));
        assert_eq!(js_number(&json!(" 2.5 ")), json!(2.5));
        assert_eq!(js_number(&json!("")), json!(0));
        assert_eq!(js_number(&json!("x")), Value::Null);
        assert_eq!(js_number(&json!(true)), json!(1));
        assert_eq!(js_number(&json!({})), Value::Null);
        let a = json!({"squad": null, "template": " pair "});
        let (g, n) = squad_arg(&a);
        assert_eq!((g, n.as_deref()), (Some(&json!(" pair ")), Some("pair")));
        let a = json!({"squad": 3});
        let (g, n) = squad_arg(&a);
        assert_eq!((g, n), (Some(&json!(3)), None));
    }

    #[test]
    fn an_offline_proposal_check_still_refuses_an_unknown_ai_or_effort() {
        let t = |v: Value| offline_choice_check(&v);
        assert!(t(json!({ "name": "t", "prompt": "x", "provider": "codex", "effort": "xhigh", "model": "gpt-anything" })).is_ok());
        assert!(t(json!({ "name": "t", "prompt": "x", "provider": "openai" })).is_err());
        assert!(t(json!({ "name": "t", "prompt": "x", "provider": "claude", "effort": "ultra" })).unwrap_err().contains("\"ultra\" isn't one of them"));
    }

    #[test]
    fn preset_names() {
        assert_eq!(preset_name(" Code Reviewer! "), "code-reviewer");
    }
}

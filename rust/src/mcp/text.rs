//! The texts tools build from the daemon's answers, as src/cli/client.ts and src/mcp/shared.ts write them:
//! ticket lines, ticket pages, lists, families, profiles, gather results, device takes, bug reports, notify results.

use serde_json::Value;

use super::js::{arr, get, len, s, sh, show, slice, squash_space, t, trim, trim_end, ts, utf16_len};

/// `state(t)` in client.ts: column, then running or the outcome, then what it waits for.
fn state(tk: &Value) -> String {
    let mut bits = vec![sh(tk, "status")];
    if t(tk, "running") {
        bits.push("running".into());
    } else if t(tk, "outcome") {
        bits.push(sh(tk, "outcome"));
    }
    if let Some(k) = get(tk, "attention").filter(|a| t(a, "kind")) {
        if !t(tk, "running") {
            bits.push(format!("waiting: {}", sh(k, "kind")));
        }
    }
    bits.join(", ")
}

fn hash_tags(tags: &[Value]) -> String {
    tags.iter().map(|g| format!("#{}", show(Some(g)))).collect::<Vec<_>>().join(" ")
}

fn joined(v: &Value, key: &str, sep: &str) -> String {
    arr(v, key).iter().map(|x| show(Some(x))).collect::<Vec<_>>().join(sep)
}

/// `ticketLine`.
pub fn ticket_line(tk: &Value) -> String {
    let mut extra: Vec<String> = vec![];
    if t(tk, "feature") {
        extra.push("open feature".into());
    }
    if t(tk, "kind") {
        extra.push(sh(tk, "kind"));
    }
    if t(tk, "parentId") {
        extra.push(format!("in plan {}", sh(tk, "parentId")));
    }
    if len(tk, "needs") > 0 {
        extra.push(format!("needs {}", joined(tk, "needs", ", ")));
    }
    if len(tk, "tags") > 0 {
        extra.push(hash_tags(arr(tk, "tags")));
    }
    let more = if extra.is_empty() { String::new() } else { format!("  ({})", extra.join("; ")) };
    format!("{}  [{}]  {}{more}", sh(tk, "id"), state(tk), sh(tk, "title"))
}

/// When a Done ticket was finished, in local time.
pub fn done_at(tk: &Value) -> Option<String> {
    s(tk, "doneAt").filter(|at| s(tk, "status") == Some("done") && super::js::parse_iso(at).is_some()).map(super::js::local_time)
}

/// A line of a board's list: `ticket_line`, of a Done ticket with when it was finished.
pub fn listed_line(tk: &Value) -> String {
    format!("{}{}", ticket_line(tk), done_at(tk).map(|at| format!("  done {at}")).unwrap_or_default())
}

/// `ticketText`: one ticket with its comments.
pub fn ticket_text(tk: &Value, comments: &[Value], earlier: Option<(i64, String)>) -> String {
    let mut lines = vec![sh(tk, "title"), format!("id: {}", sh(tk, "id")), format!("status: {}", state(tk))];
    lines.extend(done_at(tk).map(|at| format!("done: {at}")));
    lines.push(format!("mode: {}", match get(tk, "mode") {
        None | Some(Value::Null) => "auto".into(),
        m => show(m),
    }));
    lines.extend(run_lines(tk));
    if t(tk, "jobId") {
        lines.push(format!("job: {} (created by this one-time job; see list_jobs)", sh(tk, "jobId")));
    }
    if t(tk, "scheduleId") {
        lines.push(format!("schedule: {} (created by this schedule; see list_schedules)", sh(tk, "scheduleId")));
    }
    if t(tk, "parentId") {
        let key = if t(tk, "planKey") { format!(" (key {})", sh(tk, "planKey")) } else { String::new() };
        lines.push(format!("plan: child of {}{key}", sh(tk, "parentId")));
    }
    if t(tk, "partOf") {
        lines.push(format!("part of: {} (get_family lists its whole family)", sh(tk, "partOf")));
    }
    if t(tk, "madeFrom") {
        lines.push(format!("asked for in the chat of: {}", sh(tk, "madeFrom")));
    }
    if len(tk, "dependsOn") > 0 {
        lines.push(format!("depends on: {}", joined(tk, "dependsOn", ", ")));
    }
    if len(tk, "needs") > 0 {
        let r = get(tk, "resources").filter(|r| !r.is_null());
        let now = match r {
            Some(r) if t(r, "holding") => " (in use by this ticket)".to_string(),
            Some(r) if len(r, "waitingFor") > 0 => format!(" (waiting for {})", joined(r, "waitingFor", ", ")),
            _ => String::new(),
        };
        lines.push(format!("needs: {}{now}", joined(tk, "needs", ", ")));
    }
    if len(tk, "tags") > 0 {
        lines.push(format!("tags: {}", joined(tk, "tags", ", ")));
    }
    if len(tk, "suggestedTags") > 0 {
        lines.push(format!("suggested tags (not kept yet): {}", joined(tk, "suggestedTags", ", ")));
    }
    for (key, label) in [("userWait", "waiting on the user"), ("branch", "branch"), ("prUrl", "pr"), ("lastActivity", "activity"), ("error", "error")] {
        if t(tk, key) {
            lines.push(format!("{label}: {}", sh(tk, key)));
        }
    }
    if let Some(plan) = plan_line(tk, ckanban_core::time::now_ms()) {
        lines.push(plan);
    }
    let own = tk.as_object().map(|o| ckanban_board::index::ticket::Tk::from_json(o.clone(), false));
    if let Some(form) = own.and_then(|o| ckanban_board::index::reply_here::form_text(&o, get(tk, "session"))) {
        lines.push(String::new());
        lines.push(form);
    }
    let body = s(tk, "body").map(trim).unwrap_or("");
    lines.push(String::new());
    lines.push(if body.is_empty() { "(no description)".into() } else { body.to_string() });
    if !comments.is_empty() {
        lines.push(String::new());
        lines.push(match earlier {
            Some((count, how)) if count != 0 => format!("Comments (the last {}; {count} earlier not shown: {how}):", comments.len()),
            _ => "Comments:".into(),
        });
        for c in comments {
            lines.push(format!("- {} ({}): {}", sh(c, "author"), sh(c, "at"), sh(c, "text")));
        }
    }
    lines.join("\n")
}

/// A ticket's model and effort from `runsOn` (`GET .../runs-on`): (value, whether it is only the default). A value the
/// board can't tell reads "unknown (...)".
fn run_values(r: &Value) -> [(String, bool); 2] {
    let model = s(r, "modelName").or(s(r, "model")).filter(|m| !m.is_empty());
    let none = get(r, "efforts").and_then(Value::as_array).is_some_and(Vec::is_empty) && !t(r, "effort");
    let effort = if none { Some("no effort levels") } else { s(r, "effort").filter(|e| !e.is_empty()) };
    [
        (model.unwrap_or("unknown (none is set, and the board can't tell the default)").to_string(), model.is_some() && t(r, "modelDefault")),
        (effort.unwrap_or("unknown (none is set, and the board can't tell the default)").to_string(), effort.is_some() && !none && t(r, "effortDefault")),
    ]
}

fn marked((value, default): &(String, bool)) -> String {
    if *default { format!("{value} (default)") } else { value.clone() }
}

/// get_ticket's two lines.
fn run_lines(tk: &Value) -> Vec<String> {
    let r = get(tk, "runsOn").unwrap_or(&Value::Null);
    if !r.is_object() {
        // Only what the ticket itself says is known.
        return ["model", "effort"].iter().map(|k| format!("{k}: {}", s(tk, k).filter(|v| !v.is_empty()).unwrap_or("unknown (none is set, and the board didn't say the default)"))).collect();
    }
    let [model, effort] = run_values(r);
    vec![format!("model: {}", marked(&model)), format!("effort: {}", marked(&effort))]
}

/// create_ticket's sentence for a task: "Runs on @claude, Opus 5.6 at xhigh (picked for this task)."
pub fn runs_on_text(tk: &Value) -> String {
    let r = get(tk, "runsOn").unwrap_or(&Value::Null);
    if !r.is_object() {
        return "The board didn't say which model and effort it runs on: get_ticket shows them.".into();
    }
    let [model, effort] = run_values(r);
    let has = |k: &str| arr(r, "picked").iter().any(|p| p.as_str() == Some(k));
    let picked = match (has("model"), has("effort")) {
        (true, true) => " (picked for this task)",
        (true, false) => " (model picked for this task)",
        (false, true) => " (effort picked for this task)",
        _ => "",
    };
    let at = if effort.0 == "no effort levels" { ", which has no effort levels".to_string() } else if effort.0.starts_with("unknown") { format!(", effort {}", effort.0) } else { format!(" at {}", marked(&effort)) };
    let model = if model.0.starts_with("unknown") { format!("model {}", model.0) } else { marked(&model) };
    format!("Runs on {}, {model}{at}{picked}.", sh(r, "who"))
}

/// The run plan (`runPlan`, from set_plan) in one line, counted like the card's progress line (web
/// `features/board/runPlan.ts`): done out of the steps not dropped; while the run works, the step on now (the doing
/// one, else the first to-do) and how long ago the list changed; once that run is over, how many were left open.
/// None with no plan or only dropped steps.
fn plan_line(tk: &Value, now: f64) -> Option<String> {
    let plan = get(tk, "runPlan").filter(|p| p.is_object())?;
    let kept: Vec<&Value> = arr(plan, "items").iter().filter(|i| s(i, "state") != Some("dropped")).collect();
    if kept.is_empty() {
        return None;
    }
    let done = kept.iter().filter(|i| s(i, "state") == Some("done")).count();
    let total = kept.len();
    // Live: the ticket's own run works now and wrote this list (not one left by an earlier run), as planLive does.
    let from = s(plan, "runStartedAt").filter(|x| !x.is_empty()).or(s(plan, "at")).unwrap_or("");
    let live = t(tk, "running") && s(tk, "runStartedAt").filter(|x| !x.is_empty()).is_none_or(|started| from >= started);
    if !live {
        let open = total - done;
        let left = if open > 0 { format!(", {open} left open") } else { String::new() };
        return Some(format!("Plan (run ended): {done} of {total} done{left}"));
    }
    let current = kept.iter().find(|i| s(i, "state") == Some("doing")).or(kept.iter().find(|i| s(i, "state") == Some("todo")));
    let now_on = current.map(|i| format!(", now: {}", sh(i, "text"))).unwrap_or_else(|| ", all done".into());
    let age = s(plan, "at").and_then(ckanban_core::time::parse_date).map(|at| {
        let m = ((now - at) / 60_000.0).floor().max(0.0) as i64;
        let ago = if m < 1 {
            "just now".to_string()
        } else if m < 60 {
            format!("{m} min ago")
        } else if m < 60 * 24 {
            format!("{} h ago", m / 60)
        } else {
            format!("{} d ago", m / 60 / 24)
        };
        format!(" (updated {ago})")
    });
    Some(format!("Plan: {done} of {total} done{now_on}{}", age.unwrap_or_default()))
}

/// `ticketListText`.
pub fn ticket_list_text(slug: &str, page: &Value, q: &super::client::ListQuery, more: impl Fn(&str) -> String, done_hint: &str) -> String {
    let query = q.query.as_deref().map(trim).filter(|x| !x.is_empty());
    let what = if query.is_some() {
        let words = query.map(|x| format!("\"{x}\"")).unwrap_or_default();
        format!("matching {words}{}", q.status.as_deref().map(|s| format!(" in {s}")).unwrap_or_else(|| " in any column".into()))
    } else if let Some(st) = q.status.as_deref() {
        format!("in {st}")
    } else {
        "open work (not Done)".into()
    };
    let tickets = arr(page, "tickets");
    let after = q.after.as_deref().map(|a| a.to_string());
    let mut lines: Vec<String> = vec![];
    if tickets.is_empty() {
        let none = if what == "open work (not Done)" { "open tickets (not Done)".to_string() } else { format!("tickets {what}") };
        lines.push(format!("Board {slug}: no {none}{}.", after.as_ref().map(|a| format!(" after {a}")).unwrap_or_default()));
    } else {
        let total = get(page, "total").and_then(Value::as_f64).unwrap_or(f64::NAN);
        let shown = if (tickets.len() as f64) < total { format!("{} of {}", tickets.len(), sh(page, "total")) } else { sh(page, "total") };
        lines.push(format!("Board {slug}, {what}, newest first: {shown}{}.", after.as_ref().map(|a| format!(" (after {a})")).unwrap_or_default()));
        lines.extend(tickets.iter().map(listed_line));
    }
    if let Some(next) = ts(page, "next") {
        lines.push(format!("More: {}.", more(next)));
    }
    let matched = get(page, "matched").and_then(Value::as_f64).unwrap_or(0.0);
    let total = get(page, "total").and_then(Value::as_f64).unwrap_or(f64::NAN);
    if matched != 0.0 && matched > total {
        lines.push(format!("{} tickets match; only the newest {} are listed: narrow the query or add a status.", sh(page, "matched"), sh(page, "total")));
    }
    if t(page, "doneLeft") {
        let n = get(page, "doneLeft").and_then(Value::as_f64).unwrap_or(0.0);
        lines.push(format!("{} Done ticket{} not listed: {done_hint}.", sh(page, "doneLeft"), if n == 1.0 { "" } else { "s" }));
    }
    lines.join("\n")
}

/// Claude's last result on a family member is cut to this many characters.
const FAMILY_RESULT_CHARS: usize = 400;

/// `familyLine`.
pub fn family_line(r: &Value) -> String {
    let depth = get(r, "depth").and_then(Value::as_f64).unwrap_or(0.0).max(0.0) as usize;
    let pad = "  ".repeat(depth);
    let result = squash_space(s(r, "result").unwrap_or(""));
    let result = trim(&result);
    let cut = if utf16_len(result) > FAMILY_RESULT_CHARS {
        format!("{}…", trim_end(&slice(result, 0, Some(FAMILY_RESULT_CHARS as isize))))
    } else {
        result.to_string()
    };
    let how = if t(r, "how") { format!(" ({})", sh(r, "how")) } else { " (top)".into() };
    let mut bits = vec![format!("{pad}- {} [{}]{how} {}", sh(r, "id"), sh(r, "status"), sh(r, "title"))];
    if t(r, "sessionId") {
        bits.push(format!("{pad}  session: {}", sh(r, "sessionId")));
    }
    if t(r, "prUrl") {
        bits.push(format!("{pad}  pr: {}", sh(r, "prUrl")));
    }
    if !cut.is_empty() {
        bits.push(format!("{pad}  last result: {cut}"));
    }
    bits.join("\n")
}

/// `profileList`.
pub fn profile_list(profiles: &[Value]) -> String {
    if profiles.is_empty() {
        return "No profiles yet; add one on the board first.".into();
    }
    let rows: Vec<String> = profiles.iter().map(|p| format!("  {}  ({}, {}{})", sh(p, "slug"), sh(p, "name"), sh(p, "path"), if s(p, "ofTeammate").is_some() { OWN_BOARD } else { "" })).collect();
    format!("Profiles:\n{}", rows.join("\n"))
}

/// What a teammate's own board is, said after its name wherever the boards are listed.
pub const OWN_BOARD: &str = "; a teammate's own board, for work that fits no other board; the user doesn't see it in the board menu";

/// `gatherText` in shared.ts.
pub fn gather_text(r: &Value) -> String {
    let mut parts = vec![];
    let gathered = arr(r, "gathered");
    parts.push(if gathered.is_empty() {
        "Gathered none.".to_string()
    } else {
        format!("Gathered {}:\n{}", gathered.len(), gathered.iter().map(|x| format!("- {}", ticket_line(x))).collect::<Vec<_>>().join("\n"))
    });
    if let Some(g) = get(r, "group").filter(|g| super::js::truthy(Some(g))) {
        parts.push(format!("New group: {}", ticket_line(g)));
    }
    let moved = arr(r, "movedUp");
    if !moved.is_empty() {
        let rows: Vec<String> = moved.iter().map(|m| format!("- {} \"{}\" under {}", sh(m, "id"), sh(m, "title"), sh(m, "to"))).collect();
        parts.push(format!("Moved up to stay 2 levels deep:\n{}", rows.join("\n")));
    }
    for (key, head) in [("skipped", "Skipped"), ("kept", "Kept their card")] {
        let xs = arr(r, key);
        if !xs.is_empty() {
            let rows: Vec<String> = xs.iter().map(|x| format!("- {}: {}", sh(x, "id"), sh(x, "reason"))).collect();
            parts.push(format!("{head} {}:\n{}", xs.len(), rows.join("\n")));
        }
    }
    parts.join("\n\n")
}

/// `deviceTakeText`.
pub fn device_take_text(r: &Value) -> String {
    let names = arr(r, "names").iter().map(|x| show(Some(x))).collect::<Vec<_>>().join(", ");
    if t(r, "ok") {
        return format!("You have {names} now. Use it, then let go with release_devices as soon as you are done, so the next ticket can have it.");
    }
    let who = arr(r, "usedBy")
        .iter()
        .map(|u| {
            let name = match get(u, "title") {
                None | Some(Value::Null) => sh(u, "id"),
                x => show(x),
            };
            let slug = if t(u, "slug") { format!(" ({})", sh(u, "slug")) } else { String::new() };
            format!("\"{name}\"{slug}")
        })
        .collect::<Vec<_>>()
        .join(", ");
    let holder = if who.is_empty() { "other tickets are ahead of you".to_string() } else { format!("{who} has it") };
    format!(
        "Still waiting for {names}: {holder}; you are #{} in line and keep that place. Do other work that doesn't need it if there is some, then call take_devices again with the same names (each call waits up to 4 minutes).",
        sh(r, "place")
    )
}

/// `bugReportText`.
pub fn bug_report_text(r: &Value) -> String {
    if r.get("preview") == Some(&Value::Bool(true)) {
        // `unseen`: asked to publish ticket parts no preview had shown.
        let next = if r.get("unseen") == Some(&Value::Bool(true)) { "\n\nThe ticket's parts in it had not been previewed yet. Show the user this text, wait for a yes, then send the same again." } else { "" };
        return format!("Nothing was sent. This would be public on GitHub:\n\n{}\n\n{}{next}", sh(r, "title"), sh(r, "body"));
    }
    let n = len(r, "screenshots");
    let shots = if n > 0 {
        format!("\n{n} screenshot(s) from the ticket were not uploaded; ask the user to drag them into a comment on the issue.")
    } else {
        String::new()
    };
    if t(r, "url") {
        return format!("Created {}{shots}", sh(r, "url"));
    }
    format!(
        "Could not create the issue: {}\nOpen this link to file it in the browser instead (title and body are prefilled):\n{}{shots}",
        sh(r, "error"),
        sh(r, "fallbackUrl")
    )
}

/// `messageResultText` in shared.ts (notify_user's answer).
pub fn message_result_text(r: &Value) -> String {
    if t(r, "helper") {
        return "Passed on: the teammate that watches the alerts tells the user (at once when it is urgent, else in its next summary). It is logged on the ticket.".into();
    }
    let reason = s(r, "reason");
    if reason == Some("off") {
        return "Not sent: the user turned off \"Messages from a teammate\" in the board's notification settings.".into();
    }
    if reason == Some("tracking") {
        return "Not sent: this ticket is on Tracking only, so a message alone doesn't reach the user. If they must act, ask them at the end of your reply (ask_questions, or status \"questions\"): that shows and alerts by itself, and tracking stays on.".into();
    }
    if reason == Some("snoozed") {
        return "Kept for later: the user snoozed this ticket, so they are told when the snooze ends. Only an urgent message (urgent: true) reaches them before; use it when harm grows while it waits.".into();
    }
    if t(r, "urgent") {
        return urgent_result_text(r);
    }
    let on_screen = get(r, "onScreen").and_then(Value::as_f64);
    if reason == Some("on-screen") {
        let devices = if on_screen == Some(1.0) { "1 device".to_string() } else { format!("{} devices", sh(r, "onScreen")) };
        return format!("Not sent: the user has the board open on screen right now ({devices}), so they can see the ticket.");
    }
    if !t(r, "delivered") {
        return if t(r, "error") {
            format!("Not sent: {}.", sh(r, "error"))
        } else {
            "Not sent: the user hasn't set up any notifications (no phone or browser, webhook or Mac banner).".into()
        };
    }
    let mut wher = vec![];
    if t(r, "devices") {
        let d = get(r, "devices").and_then(Value::as_f64);
        wher.push(if d == Some(1.0) { "1 phone or browser".to_string() } else { format!("{} phones or browsers", sh(r, "devices")) });
    }
    if t(r, "webhook") {
        wher.push("the webhook".into());
    }
    if t(r, "banner") {
        wher.push("the Mac banner".into());
    }
    let skipped = if t(r, "onScreen") { format!(" Skipped {} where the board is on screen.", sh(r, "onScreen")) } else { String::new() };
    let failed = if t(r, "error") { format!(" One channel failed: {}.", sh(r, "error")) } else { String::new() };
    format!("Sent to {}. It is logged on the ticket.{skipped}{failed}", wher.join(", "))
}

/// An urgent notify_user's answer: where the board sent it, or why not.
fn urgent_result_text(r: &Value) -> String {
    if s(r, "reason") == Some("night") {
        return format!("Held until {} (night): the user didn't allow urgent alerts at night, so it goes out when the night ends. It is logged on the ticket.", sh(r, "heldUntilClock"));
    }
    if !t(r, "delivered") {
        let why = if t(r, "error") { sh(r, "error") } else { "no phone set up (no phone push, webhook or Mac banner)".into() };
        return format!("Not sent: {why}. It is logged on the ticket.");
    }
    let n = |k: &str| get(r, k).and_then(Value::as_f64).unwrap_or(0.0);
    let mut wher: Vec<String> = Vec::new();
    if n("phones") > 0.0 {
        wher.push(if n("phones") == 1.0 { "1 phone".into() } else { format!("{} phones", sh(r, "phones")) });
    }
    if n("macBrowser") > 0.0 {
        wher.push("the browser on this Mac".into());
    }
    if t(r, "banner") {
        wher.push("the Mac banner".into());
    }
    if t(r, "webhook") {
        wher.push("the webhook".into());
    }
    let places = match wher.len() {
        0 => "the user's devices".to_string(),
        1 => wher.remove(0),
        k => format!("{} and {}", wher[..k - 1].join(", "), wher[k - 1]),
    };
    let failed = if t(r, "error") { format!(" One channel failed: {}.", sh(r, "error")) } else { String::new() };
    format!("Sent to {places}. It is logged on the ticket.{failed}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn urgent_answers_say_where_it_went_or_why_not() {
        let sent = json!({ "urgent": true, "delivered": true, "phones": 1, "macBrowser": 0, "banner": true, "webhook": false, "error": null });
        assert_eq!(message_result_text(&sent), "Sent to 1 phone and the Mac banner. It is logged on the ticket.");
        let two = json!({ "urgent": true, "delivered": true, "phones": 2, "banner": false, "webhook": true, "error": null });
        assert_eq!(message_result_text(&two), "Sent to 2 phones and the webhook. It is logged on the ticket.");
        let none = json!({ "urgent": true, "delivered": false, "phones": 0, "banner": false, "webhook": false, "error": null });
        assert_eq!(message_result_text(&none), "Not sent: no phone set up (no phone push, webhook or Mac banner). It is logged on the ticket.");
        let night = json!({ "urgent": true, "delivered": false, "reason": "night", "heldUntilClock": "07:00" });
        assert_eq!(message_result_text(&night), "Held until 07:00 (night): the user didn't allow urgent alerts at night, so it goes out when the night ends. It is logged on the ticket.");
    }

    #[test]
    fn ticket_lines() {
        let tk = json!({"id": "t_1", "title": "Do it", "status": "backlog", "outcome": "done", "important": true, "kind": "build", "needs": ["a", "b"], "tags": ["post"]});
        assert_eq!(ticket_line(&tk), "t_1  [backlog, done]  Do it  (build; needs a, b; #post)");
        let running = json!({"id": "t_2", "title": "X", "status": "in_progress", "running": true, "attention": {"kind": "questions"}});
        assert_eq!(ticket_line(&running), "t_2  [in_progress, running]  X");
    }

    #[test]
    fn plan_lines() {
        let now = ckanban_core::time::parse_date("2026-12-13T10:02:30.000Z").unwrap();
        let items = json!([
            {"text": "Read", "state": "done"}, {"text": "Build", "state": "done"}, {"text": "Old", "state": "dropped"},
            {"text": "Test", "state": "done"}, {"text": "Write the card line", "state": "todo"}, {"text": "Land", "state": "todo"},
            {"text": "Report", "state": "todo"}, {"text": "Fix", "state": "doing"}
        ]);
        let plan = json!({"items": items, "at": "2026-12-13T10:00:00.000Z", "runStartedAt": "2026-12-13T09:00:00.000Z"});
        let live = json!({"running": true, "runStartedAt": "2026-12-13T09:00:00.000Z", "runPlan": plan});
        assert_eq!(plan_line(&live, now).as_deref(), Some("Plan: 3 of 7 done, now: Fix (updated 2 min ago)"));
        // No doing step: the first to-do; ticket text carries it.
        let todo = json!({"items": [{"text": "A", "state": "done"}, {"text": "B", "state": "todo"}], "at": "2026-12-13T10:02:10.000Z", "runStartedAt": null});
        assert_eq!(plan_line(&json!({"running": true, "runStartedAt": null, "runPlan": todo}), now).as_deref(), Some("Plan: 1 of 2 done, now: B (updated just now)"));
        // The run stopped, or a newer run hasn't written its own list yet: ended.
        let stopped = json!({"running": false, "runStartedAt": "2026-12-13T09:00:00.000Z", "runPlan": plan});
        assert_eq!(plan_line(&stopped, now).as_deref(), Some("Plan (run ended): 3 of 7 done, 4 left open"));
        let newer = json!({"running": true, "runStartedAt": "2026-12-13T10:01:00.000Z", "runPlan": plan});
        assert_eq!(plan_line(&newer, now).as_deref(), Some("Plan (run ended): 3 of 7 done, 4 left open"));
        let all = json!({"items": [{"text": "A", "state": "done"}], "at": "2026-12-13T10:00:00.000Z"});
        assert_eq!(plan_line(&json!({"runPlan": all}), now).as_deref(), Some("Plan (run ended): 1 of 1 done"));
        // No plan, a null plan or only dropped steps: no line.
        assert_eq!(plan_line(&json!({}), now), None);
        assert_eq!(plan_line(&json!({"runPlan": null}), now), None);
        assert_eq!(plan_line(&json!({"runPlan": {"items": [{"text": "A", "state": "dropped"}], "at": ""}}), now), None);
        let page = ticket_text(&json!({"id": "t_1", "title": "T", "status": "in_progress", "running": true, "runPlan": plan}), &[], None);
        assert!(page.contains("\nPlan: 3 of 7 done, now: Fix (updated "), "{page}");
        assert!(!ticket_text(&json!({"id": "t_1", "title": "T", "status": "backlog"}), &[], None).contains("Plan"));
    }

    #[test]
    fn family_cut() {
        let long = "word ".repeat(100);
        let line = family_line(&json!({"id": "t", "status": "done", "depth": 1, "how": null, "title": "T", "result": long}));
        assert!(line.starts_with("  - t [done] (top) T\n    last result: word"));
        assert!(line.ends_with("word…"));
    }

    #[test]
    fn gather() {
        assert_eq!(gather_text(&json!({"gathered": [], "movedUp": [], "skipped": [{"id": "x", "reason": "r"}], "group": null})), "Gathered none.\n\nSkipped 1:\n- x: r");
    }
}

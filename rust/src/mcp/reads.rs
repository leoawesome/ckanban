//! Reading what the board shows elsewhere: automations, a ticket's output files and changes, plan usage and today's
//! spend, and the huddle list. None of these change anything; remote agents don't get them (`super::REMOTE_ALLOWED`).

use serde_json::Value;

use super::client::{R, err};
use super::js::{self, arr, get, s, sh, t, trim};
use super::{Ctx, opt_str, req_str};

/// About how much text one answer holds (characters); the rest is read with `from`.
const PAGE_CHARS: usize = 40_000;
/// Output files listed at most; the rest are counted.
const MAX_FILES: usize = 200;
/// Huddles `list_huddles` with `all` or a ticket shows when no limit is given, and at most.
const HUDDLES: usize = 20;
const MAX_HUDDLES: usize = 100;

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "list_automations" => list_automations(a, cx).await,
        "list_ticket_files" => list_ticket_files(a, cx).await,
        "read_ticket_file" => read_ticket_file(a, cx).await,
        "get_ticket_changes" => get_ticket_changes(a, cx).await,
        "get_usage" => get_usage(cx).await,
        "list_huddles" => list_huddles(a, cx).await,
        _ => return None,
    })
}

fn num(v: &Value, key: &str) -> f64 {
    get(v, key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn time_or(v: &Value, key: &str, none: &str) -> String {
    if t(v, key) { js::local_time_of(get(v, key)) } else { none.to_string() }
}

/// The lines of `text` from line `from` (1 is the first), about `PAGE_CHARS` of them, and how to read on.
fn page(text: &str, from: Option<f64>) -> R<String> {
    let from = from.filter(|n| *n >= 1.0).map_or(1, |n| n as usize);
    let lines: Vec<&str> = text.lines().collect();
    if from > lines.len().max(1) {
        return err(format!("from is past the end: there are {} lines", lines.len()));
    }
    let (mut out, mut size, mut next) = (Vec::new(), 0, from);
    for line in &lines[(from - 1).min(lines.len())..] {
        let len = line.chars().count();
        if size + len > PAGE_CHARS {
            if out.is_empty() {
                out.push(format!("{} [line cut: it has {len} characters]", line.chars().take(PAGE_CHARS).collect::<String>()));
                next += 1;
            }
            break;
        }
        size += len + 1;
        out.push((*line).to_string());
        next += 1;
    }
    let body = out.join("\n");
    Ok(if next <= lines.len() { format!("{body}\n\nMore: {} lines in all; call again with from: {next}", lines.len()) } else { body })
}

// ---- Automations ----

pub(super) fn automation_line(l: &Value) -> String {
    let mut bits = vec![format!("{}  [{}]  {}: every {} min", sh(l, "id"), if t(l, "enabled") { "on" } else { "off" }, sh(l, "name"), sh(l, "everyMinutes"))];
    bits.push(format!("last checked {}", time_or(l, "lastCheckedAt", "never")));
    if t(l, "lastFiredAt") {
        bits.push(format!("last found something new {}", js::local_time_of(get(l, "lastFiredAt"))));
    }
    if t(l, "lastError") {
        bits.push(format!("last check failed: {}", sh(l, "lastError")));
    }
    bits.extend(arr(l, "problems").iter().map(|p| js::show(Some(p))));
    if t(l, "partOf") {
        bits.push(format!("each ticket is a task of {}", sh(l, "partOf")));
    }
    bits.join("; ")
}

fn automation_text(l: &Value) -> String {
    let mut lines = vec![automation_line(l), format!("new tickets go to: {}; start by themselves: {}", sh(l, "column"), if t(l, "autoStart") { "yes" } else { "no" })];
    let uses: Vec<String> = arr(l, "passViews").iter().map(|p| sh(p, "name")).collect();
    if !uses.is_empty() {
        lines.push(format!("connections: {}", uses.join(", ")));
    }
    let items = arr(l, "lastItems");
    if !items.is_empty() {
        lines.push("last items:".into());
        for i in items {
            let ticket = if t(i, "ticketId") { format!(" ({})", sh(i, "ticketId")) } else { String::new() };
            lines.push(format!("- [{}] {}{ticket}", sh(i, "state"), sh(i, "title")));
        }
    }
    for (key, label) in [("instructions", "instructions"), ("script", "check script")] {
        if let Some(v) = s(l, key).filter(|v| !trim(v).is_empty()) {
            lines.push(format!("\n{label}:\n{}", trim(v)));
        }
    }
    lines.join("\n")
}

async fn list_automations(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    // Automations are made by hand, a few per board: the whole list is small.
    let all = cx.client.list_automations(&slug).await?;
    let all = all.as_array().cloned().unwrap_or_default();
    if let Some(id) = opt_str(a, "id") {
        return match all.iter().find(|l| s(l, "id") == Some(trim(id))) {
            Some(l) => Ok(automation_text(l)),
            None => err(format!("automation {} not found on board {slug}", trim(id))),
        };
    }
    if all.is_empty() {
        return Ok(format!("No automations on board {slug}."));
    }
    Ok(all.iter().map(automation_line).collect::<Vec<_>>().join("\n"))
}

// ---- A ticket's files and changes ----

async fn list_ticket_files(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    let files = cx.client.ticket_outputs(&slug, id).await?;
    let files = files.as_array().cloned().unwrap_or_default();
    if files.is_empty() {
        return Ok(format!("{id} has no output files."));
    }
    let mut lines: Vec<String> = files.iter().take(MAX_FILES).map(|f| format!("{}  ({} bytes, {})", sh(f, "name"), sh(f, "size"), js::local_time_of(get(f, "updatedAt")))).collect();
    if files.len() > MAX_FILES {
        lines.push(format!("...and {} older files", files.len() - MAX_FILES));
    }
    Ok(lines.join("\n"))
}

async fn read_ticket_file(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let (id, name) = (req_str(a, "id")?, trim(req_str(a, "name")?));
    let tk = cx.client.get_ticket(&slug, id).await?;
    let missing = || err(format!("{id} has no output file \"{name}\" (list_ticket_files lists them)"));
    // The route also looks in the project folder: the full path, and the check on what it found, keep this to outputs.
    let Some(dir) = s(&tk, "outputDir").filter(|d| !d.is_empty()) else { return missing() };
    if name.starts_with('/') || name.split('/').any(|p| p == "..") {
        return missing();
    }
    let f = cx.client.ticket_file(&slug, id, &format!("{dir}/{name}")).await?;
    if s(&f, "root") != Some("outputs") {
        return missing();
    }
    match s(&f, "content") {
        Some(text) => page(text, js::num(a, "from")),
        None => {
            let why = if t(&f, "tooLarge") { "it is too large" } else { "it isn't a text file" };
            Ok(format!("{name} can't be shown as text: {why} ({} bytes). It is at {dir}/{name}", sh(&f, "size")))
        }
    }
}

fn change_line(f: &Value) -> String {
    let from = if t(f, "oldPath") { format!(" (was {})", sh(f, "oldPath")) } else { String::new() };
    let size = if t(f, "binary") { "not text".to_string() } else { format!("+{} -{}", sh(f, "additions"), sh(f, "deletions")) };
    format!("{} {}{from}  {size}", sh(f, "status"), sh(f, "path"))
}

fn patch_text(f: &Value) -> String {
    let mut out = vec![];
    for h in arr(f, "hunks") {
        out.push(sh(h, "header"));
        for l in arr(h, "lines") {
            let mark = match s(l, "type") {
                Some("add") => "+",
                Some("del") => "-",
                _ => " ",
            };
            out.push(format!("{mark}{}", sh(l, "text")));
        }
    }
    if t(f, "tooLarge") || t(f, "more") {
        out.push("(the board doesn't show the rest: too many lines)".into());
    }
    out.join("\n")
}

async fn get_ticket_changes(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    let d = cx.client.ticket_diff(&slug, id).await?;
    let files = arr(&d, "files");
    if let Some(path) = opt_str(a, "path").map(trim) {
        let Some(f) = files.iter().find(|f| s(f, "path") == Some(path)) else {
            return err(format!("{id} didn't change \"{path}\" (leave path out to list what it changed)"));
        };
        return page(&format!("{}\n{}", change_line(f), patch_text(f)), js::num(a, "from"));
    }
    let mut lines = vec![];
    if t(&d, "note") {
        lines.push(sh(&d, "note"));
    }
    if files.is_empty() {
        lines.push(format!("{id} has no changed files."));
        return Ok(lines.join("\n"));
    }
    lines.push(format!("{} changed files, +{} -{} (pass path to read one):", files.len(), sh(&d, "additions"), sh(&d, "deletions")));
    lines.extend(files.iter().map(change_line));
    if t(&d, "moreFiles") {
        lines.push(format!("...and {} more files", sh(&d, "moreFiles")));
    }
    Ok(lines.join("\n"))
}

// ---- Usage ----

fn usage_text(u: &Value, spend: &Value) -> String {
    let mut lines = vec![];
    let windows = arr(u, "windows");
    if windows.is_empty() {
        lines.push(format!("Claude plan usage isn't known: {}", s(u, "error").unwrap_or("no numbers yet")));
    } else {
        lines.push(format!("Claude plan usage (checked {}):", time_or(u, "fetchedAt", "at an unknown time")));
        for w in windows {
            lines.push(format!("- {}: {}% used, resets {}", sh(w, "label"), sh(w, "percent"), time_or(w, "resetsAt", "at an unknown time")));
        }
        if t(u, "stale") {
            lines.push(format!("These are the last good numbers; a newer check failed: {}", sh(u, "error")));
        }
    }
    lines.push(format!("\nSpend today on all boards, at API prices: ${:.2}", num(spend, "costUsd")));
    lines.extend(arr(spend, "boards").iter().filter(|b| num(b, "costUsd") > 0.0).map(|b| format!("- {}: ${:.2}", sh(b, "name"), num(b, "costUsd"))));
    lines.join("\n")
}

async fn get_usage(cx: &Ctx) -> R<String> {
    let u = cx.client.plan_usage().await?;
    let spend = cx.client.today_spend().await?;
    Ok(usage_text(&u, &spend))
}

// ---- Huddles ----

fn huddle_line(h: &Value) -> String {
    let topic = [s(h, "topic"), s(h, "hostTitle")].into_iter().flatten().find(|x| !trim(x).is_empty()).unwrap_or("(no topic)");
    let first = trim(topic).lines().next().unwrap_or("");
    let short: String = first.chars().take(120).collect();
    let dots = if first.chars().count() > 120 { "..." } else { "" };
    let people: Vec<String> = arr(h, "participants").iter().map(|p| format!("@{}", sh(p, "handle"))).collect();
    let open = arr(h, "findings").iter().filter(|f| s(f, "status") == Some("open")).count();
    let findings = if open > 0 { format!("; {open} open findings") } else { String::new() };
    format!("{}  [{}]  {short}{dots}; on {}; started {}; {}{findings}", sh(h, "id"), sh(h, "status"), sh(h, "hostTicket"), time_or(h, "createdAt", "at an unknown time"), people.join(", "))
}

async fn list_huddles(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let ticket = opt_str(a, "ticket").map(trim);
    let open = ticket.is_none() && !js::is_true(a, "all");
    let limit = js::num(a, "limit").filter(|n| *n >= 1.0).map_or(HUDDLES, |n| (n as usize).min(MAX_HUDDLES));
    // One more than shown tells whether there are older ones.
    let rows = cx.client.list_huddles(&slug, ticket, open, limit + 1).await?;
    let rows = rows.as_array().cloned().unwrap_or_default();
    if rows.is_empty() {
        return Ok(match ticket {
            Some(id) => format!("No huddles on {id}."),
            None if open => format!("No open huddles on board {slug} (all: true lists closed ones too)."),
            None => format!("No huddles on board {slug}."),
        });
    }
    let mut lines: Vec<String> = rows.iter().rev().take(limit).map(huddle_line).collect();
    if rows.len() > limit {
        lines.push(if limit < MAX_HUDDLES { format!("There are older ones: raise limit (at most {MAX_HUDDLES}) or pass ticket.") } else { "There are older ones: pass ticket to find them.".into() });
    }
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn long_text_comes_in_pages() {
        assert_eq!(page("a\nb", None).unwrap(), "a\nb");
        assert_eq!(page("", None).unwrap(), "");
        assert_eq!(page("a\nb", Some(2.0)).unwrap(), "b");
        assert!(page("a\nb", Some(3.0)).is_err());
        let long = vec!["x".repeat(999); 50].join("\n");
        let first = page(&long, None).unwrap();
        assert!(first.ends_with("More: 50 lines in all; call again with from: 41"), "{}", &first[first.len() - 80..]);
        assert_eq!(page(&long, Some(41.0)).unwrap().lines().count(), 10);
        // One line over the limit is cut and passed, so reading on always moves forward.
        let wide = format!("{}\nend", "é".repeat(PAGE_CHARS + 5));
        assert!(page(&wide, None).unwrap().ends_with("call again with from: 2"));
    }

    #[test]
    fn usage_says_when_numbers_are_missing_or_old() {
        let spend = json!({ "costUsd": 1.239, "boards": [{ "name": "A", "costUsd": 1.239 }, { "name": "B", "costUsd": 0 }] });
        let none = usage_text(&json!({ "error": "Token expired" }), &spend);
        assert!(none.starts_with("Claude plan usage isn't known: Token expired") && none.contains("- A: $1.24") && !none.contains("- B"), "{none}");
        let old = usage_text(&json!({ "windows": [{ "label": "Week", "percent": 41, "resetsAt": null }], "stale": true, "error": "offline" }), &spend);
        assert!(old.contains("- Week: 41% used, resets at an unknown time") && old.contains("a newer check failed: offline"), "{old}");
    }

    #[test]
    fn a_change_reads_as_a_patch() {
        let f = json!({ "path": "b.txt", "oldPath": "a.txt", "status": "R", "additions": 1, "deletions": 1, "hunks": [{ "header": "@@ -1 +1 @@", "lines": [{ "type": "del", "text": "x" }, { "type": "add", "text": "y" }] }] });
        assert_eq!(change_line(&f), "R b.txt (was a.txt)  +1 -1");
        assert_eq!(patch_text(&f), "@@ -1 +1 @@\n-x\n+y");
    }
}

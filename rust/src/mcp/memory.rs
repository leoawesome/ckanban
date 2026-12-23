//! What the board remembers: `open_memory` reads it and `change_memory` changes it, from any run, meeting seat or chat
//! that works now (`crate::identify`); each change can be taken back.

use serde_json::{Map, Value, json};

use super::client::{R, err};
use super::js::{arr, get, s, sh};
use super::{Ctx, opt_str, req_str};

/// Lines a search shows at most.
const FOUND: usize = 60;

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "open_memory" => open_memory(a, cx).await,
        "change_memory" => change_memory(a, cx).await,
        _ => return None,
    })
}

fn place(v: &Value) -> &'static str {
    if s(v, "scope") == Some("all") { ", for all boards" } else { "" }
}

/// Said after a rule is saved: an older "ask first" line in a ticket or a skill wins over a newer rule, so the old line
/// has to change too. These words were tried on a made-up board; shorter ones freed more than the user had said.
async fn old_lines_too(slug: &str, rule: &Value, cx: &Ctx) -> String {
    let place = if s(rule, "scope") == Some("all") {
        "each board this touches".to_string()
    } else {
        // The rule is saved by now, so a failed look at the boards doesn't fail the answer.
        let boards = cx.client.list_profiles().await.unwrap_or_default();
        let path = boards.as_array().into_iter().flatten().find(|p| s(p, "slug") == Some(slug)).and_then(|p| s(p, "path"));
        path.filter(|p| !p.is_empty()).unwrap_or("the board's folder").to_string()
    };
    format!(
        " If this changes something the user said before, older lines that say the opposite still win in a ticket or skill. Change them too: the instructions and skills in {place}, its schedules and its open tickets. Change only what the user's words clearly cover, keep every other limit, and ask about a line you are unsure of. Name what you changed."
    )
}

async fn open_memory(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    if super::js::is_true(a, "changes") {
        let m = cx.client.memory_changes(&slug).await?;
        let line = |c: &Value| {
            let undone = if super::js::t(c, "undoneAt") { ", taken back" } else { "" };
            format!("[{}] {} ({}{undone}): {}", sh(c, "id"), sh(c, "kind"), s(c, "at").unwrap_or("").chars().take(10).collect::<String>(), sh(c, "text"))
        };
        let list: Vec<String> = arr(&m, "changes").iter().take(FOUND).map(line).collect();
        return Ok(if list.is_empty() { "Nothing changed in the memory yet.".into() } else { format!("{}\nTake one back with change_memory, action undo and its id.", list.join("\n")) });
    }
    if let Some(id) = opt_str(a, "id") {
        let id = id.trim().trim_matches(['[', ']']);
        let f = cx.client.memory(&slug, Some(id), &cx.caller()).await?;
        if s(&f, "kind") == Some("claude") {
            return Ok(format!("{} (from Claude's own memory of this project, read only; a fact of the board is newer when the two differ)\n\n{}", sh(&f, "title"), sh(&f, "text")));
        }
        let date = s(&f, "date").map(|d| format!(", {d}")).unwrap_or_default();
        return Ok(format!("{} ({}{}{date})\n\n{}", sh(&f, "title"), sh(&f, "topic"), place(&f), sh(&f, "text")));
    }
    let m = cx.client.memory(&slug, None, &cx.caller()).await?;
    let words: Vec<String> = opt_str(a, "query").unwrap_or("").to_lowercase().split_whitespace().map(str::to_string).collect();
    let mut found: Vec<String> = Vec::new();
    for list in ["rules", "facts", "claude"] {
        for v in arr(&m, list) {
            let all = ["topic", "title", "text", "about"].iter().filter_map(|k| s(v, k)).collect::<Vec<_>>().join(" ").to_lowercase();
            if !words.iter().all(|w| all.contains(w.as_str())) {
                continue;
            }
            found.push(match list {
                "rules" => format!("[{}] Rule{}: {}", sh(v, "id"), place(v), sh(v, "text")),
                "facts" => format!("[{}] {}{}: {}", sh(v, "id"), sh(v, "topic"), place(v), sh(v, "title")),
                _ => format!("[{}] Claude's own memory: {}", sh(v, "id"), sh(v, "title")),
            });
        }
    }
    if found.is_empty() {
        return Ok("Nothing in the memory matches.".into());
    }
    let more = found.len().saturating_sub(FOUND);
    found.truncate(FOUND);
    let rest = if more > 0 { format!("\n{more} more; search with other words to see them.") } else { String::new() };
    Ok(format!("{}{rest}\nOpen one by its id to read it whole.", found.join("\n")))
}

async fn change_memory(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let board = slug.as_str();
    let action = req_str(a, "action")?;
    if action == "clean" {
        cx.client.memory_history(board, "clean", &cx.caller()).await?;
        return Ok("The clean-up started: a teammate merges and shortens the memory in the background. open_memory with changes: true shows what it did; each change can be taken back.".into());
    }
    if matches!(action, "undo" | "redo") {
        let id = req_str(a, "id")?.trim();
        cx.client.memory_history(board, &format!("changes/{}/{action}", super::js::enc(id)), &cx.caller()).await?;
        return Ok(if action == "undo" { "Took that change back.".into() } else { "Put that change in again.".into() });
    }
    let id = match action {
        "add" => None,
        "edit" | "forget" => Some(req_str(a, "id")?.trim().trim_matches(['[', ']'])),
        _ => return err("action must be add, edit, forget, clean, undo or redo"),
    };
    let mut body = Map::new();
    if action != "forget" {
        for k in ["kind", "text", "title", "topic", "scope"] {
            if let Some(v) = get(a, k).filter(|v| !v.is_null()) {
                body.insert(k.into(), v.clone());
            }
        }
        if action == "add" && !body.contains_key("kind") {
            return err("kind is required: rule (how to work) or fact (what is true)");
        }
    }
    let method = match action {
        "add" => "POST",
        "edit" => "PUT",
        _ => "DELETE",
    };
    let r = cx.client.change_memory(method, board, id, (action != "forget").then(|| json!(body)).as_ref(), &cx.caller()).await?;
    let what = if s(&r, "kind") == Some("rule") { format!("rule{}: {}", place(&r), sh(&r, "text")) } else { format!("fact{}: {} | {}", place(&r), sh(&r, "topic"), sh(&r, "title")) };
    let moved: Vec<&str> = arr(&r, "moved").iter().filter_map(Value::as_str).collect();
    let moved = if moved.is_empty() { String::new() } else { format!("\nThere were more than 30 rules, so the oldest became a fact: {}. Tell the user.", moved.join("; ")) };
    let old = if action != "forget" && s(&r, "kind") == Some("rule") { old_lines_too(board, &r, cx).await } else { String::new() };
    Ok(match action {
        "add" => format!("Saved as a {what} [{}]. Every teammate gets it from the next reply on; the user can undo it on the Memory page.{moved}{old}", sh(&r, "id")),
        "edit" => format!("Changed to a {what} [{}]. The user can undo it on the Memory page.{moved}{old}", sh(&r, "id")),
        _ => format!("Forgotten, a {what}. The user can bring it back on the Memory page."),
    })
}

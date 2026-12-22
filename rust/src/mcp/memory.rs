//! What the board remembers: `open_memory` reads it (any run, meeting seat or chat), `change_memory` changes it. The
//! board lets only a reply to a message the user typed change it (`board_mode.rs`), whatever this process says.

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

async fn open_memory(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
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
    let Some(board) = cx.run_profile().or_else(|| cx.quick_chat().map(|q| q.0)).filter(|_| cx.can_change_memory()) else {
        return err("Only a reply in a board chat can change the memory, when the user asked for it in a message they typed.");
    };
    if opt_str(a, "profile").is_some_and(|p| p != board) {
        return err("Change only the memory of this chat's board (scope \"all\" is for every board).");
    }
    let action = req_str(a, "action")?;
    let id = match action {
        "add" => None,
        "edit" | "forget" => Some(req_str(a, "id")?.trim().trim_matches(['[', ']'])),
        _ => return err("action must be add, edit or forget"),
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
    let r = cx.client.change_memory(method, board, id, (action != "forget").then(|| json!(body)).as_ref(), &cx.caller(), cx.env.get("CKANBAN_TEAM_TOKEN")).await?;
    let what = if s(&r, "kind") == Some("rule") { format!("rule{}: {}", place(&r), sh(&r, "text")) } else { format!("fact{}: {} | {}", place(&r), sh(&r, "topic"), sh(&r, "title")) };
    let moved: Vec<&str> = arr(&r, "moved").iter().filter_map(Value::as_str).collect();
    let moved = if moved.is_empty() { String::new() } else { format!("\nThere were more than 30 rules, so the oldest became a fact: {}. Tell the user.", moved.join("; ")) };
    Ok(match action {
        "add" => format!("Saved as a {what} [{}]. Every teammate gets it from the next reply on; the user can undo it on the Memory page.{moved}", sh(&r, "id")),
        "edit" => format!("Changed to a {what} [{}]. The user can undo it on the Memory page.{moved}", sh(&r, "id")),
        _ => format!("Forgotten, a {what}. The user can bring it back on the Memory page."),
    })
}

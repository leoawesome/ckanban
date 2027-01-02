//! `/api/chat-page...` in board mode, after the board's gate (`answer_chatpage` in `rust/src/board_mode.rs`: Host,
//! Origin, JSON body type, and that a chat is read and written by the user alone).

use std::sync::Arc;

use serde_json::{Value, json};

use super::{ChatPage, Fail, search::MESSAGES};
use crate::index::routes::param;

pub fn claims(parts: &[String]) -> bool {
    parts.first().is_some_and(|p| p == "chat-page")
}

/// A chat's text and everything done in it is the user's alone; the settings and the ticket list follow the board's rule.
/// `answer`, `send-file`, `questions` (of one chat), `trips`, `cards`, `sends` and a send's `report` are the teammate's own
/// calls, from its reply; a trip's Stop and Try again are the user's, and so is every press on a card.
pub fn private(parts: &[String]) -> bool {
    parts.get(1).is_some_and(|p| p == "questions" || p == "chats" && !from_reply(parts))
}

pub fn from_reply(parts: &[String]) -> bool {
    parts.get(1).is_some_and(|p| p == "chats") && (parts.get(3).is_some_and(|p| p == "answer" || p == "decide" || p == "send-file" || p == "questions") || parts.len() == 4 && matches!(parts[3].as_str(), "trips" | "cards" | "sends") || parts.get(3).is_some_and(|p| p == "sends") && (parts.len() == 5 && parts[4] == "check" || parts.len() == 6 && parts[5] == "report"))
}

/// A teammate writes to another one, from its reply in a chat of the page or in a chat that began there. The path names
/// no chat: the caller's pass does (`ChatPage::asker`).
pub fn asks(method: &str, parts: &[String]) -> bool {
    method == "POST" && parts.len() == 2 && parts[1] == "ask"
}

/// The user's, and the teammate's own from its reply in that same chat: looking for older messages, opening
/// one, and keeping a line.
pub fn also_from_reply(method: &str, parts: &[String]) -> bool {
    parts.get(1).is_some_and(|p| p == "chats") && parts.len() == 4 && matches!((method, parts[3].as_str()), ("GET", "search" | "message") | ("POST", "rules"))
}

/// What a teammate that looks at the page in a board browser may read too: the list, a chat, its search, what two
/// teammates wrote to each other, and the open questions. Every other read of the page stays the user's.
pub fn to_look_at(method: &str, parts: &[String]) -> bool {
    let p: Vec<&str> = parts.iter().map(String::as_str).collect();
    method == "GET" && matches!(p[..], ["chat-page"] | ["chat-page", "questions"] | ["chat-page", "questions", _, "place"] | ["chat-page", "chats", _] | ["chat-page", "chats", _, "search"] | ["chat-page", "chats", _, "talks", _, _])
}

/// The status and answer. `looks`: a teammate only looks, so the read writes nothing. `asker`: for `asks`, the chat the call comes from. Everything here reads or writes files, so it runs on the blocking pool.
pub async fn answer(d: &Arc<ChatPage>, method: &str, parts: &[String], query: &str, body: &[u8], asker: Option<(String, String)>, looks: bool) -> (u16, Value) {
    let (d, method, parts, query, body) = (d.clone(), method.to_string(), parts.to_vec(), query.to_string(), body.to_vec());
    let r = tokio::task::spawn_blocking(move || {
        let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
        let sent = || serde_json::from_slice::<Value>(&body).ok().filter(Value::is_object).ok_or((400, "the body must be a JSON object".to_string()));
        match (method.as_str(), &parts[1..]) {
            ("GET", []) => d.view().map(|v| (200, v)),
            ("PATCH", []) => d.change_settings(&sent()?).map(|v| (200, v)),
            ("GET", ["tickets"]) => {
                let since = param(&query, "since").and_then(|s| ckanban_core::time::parse_date(&s)).ok_or((400, "since is required (an ISO time)".to_string()))?;
                Ok((200, d.all_tickets(&ckanban_core::time::iso(since))))
            }
            ("POST", ["ask"]) => {
                let up = asker.ok_or((403, "Only a teammate's own reply on the Chat page can write to a teammate here.".to_string()))?;
                d.ask(&up, &sent()?).map(|v| (200, v))
            }
            (m, ["questions", rest @ ..]) => {
                if !d.settings().map_err(|e| (500, e))?.0 {
                    return Err((409, "The Chat page is off".to_string()));
                }
                match (m, rest) {
                    ("GET", []) => d.questions_to(looks).map(|v| (200, v)),
                    ("GET", [id, "place"]) => d.place_of_question(id, looks).map(|v| (200, v)),
                    ("POST", [id, "answer"]) => d.answer_question(id, &sent()?).map(|v| (200, v)),
                    ("POST", [id, what @ ("dismiss" | "reopen" | "snooze" | "unsnooze")]) => d.press_question(id, what, &sent()?).map(|v| (200, v)),
                    _ => Err((404, "not found".to_string())),
                }
            }
            (m, ["chats", bot, rest @ ..]) => {
                if !d.settings().map_err(|e| (500, e))?.0 {
                    return Err((409, "The Chat page is off".to_string()));
                }
                let at = d.place(bot)?;
                match (m, rest) {
                    ("GET", []) => d.read(&at, param(&query, "before").as_deref(), param(&query, "limit").and_then(|l| l.parse().ok()), looks).map(|v| (200, v)),
                    ("PUT", []) => d.list_chat(&at, true).map(|v| (200, v)),
                    ("DELETE", []) => d.list_chat(&at, false).map(|v| (200, v)),
                    ("GET", ["reminders", id]) => d.reminder_state(&at, id).map(|v| (200, v)),
                    ("POST", ["reminders", id, what @ ("done" | "later" | "undo")]) => d.press_reminder(&at, id, what, &sent()?).map(|v| (200, v)),
                    ("POST", ["messages"]) => d.send(&at, &sent()?).map(|v| (202, v)),
                    ("POST", ["stop"]) => Ok((200, d.stop(&at, &sent().unwrap_or_default()))),
                    ("POST", ["fresh"]) => d.start_afresh(&at).map(|v| (200, v)),
                    ("POST", ["fresh", "undo"]) => d.undo_afresh(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["seen"]) => d.seen(&at).map(|v| (200, v)),
                    ("POST", ["answer"]) => d.answer(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["decide"]) => d.decide(&at, &sent()?).map(|v| (200, v)),
                    ("GET", ["questions"]) => d.own_questions(&at).map(|v| (200, v)),
                    ("POST", ["questions"]) => d.save_question(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["send-file"]) => d.send_file(&at, &sent()?).map(|v| (201, v)),
                    ("PUT", ["queued", id]) => d.change_waiting(&at, id, Some(&sent()?)).map(|v| (200, v)),
                    ("DELETE", ["queued", id]) => d.change_waiting(&at, id, None).map(|v| (200, v)),
                    ("POST", ["cards"]) => d.add_card(&at, &sent()?).map(|v| (201, v)),
                    ("POST", ["cards", id, what]) => d.press_card(&at, id, what, &sent().unwrap_or_else(|_| json!({}))).map(|v| (200, v)),
                    ("POST", ["sends"]) => d.offer_send(&at, &sent()?).map(|v| (201, v)),
                    ("POST", ["sends", "check"]) => d.check_send(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["sends", id, "report"]) => d.report_send(&at, id, &sent()?).map(|v| (200, v)),
                    ("POST", ["sends", id, what @ ("send" | "undo" | "dismiss" | "restore")]) => d.press_send(&at, id, what, &sent().unwrap_or_else(|_| json!({}))).map(|v| (200, v)),
                    ("POST", ["trips"]) => d.trip(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["trips", board, chat, what @ ("stop" | "again")]) => d.trip_press(&at, board, chat, *what == "again").map(|v| (200, v)),
                    ("GET", ["talks", board, chat]) => d.talk(&at, board, chat, param(&query, "before").and_then(|b| b.parse().ok()), param(&query, "limit").and_then(|l| l.parse().ok())).map(|v| (200, v)),
                    ("GET", ["search"]) => d.search(&at, &param(&query, "q").unwrap_or_default(), param(&query, "from").filter(|f| !f.is_empty()).as_deref()).map(|v| (200, v)),
                    ("GET", ["message"]) => {
                        // No neighbours unless asked for; a number that is none counts as none.
                        let side = |k: &str| param(&query, k).and_then(|n| n.parse::<f64>().ok()).map_or(0, |n| n.clamp(0.0, (MESSAGES - 1) as f64) as usize);
                        d.message(&at, &param(&query, "ref").unwrap_or_default(), side("before"), side("after")).map(|v| (200, v))
                    }
                    ("GET", ["rules"]) => d.rules(&at).map(|v| (200, v)),
                    ("PUT", ["rules"]) => d.save_rules(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["rules"]) => d.keep_rule(&at, &sent()?).map(|v| (200, v)),
                    ("POST", ["rules", "undo"]) => d.undo_rules(&at, &sent()?).map(|v| (200, v)),
                    _ => Err((404, "not found".to_string())),
                }
            }
            _ => Err((404, "not found".to_string())),
        }
    })
    .await
    .unwrap_or_else(|e| Err::<(u16, Value), Fail>((500, e.to_string())));
    r.unwrap_or_else(|(status, e)| (status, json!({ "error": e })))
}

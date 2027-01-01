//! The forms and cards a teammate shows in its chat, as in a ticket's: its tool calls bring them here (`add_card`), they are
//! saved with the reply (`quickchat/service/cards.rs`), and only the user's own press answers one, once.
//!
//! - A card's address is `<row>.<uuid>`. A press that makes something first takes the card (`claim`), then the page does it
//!   the way a ticket's card does, and says how it ended (`done`) or gives the card back (`release`).
//! - A form is also a saved question (`questions.rs`, `form` on it): one row under Needs you, answered once through
//!   the same door as the others. How it ended is written on its card too, so a chat from last month still says it.
//! - Keys go from the user's page to where the board's keys are (`boxes.rs`). Nothing here sees or keeps one.
//! - A message to someone else (`sendCards`) is `quickchat/service/sends.rs`.

use ckanban_core::time;
use serde_json::{Map, Value, json};

use super::news::quote;
use super::{ChatPage, Fail, Place};
use crate::quickchat::service::cards::{claim, finish};
use crate::sessions::markers::{card_entry, with_saved_photos};

/// The tools whose cards this chat shows, by their own names.
const TOOLS: [&str; 11] = ["ask_questions", "propose_ticket", "propose_branch", "propose_teammate", "propose_squad", "propose_huddle", "propose_automation", "propose_delete", "propose_snippet", "ask_keys", "ask_connection"];
/// Words of a press the teammate hears; the page writes them from what it shows.
const WORDS_MAX: usize = 300;
const SNIPPET_MAX: usize = 20_000;

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("").trim()
}

fn cut(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// `<row>.<uuid>`.
pub(super) fn split(id: &str) -> Result<(u64, &str), Fail> {
    id.split_once('.').and_then(|(r, u)| Some((r.parse().ok()?, u))).ok_or((404, "This card isn't in the chat any more.".to_string()))
}

/// What a card is, for the list and for a new session of the teammate.
pub(super) fn named(c: &Value) -> String {
    let one = |k: &str| c[k].is_object();
    match c["questions"].as_array().map(Vec::len) {
        Some(1) => return "a form with a question".into(),
        Some(n) => return format!("a form with {n} questions"),
        None => {}
    }
    match () {
        _ if one("proposal") => format!("a proposed ticket {}", quote(text(&c["proposal"], "title"))),
        _ if one("branch") => format!("a card to copy the ticket {}", quote(text(&c["branch"], "title"))),
        _ if one("teammate") => "a teammate to save".into(),
        _ if one("squad") => "a squad to save".into(),
        _ if one("huddle") => "a meeting to start".into(),
        _ if one("automation") => "an automation to make".into(),
        _ if one("deletion") || one("scheduleDeletion") => "a card to delete something".into(),
        _ if one("snippet") => "a text to save".into(),
        _ if one("keys") => "a box for a key".into(),
        _ if one("connect") => format!("a box to connect {}", text(&c["connect"], "service")),
        _ => "a card".into(),
    }
}

/// What the teammate hears of a press, from the card and how it ended. "" for nothing.
/// `left`: tickets of a deletion that are still there.
fn heard(card: &Value, done: &Value, left: &[String]) -> String {
    let (what, state, name) = (named(card), text(done, "state"), text(done, "name"));
    match state {
        "created" | "backlog" => format!(
            "They took up {what}: it is ticket {} on board {} now, {}. It reports to this chat.",
            text(done, "ticketId"),
            text(done, "board"),
            if state == "created" { "and it has started" } else { "in Backlog, not started" }
        ),
        "copied" => format!("They pressed Copy ticket on {what}: the copy is ticket {} on board {}, in Planning. The first one stays as it is.", text(done, "ticketId"), text(done, "board")),
        "dismissed" => format!("They chose Not now for {what}. Nothing was done."),
        "deleted" if !left.is_empty() => format!("They pressed Delete on {what}, but it stopped halfway. Still there: {}. The others are deleted.", left.join(", ")),
        "deleted" => format!("They pressed Delete on {what}. It is deleted."),
        "started" => format!("They started the meeting you proposed{}.", if name.is_empty() { String::new() } else { format!(" ({name})") }),
        "saved" => format!("They saved {what}{}.", if name.is_empty() { String::new() } else { format!(" as {}", quote(name)) }),
        _ => String::new(),
    }
}

impl ChatPage {
    /// `POST .../chats/:bot/cards` `{tool, input, result}`, from the teammate's own reply, once the tool found nothing wrong
    /// with the call: its card stands under the reply when that is done.
    pub fn add_card(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let (tool, input) = (text(body, "tool"), &body["input"]);
        if !TOOLS.contains(&tool) || !input.is_object() {
            return Err((400, "That tool has no card here.".into()));
        }
        let bad = |m: &str| (400, format!("{m} Nothing was shown."));
        let mut card = if tool == "propose_snippet" {
            let (name, words) = (text(input, "name").trim_start_matches('@'), input["steps"].as_str().or(input["text"].as_str()).unwrap_or("").trim());
            // As the saved text itself is checked (`validate_snippet` in the data crate).
            if name.is_empty() || name.len() > 40 || name.split('-').any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())) {
                return Err(bad("name is required: lowercase letters, digits and dashes, at most 40 characters."));
            }
            if words.is_empty() || words.chars().count() > SNIPPET_MAX {
                return Err(bad("steps is required: the exact text to save."));
            }
            let mut m = Map::new();
            m.insert("snippet".into(), json!({ "name": name, "text": words }));
            m
        } else {
            card_entry(&json!({ "type": "tool_use", "name": format!("mcp__ckanban__{tool}"), "input": input })).ok_or_else(|| bad("The card can't be read."))?
        };
        if let Some(q) = card.get_mut("questions") {
            with_saved_photos(q, input, body["result"].as_str().unwrap_or(""));
            card.insert("title".into(), cut(text(input, "title"), 120).into());
        }
        // Which board a card is for, always said on it: the chat itself is for all of them.
        let own = self.d.chats.page_works_on(&at.home, &at.bot);
        let named_board = input["profile"].as_str().map(str::trim).filter(|p| !p.is_empty());
        let board = named_board.unwrap_or(&own).to_string();
        let name = self.boards().into_iter().find(|b| b.0 == board).map(|b| b.1).or_else(|| (board == own).then(|| own.clone())).ok_or((404, format!("There is no board {board}. list_profiles has their slugs.")))?;
        let on = |k: &str, card: &mut Map<String, Value>| {
            if let Some(o) = card.get_mut(k).and_then(Value::as_object_mut) {
                o.insert("board".into(), board.clone().into());
                o.insert("boardName".into(), name.clone().into());
            }
        };
        for k in ["proposal", "branch", "teammate", "squad", "huddle", "automation", "deletion", "scheduleDeletion", "snippet", "keys", "connect"] {
            on(k, &mut card);
        }
        if let Some(k) = card.get_mut("keys") {
            let names: Vec<String> = k["keys"].as_array().into_iter().flatten().filter_map(|n| n["envName"].as_str().map(str::to_string)).collect();
            // Said on the box whatever the call said, so a saved key is never replaced unseen.
            if self.d.chats.page_has_key(&board, &names.iter().map(String::as_str).collect::<Vec<_>>()) {
                k["replace"] = true.into();
            }
        }
        if card.contains_key("proposal") && named_board.is_none() {
            return Err(bad("profile is required: the board the ticket belongs to."));
        }
        if let Some(p) = card.get_mut("proposal")
            && let Some(id) = p["teammate"].as_str().map(str::to_string)
        {
            // Who will do it, by name: the card says it before the user presses.
            let known = self.d.chats.page_bots().ok().is_some_and(|(l, _)| l.iter().any(|b| b.id == id));
            if !known {
                return Err(bad("teammate must be the id of a teammate from list_bots."));
            }
            p["teammateName"] = self.name_of(&id).into();
        }
        for k in ["branch", "huddle"] {
            if !card.contains_key(k) {
                continue;
            }
            let id = text(input, "ticket");
            let t = self.d.core.index.list(&board).get(id).cloned().ok_or_else(|| if id.is_empty() { bad("ticket is required here: the id of the ticket it is about. Ask the user when it isn't clear which one they mean.") } else { (404, format!("Ticket {id} isn't on board {board}. Nothing was shown.")) })?;
            let t = if t.tool { self.speaker(&board, id).unwrap_or(t) } else { t };
            card[k]["ticketId"] = t.id.clone().into();
            card[k]["title"] = t.title.clone().into();
        }
        let uuid = self.d.chats.page_add_card(&at.home, &at.bot, card)?;
        Ok(json!({ "uuid": uuid, "boardName": name }))
    }

    /// `h.shown` in `PageHooks`: row `row` is in the chat with its cards. A form in it waits under Needs you from now on; the
    /// one before it, if it still waited, is the older asking.
    pub fn cards_shown(&self, home: &str, bot: &str, row: u64) {
        let at = Place { home: home.into(), bot: bot.into() };
        let r = match self.d.chats.page_row(home, bot, row) {
            Ok(r) => r,
            Err(e) => return eprintln!("[board] chat page: row {row} of {home}/{bot}: {e}"),
        };
        self.ask_forms(&at, row, &r);
        self.emit(Some(bot));
    }

    /// The same for the newest reply, when its chat is opened: a stop of the board can come before `cards_shown`.
    pub(super) fn forms_waiting(&self, at: &Place) {
        let row = self.d.chats.page_rows(&at.home, &at.bot);
        if row > 0 && let Ok(r) = self.d.chats.page_row(&at.home, &at.bot, row) {
            self.ask_forms(at, row, &r);
        }
    }

    fn ask_forms(&self, at: &Place, row: u64, r: &Value) {
        for c in r["cards"].as_array().into_iter().flatten().filter(|c| c["questions"].is_array() && !c["done"].is_object()) {
            if let Err((_, e)) = self.ask_form(at, row, c) {
                eprintln!("[board] chat page: a form of {}: {e}", at.bot);
            }
        }
    }

    /// `POST .../chats/:bot/cards/:id/:what`, the user's press.
    pub fn press_card(&self, at: &Place, id: &str, what: &str, body: &Value) -> Result<Value, Fail> {
        let (row, uuid) = split(id)?;
        let chats = &self.d.chats;
        let mine = |c: &Value| -> Result<(), Fail> {
            // Somebody else's press is on its way: only that one may end or give back the card.
            if c["taken"].is_number() && !same_press(c, body) {
                return claim(&mut c.clone());
            }
            Ok(())
        };
        let out = match what {
            "claim" => {
                let (_, c) = chats.page_card(&at.home, &at.bot, row, uuid, |c| {
                    if c["questions"].is_array() || c["keys"].is_object() || c["connect"].is_object() {
                        return Err((400, "This card is answered another way.".into()));
                    }
                    claim(c)
                })?;
                json!({ "taken": c["taken"] })
            }
            "release" => {
                chats.page_card(&at.home, &at.bot, row, uuid, |c| {
                    if same_press(c, body) {
                        c.as_object_mut().map(|o| o.shift_remove("taken"));
                    }
                    Ok(())
                })?;
                json!({ "ok": true })
            }
            "done" => {
                let state = text(body, "state");
                if !matches!(state, "created" | "backlog" | "copied" | "dismissed" | "deleted" | "started" | "saved") {
                    return Err((400, "state says how the card was answered".into()));
                }
                let mut done = json!({ "state": state, "at": time::iso(time::now_ms()) });
                for k in ["name", "scope", "ticketId", "board", "huddleId", "loopId", "ids"] {
                    if let Some(s) = body[k].as_str() {
                        done[k] = cut(s, WORDS_MAX).into();
                    } else if k == "ids" && let Some(l) = body[k].as_array() {
                        done[k] = l.iter().filter_map(Value::as_str).take(50).map(|s| cut(s, 100)).collect::<Vec<_>>().into();
                    }
                }
                // The ticket itself, not what the page says about it.
                let made = if matches!(state, "created" | "backlog" | "copied") {
                    let (board, tid) = (text(&done, "board").to_string(), text(&done, "ticketId").to_string());
                    let t = self.d.core.index.list(&board).get(&tid).cloned().ok_or((404, "That ticket isn't there.".to_string()))?;
                    done["title"] = t.title.clone().into();
                    Some((board, tid, t.title.clone()))
                } else {
                    None
                };
                let ((), card) = chats.page_card(&at.home, &at.bot, row, uuid, |c| {
                    if c["questions"].is_array() || c["keys"].is_object() || c["connect"].is_object() {
                        return Err((400, "This card is answered another way.".into()));
                    }
                    mine(c)?;
                    finish(c, done.clone())
                })?;
                if let Some((board, tid, title)) = made
                    && let Err(e) = self.take_on(at, &board, &tid, None)
                {
                    eprintln!("[board] chat page: {board}/{tid} {title}: {e}");
                }
                let left: Vec<String> = if state == "deleted" && card["deletion"].is_object() {
                    let there = self.d.core.index.list(text(&card["deletion"], "board"));
                    card["deletion"]["ids"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|i| there.get(*i).is_some()).map(str::to_string).collect()
                } else {
                    Vec::new()
                };
                let words = heard(&card, &done, &left);
                if !words.is_empty() {
                    chats.page_tell(&at.home, &at.bot, &words, false);
                }
                json!({ "done": done })
            }
            "keys" => {
                chats.page_answer_keys(&at.home, &at.bot, row, uuid, body).map_err(|e| (e.status, e.message))?;
                json!({ "ok": true })
            }
            "connect" => {
                let state = text(body, "state");
                if !matches!(state, "connected" | "skipped") {
                    return Err((400, "state must be connected or skipped".into()));
                }
                chats.page_answer_connect(&at.home, &at.bot, row, uuid, state).map_err(|e| (e.status, e.message))?;
                json!({ "ok": true })
            }
            _ => return Err((404, "not found".into())),
        };
        self.emit(Some(&at.bot));
        Ok(out)
    }

    fn card_of<'a>(&self, body: &'a Value) -> Result<&'a Map<String, Value>, Fail> {
        body.as_object().ok_or((400, "the body must be a JSON object".into()))
    }

    /// `POST .../chats/:bot/sends` and `.../sends/:id/report`, from the teammate's reply: a message to someone else that waits
    /// for the user's Send, and what came of it.
    pub fn offer_send(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let c = self.d.chats.page_offer(&at.home, &at.bot, self.card_of(body)?)?;
        self.emit(Some(&at.bot));
        Ok(Value::Object(c))
    }

    pub fn report_send(&self, at: &Place, id: &str, body: &Value) -> Result<Value, Fail> {
        let c = self.d.chats.page_report(&at.home, &at.bot, id, self.card_of(body)?)?;
        self.emit(Some(&at.bot));
        Ok(Value::Object(c))
    }

    /// `POST .../sends/check`, from the teammate's own send: `{stopped, card?}`, as a ticket's.
    pub fn check_send(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let c = self.d.chats.page_check(&at.home, &at.bot, self.card_of(body)?)?;
        if c.is_some() {
            self.emit(Some(&at.bot));
        }
        Ok(json!({ "stopped": c.is_some(), "card": c }))
    }

    /// `POST .../sends/:id/send|undo|dismiss|restore`: the user's press.
    pub fn press_send(&self, at: &Place, id: &str, what: &str, body: &Value) -> Result<Value, Fail> {
        let c = self.d.chats.page_send_press(&at.home, &at.bot, id, what, self.card_of(body)?)?;
        self.emit(Some(&at.bot));
        Ok(Value::Object(c))
    }

    /// The user wrote in the chat instead of answering what stands in its newest reply: a Connect box closes, so a sign-in
    /// that ends later doesn't speak for them.
    pub(super) fn wrote_instead(&self, at: &Place) {
        let rows = self.d.chats.page_rows(&at.home, &at.bot);
        for row in (rows.saturating_sub(1).max(1)..=rows).rev() {
            let Ok(r) = self.d.chats.page_row(&at.home, &at.bot, row) else { continue };
            for c in r["cards"].as_array().into_iter().flatten().filter(|c| c["connect"].is_object() && !c["done"].is_object()) {
                let done = json!({ "state": "carried", "service": c["connect"]["service"], "at": time::iso(time::now_ms()) });
                let _ = self.d.chats.page_card(&at.home, &at.bot, row, c["uuid"].as_str().unwrap_or(""), |c| finish(c, done));
            }
        }
    }
}

/// Whether `body` names the claim that holds the card. As numbers: a claim's time comes back from the page as a whole one.
fn same_press(card: &Value, body: &Value) -> bool {
    card["taken"].as_f64().is_some_and(|t| body["taken"].as_f64() == Some(t))
}

//! `/api/chat-page/chats/:bot/trips`: a teammate goes from its chat to another board and comes back with an answer. What
//! a trip is and how it is kept: `quickchat/service/trip.rs`. Here: which board is meant, and what the page shows of the
//! trips on their way (what each one does now, its sign-in, whose turn it waits for).

use serde_json::{Value, json};

use super::{ChatPage, Fail, Place};
use crate::quickchat::service::ChatError;

pub(super) fn fail(e: ChatError) -> Fail {
    (e.status, e.message)
}

/// The board `said` names: its id, else its name whatever its capitals. None: none, or more than one.
fn board_of(boards: &[(String, String)], said: &str) -> Option<String> {
    let said = said.trim();
    if let Some(b) = boards.iter().find(|b| b.0 == said) {
        return Some(b.0.clone());
    }
    let mut named = boards.iter().filter(|b| b.1.trim().to_lowercase() == said.to_lowercase());
    let one = named.next()?;
    named.next().is_none().then(|| one.0.clone())
}

impl ChatPage {
    pub(super) fn board_said(&self, said: &str) -> Result<String, Fail> {
        let boards = self.boards();
        board_of(&boards, said).ok_or_else(|| {
            let l: Vec<String> = boards.iter().map(|b| format!("{} (\"{}\")", b.0, b.1)).collect();
            (404, format!("There is no one board \"{said}\". The boards: {}.", l.join(", ")))
        })
    }

    /// `POST .../trips` `{board, ask, visit?}` or `{board, visit, stop: true}`, from the teammate's own reply. Blocking.
    pub fn trip(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let board = self.board_said(body["board"].as_str().unwrap_or(""))?;
        let visit = body["visit"].as_str().map(str::trim).filter(|v| !v.is_empty());
        if body["stop"] == true {
            let visit = visit.ok_or((400, "Name the visit to stop.".to_string()))?;
            return Ok(json!({ "stopped": self.d.chats.trip_stop(&at.home, &at.bot, &board, visit, false) }));
        }
        self.d.chats.trip_go(&at.home, &at.bot, &board, body["ask"].as_str().unwrap_or(""), visit).map_err(fail)
    }

    /// The user's Stop and Try again on a trip's line.
    pub fn trip_press(&self, at: &Place, board: &str, chat: &str, again: bool) -> Result<Value, Fail> {
        if again {
            self.d.chats.trip_again(&at.home, &at.bot, board, chat).map_err(fail)?;
            return Ok(json!({ "ok": true }));
        }
        Ok(json!({ "ok": true, "stopped": self.d.chats.trip_stop(&at.home, &at.bot, board, chat, true) }))
    }

    /// The trips without an answer yet (`QuickChats::page_trips`), each with `signInPause` (as a ticket's) and `waits`
    /// (the one-at-a-time browser it stands in line for). They may be those of a teammate it asked in turn: `signInAt`
    /// (`{board, chat}`) says whose sign-in it is then.
    pub(super) fn trips(&self, at: &Place) -> Vec<Value> {
        let mut l = self.d.chats.page_trips(&at.home, &at.bot);
        for t in l.iter_mut().filter(|t| t["state"] == "away") {
            let below = t.as_object_mut().and_then(|t| t.shift_remove("below"));
            let Some(b) = &self.d.runs.browsers else { continue };
            let word = |v: &Value| v.as_str().unwrap_or("").to_string();
            let own = (word(&t["board"]), word(&t["chat"]));
            let at: Vec<(String, String)> = std::iter::once(own.clone()).chain(below.iter().flat_map(|l| l.as_array()).flatten().map(|c| (word(&c[0]), word(&c[1])))).collect();
            let pause = at.iter().find_map(|c| Some((c, b.board_browsers.sign_in_pause_view(&c.0, &c.1)?)));
            if let Some((c, _)) = pause.as_ref().filter(|(c, _)| **c != own) {
                t["signInAt"] = json!({ "board": c.0, "chat": c.1 });
            }
            t["signInPause"] = json!(pause.map(|p| p.1));
            t["waits"] = json!(at.iter().find_map(|c| b.trip_waits(&c.0, &c.1)));
        }
        l
    }

    /// Something of a trip changed that its own chat doesn't say (its sign-in): the page reads its line again.
    pub fn trip_changed(&self, slug: &str, id: &str) {
        if let Some((_, bot)) = self.d.chats.trip_of(slug, id) {
            self.emit(Some(&bot));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_board_is_found_by_its_id_or_its_name_when_only_one_has_it() {
        let l: Vec<(String, String)> = [("flowers", "Flower shop"), ("cakes", "Corner bakery"), ("cakes-2", "corner Bakery"), ("x", "flowers")].map(|(a, b)| (a.into(), b.into())).into();
        for (said, want) in [("flowers", Some("flowers")), (" flower SHOP ", Some("flowers")), ("Corner bakery", None), ("shop", None), ("", None)] {
            assert_eq!(board_of(&l, said).as_deref(), want, "{said}");
        }
    }
}

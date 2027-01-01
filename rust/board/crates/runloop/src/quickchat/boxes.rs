//! A quick chat's key box (`ask_keys`) and Connect box (`ask_connection`) answers, like a ticket's `key_card` and
//! `connect_card` (`tickets/routes.rs`): Save keeps the keys for the chat's board (the same store), Connected or Skip
//! is recorded, the answer is kept on the chat (`keyCards`, `connectCards`, so the box stays answered after a reload)
//! and the chat carries on by itself with a short message in a new run. Never for a chat an older ckanban's Telegram
//! front desk made.

use serde_json::{Map, Value, json};

use super::service::{ChatError, QuickChats};
use crate::sessions::js;
use crate::sessions::markers::board_resume;
use crate::tickets::routes::{connect_answer_text, keys_answer_text};

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, ChatError> {
    Err(ChatError { status, message: message.into() })
}

/// The box `uuid` (an entry carrying `field`: `keys` or `connect`) in the chat's conversation.
fn box_in(entries: &[Value], uuid: &str, field: &str) -> Option<Value> {
    entries.iter().find(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid) && js::truthy(e.get(field))).and_then(|e| e.get(field).cloned())
}

/// Holds `slug/id/box` while one answer is saved, so a double tap can't save twice.
struct Answering<'a>(&'a QuickChats, String);
impl Drop for Answering<'_> {
    fn drop(&mut self) {
        self.0.answering.lock().remove(&self.1);
    }
}

impl QuickChats {
    /// The checks both answers make: a box id, a normal chat (not an old front desk chat, not made into a ticket) and the box
    /// not answered yet (`field` on the chat).
    fn box_checks<'a>(&'a self, slug: &str, id: &str, uuid: &str, field: &str, what: &str) -> Result<(Answering<'a>, Map<String, Value>), ChatError> {
        if uuid.is_empty() || uuid.encode_utf16().count() > 200 {
            return fail(400, "the box's id is missing");
        }
        let flight = format!("{slug}/{id}/{uuid}");
        if !self.answering.lock().insert(flight.clone()) {
            return fail(409, format!("This {what} is being answered already"));
        }
        let guard = Answering(self, flight);
        let c = self.get_or_404(slug, id)?;
        if js::truthy(c.get("frontDesk")) {
            return fail(403, format!("This chat came from Telegram, which ckanban no longer has: it can't show a {what}."));
        }
        if js::truthy(c.get("ticketId")) || self.making.lock().contains(&format!("{slug}/{id}")) {
            return fail(409, "This chat became a ticket. Continue it in the ticket's chat.");
        }
        if let Some(v) = c.get(field).and_then(|m| m.get(uuid)).filter(|v| js::truthy(Some(v))) {
            let carried = v.get("state").and_then(Value::as_str) == Some("carried");
            return fail(409, format!("This {what} was already answered{}", if carried { ": you carried on in the chat" } else { "" }));
        }
        Ok((guard, (*c).clone()))
    }

    /// Saves the keys `body` gives for the box `ask` (`{keys: {NAME: value}}`, or `{self: true}` for none) for `board`: what the
    /// box asked for, the names saved, and `self`.
    #[allow(clippy::type_complexity)]
    fn save_given(&self, board: &str, ask: &Value, body: &Value) -> Result<(Vec<(String, Value)>, Vec<String>, bool), ChatError> {
        let self_ = body.get("self") == Some(&Value::Bool(true));
        let given = body.get("keys").and_then(Value::as_object).cloned().unwrap_or_default();
        // Only the names the box asked for (checked when the box was read); anything else sent is ignored.
        let asked: Vec<(String, Value)> = match ask.get("keys") {
            Some(Value::Array(a)) => a.iter().filter_map(|k| Some((k.get("envName")?.as_str()?.to_string(), k.get("label").cloned().unwrap_or(Value::Null)))).collect(),
            _ => Vec::new(),
        };
        let input: Vec<(String, Option<Value>, Value)> = if self_ {
            Vec::new()
        } else {
            asked
                .iter()
                .filter_map(|(env, label)| match given.get(env) {
                    Some(Value::String(v)) if !js::trim(v).is_empty() => Some((env.clone(), Some(label.clone()), Value::String(v.clone()))),
                    _ => None,
                })
                .collect()
        };
        if !self_ && input.is_empty() {
            return fail(400, "Paste at least one key, or pick \"I'll do it myself\"");
        }
        let saved = if input.is_empty() {
            Vec::new()
        } else {
            let Some(save) = self.save_keys.get() else { return fail(503, "the board is still starting; try again in a moment") };
            save(board, &input).map_err(|(status, message)| ChatError { status, message })?
        };
        Ok((asked, saved, self_))
    }

    /// Whether one of these names has a saved key on `board` already: its box says that it replaces it.
    pub fn page_has_key(&self, board: &str, names: &[&str]) -> bool {
        self.key_env.get().is_some_and(|env| {
            let saved = env(board);
            names.iter().any(|n| saved.contains_key(*n))
        })
    }

    /// The answer to a key box under a reply on the Chat page (row `row`, card `uuid`): the keys go to where the box's board
    /// (`board` in it) keeps them, and the teammate hears only their names. Blocking.
    pub fn page_answer_keys(&self, slug: &str, bot: &str, row: u64, uuid: &str, body: &Value) -> Result<(), ChatError> {
        use super::service::cards::{claim, finish};
        let refused = |(status, message): (u16, String)| ChatError { status, message };
        let (ask, _) = self
            .page_card(slug, bot, row, uuid, |c| {
                let ask = c.get("keys").filter(|k| k.is_object()).cloned().ok_or((404, "That key box isn't in this chat any more".to_string()))?;
                claim(c).map(|()| ask)
            })
            .map_err(refused)?;
        let board = ask.get("board").and_then(Value::as_str).unwrap_or(slug).to_string();
        let got = self.save_given(&board, &ask, body);
        let (asked, saved, self_) = match got {
            Ok(g) => g,
            Err(e) => {
                // Nothing was saved: the box waits again.
                let _ = self.page_card(slug, bot, row, uuid, |c| {
                    c.as_object_mut().map(|o| o.shift_remove("taken"));
                    Ok(())
                });
                return Err(e);
            }
        };
        let mut answer = json!({ "saved": saved, "at": ckanban_core::time::iso(ckanban_core::time::now_ms()) });
        if self_ {
            answer["self"] = true.into();
        }
        self.page_card(slug, bot, row, uuid, |c| finish(c, answer)).map_err(refused)?;
        let here = self.page_works_on(slug, bot) == board;
        let text = if here || saved.is_empty() {
            keys_answer_text(&asked, &saved, self_)
        } else {
            format!("Saved for the board {}: {}. They are not in this chat: a visit or a ticket on that board has them in its environment.", json!(ask["boardName"]), saved.iter().map(|n| format!("${n}")).collect::<Vec<_>>().join(", "))
        };
        self.page_tell(slug, bot, &text, true);
        Ok(())
    }

    /// The answer to a Connect box under a reply on the Chat page. Blocking.
    pub fn page_answer_connect(&self, slug: &str, bot: &str, row: u64, uuid: &str, state: &str) -> Result<(), ChatError> {
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let (service, _) = self
            .page_card(slug, bot, row, uuid, |c| {
                let service = c["connect"]["service"].as_str().ok_or((404, "That connect box isn't in this chat any more".to_string()))?.to_string();
                super::service::cards::finish(c, json!({ "state": state, "service": service, "at": at }))?;
                Ok(service)
            })
            .map_err(|(status, message)| ChatError { status, message })?;
        self.page_tell(slug, bot, &connect_answer_text(&service, state), true);
        Ok(())
    }

    /// Records the answer on the chat (`keyCards` / `connectCards`).
    fn mark_box(&self, slug: &str, id: &str, field: &str, uuid: &str, answer: Value) -> Result<(), ChatError> {
        let c = self.get_or_404(slug, id)?;
        let mut m = c.get(field).and_then(Value::as_object).cloned().unwrap_or_default();
        m.insert(uuid.to_string(), answer);
        let mut p = Map::new();
        p.insert(field.into(), Value::Object(m));
        self.patch(slug, id, p).map(|_| ()).ok_or(ChatError { status: 404, message: "chat not found".into() })
    }

    /// `POST .../chats/<id>/key-cards/<box>` `{keys: {NAME: value}}` or `{self: true}`: the keys saved for the board,
    /// then the chat carries on. `entries`: the chat's conversation. Blocking.
    pub fn answer_key_box(&self, slug: &str, id: &str, uuid: &str, body: &Value, entries: &[Value]) -> Result<Value, ChatError> {
        let (_guard, _) = self.box_checks(slug, id, uuid, "keyCards", "key box")?;
        let Some(ask) = box_in(entries, uuid, "keys") else { return fail(404, "That key box isn't in this chat any more") };
        let (asked, saved, self_) = self.save_given(slug, &ask, body)?;
        let mut answer = Map::new();
        answer.insert("saved".into(), json!(saved));
        if self_ {
            answer.insert("self".into(), true.into());
        }
        answer.insert("at".into(), ckanban_core::time::iso(ckanban_core::time::now_ms()).into());
        let text = board_resume(&keys_answer_text(&asked, &saved, self_));
        if let Err(e) = self.send_next_run(slug, id, &text) {
            if saved.is_empty() {
                return Err(e);
            }
            self.mark_box(slug, id, "keyCards", uuid, Value::Object(answer))?;
            let what = if saved.len() == 1 { "key is" } else { "keys are" };
            return fail(409, format!("The {what} saved, but your teammate couldn't be told right now ({}). Send it a message to carry on.", e.message));
        }
        self.mark_box(slug, id, "keyCards", uuid, Value::Object(answer))?;
        let c = self.get_or_404(slug, id)?;
        Ok(self.view(slug, &c))
    }

    /// `POST .../chats/<id>/connect-cards/<box>` `{state: "connected" | "skipped"}`: the Connect box's answer, then
    /// the chat carries on in a new run (a tool connected now reaches only runs that start afterwards). Blocking.
    pub fn answer_connect_box(&self, slug: &str, id: &str, uuid: &str, body: &Value, entries: &[Value]) -> Result<Value, ChatError> {
        let state = match body.get("state").and_then(Value::as_str) {
            Some(s @ ("connected" | "skipped")) => s.to_string(),
            _ => return fail(400, "state must be connected or skipped"),
        };
        let (_guard, _) = self.box_checks(slug, id, uuid, "connectCards", "connect box")?;
        let Some(ask) = box_in(entries, uuid, "connect") else { return fail(404, "That connect box isn't in this chat any more") };
        let service = ask.get("service").and_then(Value::as_str).unwrap_or("the service").to_string();
        self.send_next_run(slug, id, &board_resume(&connect_answer_text(&service, &state)))?;
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        self.mark_box(slug, id, "connectCards", uuid, json!({ "state": state, "service": service, "at": at }))?;
        let c = self.get_or_404(slug, id)?;
        Ok(self.view(slug, &c))
    }

    /// The user wrote in the chat while its newest Connect box still waited: the box closes as "carried" (Claude is
    /// told nothing), so a sign-in that finishes later (this tab, another tab or the phone) can't send "connected"
    /// after the user moved on. A box being answered right now is left to that answer. `entries`: the chat's
    /// conversation. Blocking.
    pub fn carry_on_connect(&self, slug: &str, id: &str, entries: &[Value]) {
        let Some(last) = entries.iter().rev().find(|e| js::truthy(e.get("connect"))) else { return };
        let Some(uuid) = last.get("uuid").and_then(Value::as_str).filter(|u| !u.is_empty()) else { return };
        let flight = format!("{slug}/{id}/{uuid}");
        if !self.answering.lock().insert(flight.clone()) {
            return;
        }
        let _guard = Answering(self, flight);
        let Some(c) = self.get(slug, id) else { return };
        if c.get("connectCards").and_then(|m| m.get(uuid)).is_some_and(|v| js::truthy(Some(v))) {
            return;
        }
        let service = last.get("connect").and_then(|c| c.get("service")).and_then(Value::as_str).unwrap_or("the service");
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let _ = self.mark_box(slug, id, "connectCards", uuid, json!({ "state": "carried", "service": service, "at": at }));
    }
}

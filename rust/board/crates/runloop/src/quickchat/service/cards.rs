//! What a reply on the Chat page shows besides its words: the forms and cards its tools made, and the steps it took.
//!
//! - A card tool's call reaches the board through the teammate's own pass (`page_add_card`). The card waits in the running
//!   reply and is saved with it, in the row's file (`cards`). Steps, and the short messages between them, are read from the
//!   run's events (`steps`, `said`), so none needs the AI's own record of the conversation, which a new session leaves behind.
//! - A card is answered once: its outcome (`done`) is written into the row under `writes`. Something that acts first (making
//!   a ticket) claims the card before (`claim`), so a second tap or window finds it taken.
//! - `homeTell` in the chat's file: what the user did with a card, for the teammate. Every turn is told until a reply that
//!   heard it is done. An entry with `wake` starts a reply by itself, as soon as nothing else is going on.
use super::*;
use crate::provider::claude::history::subagents::tool_label;
use crate::sessions::markers::card_entry;

/// The steps kept of one reply: the newest ones, and how many there were.
const STEPS_KEPT: usize = 200;
/// The short messages kept of one reply: the newest ones.
const SAID_KEPT: usize = 200;
/// The things told at once at most; older ones are in the chat.
const TELL_MAX: usize = 20;
/// A reply that starts for them and fails is tried this often; then they wait for the user's next message.
const WAKES: u64 = 3;
/// A claim whose page went away in the middle.
const CLAIM_MS: f64 = 60_000.0;

pub type Refused = (u16, String);

const GONE: &str = "This card isn't in the chat any more.";
const DONE: &str = "This card was answered already.";
const TAKEN: &str = "This card is being answered right now.";

/// What goes into the row beside the words: `cards`, `steps`, `stepsLeft` (older ones that weren't kept) and the session they
/// can be looked up in. `said`: what it wrote before its answer (`reply`), each with how many of `steps` came before it (`at`).
pub(super) fn beside(events: &[Value], cards: Vec<Value>, reply: &str, session: &str) -> Value {
    let (mut steps, mut failed): (Vec<Value>, HashSet<String>) = (Vec::new(), HashSet::new());
    let mut said: Vec<(usize, &str)> = Vec::new();
    // The messages with work after them: none of these is a part of the answer.
    let mut worked_on = 0;
    for e in events.iter().filter(|e| e.get("parent_tool_use_id").is_none_or(Value::is_null)) {
        let Some(blocks) = e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else { continue };
        for b in blocks {
            match (e["type"].as_str(), b["type"].as_str()) {
                (Some("assistant"), Some("text")) if !notice(e) => {
                    let text = b["text"].as_str().map_or("", js::trim);
                    if !text.is_empty() && said.last() != Some(&(steps.len(), text)) {
                        said.push((steps.len(), text));
                    }
                }
                (Some("assistant"), Some("tool_use")) => {
                    worked_on = said.len();
                    let Some(id) = b["id"].as_str() else { continue };
                    if card_entry(b).is_none() && !steps.iter().rev().take(50).any(|s| s["id"] == id) {
                        steps.push(json!({ "id": id, "text": tool_label(b) }));
                    }
                }
                (Some("user"), Some("tool_result")) if b["is_error"] == true => {
                    failed.extend(b["tool_use_id"].as_str().map(str::to_string));
                }
                _ => {}
            }
        }
    }
    // The answer has its own place: whole, or in the pieces its last message came in.
    let reply = js::trim(reply);
    while said.len() > worked_on && said.last().is_some_and(|(_, t)| reply.contains(t)) {
        said.pop();
    }
    if said.last().is_some_and(|(_, t)| *t == reply) {
        said.pop();
    }
    said.drain(..said.len().saturating_sub(SAID_KEPT));
    let over = steps.len().saturating_sub(STEPS_KEPT);
    steps.drain(..over);
    for s in &mut steps {
        if s["id"].as_str().is_some_and(|i| failed.contains(i)) {
            s["error"] = true.into();
        }
    }
    let mut out = Map::new();
    if !cards.is_empty() {
        out.insert("cards".into(), cards.into());
    }
    if !said.is_empty() {
        out.insert("said".into(), said.iter().map(|(at, t)| json!({ "at": at.saturating_sub(over), "text": t })).collect());
    }
    if !steps.is_empty() {
        out.insert("steps".into(), steps.into());
        out.insert("session".into(), session.into());
        if over > 0 {
            out.insert("stepsLeft".into(), over.into());
        }
    }
    Value::Object(out)
}

/// The AI program's own line about a limit or an error, in the shape of a message.
fn notice(e: &Value) -> bool {
    js::truthy(e.get("error")) || js::truthy(e.get("is_api_error_message")) || e["message"]["model"] == "<synthetic>"
}

/// What the teammate hasn't heard yet of the user's presses.
fn tell(c: &Map<String, Value>) -> &[Value] {
    c.get("homeTell").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// For every turn: `homeTell` in words, "" for nothing.
pub(super) fn tell_text(c: &Map<String, Value>) -> String {
    tell(c).iter().filter_map(|t| t["text"].as_str()).map(|t| format!("- {t}")).collect::<Vec<_>>().join("\n")
}

/// Takes a card for one press; a second one finds it taken.
pub fn claim(card: &mut Value) -> Result<(), Refused> {
    if card["done"].is_object() {
        return Err((409, DONE.into()));
    }
    if card["taken"].as_f64().is_some_and(|t| now_ms() - t < CLAIM_MS) {
        return Err((409, TAKEN.into()));
    }
    card["taken"] = json!(now_ms());
    Ok(())
}

/// Writes how a card ended, once.
pub fn finish(card: &mut Value, done: Value) -> Result<(), Refused> {
    if card["done"].is_object() {
        return Err((409, DONE.into()));
    }
    if let Some(o) = card.as_object_mut() {
        o.shift_remove("taken");
        o.insert("done".into(), done);
    }
    Ok(())
}

impl QuickChats {
    /// A card of the reply that is being written now: shown under it once it is done. Its id. One form at a time, as in a
    /// ticket: a later one of the same reply takes the place of the one before.
    pub fn page_add_card(&self, slug: &str, bot: &str, mut card: Map<String, Value>) -> Result<String, Refused> {
        let run = self.runs.lock().get(&key(slug, &page::home_id(bot))).cloned().ok_or((409, "No reply is being written in this chat.".to_string()))?;
        let uuid = text::random_uuid();
        let mut st = run.state.lock();
        for only in ["questions", "keys", "connect"] {
            if card.contains_key(only) {
                st.cards.retain(|c| c.get(only).is_none());
            }
        }
        card.insert("uuid".into(), uuid.clone().into());
        st.cards.push(Value::Object(card));
        Ok(uuid)
    }

    /// Changes the card `uuid` of row `row` (`f` may refuse) and saves it with its row: what `f` gave, and the card.
    pub fn page_card<T>(&self, slug: &str, bot: &str, row: u64, uuid: &str, f: impl FnOnce(&mut Value) -> Result<T, Refused>) -> Result<(T, Value), Refused> {
        let cid = page::home_id(bot);
        let _w = self.writes.lock();
        let c = self.get(slug, &cid).filter(|c| row > 0 && row <= home::rows(c)).ok_or((404, GONE.to_string()))?;
        let mut r = self.history_row(slug, &cid, &c, row).map_err(|_| (404, GONE.to_string()))?;
        let card = r["cards"].as_array_mut().and_then(|l| l.iter_mut().find(|x| x["uuid"] == uuid)).ok_or((404, GONE.to_string()))?;
        let before = card.clone();
        let out = f(card)?;
        let card = card.clone();
        if card != before {
            self.write_row(slug, &cid, &c, row, &r).map_err(|e| (500, format!("The card could not be saved: {e}")))?;
        }
        Ok((out, card))
    }

    /// Tells the teammate what the user did with a card. `wake`: it goes on by itself now, or when it is free.
    pub fn page_tell(&self, slug: &str, bot: &str, text: &str, wake: bool) {
        let cid = page::home_id(bot);
        {
            let _w = self.writes.lock();
            let Some(c) = self.get(slug, &cid) else { return };
            let mut next = (*c).clone();
            let mut list = tell(&c).to_vec();
            let mut item = json!({ "ms": now_ms(), "text": text });
            if wake {
                item["wake"] = WAKES.into();
            }
            list.push(item);
            let over = list.len().saturating_sub(TELL_MAX);
            list.drain(..over);
            next.insert("homeTell".into(), list.into());
            self.save(slug, next);
        }
        self.tell_now(slug, bot);
    }

    /// A reply that began at `began` (ms) is done: it heard everything from before.
    pub(super) fn told(&self, slug: &str, bot: &str, began: f64) {
        let _w = self.writes.lock();
        let Some(c) = self.get(slug, &page::home_id(bot)) else { return };
        let left: Vec<Value> = tell(&c).iter().filter(|t| t["ms"].as_f64().is_some_and(|m| m > began)).cloned().collect();
        if left.len() != tell(&c).len() {
            let mut next = (*c).clone();
            next.insert("homeTell".into(), left.into());
            self.save(slug, next);
        }
    }

    /// Starts a reply for what the teammate should go on with, when nothing else is going on. Blocking; the caller holds no
    /// lock.
    pub(super) fn tell_now(&self, slug: &str, bot: &str) {
        let cid = page::home_id(bot);
        let waits = |c: &Map<String, Value>| tell(c).iter().any(|t| t["wake"].as_u64().is_some_and(|n| n > 0));
        if self.is_running(slug, &cid) || !self.get(slug, &cid).is_some_and(|c| waits(&c)) {
            return;
        }
        let text = crate::sessions::markers::board_resume("The user answered a card of yours in this chat: see \"What the user did with your cards\". Go on with what you needed it for, and tell them in short.");
        if !self.wake_for(slug, bot, &text, None, None, 0, false) {
            return;
        }
        let _w = self.writes.lock();
        let Some(c) = self.get(slug, &cid) else { return };
        let list: Vec<Value> = tell(&c)
            .iter()
            .cloned()
            .map(|mut t| {
                if let Some(n) = t["wake"].as_u64() {
                    t["wake"] = n.saturating_sub(1).into();
                }
                t
            })
            .collect();
        let mut next = (*c).clone();
        next.insert("homeTell".into(), list.into());
        self.save(slug, next);
    }

    /// The board this chat works on: its keys, connections and folder are the reply's.
    pub fn page_works_on(&self, slug: &str, bot: &str) -> String {
        self.works_at(slug, &page::home_id(bot)).slug
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(t: &str) -> Value {
        json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": t }] }, "parent_tool_use_id": null })
    }
    fn tool(id: &str) -> Value {
        json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": "ls" } }] } })
    }
    fn said(events: &[Value], reply: &str) -> Value {
        beside(events, Vec::new(), reply, "s")["said"].clone()
    }

    #[test]
    fn short_messages_are_kept_in_their_place_and_the_answer_is_not_one() {
        let helper = json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "A helper's words" }] }, "parent_tool_use_id": "a" });
        let limit = json!({ "type": "assistant", "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": "Limit reached" }] } });
        let run = [text("I look first."), tool("a"), helper, tool("b"), limit, text(" Now the prices. "), tool("c"), text("All done.")];
        assert_eq!(said(&run, "All done.\n"), json!([{ "at": 0, "text": "I look first." }, { "at": 2, "text": "Now the prices." }]));
        assert_eq!(said(&[tool("a"), text("All done.")], "All done."), Value::Null);
    }

    #[test]
    fn an_answer_in_pieces_or_before_its_last_step_shows_once_and_an_earlier_one_stays() {
        assert_eq!(said(&[tool("a"), text("One."), text("Two.")], "One.\n\nTwo."), Value::Null);
        assert_eq!(said(&[text("Pick one."), tool("a")], "Pick one."), Value::Null);
        // It went on by itself after a first answer.
        assert_eq!(said(&[tool("a"), text("It runs."), text("It is done.")], "It is done."), json!([{ "at": 1, "text": "It runs." }]));
        // Words the answer happens to hold as well, with work after them.
        assert_eq!(said(&[text("Done"), tool("a"), text("Done with all.")], "Done with all."), json!([{ "at": 0, "text": "Done" }]));
    }

    #[test]
    fn with_steps_left_out_the_messages_keep_their_place_among_the_rest() {
        let mut run = vec![text("First.")];
        run.extend((0..STEPS_KEPT + 5).map(|n| tool(&format!("t{n}"))));
        run.extend([text("Nearly."), tool("z"), text("End.")]);
        assert_eq!(said(&run, "End."), json!([{ "at": 0, "text": "First." }, { "at": STEPS_KEPT - 1, "text": "Nearly." }]));
    }
}

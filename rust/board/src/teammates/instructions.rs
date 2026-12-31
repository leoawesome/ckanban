//! A teammate's own instructions, read and changed by an AI for the user (`manage_teammate`): the pages the Team and Chat
//! pages show, with the same history and Undo. A change names the revision it read, so nothing is written over unseen.
use serde_json::{Value, json};

use super::{Refused, Teammates, refused};
use crate::team::bots::{Page, Store};

const PLACES: [&str; 3] = ["everywhere", "board", "chat_page"];
/// What a turn gets of a page for everywhere or one board (`Snapshot::context_for`). The Chat page's lines go whole.
const SENT_CHARS: usize = 8000;

fn page_of<'a>(place: &str, slug: &'a str) -> Option<Page<'a>> {
    match place {
        "everywhere" => Some(Page::Soul),
        "board" => Some(Page::BoardSoul(slug)),
        "chat_page" => Some(Page::ChatPage),
        _ => None,
    }
}

impl Teammates {
    pub(super) fn instructions(&self, slug: &str, action: &str, who: &str, b: &Value, by: Option<&str>) -> Result<Value, Refused> {
        if !self.team.personal_enabled() {
            return Err(refused(409, "Here a teammate's instructions are its prompt: use settings to read it and edit to change it."));
        }
        let store = Store::new(&self.core.root);
        let unread = |e: std::io::Error| refused(500, e.to_string());
        let roster = store.list(None).map_err(unread)?;
        let bot = roster.bots.iter().find(|t| t.id == who || t.profile.name == who).ok_or_else(|| refused(404, "Choose a saved teammate"))?;
        let id = bot.id.as_str();
        let place = b.get("place").and_then(Value::as_str);
        if b.get("place").is_some_and(|v| !v.is_null()) && place.is_none_or(|p| !PLACES.contains(&p)) {
            return Err(refused(400, "place must be everywhere, board or chat_page"));
        }
        let mut out = json!({ "teammate": { "id": id, "handle": bot.profile.name, "label": bot.profile.label }, "onBoard": slug });
        if action == "instructions" {
            for p in PLACES {
                if place.is_none_or(|only| only == p) && let Some(page) = page_of(p, slug) {
                    out[p] = json!(store.get(id, page).map_err(unread)?);
                }
            }
            if let Some(page) = place.and_then(|p| page_of(p, slug)) {
                out["history"] = store.page_history(id, page, None).map_err(unread)?["changes"].take();
            }
            return Ok(out);
        }
        let place = place.ok_or_else(|| refused(400, "place is required: everywhere, board or chat_page"))?;
        let page = page_of(place, slug).ok_or_else(|| refused(400, "place must be everywhere, board or chat_page"))?;
        let revision = b["revision"].as_u64().ok_or_else(|| refused(400, "revision is required: read the text with action instructions first and pass its revision"))?;
        let before = store.get(id, page).map_err(unread)?;
        if before.revision != revision {
            return Err(moved());
        }
        // Whether a teammate may decide in the user's place is the user's to say, on the Chat page.
        let grants = |text: &str| place == "chat_page" && crate::chatpage::decide::decides(text) && !crate::chatpage::decide::decides(&before.text);
        let only_there = || refused(403, "Only the user can let a teammate decide on tickets' questions: they tell it so in its chat on the Chat page. Nothing was saved.");
        let saved = if action == "write_instructions" {
            let text = b["text"].as_str().ok_or_else(|| refused(400, "text is required: the whole new text (empty clears it)"))?;
            // A saved key reads as stars here: saving those back would lose the key.
            if text.contains("***") && !before.text.contains("***") && self.core.tickets.masked(&before.text) != before.text {
                return Err(refused(409, "These instructions hold a saved key, shown to you as ***. Saving that would lose the key, so nothing was saved. The user can change this text on the Team or Chat page."));
            }
            if grants(text) {
                return Err(only_there());
            }
            store.edit_by(id, page, revision, text.trim().to_string(), by)
        } else {
            let target = match b.get("target").filter(|v| !v.is_null()) {
                None => revision,
                Some(v) => v.as_u64().ok_or_else(|| refused(400, "target must be the revision of the change to take back"))?,
            };
            // The save below is refused when anything changed since `before`, so this is the text it writes.
            if store.undone(id, page, target).is_ok_and(|t| grants(&t)) {
                return Err(only_there());
            }
            store.undo_by(id, page, revision, target, by)
        };
        let saved = saved.map_err(|e| match store.get(id, page) {
            // Somebody saved between the look above and the write.
            Ok(now) if now.revision != revision => moved(),
            _ => refused(409, e.to_string()),
        })?;
        self.core.bus.emit_json(match place {
            "chat_page" => json!({ "type": "chatpage.updated", "bot": id }),
            _ => json!({ "type": "core-agent.updated" }),
        });
        if place != "chat_page" && saved.text.chars().count() > SENT_CHARS {
            out["warning"] = format!("Only the first {SENT_CHARS} characters reach the teammate. Make it shorter.").into();
        }
        out["before"] = json!(before);
        out[place] = json!(saved);
        Ok(out)
    }
}

/// The text changed since it was read. Without the text: only a success leaves the board with the saved keys hidden.
fn moved() -> Refused {
    refused(409, "These instructions are not the ones you read, so nothing was saved. Read them again with action instructions.")
}

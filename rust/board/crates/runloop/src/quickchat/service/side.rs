//! Side questions ("Ask aside", `side` in the chat's file): a floating chat on a copy of a working ticket's
//! conversation, launched as the ticket's run was (`runloop/aside.rs`). It is a quick chat in every other way: its own
//! identity, its own log, kept in Past chats.
//!
//! - `side`: `{ ticketId, title, at, note? }`: the ticket, when the copy was taken (only entries after it show), and
//!   `note` until the AI has been told that this is a side question.
//! - `sideRun`: the launch (`SideSeed`), never sent to the page.

use crate::runloop::writer::Writer;
use super::*;
use crate::provider::CLAUDE;
use crate::runloop::aside::{self, SideSeed};

/// The launch a side chat's replies start with; None for any other chat.
pub(super) fn seed(c: &Map<String, Value>) -> Option<SideSeed> {
    c.get("side").filter(|v| v.is_object())?;
    c.get("sideRun").and_then(SideSeed::from_json)
}

/// The ticket a side chat is about.
pub(super) fn ticket(c: &Map<String, Value>) -> Option<&str> {
    c.get("side")?.get("ticketId")?.as_str()
}

/// What goes with the next message: the side question's note, until the AI has had it.
pub(super) fn note(c: &Map<String, Value>) -> Option<String> {
    let side = c.get("side")?;
    js::truthy(side.get("note")).then(|| crate::prompts::chat::aside_note(side["ticketId"].as_str().unwrap_or(""), side["title"].as_str().unwrap_or("")))
}

/// `side` with the note still to be told, or told.
pub(crate) fn with_note(c: &Map<String, Value>, on: bool) -> Option<Value> {
    let mut side = c.get("side")?.as_object()?.clone();
    if on {
        side.insert("note".into(), json!(true));
    } else {
        side.shift_remove("note");
    }
    Some(Value::Object(side))
}

impl QuickChats {
    /// The folder a chat's replies run in: the board's, or for a side chat its ticket's.
    pub(crate) fn chat_cwd(c: &Map<String, Value>, profile: &Map<String, Value>) -> String {
        seed(c).map(|s| s.cwd.to_string_lossy().into_owned()).unwrap_or_else(|| s(profile, "path").unwrap_or(".").to_string())
    }

    /// "Ask aside": `text` in a new side chat on a copy of the ticket's conversation as it is now. Err(409, body) when
    /// it can't be asked now. Blocking: copies the conversation with nothing held.
    pub fn ask_aside(&self, slug: &str, ticket: &str, text: &str, writer: Writer) -> Result<Value, (u16, Value)> {
        let no = |status: u16, m: &str| (status, json!({ "error": m }));
        let msg = js::trim(text).to_string();
        if msg.is_empty() {
            return Err(no(400, "message is empty"));
        }
        if js::len16(&msg) > MESSAGE_MAX {
            return Err(no(413, "message is too long"));
        }
        let runs = self.browser_runs.get().and_then(Weak::upgrade).ok_or_else(|| no(503, "the board is still starting; try again in a moment"))?;
        let from = runs.aside_from(slug, ticket).map_err(|(status, m)| no(status, &m))?;
        let fields = self.fields_for(slug, &from.face).map_err(|e| no(409, &e.message))?;
        let talk = self.talk(slug, &fields);
        if talk.ai != from.ai {
            return Err(no(409, &format!("{} works on another AI now than this ticket's run. Ask again once the run has finished.", talk.name)));
        }
        self.ready(&talk).map_err(|block| (409, block))?;
        let sid = self.copy_for_side(&from.ai, &from.session, &from.seed.cwd).map_err(|e| no(409, &e))?;
        let at = now();
        let mut c = obj(json!({
            "id": new_id(), "sessionId": sid, "title": null, "firstMessage": msg, "createdAt": at, "updatedAt": at,
            "started": true, "ticketId": null, "error": null, "provider": from.ai,
            "side": { "ticketId": ticket, "title": from.title, "at": at, "note": true }, "sideRun": from.seed.to_json(),
        }));
        if let Some(name) = fields.get("teammate") {
            c.insert("conversationWith".into(), name.clone());
        }
        c.extend(fields);
        let profile = self.profile(slug).ok_or_else(|| no(404, "board not found"))?;
        let recipient = self.who(slug).filter(|w| w.personal).map(|_| (talk.face.clone(), talk.ai));
        let saved: Chat = Arc::new(c);
        {
            let _w = self.writes.lock();
            if self.shutting_down.load(Ordering::SeqCst) {
                return Err(no(503, "The board is restarting. Try again in a moment."));
            }
            self.write_chat(slug, &saved, saved.clone()).map_err(|e| no(e.status, &e.message))?;
            self.start(slug, profile, saved.clone(), msg, recipient, writer);
        }
        self.emit(slug, &saved);
        Ok(self.view(slug, &saved))
    }

    /// A copy of conversation `sid` in the same folder, while its run may go on. Blocking.
    fn copy_for_side(&self, ai: &str, sid: &str, cwd: &Path) -> Result<String, String> {
        if ai == CLAUDE {
            return aside::copy_claude(sid, cwd);
        }
        let provider = self.providers.get(ai).ok_or("This teammate's AI is unavailable.")?;
        self.rt.block_on(provider.copy_conversation(sid, cwd, cwd, None))
    }

    /// A side chat whose ticket's folder is gone (the ticket was finished) moves to the board's folder, with its
    /// conversation, so it can go on. `always`: also while the folder is there (Make ticket works in the board's).
    /// Any other chat is left as it is. Blocking.
    pub(crate) fn settle_side(&self, slug: &str, id: &str, c: Chat, always: bool) -> Result<Chat, String> {
        let Some(mut seed) = seed(&c) else { return Ok(c) };
        let home = self.profile(slug).and_then(|p| s(&p, "path").map(str::to_string)).unwrap_or_default();
        if home.is_empty() || seed.cwd == Path::new(&home) || (!always && seed.cwd.is_dir()) {
            return Ok(c);
        }
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        let ai = s(&c, "provider").unwrap_or(CLAUDE);
        let moved = if ai == CLAUDE {
            // Its file is gone: the chat carries on from its own record, as any other (`continue_lost`).
            match crate::provider::transcript(CLAUDE, &sid) {
                None => sid,
                Some(file) => {
                    let to = text::random_uuid();
                    crate::runloop::branch::fork_session(&file, &sid, &to, &seed.cwd.to_string_lossy(), &home, &[])?;
                    to
                }
            }
        } else {
            let provider = self.providers.get(ai).ok_or("This teammate's AI is unavailable.")?;
            // The AI starts in a folder that is there.
            self.rt.block_on(provider.copy_conversation(&sid, Path::new(&home), Path::new(&home), None))?
        };
        seed.cwd = home.into();
        self.patch(slug, id, obj(json!({ "sessionId": moved, "sideRun": seed.to_json() }))).ok_or_else(|| "Could not save the chat.".into())
    }
}

//! A quick chat's Rewind (the chat only: quick chats never change files back), Undo rewind, Fork from here and Make
//! ticket (`src/chat/quickchat.ts`). Blocking: called from the routes' blocking threads.
//!
//! Claude-only: Rewind and Fork from here cut and copy Claude Code's session file (`Capabilities::rewind`).

mod history;
use history::History;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{fork_title, session_file};
use super::rewind::{self, RewindError};
use crate::quickchat::service::{ChatError, QuickChats};
use crate::quickchat::text::{TITLE_MAX, auto_title};
use crate::runs::js;
use crate::tickets::writer::block;

/// Makes the ticket for Make ticket: (board, reserved id, title, body, partOf, the chat's session, the chat's box answers) → the
/// new ticket's view, or (status, message). With the box answers goes the teammate the chat is with (`teammate`,
/// `teammateAt`, `teammatePrompt`). The box answers are the chat's `keyCards` / `connectCards` (only those
/// present), copied onto the ticket so a box answered in the quick chat stays answered in the ticket's chat. Board
/// mode builds it from the ticket writes and the chat's session fields.
pub type MakeTicket = Arc<dyn Fn(&str, &str, &str, &str, Option<&str>, &History, &Map<String, Value>) -> Result<Value, (u16, String)> + Send + Sync>;

const FRONT_DESK_REWIND: &str = "This chat came from Telegram, which ckanban no longer has, so it can't be rewound or forked. Start a new chat.";

const REWINDING: &str = "The chat is being rewound, undone or forked right now. Try again in a moment.";

fn key(slug: &str, id: &str) -> String {
    format!("{slug}/{id}")
}

fn fail<T>(status: u16, m: impl Into<String>) -> Result<T, ChatError> {
    Err(ChatError { status, message: m.into() })
}

fn s<'a>(c: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    c.get(k).and_then(Value::as_str)
}

/// The chat marked as being rewound until it drops.
pub struct QuickGuard {
    chats: Arc<QuickChats>,
    key: String,
}

impl Drop for QuickGuard {
    fn drop(&mut self) {
        self.chats.rewinding.lock().remove(&self.key);
    }
}

fn refused(e: RewindError, other: u16) -> ChatError {
    match e {
        RewindError::Refused(m) => ChatError { status: 409, message: m },
        RewindError::Failed(m) => ChatError { status: other, message: m },
    }
}

impl QuickChats {
    /// Board mode's Make ticket (`make_ticket_hook`).
    pub fn set_make_ticket(&self, f: MakeTicket) {
        *self.make_ticket.lock() = Some(f);
    }

    /// `rewindBlocked`: why the chat can't be rewound or forked right now (the same rules as a ticket's).
    pub fn rewind_blocked(&self, slug: &str, id: &str, held: bool) -> Option<String> {
        let Some(c) = self.get(slug, id) else { return Some("chat not found".into()) };
        let k = key(slug, id);
        if !held && self.rewinding.lock().contains(&k) {
            return Some(REWINDING.into());
        }
        if js::truthy(c.get("ticketId")) {
            return Some("This chat became a ticket. Continue it in the ticket's chat.".into());
        }
        // An older ckanban's Telegram front desk chat never runs again: a rewind or a fork (a new chat without
        // `frontDesk`) would let it run with a normal quick chat's rights.
        if js::truthy(c.get("frontDesk")) {
            return Some(FRONT_DESK_REWIND.into());
        }
        if self.making.lock().contains(&k) {
            return Some("This chat is being made into a ticket.".into());
        }
        if self.is_running(slug, id) {
            return Some("Your teammate is working. Stop it or wait until it has replied.".into());
        }
        if c.get("pending").and_then(Value::as_array).is_some_and(|p| !p.is_empty()) {
            return Some("A message is still waiting to be sent. Try again once it has gone.".into());
        }
        None
    }

    /// `withRewind`'s start, checked under the chats' write lock so a message being sent can't slip in.
    fn begin_rewind(self: &Arc<Self>, slug: &str, id: &str) -> Result<QuickGuard, ChatError> {
        let _w = self.writes.lock();
        if let Some(b) = self.rewind_blocked(slug, id, false) {
            return fail(409, b);
        }
        let k = key(slug, id);
        self.rewinding.lock().insert(k.clone());
        Ok(QuickGuard { chats: self.clone(), key: k })
    }

    /// `rewind`: the chat cut back to the user's message (`entry`); `entries` the conversation as the UI shows it.
    pub fn rewind_chat(self: &Arc<Self>, slug: &str, id: &str, entry: &Value, entries: &[Value]) -> Result<Value, ChatError> {
        let _g = self.begin_rewind(slug, id)?;
        let c = self.get_or_404(slug, id)?;
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        let Some(file) = session_file(&sid) else { return fail(404, "The conversation file is missing.") };
        let uuid = entry.get("uuid").and_then(Value::as_str).unwrap_or("");
        let text = entry.get("text").and_then(Value::as_str).unwrap_or("").to_string();
        let at = entry.get("at").and_then(Value::as_str).unwrap_or("");
        let messages = rewind::messages_from(entries, uuid);
        let me = self.clone();
        let (s2, i2) = (slug.to_string(), id.to_string());
        let still = move || me.rewind_blocked(&s2, &i2, true);
        let cid = s(&c, "id").unwrap_or(id).to_string();
        let r = block(rewind::apply_rewind(None, &cid, uuid, &text, at, rewind::ChatCut::File(&file), false, &rewind::Elsewhere::default(), &sid, &still)).map_err(|e| refused(e, 400))?;
        self.append_log(slug, id, &crate::sessions::log_chat::rewind_event(&sid, uuid));
        let new_sid = r.cut.empty.then(crate::quickchat::text::random_uuid);
        let mut undo = r.undo;
        undo.insert("messages".into(), json!(messages));
        undo.insert("newSessionId".into(), new_sid.clone().map(Value::String).unwrap_or(Value::Null));
        let mut p = Map::new();
        if new_sid.is_some() && c.get("earlierSessions").and_then(Value::as_array).is_none_or(Vec::is_empty) {
            undo.insert("firstMessage".into(), c.get("firstMessage").cloned().unwrap_or(Value::Null));
            p.insert("firstMessage".into(), Value::Null);
            // patch checks under the write lock whether this title is still automatic.
            p.insert("title".into(), Value::Null);
            p.insert("titleState".into(), Value::Null);
        }
        // The message that told a side chat's AI what it is may be gone now: the next one says it again.
        if let Some(side) = crate::quickchat::service::side::with_note(&c, true).filter(|_| c.get("sideRun").is_some_and(Value::is_object)) {
            p.insert("side".into(), side);
        }
        p.insert("rewindUndo".into(), Value::Object(undo));
        if let Some(n) = new_sid {
            p.insert("sessionId".into(), json!(n));
            p.insert("started".into(), json!(false));
        }
        self.patch(slug, id, p);
        Ok(json!({ "text": text, "restored": 0, "messages": messages, "files": 0, "undo": true }))
    }

    /// `undoRewindBlocked`.
    pub fn undo_rewind_blocked(&self, slug: &str, id: &str, held: bool) -> Option<String> {
        if let Some(b) = self.rewind_blocked(slug, id, held) {
            return Some(b);
        }
        let c = self.get(slug, id)?;
        let u = c.get("rewindUndo").and_then(Value::as_object);
        let sid = s(&c, "sessionId");
        let u_sid = u.and_then(|u| u.get("sessionId")).and_then(Value::as_str);
        let started = sid != u_sid && (js::truthy(c.get("started")) || sid.is_some_and(|x| self.session_exists(x)));
        let file = u.and(u_sid).and_then(session_file);
        block(rewind::undo_blocked(u, rewind::UndoChat::File(file.as_deref()), (sid, started), false))
    }

    /// `undoRewind`: the chat as it was just before the last rewind.
    pub fn undo_rewind_chat(self: &Arc<Self>, slug: &str, id: &str) -> Result<Value, ChatError> {
        let _g = self.begin_rewind(slug, id)?;
        if let Some(b) = self.undo_rewind_blocked(slug, id, true) {
            return fail(409, b);
        }
        let c = self.get_or_404(slug, id)?;
        let u = c.get("rewindUndo").and_then(Value::as_object).cloned().unwrap_or_default();
        let u_sid = u.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
        let Some(file) = session_file(&u_sid) else { return fail(409, "The chat from before the rewind is gone, so it can't come back.") };
        let me = self.clone();
        let (s2, i2) = (slug.to_string(), id.to_string());
        let still = move || me.rewind_blocked(&s2, &i2, true);
        let cid = s(&c, "id").unwrap_or(id).to_string();
        let mut r = block(rewind::apply_undo(&u, rewind::UndoChat::File(Some(&file)), &cid, false, &still)).map_err(|e| refused(e, 500))?;
        self.append_log(slug, id, &crate::sessions::log_chat::rewind_undo_event(&u_sid));
        let mut p = obj(json!({ "rewindUndo": null }));
        if let Some(first) = u.get("firstMessage") {
            p.insert("firstMessage".into(), first.clone());
        }
        if u.get("newSessionId").and_then(Value::as_str).is_some_and(|x| !x.is_empty()) {
            p.insert("sessionId".into(), json!(u_sid));
            p.insert("started".into(), json!(true));
        }
        self.patch(slug, id, p);
        r["filesReason"] = json!("unchanged");
        Ok(r)
    }

    /// `fork`: a new quick chat "<title> (fork)" whose conversation ends just before the user message `uuid`.
    pub fn fork_chat(&self, slug: &str, id: &str, uuid: &str) -> Result<Value, ChatError> {
        let Some(profile) = self.profile(slug) else { return fail(404, format!("board {slug} not found")) };
        if let Some(b) = self.rewind_blocked(slug, id, false) {
            return fail(409, b);
        }
        let c = self.get_or_404(slug, id)?;
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        let Some(file) = session_file(&sid) else { return fail(404, "The conversation file is missing.") };
        let raw = std::fs::read_to_string(&file).unwrap_or_default();
        let Some((text, cut)) = rewind::cut_session(&raw, uuid) else { return fail(400, "The chat can't be forked from this message.") };
        let now = crate::tickets::writer::now();
        let title_of = |x: &Map<String, Value>| match x.get("title").and_then(Value::as_str) {
            Some(t) => t.to_string(),
            None => auto_title(s(x, "firstMessage")),
        };
        let list = self.list(slug);
        let titles: Vec<String> = list.iter().map(|x| title_of(x)).collect();
        let title = fork_title(&title_of(&c), titles.iter().map(String::as_str), Some(TITLE_MAX));
        let mut next = obj(json!({
            "id": ckanban_core::atomic::new_id(), "sessionId": crate::quickchat::text::random_uuid(), "title": title, "firstMessage": null,
            "createdAt": now, "updatedAt": now, "started": false, "ticketId": null, "error": null,
        }));
        // With the same teammate, in the conversation that already has its words.
        for k in ["ai", "botSeat", "teammate", "teammateAt", "teammateLabel", "conversationWith"] {
            if let Some(v) = c.get(k) {
                next.insert(k.into(), v.clone());
            }
        }
        if !cut.empty {
            // A side chat's fork is one too, in the same folder.
            for k in ["side", "sideRun"] {
                if let Some(v) = c.get(k) {
                    next.insert(k.into(), v.clone());
                }
            }
            if let Some(side) = crate::quickchat::service::side::with_note(&c, true).filter(|_| c.get("sideRun").is_some_and(Value::is_object)) {
                next.insert("side".into(), side);
            }
            let path = &Self::chat_cwd(&c, &profile);
            let to = next.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
            crate::runloop::branch::fork_session_text(&file, text, &sid, &to, path, path, &[]).map_err(|e| ChatError { status: 400, message: e })?;
            next.insert("started".into(), json!(true));
            next.insert("firstMessage".into(), c.get("firstMessage").cloned().unwrap_or(Value::Null));
        }
        let saved = self.save(slug, next);
        self.emit(slug, &saved);
        Ok(self.view(slug, &saved))
    }

    /// `makeTicket`: a Backlog ticket that continues this conversation; the chat takes no more messages.
    pub fn make_ticket(&self, slug: &str, id: &str, part_of: Option<&str>) -> Result<(Value, Value), ChatError> {
        self.confirm_ticket(slug, id, part_of, None)
    }

    pub(crate) fn confirm_ticket(&self, slug: &str, id: &str, part_of: Option<&str>, edited: Option<(&str, &str, &str)>) -> Result<(Value, Value), ChatError> {
        let k = key(slug, id);
        {
            // Under the chats' write lock, like a rewind's start: a rewind or undo under way can't cut the transcript
            // after the ticket has taken it over (threads run at once here, unlike Bun).
            let _w = self.writes.lock();
            if self.rewinding.lock().contains(&k) {
                return fail(409, REWINDING);
            }
            if !self.making.lock().insert(k.clone()) {
                return fail(409, "This chat is already being made into a ticket.");
            }
            // A box answer under way would land on the chat after its answers were copied to the ticket. The answer
            // side adds itself first and then checks `making`, so one of the two always sees the other.
            let busy = format!("{k}/");
            if self.answering.lock().iter().any(|a| a.starts_with(&busy)) {
                self.making.lock().remove(&k);
                return fail(409, "A box in this chat is being answered. Try again in a moment.");
            }
        }
        let out = self.make_ticket_now(slug, id, part_of, edited);
        self.making.lock().remove(&k);
        out
    }

    fn make_ticket_now(&self, slug: &str, id: &str, part_of: Option<&str>, edited: Option<(&str, &str, &str)>) -> Result<(Value, Value), ChatError> {
        let c = self.get_or_404(slug, id)?;
        if js::truthy(c.get("frontDesk")) {
            return fail(409, "This chat came from Telegram, which ckanban no longer has, so it can't become a ticket. Start a new chat.");
        }
        let maker = self.make_ticket.lock().clone();
        let Some(maker) = maker else { return fail(503, "the board is still starting; try again in a moment") };
        if let Some(t) = s(&c, "ticketId").filter(|t| !t.is_empty())
            && self.ticket_exists(slug, t)
        {
            return fail(409, "This chat is already a ticket.");
        }
        if self.is_running(slug, id) {
            return fail(409, "Your teammate is still replying. Wait for it to finish, or stop it, then try again.");
        }
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        if !js::truthy(c.get("started")) && !self.session_exists(&sid) {
            return fail(409, "Send a message first.");
        }
        let (title, body) = if let Some((title, description, revision)) = edited {
            if revision != Self::ticket_revision(&c) {
                return fail(409, "The chat changed. Review a fresh draft before making a ticket.");
            }
            (title.to_owned(), description.to_owned())
        } else {
            let title = match c.get("title").and_then(Value::as_str) {
                Some(t) => t.to_string(),
                None => auto_title(s(&c, "firstMessage")),
            };
            let first = js::trim(s(&c, "firstMessage").unwrap_or("")).to_string();
            let quoted = first.split('\n').map(|l| format!("> {l}")).collect::<Vec<_>>().join("\n");
            let body = if first.is_empty() {
                "Started from a quick chat on the board.".to_string()
            } else {
                format!("Started from a quick chat on the board.\n\nFirst message:\n\n{quoted}")
            };
            (title, body)
        };
        // A side question's conversation is in its ticket's folder; the new ticket starts in the board's.
        let c = self.settle_side(slug, id, c, true).map_err(|message| ChatError { status: 409, message })?;
        let sid = s(&c, "sessionId").unwrap_or("").to_string();
        // The teammate the chat is with sits at the new ticket's desk (an AI's own is found by the AI alone).
        let mut cards = Map::new();
        let talk = self.talk(slug, &c);
        self.check_conversion(slug, &c, &talk)?;
        if let Some(row) = talk.row.filter(|_| talk.face.starts_with(ckanban_core::floating_ais::TEAMMATE_PREFIX)) {
            cards.insert("teammate".into(), row.get("name").cloned().unwrap_or(Value::Null));
            cards.insert("teammateAt".into(), json!(crate::tickets::writer::now()));
            cards.insert("teammatePrompt".into(), json!(crate::team::presets::own_prompt(&row)));
        }
        for field in ["keyCards", "connectCards"] {
            if let Some(m) = c.get(field).and_then(Value::as_object).filter(|m| !m.is_empty()) {
                cards.insert(field.into(), Value::Object(m.clone()));
            }
        }
        // What came before the side question folds away in the new ticket's chat, as in a branch.
        if let Some(side) = c.get("side") {
            cards.insert("branchedFrom".into(), side["ticketId"].clone());
            cards.insert("branchPoint".into(), json!({ "at": side["at"], "sourceTitle": side["title"] }));
        }
        let history = History::prepare(&c, &sid, self.activity_path(slug, id), &mut cards)?;
        // Record intent first. The making guard excludes chat edits while the
        // ticket is prepared, without holding the chat lock during board work.
        let tid = ckanban_core::layout::new_ticket_id(ckanban_core::time::now_ms());
        let mut record = (*c).clone();
        record.insert("pendingTicketId".into(), json!(tid));
        self.write_chat(slug, &record, c.clone())?;
        cards.insert("quickChatId".into(), json!(id));
        let ticket = match maker(slug, &tid, &title, &body, part_of, &history, &cards) {
            Ok(t) => t,
            Err((status, message)) => {
                self.write_chat(slug, &c, c.clone())?;
                return Err(ChatError { status, message });
            }
        };
        record.shift_remove("pendingTicketId");
        record.insert("ticketId".into(), json!(tid));
        record.insert("started".into(), true.into());
        let chat = Arc::new(record);
        let saved = self.write_chat(slug, &chat, chat.clone());
        self.emit(slug, &chat);
        saved?;
        Ok((ticket, self.view(slug, &chat)))
    }

    /// `store.getTicket(slug, id)` exists (Make ticket's partOf check).
    pub fn ticket_on_board(&self, slug: &str, id: &str) -> bool {
        self.ticket_exists(slug, id)
    }

    fn ticket_exists(&self, slug: &str, id: &str) -> bool {
        !id.is_empty() && id != "." && id != ".." && !id.contains(['/', '\\', '\0']) && self.chats_dir(slug).parent().is_some_and(|p| p.join("tickets").join(id).join("ticket.md").exists())
    }
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// Publish the fully linked Backlog ticket, then add the note and parent suggestion.
pub fn make_ticket_hook(runs: Arc<crate::runloop::RunLoop>, writes: Arc<crate::tickets::routes::Writes>) -> MakeTicket {
    Arc::new(move |slug: &str, tid: &str, title: &str, body: &str, part_of: Option<&str>, history: &History, cards: &Map<String, Value>| {
        let tickets = runs.tickets.clone();
        let mut input = obj(json!({ "title": title, "body": body, "status": "backlog", "provider": history.provider }));
        if let Some(p) = part_of {
            input.insert("partOf".into(), json!(p));
        }
        // Link before publication. No provisional ticket is ever visible or
        // passed to ordinary deletion, which would remove the chat's pasted files.
        let session = history.session;
        if session.len() != 36 || !session.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
            return Err((400, "invalid session id".into()));
        }
        let profile = runs.profile(slug).ok_or_else(|| (400, "board not found".to_string()))?;
        let mut fields = cards.clone();
        fields.insert("sessionId".into(), json!(session));
        fields.insert("workdir".into(), profile.get("path").cloned().unwrap_or(Value::Null));
        fields.insert("lastRunAt".into(), json!(crate::tickets::writer::now()));
        input.insert(crate::tickets::writer::EXTRA_FIELDS.into(), Value::Object(fields));
        // Reserve an empty directory exclusively before streaming the log outside
        // the board lock. Only ticket.md makes the directory a ticket.
        let dir = tickets.ticket_dir(slug, tid);
        std::fs::create_dir_all(dir.parent().unwrap()).map_err(|e| (500, e.to_string()))?;
        std::fs::create_dir(&dir).map_err(|e| (500, e.to_string()))?;
        let result = history.retain(&dir).map_err(|m| (500, m))
            .and_then(|_| tickets.create_from_chat(slug, tid, input));
        let t = result.inspect_err(|_| {
            // Only our private copy and its empty directory. Never delete shared attachments.
            let _ = std::fs::remove_file(dir.join("activity.jsonl"));
            let _ = std::fs::remove_dir(&dir);
        })?;
        tickets.note(slug, &t.id, "Made from a quick chat: its conversation continues in this ticket's chat.");
        if part_of.is_none() {
            crate::extras::suggest_parent(slug, &t.id);
        }
        let now = tickets.get(slug, &t.id).unwrap_or(t);
        Ok(writes.view_pub(slug, &now))
    })
}

//! The quick chat routes in board mode (`/api/profiles/:p/chats...`, Bun's `src/api/chats.ts`): the list and its
//! pages, a new chat, one chat, rename, delete, a message, stop, the conversation, one tool call and the key box and
//! Connect box answers (`key-cards`, `connect-cards`). Same answers,
//! statuses and order of checks as Bun (an unknown chat is 404 before the user check).
//!
//! Rewind, Undo rewind, Fork and Make ticket, the Context panel (`context`) and "Say it simpler" (`simplified`,
//! `simplify`) are R7b's (`crate::chat::quick`, `ChatExtras`).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::index::CHAT_PAGE;
use super::service::{ChatError, QuickChats};
use crate::runs::js as rjs;
use crate::sessions::service::Sessions;
use crate::sessions::settle::{self, AGENT_STEP_TAIL};
use crate::tickets::sent_ids::{self, Sent};

/// Supplied by the daemon. Only a proven pass grants access to all settings.
pub enum RoutineActor {
    Board { live: crate::runloop::live_pass::Live, tickets: Arc<crate::tickets::writer::Tickets> },
    Outside,
}

/// What the routes read from a request. The server checked the Host, the Origin of a change and the JSON type.
#[derive(Debug, Clone)]
pub struct ChatReq {
    pub method: String,
    /// The path as sent (still percent-encoded).
    pub path: String,
    pub query: Option<String>,
    /// The body as JSON; Err(()) when it isn't JSON (Bun: 400 `invalid JSON body`); Ok(None) when not read (GET, DELETE).
    pub body: Result<Option<Value>, ()>,
    /// The user's own page sent it: a message's `requestId` counts (`sent_ids`).
    pub page: bool,
}

/// An answer: status and JSON body; None for 204.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Option<Value>,
}

/// `userOnly` for this request: true when the user's own browser (or phone) sent it. Called only when needed.
pub type UserCheck = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = bool> + Send>> + Send>;

const WHAT: &str = "Quick chats";

/// `userOnly`'s refusal text.
pub fn refusal(what: &str) -> String {
    format!(
        "{what} is for the user only, from the board in a browser: a board run, a check script or another program can't do it. Ask the user to do it in the board."
    )
}

fn reply(status: u16, body: Value) -> Reply {
    Reply { status, body: Some(body) }
}

fn err(status: u16, msg: impl Into<String>) -> Reply {
    reply(status, json!({ "error": msg.into() }))
}

fn from(e: ChatError) -> Reply {
    err(e.status, e.message)
}

/// The route parts after `/api` (decoded), when this is a quick chat route: `profiles`, slug, `chats`, ...
pub fn parts_of(path: &str) -> Option<Vec<String>> {
    let raw: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if raw.len() < 4 || raw[0] != "api" || raw[1] != "profiles" || !matches!(raw[3],"chats"|"bot-homes") {
        return None;
    }
    let mut out = Vec::with_capacity(raw.len() - 1);
    for p in &raw[1..] {
        // A malformed escape: Bun throws (500); the satellite has no quick chats, so it isn't handed on (400 here).
        out.push(percent_encoding::percent_decode_str(p).decode_utf8().ok()?.into_owned());
    }
    Some(out)
}

/// Whether the server should hand this request to the quick chat routes (cheap, no file read).
pub fn wanted(path: &str) -> bool {
    parts_of(path).is_some()
}

/// What a teammate that looks at the Chat page in a board browser may read of a teammate's own chat or a visit: the chat,
/// its conversation, a step and the plain-words versions (`parts` from `parts_of`).
pub fn to_look_at(method: &str, parts: &[String]) -> bool {
    method == "GET" && matches!(parts.iter().skip(4).map(String::as_str).collect::<Vec<_>>()[..], [] | ["conversation" | "simplified"] | ["tool", _])
}

/// The methods whose body Bun reads on these routes (POST and PATCH).
pub fn reads_body(method: &str) -> bool {
    method == "POST" || method == "PATCH"
}

/// `URLSearchParams.get`: the first value of `key`, `+` as a space, percent-decoded.
fn query_get(q: Option<&str>, key: &str) -> Option<String> {
    let dec = |s: &str| percent_encoding::percent_decode_str(&s.replace('+', " ")).decode_utf8_lossy().into_owned();
    q?.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (dec(k) == key).then(|| dec(v))
    })
}

/// An empty message after trimming: `send` refuses it (400) before the usage check.
fn js_trim_empty(text: &str) -> bool {
    crate::sessions::js::trim(text).is_empty()
}

/// `String(body?.text ?? "")`.
fn text_of(body: &Option<Value>) -> String {
    match body.as_ref().and_then(|b| b.get("text")) {
        None | Some(Value::Null) => String::new(),
        Some(v) => rjs::to_string(v),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(f).await.ok()
}

fn later_task(what: &str, task: &str) -> Reply {
    err(501, format!("{what} isn't in the Rust board yet ({task}); turn board mode off to use it."))
}

impl QuickChats {
    /// Say it simpler and the Context panel (R7b), once board mode has made them.
    fn chat_extras(&self) -> Option<Arc<crate::chat::extras::ChatExtras>> {
        self.extras.get().and_then(std::sync::Weak::upgrade)
    }

    /// The answer to a quick chat route (`parts` from `parts_of`).
    pub async fn answer(self: &Arc<Self>, sessions: &Arc<Sessions>, req: ChatReq, user: UserCheck, actor: Option<RoutineActor>) -> Reply {
        let Some(parts) = parts_of(&req.path) else { return err(400, "bad path") };
        let m = req.method.as_str();
        let slug = parts[1].clone();
        if parts[2]=="bot-homes" {
            if !user().await {return err(403,refusal("Teammate profiles"))}
            let me=self.clone();
            return blocking(move || {
                let body=match req.body {Ok(Some(b))=>b,_=>return err(400,"Expected JSON")};
                if req.method!="POST" || !slug.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'-'|b'_')) || slug.is_empty() || me.profile(&slug).is_none(){return err(404,"Unknown board or method")}
                match me.bot_request(&slug,&parts[3..],body,actor.as_ref()){
                    Ok(v)=>reply(200,v),
                    Err(e)=>err(if e.kind() == std::io::ErrorKind::AlreadyExists || e.to_string().contains("changed"){409}else{400},e.to_string())
                }
            }).await.unwrap_or_else(||err(500,"Teammate request failed"));
        }
        let me = self.clone();
        let s1 = slug.clone();
        if !blocking(move || me.profile(&s1).is_some()).await.unwrap_or(false) {
            return err(404, format!("board {slug} not found"));
        }
        let body = || -> Result<Option<Value>, Reply> { req.body.clone().map_err(|()| err(400, "invalid JSON body")) };
        let q = req.query.as_deref();
        if parts.len() == 3 && m == "GET" {
            let me = self.clone();
            // Historical IDs remain searchable after a teammate is hidden.
            let on = query_get(q, "ai").filter(|a| !a.is_empty());
            if on.as_deref().is_some_and(|id| ckanban_core::floating_ais::teammate_of(id).is_none()) {
                let (service, board) = (me.clone(), slug.clone());
                if blocking(move || service.who(&board).is_some_and(|w| w.personal)).await.unwrap_or(true) {
                    return err(400, "Choose a teammate with teammate:<id>");
                }
            }
            // No limit: every chat, for a page opened before the list came in pages.
            let search = query_get(q, "q").unwrap_or_default();
            let Some(limit) = query_get(q, "limit").or_else(|| (!search.is_empty()).then(|| CHAT_PAGE.to_string())) else {
                return blocking(move || {
                    let all = me.list_on(&slug, on.as_deref());
                    reply(200, Value::Array(me.views(&slug, &all)))
                })
                .await
                .unwrap_or_else(|| err(500, "list failed"));
            };
            let n = rjs::number_of_str(&limit);
            let n = if n == 0.0 || n.is_nan() { CHAT_PAGE } else { n };
            let before = query_get(q, "before");
            return blocking(move || {
                let (chats, next) = me.search_page(&slug, n, before.as_deref(), on.as_deref(), &search);
                reply(200, json!({ "chats": me.views(&slug, &chats), "next": next }))
            })
            .await
            .unwrap_or_else(|| err(500, "list failed"));
        }
        // A new chat starts with its first message.
        if parts.len() == 3 && m == "POST" {
            if !user().await {
                return err(403, refusal(WHAT));
            }
            let b = match body() {
                Ok(b) => b,
                Err(r) => return r,
            };
            let ai = match b.as_ref().and_then(|b| b.get("ai")) {
                None | Some(Value::Null) => None,
                Some(Value::String(a)) => Some(a.clone()),
                Some(_) => return err(400, "Choose a teammate with teammate:<id>"),
            };
            let me = self.clone();
            let text = text_of(&b);
            let writer = self.writer_of(req.page, &text, b.as_ref());
            // "Ask aside" on a working ticket: the message starts a side chat on a copy of its conversation.
            if let Some(ticket) = b.as_ref().and_then(|b| b.get("asideOf")).and_then(Value::as_str).map(str::to_string) {
                return blocking(move || match me.ask_aside(&slug, &ticket, &text, writer) {
                    Ok(v) => reply(201, v),
                    Err((status, body)) => reply(status, body),
                })
                .await
                .unwrap_or_else(|| err(500, "The side question didn't start."));
            }
            return blocking(move || {
                let fields = match me.new_chat_fields(&slug, ai.as_deref()) {
                    Ok(f) => f,
                    Err(e) => return from(e),
                };
                // The AI is out or signed out: no chat is made, the page says until when.
                if !js_trim_empty(&text)
                    && let Err(block) = me.ready(&me.talk(&slug, &fields))
                {
                    return reply(409, block);
                }
                me.send_new_on(&slug, &text, fields, writer).map_or_else(from, |v| reply(201, v))
            })
            .await
            .unwrap_or_else(|| err(500, "send failed"));
        }
        if parts.len() < 4 {
            return err(404, "not found");
        }
        let cid = parts[3].clone();
        let me = self.clone();
        let (s1, c1) = (slug.clone(), cid.clone());
        let Some(Some(chat)) = blocking(move || me.get(&s1, &c1)).await else { return err(404, "chat not found") };
        let sub = parts.get(4).map(String::as_str);
        // A teammate's visit from the Chat page is there to be read; what goes on in it is that chat's (`trip.rs`).
        if chat.contains_key("trip") && m != "GET" {
            return err(409, "This is a teammate's visit. Write to the teammate in its chat on the Chat page.");
        }
        if chat.contains_key("botId") {
            if matches!(sub,Some("ticket"|"ticket-draft"|"fork"|"rewind"|"rewind-undo")) || m=="DELETE" || (m=="PATCH" && req.body.as_ref().ok().and_then(Option::as_ref).is_some_and(|b|b.get("ai").is_some())){
                return err(409,"Keep the home chat with its teammate. Change Agent in the profile.")
            }
            if sub==Some("conversation") && m=="GET" {
                let before=query_get(q,"before").and_then(|x|x.parse().ok());
                let limit=query_get(q,"limit").and_then(|x|x.parse().ok()).unwrap_or(20);
                let me=self.clone();
                return blocking(move || me.home_conversation(&slug,&cid,&chat,before,limit).map_or_else(|e|err(500,e.to_string()),|v|reply(200,v))).await.unwrap_or_else(||err(500,"Chat read failed"))
            }
        }
        match (parts.len(), sub, m) {
            (4, _, "GET") => reply(200, self.view(&slug, &chat)),
            // The Context panel: how much of Claude's memory the chat fills (GET cached, POST checks now).
            (5, Some("context"), "GET" | "POST") => {
                let Some(x) = self.chat_extras() else { return later_task("The Context panel", "R7b") };
                if m == "POST" && !user().await {
                    return err(403, refusal("Checking a chat's context"));
                }
                let key = format!("chat/{slug}/{cid}");
                let me = self.clone();
                let (s1, c1) = (slug.clone(), cid.clone());
                let spec = blocking(move || me.context_spec(&s1, &c1)).await.unwrap_or(Ok(None));
                if m == "POST" {
                    let s = match spec {
                        Ok(s) => s,
                        Err(e) => return err(409, e),
                    };
                    let sid = s.as_ref().map(|s| s.session_id.clone());
                    if let Some(s) = s {
                        x.contexts.refresh(&key, s).await;
                    }
                    return blocking(move || reply(200, x.contexts.view(&key, sid.as_deref()))).await.unwrap_or_else(|| err(500, "context failed"));
                }
                let sid = spec.ok().flatten().map(|s| s.session_id);
                blocking(move || reply(200, x.contexts.view(&key, sid.as_deref()))).await.unwrap_or_else(|| err(500, "context failed"))
            }
            (4, _, "PATCH") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                let b = match body() {
                    Ok(b) => b.unwrap_or(Value::Null),
                    Err(r) => return r,
                };
                // `{ai}` changes the AI of the chat's next replies; `{title}` (or a body with neither) renames it.
                let ai = match b.get("ai") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(a)) => Some(a.clone()),
                    Some(_) => return err(400, "Choose a teammate with teammate:<id>"),
                };
                let rename = ai.is_none() || b.get("title").is_some();
                let title = b.get("title").and_then(Value::as_str).map(str::to_string);
                let me = self.clone();
                blocking(move || {
                    let mut out = None;
                    if let Some(a) = &ai {
                        out = Some(me.set_ai(&slug, &cid, a, b.get("expectedFace"))?);
                    }
                    if rename {
                        out = Some(me.rename(&slug, &cid, title.as_deref())?);
                    }
                    Ok(out.unwrap_or(Value::Null))
                })
                .await
                .map_or_else(|| err(500, "rename failed"), |r: Result<Value, ChatError>| r.map_or_else(from, |v| reply(200, v)))
            }
            (4, _, "DELETE") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                match self.remove(&slug, &cid).await {
                    Ok(()) => Reply { status: 204, body: None },
                    Err(e) => from(e),
                }
            }
            (5, Some("messages"), "POST") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                let b = match body() {
                    Ok(b) => b,
                    Err(r) => return r,
                };
                let me = self.clone();
                let text = text_of(&b);
                let sessions = sessions.clone();
                let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let page = req.page;
                blocking(move || {
                    let request = b.as_ref().and_then(|v| v.get("requestId")).and_then(Value::as_str).filter(|_| page);
                    let sent = match sent_ids::claim(me.sent_ids_path(&slug, &cid), request) {
                        Sent::New(claim) => claim,
                        // A Retry of a message that went in before: nothing happens a second time.
                        Sent::Before(before) => {
                            let mut v = me.get(&slug, &cid).map_or(Value::Null, |c| me.view(&slug, &c));
                            before.mark(&mut v);
                            return reply(200, v);
                        }
                        Sent::Busy => return err(503, sent_ids::BUSY),
                    };
                    // The AI is out or signed out: nothing is sent, the page says until when.
                    if !js_trim_empty(&text)
                        && let Some(block) = me.chat_block(&slug, &chat)
                    {
                        return reply(409, block);
                    }
                    let writer = me.writer_of(page, &text, b.as_ref());
                    let v = match me.send_with(&slug, Some(&cid), &text, None, false, false, b.as_ref().and_then(|v| v.get("expectedFace")), writer) {
                        Ok(v) => v,
                        Err(e) => return from(e),
                    };
                    sent.accepted(None);
                    // The user's own message while a Connect box waits: the box closes, and a sign-in finishing later
                    // tells Claude nothing.
                    let entries = sessions.cache.get(&sid).map(|p| p.entries.clone()).unwrap_or_default();
                    me.carry_on_connect(&slug, &cid, &entries);
                    reply(200, me.get(&slug, &cid).map_or(v, |c| me.view(&slug, &c)))
                })
                .await
                .unwrap_or_else(|| err(500, "send failed"))
            }
            (5, Some("stop"), "POST") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                self.stop(&slug, &cid);
                let me = self.clone();
                let v = blocking(move || {
                    let c = me.get(&slug, &cid).unwrap_or(chat);
                    me.view(&slug, &c)
                })
                .await;
                v.map_or_else(|| err(500, "stop failed"), |v| reply(200, v))
            }
            (5, Some("ticket-draft"), "POST") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                match self.draft_ticket(sessions.clone(), slug, cid).await {
                    Ok(draft) => reply(200, draft),
                    Err(e) => from(e),
                }
            }
            (5, Some("ticket"), "POST") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                let b = match body() {
                    Ok(Some(b)) if b.is_object() => b,
                    Ok(None) => json!({}),
                    _ => return err(400, "Expected ticket details."),
                };
                let part_of = match b.get("partOf") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(p)) if !p.is_empty() => Some(p.clone()),
                    Some(_) => return err(400, "partOf must be a ticket id"),
                };
                let me = self.clone();
                blocking(move || {
                    if let Some(p) = &part_of
                        && !me.ticket_on_board(&slug, p)
                    {
                        return err(400, format!("ticket {p} not found (partOf)"));
                    }
                    let edited = match (b.get("title"), b.get("description"), b.get("revision")) {
                        (None, None, None) => None,
                        (Some(Value::String(t)), Some(Value::String(d)), Some(Value::String(r)))
                            if !t.trim().is_empty() && !t.trim().contains(['\r','\n']) && !d.trim().is_empty() && !r.is_empty() =>
                                Some((t.trim(), d.trim(), r.as_str())),
                        _ => return err(400, "Include a title, description and draft revision."),
                    };
                    match me.confirm_ticket(&slug, &cid, part_of.as_deref(), edited) {
                        Ok((ticket, chat)) => reply(201, json!({ "ticket": ticket, "chat": chat })),
                        Err(e) => from(e),
                    }
                })
                .await
                .unwrap_or_else(|| err(500, "make ticket failed"))
            }
            (5, Some("rewind"), "GET" | "POST") => {
                // Rewind (chat only: quick chats never change files back), like a ticket's.
                let b = if m == "POST" {
                    if !user().await {
                        return err(403, refusal(WHAT));
                    }
                    match body() {
                        Ok(b) => b.unwrap_or(Value::Null),
                        Err(r) => return r,
                    }
                } else {
                    Value::Null
                };
                let uuid = if m == "POST" {
                    match b.get("uuid") {
                        None | Some(Value::Null) => String::new(),
                        Some(v) => rjs::to_string(v),
                    }
                } else {
                    query_get(q, "uuid").unwrap_or_default()
                };
                let me = self.clone();
                let sessions = sessions.clone();
                let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let get = m == "GET";
                blocking(move || {
                    let entries = sessions.cache.get(&sid).map(|p| (*p.entries).clone()).unwrap_or_default();
                    let Some(entry) = entries.iter().find(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid.as_str()) && rjs::truthy(e.get("rewind"))).cloned() else {
                        return err(404, "This message can't be rewound to.");
                    };
                    if get {
                        return reply(200, json!({ "blocked": me.rewind_blocked(&slug, &cid, false), "files": null, "filesReason": "quick-chat" }));
                    }
                    me.rewind_chat(&slug, &cid, &entry, &entries).map_or_else(from, |v| reply(200, v))
                })
                .await
                .unwrap_or_else(|| err(500, "rewind failed"))
            }
            (5, Some("rewind-undo"), "GET" | "POST") => {
                let me = self.clone();
                if m == "GET" {
                    let u = chat.get("rewindUndo").filter(|v| !v.is_null()).cloned();
                    return blocking(move || {
                        let messages = u.as_ref().and_then(|u| u.get("messages")).cloned().filter(|v| !v.is_null()).unwrap_or(json!(0));
                        reply(200, json!({ "available": u.is_some(), "blocked": me.undo_rewind_blocked(&slug, &cid, false), "messages": messages, "files": 0, "filesSaved": false }))
                    })
                    .await
                    .unwrap_or_else(|| err(500, "undo failed"));
                }
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                blocking(move || me.undo_rewind_chat(&slug, &cid).map_or_else(from, |v| reply(200, v))).await.unwrap_or_else(|| err(500, "undo failed"))
            }
            (5, Some("fork"), "POST") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                let b = match body() {
                    Ok(b) => b.unwrap_or(Value::Null),
                    Err(r) => return r,
                };
                let uuid = match b.get("uuid") {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => rjs::to_string(v),
                };
                let me = self.clone();
                let sessions = sessions.clone();
                let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                blocking(move || {
                    let entries = sessions.cache.get(&sid).map(|p| (*p.entries).clone()).unwrap_or_default();
                    let Some(entry) = entries.iter().find(|e| e.get("uuid").and_then(Value::as_str) == Some(uuid.as_str()) && rjs::truthy(e.get("rewind"))) else {
                        return err(404, "The chat can't be forked from this message.");
                    };
                    let text = entry.get("text").cloned().unwrap_or(Value::Null);
                    match me.fork_chat(&slug, &cid, &uuid) {
                        Ok(next) => reply(201, json!({ "id": next.get("id").cloned().unwrap_or(Value::Null), "text": text, "chat": next })),
                        Err(e) => from(e),
                    }
                })
                .await
                .unwrap_or_else(|| err(500, "fork failed"))
            }
            (5, Some("conversation"), "GET") => {
                let me = self.clone();
                let sessions = sessions.clone();
                let q = req.query.clone();
                blocking(move || me.conversation(&sessions, &slug, &cid, &chat, q.as_deref())).await.unwrap_or_else(|| err(500, "conversation failed"))
            }
            // "Say it simpler" for the chat's replies, like a ticket's.
            (5, Some("simplified"), "GET") => {
                let Some(x) = self.chat_extras() else { return later_task("Say it simpler", "R7b") };
                let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let file = self.simplified_path(&slug, &cid);
                let by = crate::chat::simplify::wants_by(req.query.as_deref().unwrap_or(""));
                let me = self.clone();
                blocking(move || {
                    // A teammate's own chat keeps its replies in rows, whatever session they were written in.
                    let entries = match cid.strip_prefix("home") {
                        Some(bot) => me.page_entries(&slug, bot, &crate::chat::simplify::Simplifier::saved_for(&file)),
                        None => x.sessions.cache.get(&sid).map(|p| (*p.entries).clone()).unwrap_or_default(),
                    };
                    reply(200, x.simplifier.saved_in(&file, &entries, by))
                })
                .await
                .unwrap_or_else(|| err(500, "simplified failed"))
            }
            (5, Some("simplify"), "POST") => {
                if !user().await {
                    return err(403, refusal(WHAT));
                }
                let Some(x) = self.chat_extras() else { return later_task("Say it simpler", "R7b") };
                let b = match body() {
                    Ok(b) => b,
                    Err(r) => return r,
                };
                let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let uuid = b.as_ref().and_then(|b| b.get("uuid")).and_then(Value::as_str).map(str::to_string);
                let (x2, me, slug2, cid2) = (x.clone(), self.clone(), slug.clone(), cid.clone());
                let entry = blocking(move || {
                    let u = uuid?;
                    if let Some(bot) = cid2.strip_prefix("home") {
                        return me.page_entries(&slug2, bot, &[u]).pop();
                    }
                    x2.sessions.cache.get(&sid)?.entries.iter().find(|e| e.get("uuid").and_then(Value::as_str) == Some(u.as_str())).cloned()
                })
                .await
                .flatten();
                let Some(e) = entry else { return err(404, "no such message in this chat") };
                let title = match self.view(&slug, &chat).get("title") {
                    None => "undefined".to_string(),
                    Some(v) => rjs::to_string(v),
                };
                match x.simplifier.simplify_in(&slug, self.simplified_path(&slug, &cid), self.side_spend_path(&slug, &cid), &title, &e).await {
                    Ok(v) => reply(200, v),
                    Err((status, msg)) => err(status, msg),
                }
            }
            // A key box's or Connect box's answer (`ask_keys`, `ask_connection` in this chat), like a ticket's.
            (6, Some(which @ ("key-cards" | "connect-cards")), "POST") => {
                let what = if which == "key-cards" { "Saving keys" } else { "Answering a connect box" };
                if !user().await {
                    return err(403, refusal(what));
                }
                let b = match body() {
                    Ok(b) => b.unwrap_or(Value::Null),
                    Err(r) => return r,
                };
                let me = self.clone();
                let sessions = sessions.clone();
                let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let (uuid, keys) = (parts[5].clone(), which == "key-cards");
                blocking(move || {
                    let entries = sessions.cache.get(&sid).map(|p| p.entries.clone()).unwrap_or_default();
                    let r = if keys { me.answer_key_box(&slug, &cid, &uuid, &b, &entries) } else { me.answer_connect_box(&slug, &cid, &uuid, &b, &entries) };
                    r.map_or_else(from, |v| reply(202, v))
                })
                .await
                .unwrap_or_else(|| err(500, "answer failed"))
            }
            (6, Some("tool"), "GET") => {
                let sessions = sessions.clone();
                // The current conversation first, then the lost ones before it, newest first.
                let mut sids: Vec<String> = vec![chat.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string()];
                if let Some(list) = chat.get("earlierSessions").and_then(Value::as_array) {
                    sids.extend(list.iter().rev().filter_map(|e| e.get("sessionId").and_then(Value::as_str)).map(str::to_string));
                }
                // A step of an older reply in a teammate's own chat (`?row=`): the session it was written in.
                let row = crate::index::routes::param(req.query.as_deref().unwrap_or(""), "row").and_then(|r| r.parse::<u64>().ok());
                let of_row = cid.strip_prefix("home").zip(row).map(|(bot, n)| (self.clone(), slug.clone(), bot.to_string(), n));
                let tool = parts[5].clone();
                let log = self.activity_path(&slug, &cid);
                let find = move || {
                    if let Some(s) = of_row.and_then(|(me, slug, bot, n)| me.page_row(&slug, &bot, n).ok()?["session"].as_str().map(str::to_string)) {
                        sids.insert(0, s);
                    }
                    sids.iter().find_map(|sid| {
                        sessions.cache.tool_detail(sid, &tool).or_else(|| {
                            let raw = crate::sessions::log_chat::session_text(&log, sid)?;
                            crate::provider::claude::history::tooldetail::find_tool_detail(&raw, &tool)
                        })
                    })
                };
                match blocking(find).await.flatten() {
                    Some(d) => reply(200, d),
                    None => err(404, "tool call not found"),
                }
            }
            _ => err(404, "not found"),
        }
    }

    /// The conversation, newest last, paged like a ticket's. Blocking (reads the transcript).
    fn conversation(&self, sessions: &Arc<Sessions>, slug: &str, cid: &str, chat: &Map<String, Value>, q: Option<&str>) -> Reply {
        let sid = chat.get("sessionId").and_then(Value::as_str).unwrap_or("");
        // PATCH changes the next recipient, never the session that produced a turn.
        let face = |owner: Option<&Value>| owner.and_then(Value::as_str).filter(|s| !s.is_empty())
            .map(ckanban_core::floating_ais::teammate_id);
        let current_face = face(chat.get("conversationWith").or_else(|| chat.get("botId")));
        // From Claude's own file while it exists, else from the chat's run log.
        let log = self.activity_path(slug, cid);
        let parsed = sessions.cache.get(sid).or_else(|| crate::sessions::log_chat::read(&log)?.get(sid));
        let empty = Arc::new(Vec::new());
        // A side question's chat shows only its own part, not the ticket's conversation it was copied from.
        let own = |entries: &Arc<Vec<Value>>| crate::runloop::aside::own_entries(chat, entries.clone());
        let current = parsed.as_ref().map_or(empty, |p| own(&p.entries));
        // Conversations the AI lost come first (from its file, else the run log), each followed by a note.
        let earlier = chat.get("earlierSessions").and_then(Value::as_array).filter(|a| !a.is_empty());
        let all = match earlier {
            None => current,
            Some(list) => {
                let mut all = Vec::new();
                for e in list {
                    let esid = e.get("sessionId").and_then(Value::as_str).unwrap_or("");
                    if let Some(p) = sessions.cache.get(esid).or_else(|| crate::sessions::log_chat::read(&log)?.get(esid)) {
                        // Keep unknown earlier sessions explicitly neutral, even after another handoff.
                        let earlier_face = json!(face(e.get("conversationWith")));
                        all.extend(own(&p.entries).iter().map(|x| {
                            let mut x = x.clone();
                            if let Some(o) = x.as_object_mut() {
                                o.shift_remove("rewind");
                                o.insert("chatFace".into(), earlier_face.clone());
                            }
                            x
                        }));
                    }
                    let text = crate::sessions::carry::lost_divider(Some(e)).unwrap_or_else(|| "Fresh chat from here.".to_string());
                    all.push(json!({ "uuid": format!("fresh-chat-{esid}"), "at": e.get("endedAt").cloned().unwrap_or(Value::Null), "role": "assistant", "kind": "board", "text": text }));
                }
                all.extend(current.iter().cloned());
                Arc::new(all)
            }
        };
        let mut all = with_swaps(all, chat.get("accountSwaps"));
        let receipts = self.chats_dir(slug).join(format!("{cid}.restarts.json"));
        if receipts.exists() {
            crate::sessions::restart_receipts::merge(&receipts, Arc::make_mut(&mut all));
        }
        let len = all.len() as f64;
        let limit = query_get(q, "limit").map_or(f64::NAN, |v| rjs::number_of_str(&v));
        let limit = 500f64.min(1f64.max(if limit == 0.0 || limit.is_nan() { 100.0 } else { limit }));
        let before = query_get(q, "before").map_or(len, |v| rjs::number_of_str(&v));
        // Math.min/max with NaN give NaN; slice(NaN, NaN) is empty and the start goes out as null.
        let end = if before.is_nan() { f64::NAN } else { 0f64.max(len.min(before)) };
        let start = if end.is_nan() { f64::NAN } else { 0f64.max(end - limit) };
        let active = self.is_running(slug, cid);
        let now = ckanban_core::time::now_ms();
        let (a, b) = if end.is_nan() { (0, 0) } else { (start as usize, end as usize) };
        // Older agent steps are requested for one row only. Keep the same page limit as the initial tail.
        let step_before = query_get(q, "stepBefore").and_then(|s| s.parse::<usize>().ok());
        let entries: Vec<Value> = all[a.min(b)..b]
            .iter()
            .enumerate()
            .map(|(offset, e)| {
                let Some(o) = e.as_object() else { return e.clone() };
                let mut o = o.clone();
                // Board notes and inserted restart commands (no kind) have no teammate.
                if matches!(o.get("kind").and_then(Value::as_str), Some("text" | "tool" | "agent" | "workflow"))
                    && !o.contains_key("chatFace") && let Some(face) = &current_face
                {
                    o.insert("chatFace".into(), json!(face));
                }
                if let Some(w) = o.get("workflow").and_then(Value::as_object) {
                    let mut w = settle::settle_workflow(w, active, now);
                    w.shift_remove("script");
                    w.shift_remove("scriptPath");
                    o.insert("workflow".into(), Value::Object(w));
                } else if let Some(ag) = o.get("agent").and_then(Value::as_object) {
                    let mut ag = settle::settle_agent(ag, active, now);
                    if ag.get("steps").and_then(Value::as_array).is_some_and(|v| v.len() > AGENT_STEP_TAIL) {
                        ag.insert("chatIndex".into(), json!(a + offset));
                    }
                    if let Some(Value::Array(steps)) = ag.get_mut("steps") {
                        if let Some(end) = step_before {
                            steps.truncate(end);
                        }
                        let cut = steps.len().saturating_sub(AGENT_STEP_TAIL);
                        steps.drain(..cut);
                    }
                    o.insert("agent".into(), Value::Object(ag));
                }
                Value::Object(o)
            })
            .collect();
        reply(200, json!({ "entries": entries, "start": ckanban_core::jsnum::num(start), "total": all.len() }))
    }
}

/// The conversation with a board line where its Claude account changed (`accountSwaps`, oldest first), each before the
/// first entry after it.
fn with_swaps(all: Arc<Vec<Value>>, swaps: Option<&Value>) -> Arc<Vec<Value>> {
    let Some(swaps) = swaps.and_then(Value::as_array).filter(|s| !s.is_empty()) else { return all };
    let at = |v: &Value| v.get("at").and_then(Value::as_str).unwrap_or("").to_string();
    let line = |s: &Value| json!({ "uuid": format!("account-{}", at(s)), "at": s.get("at"), "role": "assistant", "kind": "board", "text": s.get("text") });
    let mut left = swaps.iter().peekable();
    let mut out = Vec::with_capacity(all.len() + swaps.len());
    for e in all.iter() {
        let when = at(e);
        while !when.is_empty() && let Some(s) = left.next_if(|s| at(s) <= when) {
            out.push(line(s));
        }
        out.push(e.clone());
    }
    out.extend(left.map(line));
    Arc::new(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_change_is_a_line_before_the_next_message() {
        let e = |id: &str, at: &str| json!({ "uuid": id, "at": at });
        let all = Arc::new(vec![e("1", "2026-12-17T10:00:00.000Z"), e("x", ""), e("2", "2026-12-17T12:00:00.000Z")]);
        let swaps = json!([{ "at": "2026-12-17T11:00:00.000Z", "text": "B" }, { "at": "2026-12-17T13:00:00.000Z", "text": "A" }]);
        let out = with_swaps(all.clone(), Some(&swaps));
        let ids: Vec<&str> = out.iter().map(|x| x["text"].as_str().or(x["uuid"].as_str()).unwrap()).collect();
        assert_eq!(ids, ["1", "x", "B", "2", "A"]);
        assert_eq!(with_swaps(all.clone(), None), all);
    }

    #[test]
    fn paths_and_queries() {
        assert_eq!(parts_of("/api/profiles/ask/chats").unwrap(), ["profiles", "ask", "chats"]);
        assert_eq!(parts_of("/api/profiles/ask/chats/ab12/tool/tu_x").unwrap().len(), 6);
        assert!(parts_of("/api/profiles/ask/chat/search").is_none());
        assert!(parts_of("/api/profiles/ask").is_none());
        assert_eq!(query_get(Some("limit=1&before=a%7Cb%7Cc"), "before").as_deref(), Some("a|b|c"));
        assert_eq!(text_of(&Some(json!({"text": 5}))), "5");
        assert_eq!(text_of(&None), "");
    }
}

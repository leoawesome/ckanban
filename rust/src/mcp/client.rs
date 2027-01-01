//! The daemon's HTTP API as `BoardClient` in src/cli/client.ts calls it: same paths, bodies, headers and errors.
//! Answers stay loose JSON (serde_json::Value): the tools read them the way the Bun tools read theirs.

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::client::legacy::Client as HyperClient;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use serde_json::{Value, json};

use super::js::{enc, query};

pub const DAEMON_DOWN: &str = "ckanban daemon not running, run `ckanban install` or `ckanban dev`";
/// Set on every board run's claude process ("<profile>/<ticket id>").
pub const RUN_ENV: &str = "CKANBAN_TICKET";
pub const RUN_HEADER: &str = "x-ckanban-run";
pub const QUICK_CHAT_ENV: &str = "CKANBAN_QUICK_CHAT";
/// The board a teammate's chat works on, when it is saved on another one (`Identity::chat_board`).
pub const CHAT_BOARD_ENV: &str = "CKANBAN_CHAT_BOARD";
pub const QUICK_CHAT_HEADER: &str = "x-ckanban-quick-chat";
pub const HUDDLE_AGENT_ENV: &str = "CKANBAN_HUDDLE_AGENT";
pub const HUDDLE_HEADER: &str = "x-ckanban-huddle-agent";
pub const SOURCE_HEADER: &str = "x-ckanban-source";
/// A remote agent's name (percent-encoded), on every request its tool calls make (`crate::remote_agents`): the board
/// shows what it made or said as that agent's.
pub const AGENT_HEADER: &str = ckanban_board::tickets::routes::AGENT_HEADER;
/// An ask_ticket answer's pass (`ckanban_board::runloop::ask`): its tools read one ticket and nothing else.
pub const ASK_ENV: &str = ckanban_board::runloop::ask::ASK_ENV;
pub const ASK_HEADER: &str = ckanban_board::runloop::ask::ASK_HEADER;
/// The live pass the board gives each run and chat (`ckanban_board::runloop::live_pass`).
pub const PASS_ENV: &str = "CKANBAN_TEAM_TOKEN";
/// Comments get_ticket prints at a time (COMMENTS_PAGE).
pub const COMMENTS_PAGE: u32 = 50;

/// A tool's failure: its message becomes an error result.
#[derive(Debug, Clone)]
pub enum Fail {
    Msg(String),
}

impl Fail {
    pub fn msg(m: impl Into<String>) -> Self {
        Fail::Msg(m.into())
    }
    pub fn text(&self) -> &str {
        match self {
            Fail::Msg(m) => m,
        }
    }
}

pub type R<T> = Result<T, Fail>;

/// `ClientError(msg)` as an early return.
pub fn err<T>(m: impl Into<String>) -> R<T> {
    Err(Fail::msg(m))
}

/// Who calls the huddle API from a run (HuddleCaller): its ticket and, for a huddle agent, CKANBAN_HUDDLE_AGENT.
#[derive(Default, Clone)]
pub struct Caller {
    pub run: Option<String>,
    pub agent: Option<String>,
}

pub struct Client {
    http: HyperClient<HttpConnector, Full<Bytes>>,
    base: String,
    /// CKANBAN_QUICK_CHAT of this process, sent on every request.
    quick_chat: Option<String>,
    /// CKANBAN_ASK, sent on every request: the daemon then lets it read only its one ticket.
    ask: Option<String>,
    /// CKANBAN_TEAM_TOKEN, sent on every request: the proof of which live run or chat this process belongs to
    /// (`crate::identify`).
    pass: Option<String>,
    /// A remote agent's name, percent-encoded (`AGENT_HEADER`).
    agent: Option<(String, String)>,
}

type Headers = Vec<(&'static str, String)>;

impl Client {
    pub fn new(port: u16, env: &super::Env) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        Client {
            http: HyperClient::builder(TokioExecutor::new()).build(connector),
            // 127.0.0.1, not localhost: the daemon only listens on IPv4 and checks the Host header.
            base: format!("http://127.0.0.1:{port}"),
            quick_chat: env.get(QUICK_CHAT_ENV).map(str::to_string),
            ask: env.get(ASK_ENV).map(str::to_string),
            pass: env.get(PASS_ENV).filter(|_| env.get(ASK_ENV).is_none()).map(str::to_string),
            agent: None,
        }
    }

    /// The client of a remote agent's tool calls: nothing from an environment, its name on every request.
    pub fn for_agent(port: u16, name: &str, id: &str) -> Self {
        let mut c = Self::new(port, &super::Env(Default::default()));
        c.agent = Some((enc(name), id.to_owned()));
        c
    }

    async fn req(&self, method: &str, path: &str, body: Option<&Value>, extra: Headers) -> R<Value> {
        let raw = body.map(|v| ("application/json", Bytes::from(v.to_string())));
        self.send(method, path, raw, extra).await
    }

    /// A request with any body: its content type and bytes.
    async fn send(&self, method: &str, path: &str, body: Option<(&str, Bytes)>, extra: Headers) -> R<Value> {
        let mut b = Request::builder().method(method).uri(format!("{}{}", self.base, path));
        if let Some((ty, _)) = &body {
            b = b.header("content-type", *ty);
        }
        if let Some(qc) = &self.quick_chat {
            b = b.header(QUICK_CHAT_HEADER, qc);
        }
        if let Some(a) = &self.ask {
            b = b.header(ASK_HEADER, a);
        }
        if let Some(p) = &self.pass {
            b = b.header(crate::identify::PASS_HEADER, p);
        }
        if let Some((a, id)) = &self.agent {
            // With this daemon's pass: the board takes an agent's name from nobody else (`remote_agents::board_gate`).
            b = b.header(AGENT_HEADER, a).header(crate::remote_agents::ID_HEADER, id).header(crate::remote_agents::PASS_HEADER, crate::remote_agents::pass());
        }
        for (k, v) in extra {
            b = b.header(k, v);
        }
        let payload = body.map(|(_, bytes)| bytes).unwrap_or_default();
        let req = b.body(Full::new(payload)).map_err(|_| Fail::msg(DAEMON_DOWN))?;
        let res = self.http.request(req).await.map_err(|_| Fail::msg(DAEMON_DOWN))?;
        let status = res.status().as_u16();
        if status == 204 {
            return Ok(Value::Null);
        }
        let bytes = res.into_body().collect().await.map_err(|_| Fail::msg(DAEMON_DOWN))?.to_bytes();
        let text = String::from_utf8_lossy(&bytes);
        let data: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or(Value::Null) };
        if !(200..300).contains(&status) {
            return Err(Fail::Msg(match data.get("error") {
                Some(Value::Null) | None => format!("{method} {path} failed: {status}"),
                Some(e) => super::js::show(Some(e)),
            }));
        }
        Ok(data)
    }

    async fn get(&self, path: &str, extra: Headers) -> R<Value> {
        self.req("GET", path, None, extra).await
    }

    fn by(run: Option<&str>) -> Headers {
        run.filter(|r| !r.is_empty()).map(|r| vec![(RUN_HEADER, r.to_string())]).unwrap_or_default()
    }

    fn as_caller(c: &Caller) -> Headers {
        let mut h = vec![(SOURCE_HEADER, "mcp".to_string())];
        h.extend(Self::by(c.run.as_deref()));
        if let Some(a) = c.agent.as_deref().filter(|a| !a.is_empty()) {
            h.push((HUDDLE_HEADER, a.to_string()));
        }
        h
    }

    fn p(slug: &str) -> String {
        format!("/api/profiles/{}", enc(slug))
    }
    fn t(slug: &str, id: Option<&str>) -> String {
        let base = format!("{}/tickets", Self::p(slug));
        id.map_or(base.clone(), |id| format!("{base}/{}", enc(id)))
    }
    fn m(slug: &str, id: Option<&str>) -> String {
        let base = format!("{}/memory", Self::p(slug));
        id.map_or(base.clone(), |id| format!("{base}/{}", enc(id)))
    }
    fn s(slug: &str, id: Option<&str>) -> String {
        let base = format!("{}/schedules", Self::p(slug));
        id.map_or(base.clone(), |id| format!("{base}/{}", enc(id)))
    }
    fn j(slug: &str, id: Option<&str>) -> String {
        let base = format!("{}/jobs", Self::p(slug));
        id.map_or(base.clone(), |id| format!("{base}/{}", enc(id)))
    }
    fn h(slug: &str, hid: &str) -> String {
        format!("{}/huddles/{}", Self::p(slug), enc(hid))
    }

    // Boards and tickets.
    /// Saves an image into the board's attachments (`POST /api/attachments`): `{url, path}`.
    pub async fn upload_image(&self, content_type: &str, bytes: Vec<u8>) -> R<Value> {
        self.send("POST", "/api/attachments", Some((content_type, Bytes::from(bytes))), vec![]).await
    }
    /// Whether a stored attachment exists (`GET /api/attachments/<name>/info`); Err when the board doesn't answer.
    pub async fn attachment_exists(&self, name: &str) -> R<bool> {
        match self.get(&format!("/api/attachments/{}/info", enc(name)), vec![]).await {
            Ok(_) => Ok(true),
            Err(e) if e.text() == DAEMON_DOWN => Err(e),
            Err(_) => Ok(false),
        }
    }
    /// Every board, the teammates' own ones too (`ofTeammate`).
    pub async fn list_profiles(&self) -> R<Value> {
        self.get("/api/profiles?teammates=1", vec![]).await
    }
    /// A page of the board's tickets (scope=list); the board filters.
    pub async fn list_tickets(&self, slug: &str, q: &ListQuery) -> R<Value> {
        let mut p: Vec<(&str, String)> = vec![("scope", "list".into())];
        if let Some(s) = q.status.as_deref() {
            p.push(("status", s.into()));
        }
        if q.tool {
            p.push(("tool", "1".into()));
        }
        if let Some(qq) = q.query.as_deref().map(super::js::trim).filter(|x| !x.is_empty()) {
            p.push(("q", qq.into()));
        }
        if let Some(l) = q.limit {
            p.push(("limit", l.to_string()));
        }
        if let Some(a) = q.after.as_deref() {
            p.push(("after", a.into()));
        }
        self.get(&format!("{}?{}", Self::t(slug, None), query(&p)), vec![]).await
    }
    /// Tickets of every board together (scope=find).
    pub async fn find_tickets(&self, q: &ListQuery) -> R<Value> {
        let mut p: Vec<(&str, String)> = vec![("scope", "find".into())];
        let given = [("status", q.status.clone()), ("q", q.query.clone()), ("limit", q.limit.map(|l| l.to_string())), ("after", q.after.clone()), ("tool", q.tool.then(|| "1".into())), ("doneSince", q.done_since.clone())];
        p.extend(given.into_iter().filter_map(|(k, v)| Some((k, v?))));
        self.get(&format!("/api/tickets?{}", query(&p)), vec![]).await
    }
    /// The Chat page's settings (`on`), without what was said in its chats.
    pub async fn chat_page(&self) -> R<Value> {
        self.get("/api/chat-page", vec![]).await
    }
    /// The Chat page's chat this reply is in (`bot`: its teammate): older messages, and a line to keep.
    pub async fn search_page_chat(&self, bot: &str, q: &str, from: Option<&str>) -> R<Value> {
        let mut p = vec![("q", q.to_string())];
        p.extend(from.map(|f| ("from", f.to_string())));
        self.get(&format!("/api/chat-page/chats/{}/search?{}", enc(bot), query(&p)), vec![]).await
    }
    /// One message of that chat whole (`r` from the search), with neighbours when asked for.
    pub async fn read_page_chat(&self, bot: &str, r: &str, before: Option<f64>, after: Option<f64>) -> R<Value> {
        let mut p = vec![("ref", r.to_string())];
        p.extend([("before", before), ("after", after)].into_iter().filter_map(|(k, v)| Some((k, super::js::num_str(v?)))));
        self.get(&format!("/api/chat-page/chats/{}/message?{}", enc(bot), query(&p)), vec![]).await
    }
    pub async fn keep_for_chat(&self, bot: &str, body: &Value) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/rules", enc(bot)), Some(body), vec![]).await
    }
    /// The teammate's saved questions in that chat (`chatpage/questions.rs`).
    pub async fn page_questions(&self, bot: &str) -> R<Value> {
        self.get(&format!("/api/chat-page/chats/{}/questions", enc(bot)), vec![]).await
    }
    pub async fn save_page_question(&self, bot: &str, body: &Value) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/questions", enc(bot)), Some(body), vec![]).await
    }
    pub async fn tickets_by_ids(&self, slug: &str, ids: &[String]) -> R<Value> {
        let list = ids.iter().map(|i| enc(i)).collect::<Vec<_>>().join(",");
        self.get(&format!("{}?scope=ids&ids={list}", Self::t(slug, None)), vec![]).await
    }
    pub async fn get_ticket(&self, slug: &str, id: &str) -> R<Value> {
        self.get(&Self::t(slug, Some(id)), vec![]).await
    }
    /// The model and effort the ticket's next run uses, defaults worked out.
    pub async fn runs_on(&self, slug: &str, id: &str) -> R<Value> {
        self.get(&format!("{}/runs-on", Self::t(slug, Some(id))), vec![]).await
    }
    pub async fn get_family(&self, slug: &str, id: &str) -> R<Value> {
        self.get(&format!("{}/family", Self::t(slug, Some(id))), vec![]).await
    }
    pub async fn create_ticket(&self, slug: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &Self::t(slug, None), Some(input), Self::by(run)).await
    }
    pub async fn plan_action(&self, slug: &str, id: &str, action: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/plan", Self::t(slug, Some(id))), Some(&json!({ "action": action })), Self::by(run)).await
    }
    pub async fn ask_ticket(&self, slug: &str, id: &str, target: &str, question: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/ask", Self::t(slug, Some(id))), Some(&json!({ "target": target, "question": question })), Self::by(run)).await
    }
    /// The words of the answer are the board's to take: only the ticket is sent.
    pub async fn answer_ticket(&self, bot: &str, board: &str, id: &str) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/answer", super::js::enc(bot)), Some(&json!({ "board": board, "ticketId": id })), vec![]).await
    }
    pub async fn decide_ticket(&self, bot: &str, board: &str, id: &str, answer: &str) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/decide", super::js::enc(bot)), Some(&json!({ "board": board, "ticketId": id, "answer": answer })), vec![]).await
    }
    pub async fn look_decide(&self, board: &str, id: &str, answer: &str) -> R<Value> {
        self.req("POST", &format!("{}/look-decide", Self::t(board, Some(id))), Some(&json!({ "answer": answer })), vec![]).await
    }
    /// go_to_board: starts, goes on with or stops a visit, from the teammate's reply on the Chat page.
    pub async fn go_to_board(&self, bot: &str, body: &Value) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/trips", super::js::enc(bot)), Some(body), vec![]).await
    }
    /// ask_teammate: the caller's pass says which chat it comes from.
    pub async fn ask_teammate(&self, body: &Value) -> R<Value> {
        self.req("POST", "/api/chat-page/ask", Some(body), vec![]).await
    }
    /// A form, card or box of this reply on the Chat page (`chatpage/cards.rs`): the tool's call and what it found.
    pub async fn show_card(&self, bot: &str, tool: &str, input: &Value, result: &str) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/cards", super::js::enc(bot)), Some(&json!({ "tool": tool, "input": input, "result": result })), vec![]).await
    }
    /// The message cards of a teammate's chat there: `what` is "" (a new one), "/check" or "/<card>/report".
    pub async fn chat_send_card(&self, bot: &str, what: &str, input: &Value) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/sends{what}", super::js::enc(bot)), Some(input), vec![]).await
    }
    /// send_file from a teammate's reply on the Chat page (`chatpage/files.rs`).
    pub async fn send_chat_file(&self, bot: &str, path: &str) -> R<Value> {
        self.req("POST", &format!("/api/chat-page/chats/{}/send-file", super::js::enc(bot)), Some(&json!({ "path": path })), vec![]).await
    }
    pub async fn merge_into_main(&self, slug: &str, id: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/merge-into-main", Self::t(slug, Some(id))), Some(&json!({})), Self::by(run)).await
    }
    pub async fn land_milestone(&self, slug: &str, id: &str, summary: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/land", Self::t(slug, Some(id))), Some(&json!({ "summary": summary })), Self::by(run)).await
    }
    pub async fn search_chat(&self, slug: &str, q: &str, ticket: Option<&str>, tools: bool, run: Option<&str>) -> R<Value> {
        let mut p: Vec<(&str, String)> = vec![("q", q.into())];
        if let Some(t) = ticket {
            p.push(("ticket", t.into()));
        }
        if tools {
            p.push(("tools", "1".into()));
        }
        self.get(&format!("{}/chat/search?{}", Self::p(slug), query(&p)), Self::by(run)).await
    }
    pub async fn read_chat(&self, slug: &str, r: &str, before: Option<f64>, after: Option<f64>, run: Option<&str>) -> R<Value> {
        let mut p: Vec<(&str, String)> = vec![("ref", r.into())];
        if let Some(b) = before {
            p.push(("before", super::js::num_str(b)));
        }
        if let Some(a) = after {
            p.push(("after", super::js::num_str(a)));
        }
        self.get(&format!("{}/chat/read?{}", Self::p(slug), query(&p)), Self::by(run)).await
    }
    pub async fn update_status(&self, slug: &str, id: &str, patch: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/status", Self::t(slug, Some(id))), Some(patch), Self::by(run)).await
    }
    pub async fn set_note(&self, slug: &str, id: &str, text: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/note", Self::t(slug, Some(id))), Some(&json!({ "text": text })), Self::by(run)).await
    }
    pub async fn set_plan(&self, slug: &str, id: &str, items: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/run-plan", Self::t(slug, Some(id))), Some(&json!({ "items": items })), Self::by(run)).await
    }
    /// propose_snippet: the look (steps alone) or the offer.
    pub async fn snippet_offer(&self, slug: &str, id: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/snippet-offer", Self::t(slug, Some(id))), Some(input), Self::by(run)).await
    }
    pub async fn gather(&self, slug: &str, id: &str, tickets: &Value, new_group: Option<&str>, run: Option<&str>, hide: bool) -> R<Value> {
        let mut body = json!({ "tickets": tickets, "newGroup": new_group });
        if hide {
            body["hide"] = Value::Bool(true);
        }
        self.req("POST", &format!("{}/gather", Self::t(slug, Some(id))), Some(&body), Self::by(run)).await
    }
    pub async fn update_ticket(&self, slug: &str, id: &str, patch: &Value, run: Option<&str>) -> R<Value> {
        self.req("PATCH", &Self::t(slug, Some(id)), Some(patch), Self::by(run)).await
    }
    /// `cancel`: the waiting jobs to cancel with it ("all" or comma-separated job ids); None keeps them all. Sent in
    /// the body. `force`: also when work in progress goes with it.
    pub async fn delete_ticket(&self, slug: &str, id: &str, cancel: Option<&str>, force: bool, run: Option<&str>) -> R<Value> {
        let mut body = serde_json::Map::new();
        if let Some(c) = cancel {
            body.insert("cancelJobs".into(), c.into());
        }
        if force {
            body.insert("force".into(), true.into());
        }
        let body = (!body.is_empty()).then_some(Value::Object(body));
        self.req("DELETE", &Self::t(slug, Some(id)), body.as_ref(), Self::by(run)).await
    }
    /// A call the user's own buttons on a ticket make (`/tickets/:id/<path>`).
    pub async fn on_ticket(&self, method: &str, slug: &str, id: &str, path: &str, body: &Value, run: Option<&str>) -> R<Value> {
        let body = (method != "GET").then_some(body);
        self.req(method, &format!("{}/{path}", Self::t(slug, Some(id))), body, Self::by(run)).await
    }
    /// A board's settings: only the ones in `patch` change.
    pub async fn update_board(&self, slug: &str, patch: &Value, run: Option<&str>) -> R<Value> {
        self.req("PATCH", &Self::p(slug), Some(patch), Self::by(run)).await
    }
    /// Restarts the board once nothing runs, or (`now`) at once; `again`: also soon after the last one.
    pub async fn restart(&self, now: bool, again: bool, run: Option<&str>) -> R<Value> {
        self.req("POST", if now { "/api/restart/now" } else { "/api/restart" }, Some(&if again { json!({ "again": true }) } else { json!({}) }), Self::by(run)).await
    }
    /// Takes a device away from the ticket that holds it.
    pub async fn free_device(&self, name: &str, slug: &str, id: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("/api/devices/{}/free", enc(name)), Some(&json!({ "profile": slug, "id": id })), Self::by(run)).await
    }
    /// `outside`: the `x-ckanban-source` of a Claude session outside the board (`Ctx::outside_source`).
    pub async fn chat(&self, slug: &str, id: &str, text: &str, run: Option<&str>, outside: Option<String>) -> R<Value> {
        let mut h = Self::by(run);
        if let Some(o) = outside {
            h.push((SOURCE_HEADER, o));
        }
        self.req("POST", &format!("{}/chat", Self::t(slug, Some(id))), Some(&json!({ "text": text })), h).await
    }
    pub async fn stop(&self, slug: &str, id: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/stop", Self::t(slug, Some(id))), Some(&json!({})), Self::by(run)).await
    }
    pub async fn list_comments(&self, slug: &str, id: &str, before: Option<i64>) -> R<Value> {
        let b = before.map(|b| format!("&before={b}")).unwrap_or_default();
        self.get(&format!("{}/comments?last={COMMENTS_PAGE}{b}", Self::t(slug, Some(id))), vec![]).await
    }
    pub async fn comment(&self, slug: &str, id: &str, text: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/comments", Self::t(slug, Some(id))), Some(&json!({ "text": text })), Self::by(run)).await
    }
    pub async fn set_follow_up(&self, slug: &str, id: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/follow-up", Self::t(slug, Some(id))), Some(input), Self::by(run)).await
    }
    pub async fn cancel_follow_up(&self, slug: &str, id: &str, reason: &str, run: Option<&str>) -> R<Value> {
        self.req("DELETE", &format!("{}/follow-up", Self::t(slug, Some(id))), Some(&json!({ "reason": reason })), Self::by(run)).await
    }
    pub async fn notify_user(&self, slug: &str, id: &str, body: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/notify", Self::t(slug, Some(id))), Some(body), Self::by(run)).await
    }
    pub async fn take_devices(&self, slug: &str, id: &str, names: &[String], run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/devices", Self::t(slug, Some(id))), Some(&json!({ "action": "take", "names": names })), Self::by(run)).await
    }
    pub async fn release_devices(&self, slug: &str, id: &str, names: Option<&[String]>, run: Option<&str>) -> R<Value> {
        let names = names.unwrap_or(&[]);
        self.req("POST", &format!("{}/devices", Self::t(slug, Some(id))), Some(&json!({ "action": "release", "names": names })), Self::by(run)).await
    }
    /// send_file from a ticket's own run or chat: the file goes into that ticket's chat (`runloop/send_file.rs`).
    pub async fn send_ticket_file(&self, slug: &str, id: &str, path: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/send-file", Self::t(slug, Some(id))), Some(&json!({ "path": path })), Self::by(run)).await
    }
    pub async fn close_question(&self, slug: &str, id: &str, why: &str, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/close-question", Self::t(slug, Some(id))), Some(&json!({ "why": why })), Self::by(run)).await
    }
    /// offer_message, and the Slack check of a Claude run (`runloop/send_cards.rs`).
    pub async fn offer_message(&self, slug: &str, id: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/send-cards", Self::t(slug, Some(id))), Some(input), Self::by(run)).await
    }
    pub async fn check_message(&self, slug: &str, id: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/send-cards/check", Self::t(slug, Some(id))), Some(input), Self::by(run)).await
    }
    pub async fn update_message(&self, slug: &str, id: &str, card: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &format!("{}/send-cards/{}/report", Self::t(slug, Some(id)), enc(card)), Some(input), Self::by(run)).await
    }
    pub async fn always_ok(&self) -> R<Value> {
        self.get("/api/always-ok", vec![]).await
    }
    pub async fn remove_always_ok(&self, rule: &str, run: Option<&str>) -> R<Value> {
        self.req("DELETE", &format!("/api/always-ok/{}", enc(rule)), None, Self::by(run)).await
    }
    /// A preview has its own address: a board from before it answers 404 there instead of filing the report.
    pub async fn report_bug(&self, input: &Value, preview: bool) -> R<Value> {
        self.req("POST", if preview { "/api/bug-report/preview" } else { "/api/bug-report" }, Some(input), vec![]).await
    }

    // Connections.
    pub async fn claude_servers(&self) -> R<Value> {
        self.get("/api/mcp", vec![]).await
    }
    pub async fn list_connections(&self) -> R<Value> {
        self.get("/api/connections", vec![]).await
    }
    pub async fn list_passes(&self) -> R<Value> {
        self.get("/api/passes", vec![]).await
    }
    pub async fn pass_tools(&self, id: &str) -> R<Value> {
        self.get(&format!("/api/passes/{}/tools", enc(id)), vec![]).await
    }
    pub async fn test_automation(&self, slug: &str, script: &str, passes: &[String]) -> R<Value> {
        self.req("POST", &format!("{}/loops/test", Self::p(slug)), Some(&json!({ "script": script, "passes": passes })), vec![]).await
    }

    // What reads.rs shows.
    pub async fn list_automations(&self, slug: &str) -> R<Value> {
        self.get(&format!("{}/loops", Self::p(slug)), vec![]).await
    }
    /// `previous=1`: the answer has the old values too (`previous`), so the change can be put back.
    pub async fn update_automation(&self, slug: &str, id: &str, patch: &Value, run: Option<&str>) -> R<Value> {
        self.req("PATCH", &format!("{}/loops/{}?previous=1", Self::p(slug), enc(id)), Some(patch), Self::by(run)).await
    }
    pub async fn delete_automation(&self, slug: &str, id: &str, run: Option<&str>) -> R<Value> {
        self.req("DELETE", &format!("{}/loops/{}?previous=1", Self::p(slug), enc(id)), None, Self::by(run)).await
    }
    pub async fn ticket_outputs(&self, slug: &str, id: &str) -> R<Value> {
        self.get(&format!("{}/outputs", Self::t(slug, Some(id))), vec![]).await
    }
    pub async fn ticket_file(&self, slug: &str, id: &str, path: &str) -> R<Value> {
        self.get(&format!("{}/file?path={}", Self::t(slug, Some(id)), enc(path)), vec![]).await
    }
    pub async fn ticket_diff(&self, slug: &str, id: &str) -> R<Value> {
        self.get(&format!("{}/diff", Self::t(slug, Some(id))), vec![]).await
    }
    pub async fn plan_usage(&self) -> R<Value> {
        self.get("/api/usage", vec![]).await
    }
    pub async fn today_spend(&self) -> R<Value> {
        self.get("/api/spend", vec![]).await
    }
    /// The newest `limit` huddles, oldest first: a ticket's, only the open ones, or all.
    pub async fn list_huddles(&self, slug: &str, ticket: Option<&str>, open: bool, limit: usize) -> R<Value> {
        let ticket = ticket.map(|t| format!("&ticket={}", enc(t))).unwrap_or_default();
        let open = if open { "&open=1" } else { "" };
        self.get(&format!("{}/huddles?limit={limit}{ticket}{open}", Self::p(slug)), vec![]).await
    }

    // Schedules and jobs.
    pub async fn list_schedules(&self, slug: &str) -> R<Value> {
        self.get(&Self::s(slug, None), vec![]).await
    }
    pub async fn create_schedule(&self, slug: &str, input: &Value, run: Option<&str>) -> R<Value> {
        self.req("POST", &Self::s(slug, None), Some(input), Self::by(run)).await
    }
    pub async fn update_schedule(&self, slug: &str, id: &str, patch: &Value, run: Option<&str>) -> R<Value> {
        self.req("PATCH", &Self::s(slug, Some(id)), Some(patch), Self::by(run)).await
    }
    pub async fn delete_schedule(&self, slug: &str, id: &str, run: Option<&str>) -> R<Value> {
        self.req("DELETE", &Self::s(slug, Some(id)), None, Self::by(run)).await
    }
    pub async fn run_schedule(&self, slug: &str, id: &str, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/run", Self::s(slug, Some(id))), Some(&json!({})), Self::as_caller(c)).await
    }
    pub async fn schedule_history(&self, slug: &str, id: &str) -> R<Value> {
        self.get(&format!("{}/history", Self::s(slug, Some(id))), vec![]).await
    }
    /// The jobs still waiting to run that a delete of these tickets leaves behind (`?scheduledBy=`).
    pub async fn waiting_jobs(&self, slug: &str, ids: &[String]) -> R<Value> {
        let list = ids.iter().map(|i| enc(i)).collect::<Vec<_>>().join(",");
        self.get(&format!("{}?scheduledBy={list}", Self::j(slug, None)), vec![]).await
    }
    pub async fn list_jobs(&self, slug: &str, ticket_id: Option<&str>) -> R<Value> {
        let path = match ticket_id {
            Some(t) => format!("{}?ticketId={}", Self::j(slug, None), enc(t)),
            None => Self::j(slug, None),
        };
        self.get(&path, vec![]).await
    }
    pub async fn create_job(&self, slug: &str, input: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &Self::j(slug, None), Some(input), Self::as_caller(c)).await
    }
    pub async fn update_job(&self, slug: &str, id: &str, patch: &Value, c: &Caller) -> R<Value> {
        self.req("PATCH", &Self::j(slug, Some(id)), Some(patch), Self::as_caller(c)).await
    }
    pub async fn job_action(&self, slug: &str, id: &str, action: &str, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/{action}", Self::j(slug, Some(id))), Some(&json!({})), Self::as_caller(c)).await
    }
    pub async fn cron_preview(&self, expr: &str) -> R<Value> {
        self.get(&format!("/api/cron/preview?expr={}", enc(expr)), vec![]).await
    }

    // Huddle presets.
    fn hp(slug: &str, name: Option<&str>) -> String {
        format!("{}/huddle-presets{}", Self::p(slug), name.map(|n| format!("/{}", enc(n))).unwrap_or_default())
    }
    pub async fn delete_huddle_preset(&self, slug: &str, name: &str, c: &Caller, scope: Option<&str>) -> R<Value> {
        let q = scope.map(|s| format!("?scope={s}")).unwrap_or_default();
        self.req("DELETE", &format!("{}{q}", Self::hp(slug, Some(name))), None, Self::as_caller(c)).await
    }

    /// What deleting a teammate would leave, and who could take each job and desk.
    pub async fn teammate_handover(&self, slug: &str, name: &str, scope: Option<&str>, c: &Caller) -> R<Value> {
        let q = scope.map(|s| format!("?scope={s}")).unwrap_or_default();
        self.req("GET", &format!("{}/teammates/{}/handover{q}", Self::p(slug), enc(name)), None, Self::as_caller(c)).await
    }
    pub async fn delete_teammate(&self, slug: &str, name: &str, body: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/teammates/{}/delete", Self::p(slug), enc(name)), Some(body), Self::as_caller(c)).await
    }

    // Huddles: the daemon decides who calls from the headers, never from the body.
    pub async fn huddle_read(&self, slug: &str, hid: &str, since: Option<i64>, limit: Option<i64>, c: &Caller) -> R<Value> {
        let mut p: Vec<(&str, String)> = vec![];
        if let Some(s) = since {
            p.push(("since", s.to_string()));
        }
        if let Some(l) = limit {
            p.push(("limit", l.to_string()));
        }
        let q = if p.is_empty() { String::new() } else { format!("?{}", query(&p)) };
        self.get(&format!("{}{q}", Self::h(slug, hid)), Self::as_caller(c)).await
    }
    pub async fn huddle_post(&self, slug: &str, hid: &str, body: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/messages", Self::h(slug, hid)), Some(body), Self::as_caller(c)).await
    }
    pub async fn huddle_status(&self, slug: &str, hid: &str, body: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/status", Self::h(slug, hid)), Some(body), Self::as_caller(c)).await
    }
    pub async fn huddle_close_request(&self, slug: &str, hid: &str, reason: &str, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/close-request", Self::h(slug, hid)), Some(&json!({ "reason": reason })), Self::as_caller(c)).await
    }
    /// What the user's own buttons on a huddle do: close, stop, resume or keep-open.
    pub async fn huddle_control(&self, slug: &str, hid: &str, action: &str, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/{action}", Self::h(slug, hid)), Some(&json!({})), Self::as_caller(c)).await
    }
    pub async fn huddle_mode(&self, slug: &str, hid: &str, handle: &str, mode: &str, c: &Caller) -> R<Value> {
        let path = format!("{}/participants/{}", Self::h(slug, hid), enc(handle));
        self.req("PATCH", &path, Some(&json!({ "mode": mode })), Self::as_caller(c)).await
    }
    pub async fn huddle_findings(&self, slug: &str, hid: &str, body: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/findings", Self::h(slug, hid)), Some(body), Self::as_caller(c)).await
    }
    pub async fn huddle_hand_in(&self, slug: &str, hid: &str, summary: &str, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/hand-ins", Self::h(slug, hid)), Some(&json!({ "summary": summary })), Self::as_caller(c)).await
    }
    pub async fn huddle_review_hand_in(&self, slug: &str, hid: &str, id: &str, accept: bool, reason: &str, c: &Caller) -> R<Value> {
        let path = format!("{}/hand-ins/{}/{}", Self::h(slug, hid), enc(id), if accept { "accept" } else { "reject" });
        self.req("POST", &path, Some(&json!({ "reason": reason })), Self::as_caller(c)).await
    }
    pub async fn huddle_allow_changes(&self, slug: &str, hid: &str, handle: &str, c: &Caller) -> R<Value> {
        let path = format!("{}/participants/{}/allow-changes", Self::h(slug, hid), enc(handle));
        self.req("POST", &path, Some(&json!({})), Self::as_caller(c)).await
    }
    pub async fn huddle_brief(&self, slug: &str, hid: &str, text: &str, c: &Caller) -> R<Value> {
        self.req("PUT", &format!("{}/brief", Self::h(slug, hid)), Some(&json!({ "text": text })), Self::as_caller(c)).await
    }

    // Teammates, squads and starting huddles (P3: propose_*, start_huddle, huddle_add_participant, presets).
    pub async fn routines(&self,slug:&str,id:&str,input:&Value) -> R<Value> {
        self.req("POST",&format!("{}/bot-homes/{}/routines",Self::p(slug),enc(id)),Some(input),vec![]).await
    }
    pub async fn bots(&self, slug: &str) -> R<Value> {
        self.get(&format!("{}/teammates", Self::p(slug)), vec![]).await
    }
    pub async fn list_huddle_presets(&self, slug: &str) -> R<Value> {
        self.get(&Self::hp(slug, None), vec![]).await
    }
    pub async fn teammate_action(&self, manage: bool, slug: &str, input: &Value, c: &Caller) -> R<Value> {
        let action = if manage { "manage" } else { "create" };
        self.req("POST", &format!("{}/teammates/{action}", Self::p(slug)), Some(input), Self::as_caller(c)).await
    }
    /// The memory's list, or one fact whole.
    pub async fn memory(&self, slug: &str, id: Option<&str>, c: &Caller) -> R<Value> {
        self.get(&Self::m(slug, id), Self::as_caller(c)).await
    }
    pub async fn change_memory(&self, method: &str, slug: &str, id: Option<&str>, body: Option<&Value>, c: &Caller) -> R<Value> {
        self.req(method, &Self::m(slug, id), body, Self::as_caller(c)).await
    }
    /// What changed in the memory, newest first, with each change's id (`learned`).
    pub async fn memory_changes(&self, slug: &str) -> R<Value> {
        self.get(&format!("{}/learned", Self::p(slug)), vec![]).await
    }
    /// `clean`, or `changes/<id>/undo|redo`.
    pub async fn memory_history(&self, slug: &str, path: &str, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/learned/{path}", Self::p(slug)), Some(&json!({})), Self::as_caller(c)).await
    }
    pub async fn save_squad(&self, slug: &str, input: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/squads", Self::p(slug)), Some(input), Self::as_caller(c)).await
    }
    pub async fn delete_squad(&self, slug: &str, name: &str, scope: Option<&str>, c: &Caller) -> R<Value> {
        let q = scope.map(|s| format!("?scope={s}")).unwrap_or_default();
        self.req("DELETE", &format!("{}/huddle-templates/{}{q}", Self::p(slug), enc(name)), None, Self::as_caller(c)).await
    }
    pub async fn save_huddle_preset(&self, slug: &str, preset: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &Self::hp(slug, None), Some(preset), Self::as_caller(c)).await
    }
    pub async fn teammate_gallery(&self, slug: &str) -> R<Value> {
        self.get(&format!("{}/teammate-gallery", Self::p(slug)), vec![]).await
    }
    pub async fn huddle_roles(&self, slug: &str) -> R<Value> {
        self.get(&format!("{}/huddle-roles", Self::p(slug)), vec![]).await
    }
    pub async fn list_huddle_templates(&self, slug: &str) -> R<Value> {
        self.get(&format!("{}/huddle-templates", Self::p(slug)), vec![]).await
    }
    pub async fn start_auto_huddle(&self, slug: &str, input: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/huddles/auto", Self::p(slug)), Some(input), Self::as_caller(c)).await
    }
    pub async fn huddle_add(&self, slug: &str, hid: &str, entry: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/participants", Self::h(slug, hid)), Some(entry), Self::as_caller(c)).await
    }
    pub async fn huddle_propose_squad(&self, slug: &str, hid: &str, input: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/squads", Self::h(slug, hid)), Some(input), Self::as_caller(c)).await
    }
    pub async fn huddle_propose_teammate(&self, slug: &str, hid: &str, input: &Value, c: &Caller) -> R<Value> {
        self.req("POST", &format!("{}/teammates", Self::h(slug, hid)), Some(input), Self::as_caller(c)).await
    }
}

/// What list_tickets asks the board for (TicketListQuery).
#[derive(Default)]
pub struct ListQuery {
    pub status: Option<String>,
    pub tool: bool,
    pub query: Option<String>,
    pub limit: Option<i64>,
    pub after: Option<String>,
    /// Only over all boards: finished since then (ISO).
    pub done_since: Option<String>,
}

//! What a person who is in may read ("What a person may read" in `contracts/api.md`). The caller split and checked the
//! path; each board route is called with a path and a query put together here from the checked parts, never with the
//! visitor's own text, and never with anything that would make the visitor a run or the user.

use std::sync::Arc;

use ckanban_board::browsers::cdp::ShotSize;
use ckanban_board::extras::routes as extras;
use ckanban_board::huddles::routes as huddles;
use ckanban_board::sessions::routes as sessions;
use ckanban_board::tickets::routes::{self as writes, Reply};
use hyper::header::HeaderValue;
use hyper::{Response, StatusCode};
use serde_json::{Map, Value, json};

use super::keyfiles::{self, holds_keys};
use super::gate::{Asked, json as answer_json};
use super::view::strip;
use super::{Shares, Visitor};
use crate::board_mode::BoardMode;
use crate::web::{Body, full};

/// A route's own refusal, or None for the one "not found".
type Read = Option<Response<Body>>;

/// The parameters a route knows, taken over by name; everything else is dropped.
fn query(from: &str, names: &[&str]) -> String {
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for name in names {
        if let Some((_, v)) = url::form_urlencoded::parse(from.as_bytes()).find(|(k, _)| k == name) {
            out.append_pair(name, &v);
        }
    }
    out.finish()
}

fn param(from: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(from.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

impl Shares {
    /// A board answer for this person: keys hidden, the attachments it holds opened for them.
    pub(super) async fn answer(self: &Arc<Self>, who: &Visitor, status: u16, mut v: Value) -> Response<Body> {
        if status >= 500 {
            return answer_json(status, &json!({ "error": "something went wrong on the board" }));
        }
        let (me, sid) = (self.clone(), who.share.id.clone());
        let masked = tokio::task::spawn_blocking(move || {
            me.mask().value(&mut v);
            me.give(&sid, v.to_string());
            v
        })
        .await;
        match masked {
            Ok(v) => answer_json(status, &v),
            Err(_) => answer_json(500, &json!({ "error": "something went wrong on the board" })),
        }
    }

    /// `/api/profiles/:slug/tickets/:id/...` of a ticket in this person's share.
    pub(super) async fn read_ticket(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor, slug: &str, id: &str, rest: &[&str], a: &Asked<'_>, body: Option<Value>) -> Read {
        let path = |tail: &str| format!("/api/profiles/{slug}/tickets/{id}{tail}");
        match (a.get, rest) {
            (true, []) => {
                let (me, b2, s, i) = (self.clone(), b.clone(), who.share.clone(), id.to_string());
                let v = tokio::task::spawn_blocking(move || me.share_ticket(&b2, &s, &i)).await.ok()??;
                Some(self.answer(who, 200, v).await)
            }
            (true, ["conversation"]) => self.session(b, who, path("/conversation"), query(a.query, &["limit", "before", "earlier"]), true).await,
            (true, [kind @ ("tool" | "agent"), one]) => self.session(b, who, path(&format!("/{kind}/{one}")), String::new(), false).await,
            (true, ["workflow", one, "script"]) => self.session(b, who, path(&format!("/workflow/{one}/script")), String::new(), false).await,
            (true, ["workflow", one, "agent", helper]) => self.session(b, who, path(&format!("/workflow/{one}/agent/{helper}")), String::new(), false).await,
            (true, ["simplified"]) => self.write_read(b, who, path("/simplified"), query(a.query, &["by"])).await,
            (true, ["status"]) => self.write_read(b, who, path("/status"), String::new()).await,
            (true, ["family-view"]) => {
                let Reply::Json(status, v) = self.board_write(b, path("/family-view"), String::new()).await? else { return None };
                let (me, b2, s) = (self.clone(), b.clone(), who.share.clone());
                let v = tokio::task::spawn_blocking(move || if status == 200 { me.family_rows(&b2, &s, v) } else { v }).await.ok()?;
                self.ok(who, status, v).await
            }
            (true, ["guests"]) => {
                let (runs, s, i) = (b.runs.clone(), slug.to_string(), id.to_string());
                let mut v = tokio::task::spawn_blocking(move || runs.guests_view(&s, &i)).await.ok()?.ok()?;
                strip(&mut v);
                Some(self.answer(who, 200, v).await)
            }
            (true, ["usage"]) => {
                let parts = ["profiles", slug, "tickets", id, "usage"].map(String::from);
                let plan = a.native.plan_cached();
                let user = || -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>> { Box::pin(async { false }) };
                let plan = move || -> std::pin::Pin<Box<dyn std::future::Future<Output = Value> + Send>> {
                    let p = plan.clone();
                    Box::pin(async move { p })
                };
                let r = extras::answer(&b.extras, &extras::Call { method: "GET", parts: &parts, count_only: false, before: None, sessions: None, user: &user, plan: &plan }).await;
                let (status, v) = (r.status, r.value);
                let v = self.trimmed(b, who, v).await?;
                self.ok(who, status, v).await
            }
            (true, ["diff"]) => {
                let (profile, project, t) = self.board_ticket(b, slug, id).await?;
                match ckanban_board::git::routes::changes(&profile, &project, &t, param(a.query, "w").as_deref() == Some("1")).await {
                    Ok(d) => {
                        let mut v = d.to_json();
                        keyfiles::changes(&mut v);
                        Some(self.answer(who, 200, v).await)
                    }
                    Err(e) => Some(self.answer(who, e.status, json!({ "error": e.message })).await),
                }
            }
            (true, ["outputs"]) => {
                let dir = self.outputs(slug, id);
                let list = tokio::task::spawn_blocking(move || ckanban_board::git::files::list_outputs(&dir)).await.ok()?.ok()?;
                let list = list.into_iter().filter(|f| !f["name"].as_str().is_some_and(holds_keys)).collect();
                Some(self.answer(who, 200, Value::Array(list)).await)
            }
            (true, ["outputs", name @ ..]) => {
                let (dir, name) = (self.outputs(slug, id), name.join("/"));
                let file = tokio::task::spawn_blocking(move || ckanban_board::git::files::resolve_inside(&dir, &name)).await.ok()?.ok()?;
                if holds_keys(&file.to_string_lossy()) {
                    return None;
                }
                self.send_file(who, &file, raw_headers(&file, param(a.query, "download").as_deref() == Some("1")), a.headers).await
            }
            (true, ["file"]) => {
                let written = param(a.query, "path")?;
                let mut found = super::files::find(b, slug, id, vec![written.clone()]).await;
                let f = found.remove(&written)?;
                if param(a.query, "raw").as_deref() == Some("1") {
                    let file = f.dir.join(&f.rel);
                    return self.send_file(who, &file, raw_headers(&file, param(a.query, "download").as_deref() == Some("1")), a.headers).await;
                }
                let (dir, rel) = (f.dir, f.rel);
                let mut v = tokio::task::spawn_blocking(move || ckanban_board::git::files::read_file_for_view(&dir, &rel)).await.ok()?.ok()?;
                v["root"] = json!(f.root);
                Some(self.answer(who, 200, v).await)
            }
            (false, ["find-files"]) => {
                let paths: Vec<String> = body?.get("paths")?.as_array()?.iter().filter_map(Value::as_str).map(|p| p.trim().to_string()).filter(|p| !p.is_empty() && p.len() <= 4096).take(200).collect();
                let found: Map<String, Value> = super::files::find(b, slug, id, paths).await.into_iter().map(|(p, f)| (p, json!({ "root": f.root, "rel": f.rel }))).collect();
                Some(self.answer(who, 200, json!({ "found": found })).await)
            }
            (true, ["live-tab"]) => {
                let size = if param(a.query, "size").as_deref() == Some("big") { ShotSize::Big } else { ShotSize::Small };
                let tab = match b.browsers.board_browsers.live_tab(slug, id, size).await {
                    Ok(Some(t)) => t,
                    Ok(None) => return Some(empty(StatusCode::NO_CONTENT)),
                    Err(e) => return Some(answer_json(e.status, &json!({ "error": "the picture didn't come in time" }))),
                };
                let mask = self.mask();
                let enc = |s: &str| HeaderValue::from_str(&percent_encoding::utf8_percent_encode(&mask.text(s), percent_encoding::NON_ALPHANUMERIC).to_string()).unwrap_or(HeaderValue::from_static(""));
                let mut r = Response::new(full(tab.jpeg.into()));
                let h = r.headers_mut();
                h.insert("content-type", HeaderValue::from_static("image/jpeg"));
                h.insert("x-browser-id", enc(&tab.id));
                h.insert("x-browser-name", enc(&tab.name));
                // What follows "?" or "#" often holds a session or a code.
                h.insert("x-page-url", enc(tab.url.split(['?', '#']).next().unwrap_or_default()));
                h.insert("x-page-title", enc(&tab.title));
                Some(r)
            }
            _ => None,
        }
    }

    /// `/api/profiles/:slug/huddles...`: the caller checked the host ticket.
    pub(super) async fn read_huddle(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor, slug: &str, rest: &[&str], a: &Asked<'_>) -> Read {
        let q = match rest {
            [] => query(a.query, &["ticket", "open", "limit"]),
            [_] | [_, "participants", _, "session"] => query(a.query, &["before", "since", "limit"]),
            [_, "participants", _, "session", "tool", _] => String::new(),
            _ => return None,
        };
        let session = rest.len() > 1;
        let parts: Vec<String> = ["profiles", slug, "huddles"].iter().chain(rest).map(|s| s.to_string()).collect();
        let hs = b.huddles.clone();
        let (status, mut v) = tokio::task::spawn_blocking(move || {
            // The only reads that ask for the user are a helper's steps, which this person may see; the path was built
            // above and is a GET, which changes nothing.
            let may = move || session;
            huddles::answer(&hs, &huddles::Req { method: "GET", parts: &parts, query: &q, run: None, agent: None, source: None, body: &[], user: Some(&may), live: None })
        })
        .await
        .ok()?;
        // A step's own input and output stay as they are, like the ticket's.
        if rest.len() < 5 {
            strip(&mut v);
        }
        keyfiles::step(&mut v);
        keyfiles::rows(&mut v);
        self.ok(who, status, v).await
    }

    /// `/api/attachments/:name` and `/info`, for what this person was shown.
    pub(super) async fn read_attachment(self: &Arc<Self>, b: &Arc<BoardMode>, in_: &[Visitor], name: &str, info: bool, a: &Asked<'_>) -> Read {
        let mut who = in_.iter().find(|v| self.was_given(&v.share.id, name));
        if who.is_none() {
            // A page that stayed open over a restart asks for a picture before the chat: look once what there is.
            for v in in_ {
                self.look_for_attachments(b, v).await;
            }
            who = in_.iter().find(|v| self.was_given(&v.share.id, name));
        }
        let who = who?;
        let path = format!("/api/attachments/{name}{}", if info { "/info" } else { "" });
        match self.board_write(b, path, query(a.query, &["download", "name"])).await? {
            Reply::Json(status, v) => self.ok(who, status, v).await,
            Reply::File(file, headers) => self.send_file(who, &file, headers, a.headers).await,
            Reply::Empty(_) => None,
        }
    }

    pub(super) async fn read_avatars(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor) -> Read {
        self.write_read(b, who, "/api/avatars".into(), String::new()).await
    }

    /// The names in the newest part of the shared ticket's chat, its tasks' descriptions and the messages, at most once
    /// in ten seconds.
    async fn look_for_attachments(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor) {
        let now = ckanban_core::time::now_ms();
        {
            let mut all = self.given.lock();
            let g = all.entry(who.share.id.clone()).or_default();
            if now - g.looked < 10_000.0 {
                return;
            }
            g.looked = now;
        }
        let s = &who.share;
        let chat = b.sessions.answer(sessions::Req { method: "GET".into(), path: format!("/api/profiles/{}/tickets/{}/conversation", s.profile, s.ticket_id), query: Some("limit=500".into()), ..Default::default() }).await;
        let (me, b, s, person) = (self.clone(), b.clone(), s.clone(), who.person.id.clone());
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(r) = chat {
                me.give(&s.id, r.body.to_string());
            }
            let list = b.core.index.list(&s.profile);
            for i in ckanban_board::index::family::shared_rows(&list, &s.ticket_id).into_iter().take(500) {
                me.give(&s.id, list.at(i).s("body").unwrap_or_default().to_string());
            }
            if let Ok(log) = me.log(&s.profile, &s.ticket_id) {
                for m in log.lock().page(None, |m| m.seen_by(Some(&person))).0 {
                    me.give(&s.id, m.view().to_string());
                }
            }
        })
        .await;
    }

    // ---- the board's own routes ----

    async fn session(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor, path: String, query: String, chat: bool) -> Read {
        let r = b.sessions.answer(sessions::Req { method: "GET".into(), path, query: Some(query), ..Default::default() }).await?;
        let mut v = r.body;
        if chat {
            strip(&mut v);
        }
        keyfiles::step(&mut v);
        keyfiles::rows(&mut v);
        if chat && v.get("entries").and_then(Value::as_array).is_some_and(|e| e.iter().any(|e| e.get("keys").is_some())) {
            let (me, slug) = (self.clone(), who.share.profile.clone());
            v = tokio::task::spawn_blocking(move || {
                me.mark_key_boxes(&slug, &mut v);
                v
            })
            .await
            .ok()?;
        }
        self.ok(who, r.status, v).await
    }

    /// A read the ticket write routes answer.
    async fn write_read(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor, path: String, query: String) -> Read {
        match self.board_write(b, path, query).await? {
            Reply::Json(status, v) => {
                let v = self.trimmed(b, who, v).await?;
                self.ok(who, status, v).await
            }
            _ => None,
        }
    }

    async fn trimmed(self: &Arc<Self>, b: &Arc<BoardMode>, who: &Visitor, mut v: Value) -> Option<Value> {
        let (me, b, s) = (self.clone(), b.clone(), who.share.clone());
        tokio::task::spawn_blocking(move || {
            me.trim(&b, &s, &mut v);
            v
        })
        .await
        .ok()
    }

    async fn board_write(&self, b: &Arc<BoardMode>, path: String, query: String) -> Option<Reply> {
        let w = b.writes.clone();
        let never: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(|| false);
        // `huddle: true`: nobody's own request, so nothing here takes it for the user's.
        let r = writes::Req {
            live: None, agent_id: None, method: "GET".into(), path, query, run: None, huddle: true, source: None, agent: None, content_type: String::new(), file_name: None, body: vec![], user: never.clone(), from_user: never,
        };
        tokio::task::spawn_blocking(move || w.answer(&r)).await.ok()?
    }

    /// Good answers and refusals of a route; a missing thing is the one "not found".
    async fn ok(self: &Arc<Self>, who: &Visitor, status: u16, v: Value) -> Read {
        if status == 404 || status == 403 { None } else { Some(self.answer(who, status, v).await) }
    }

    fn outputs(&self, slug: &str, id: &str) -> std::path::PathBuf {
        ckanban_core::DataDir::new(self.store.root().to_path_buf()).ticket_dir(slug, id).join("outputs")
    }

    async fn board_ticket(&self, b: &Arc<BoardMode>, slug: &str, id: &str) -> Option<(Value, std::path::PathBuf, Value)> {
        let (root, s, i, core) = (self.store.root().to_path_buf(), slug.to_string(), id.to_string(), b.core.clone());
        tokio::task::spawn_blocking(move || {
            let p = Value::Object(ckanban_core::DataDir::new(root).profile(&s)?.record.0);
            let path = p.get("path").and_then(Value::as_str)?.into();
            Some((p, path, Value::Object(core.tickets.get(&s, &i)?.json.clone())))
        })
        .await
        .ok()?
    }
}

fn raw_headers(file: &std::path::Path, download: bool) -> Vec<(String, String)> {
    ckanban_board::git::files::raw_headers(file, download).into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

pub(super) fn empty(status: StatusCode) -> Response<Body> {
    let mut r = Response::new(full(bytes::Bytes::new()));
    *r.status_mut() = status;
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_parameters_go_on_and_once() {
        assert_eq!(query("limit=5&run=t_1&limit=9&before=a%26b=c", &["limit", "before"]), "limit=5&before=a%26b%3Dc");
        assert_eq!(query("", &["limit"]), "");
        assert_eq!(query("download&name=a b", &["download", "name"]), "download=&name=a+b");
    }
}

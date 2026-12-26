//! `/api/share/:sid/...`: what the colleague's page asks for ("The colleague's page" in `contracts/api.md`).

use std::sync::Arc;

use ckanban_board::index::family;
use ckanban_board::tickets::files;
use ckanban_core::time::now_ms;
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::header::{CONTENT_LENGTH, CONTENT_TYPE, HeaderValue, SET_COOKIE};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{Value, json};

use super::events::STREAMS;
use super::gate::{COOKIE_NAME, body, busy, from_where, json as answer};
use super::send::New;
use super::store::{self, State, is_token};
use super::{Refused, Shares, Visitor, error, refusal};
use crate::web::Body;

const PAGE: usize = 100;
const MONTH_S: u64 = 30 * 86_400;

/// None is the one "not found".
type Answer = Option<Response<Body>>;

fn say(r: Result<Value, Refused>, good: u16) -> Response<Body> {
    match r {
        Ok(v) => answer(good, &v),
        Err((status, v)) => answer(status, &v),
    }
}

fn closed() -> Response<Body> {
    answer(410, &json!({ "error": "this link has closed" }))
}

fn too_often() -> Response<Body> {
    answer(429, &json!({ "error": "too many tries; wait ten minutes and try again" }))
}

async fn work<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(f).await.ok()
}

impl Shares {
    pub(super) async fn colleague(self: Arc<Self>, sid: &str, rest: &[&str], req: Request<Incoming>) -> Answer {
        let get = req.method() == Method::GET;
        let post = req.method() == Method::POST;
        let pass = Self::pass_of(req.headers(), sid);
        let who = pass.as_ref().and_then(|p| self.store.holder(sid, p)).map(|(share, person)| Visitor { share, person });
        let is_in = who.clone().filter(|v| v.share.open() && v.person.state == State::In);
        match rest {
            ["open"] if post => self.opens(sid, req).await,
            ["join"] if post => self.joins(sid, pass.filter(|_| who.is_some()), req).await,
            ["me"] if get => self.me(who).await,
            ["me"] if req.method() == Method::PATCH => {
                let v = who.filter(|v| v.share.open() && matches!(v.person.state, State::In | State::Waiting | State::Declined))?;
                let name = body(req).await?.get("name")?.as_str()?.to_string();
                if !self.may_rename(&v.person.id) {
                    return Some(renamed_often());
                }
                let me = self.clone();
                let r = work(move || {
                    if me.name_is_taken(&v.share, &name) {
                        return Err(error(409, store::NAME_TAKEN));
                    }
                    let share = me.store.rename(&v.share.id, &v.person.id, &name).map_err(refusal)?;
                    me.note_share(&share.id);
                    let person = share.person(&v.person.id).cloned().ok_or_else(|| error(404, "not found"))?;
                    Ok(me.me_view(Some(&Visitor { share, person })))
                })
                .await?;
                Some(say(r, 200))
            }
            ["leave"] if post => {
                let v = who.filter(|v| v.share.open())?;
                body(req).await?;
                let me = self.clone();
                let v = work(move || {
                    // Leaving twice is fine.
                    if let Ok(share) = me.store.put_out(&v.share.id, &v.person.id, &[State::In, State::Waiting, State::Declined], State::Left) {
                        me.store.forget_presence(&share.id, Some(&v.person.id));
                        me.stop_auto(&share.profile, &share.ticket_id, Some(&v.person.id));
                        me.note_share(&share.id);
                    }
                    me.store.share(&v.share.id).and_then(|share| share.person(&v.person.id).cloned().map(|person| Visitor { share, person }))
                })
                .await?;
                self.me(v).await
            }
            ["here"] if post => {
                let v = is_in?;
                body(req).await?;
                let me = self.clone();
                work(move || {
                    let now = now_ms();
                    if me.store.visit(&v.share.id, &v.person.id, now)
                        && let Err((_, e)) = me.store.save()
                    {
                        eprintln!("[share] {e}");
                    }
                    if let Some(s) = me.store.share(&v.share.id) {
                        me.look_who_is_here(&s, now);
                    }
                })
                .await?;
                Some(super::reads::empty(StatusCode::NO_CONTENT))
            }
            ["events"] if get => {
                let v = who?;
                if self.store.streams(sid, &v.person.id) >= STREAMS {
                    return Some(too_often());
                }
                Some(super::events::open(&self, &self.board()?, &v, pass?))
            }
            ["tickets"] if get => {
                let v = is_in?;
                let Some(_turn) = self.turn(&v).await else { return Some(busy()) };
                let after = param(&req, "after");
                let (me, b, s) = (self.clone(), self.board()?, v.share.clone());
                let list = work(move || {
                    let list = b.core.index.list(&s.profile);
                    let rows = family::shared_rows(&list, &s.ticket_id);
                    let ids: Vec<&str> = rows.iter().map(|i| list.at(*i).id.as_str()).collect();
                    // A ticket that is gone meanwhile: from the start.
                    let from = after.and_then(|a| ids.iter().position(|i| *i == a)).map_or(0, |i| i + 1);
                    let page: Vec<Value> = ids.iter().skip(from).take(PAGE).filter_map(|id| me.share_ticket(&b, &s, id)).collect();
                    let next = (from + PAGE < ids.len()).then(|| ids[from + PAGE - 1].to_string());
                    json!({ "tickets": page, "after": next })
                })
                .await?;
                Some(self.answer(&v, 200, list).await)
            }
            ["messages"] if get => {
                let v = is_in?;
                let Some(_turn) = self.turn(&v).await else { return Some(busy()) };
                let before = param(&req, "before");
                let (me, w) = (self.clone(), v.clone());
                let r = work(move || {
                    let log = me.log(&w.share.profile, &w.share.ticket_id)?;
                    let (list, before) = log.lock().page(before.as_deref(), |m| m.seen_by(Some(&w.person.id)));
                    Ok(json!({ "messages": list.iter().map(|m| m.view_for_people()).collect::<Vec<_>>(), "before": before }))
                })
                .await?;
                match r {
                    Ok(m) => Some(self.answer(&v, 200, m).await),
                    Err(e) => Some(say(Err(e), 200)),
                }
            }
            ["messages"] if post => {
                let v = is_in?;
                let b = body(req).await?;
                let s = |k: &str| b.get(k).and_then(Value::as_str).map(str::to_string);
                let files = b.get("files").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
                let n = New { text: s("text").unwrap_or_default(), files, form: s("form").filter(|f| !f.is_empty()), request_id: s("requestId").unwrap_or_default() };
                let (me, w) = (self.clone(), v.clone());
                let held = files_in(&n);
                let write = move || {
                    let m = me.write_message(&w.share, &w.person, n)?;
                    me.store.uploads_used(&w.share.id, &held);
                    Ok(m)
                };
                match work(write).await? {
                    Ok(m) => Some(self.answer(&v, 201, json!({ "message": m.view_for_people() })).await),
                    Err(e) => Some(say(Err(e), 201)),
                }
            }
            ["messages", mid, "remind"] if post => {
                let v = is_in?;
                body(req).await?;
                let (me, w, mid) = (self.clone(), v.clone(), mid.to_string());
                match work(move || me.remind(&w.share, &w.person, &mid)).await? {
                    Ok(m) => Some(self.answer(&v, 200, json!({ "message": m.view_for_people() })).await),
                    Err((404, _)) => None,
                    Err(e) => Some(say(Err(e), 200)),
                }
            }
            ["keys", uuid] if post => {
                let v = is_in?;
                let b = body(req).await?;
                let (me, w, uuid) = (self.clone(), v.clone(), uuid.to_string());
                match work(move || me.fill_keys(&w, &uuid, &b)).await? {
                    Ok(saved) => Some(answer(202, &json!({ "saved": saved }))),
                    Err((404, _)) => None,
                    Err(e) => Some(say(Err(e), 202)),
                }
            }
            ["attachments"] if post => self.uploads(is_in?, req).await,
            _ => None,
        }
    }

    async fn me(self: &Arc<Self>, who: Option<Visitor>) -> Answer {
        let me = self.clone();
        Some(answer(200, &work(move || me.me_view(who.as_ref())).await?))
    }

    /// The link's secret, checked. Err: the answer. Wrong ones are counted by visitor.
    async fn secret(&self, sid: &str, req: Request<Incoming>) -> Result<(store::Share, Value, String), Option<Response<Body>>> {
        let from = from_where(req.headers());
        if self.store.full("open", &from, 10, now_ms()) {
            return Err(Some(too_often()));
        }
        let b = body(req).await.ok_or(None)?;
        let secret = b.get("secret").and_then(Value::as_str).filter(|s| is_token(s)).unwrap_or_default();
        match self.store.opens(sid, secret) {
            Some(s) => Ok((s, b, from)),
            None => {
                self.store.count("open", &from, 10, now_ms());
                Err(Some(closed()))
            }
        }
    }

    async fn opens(&self, sid: &str, req: Request<Incoming>) -> Answer {
        match self.secret(sid, req).await {
            Ok(_) => Some(answer(200, &json!({ "owner": self.owner_name() }))),
            Err(r) => r,
        }
    }

    async fn joins(self: &Arc<Self>, sid: &str, pass: Option<String>, req: Request<Incoming>) -> Answer {
        let (share, b, from) = match self.secret(sid, req).await {
            Ok(x) => x,
            Err(r) => return r,
        };
        if !self.store.count("join", &from, 5, now_ms()) {
            return Some(too_often());
        }
        let name = b.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
        // Another name while they wait is a change of name like any other.
        let known = pass.as_deref().and_then(|p| self.store.holder(sid, p)).filter(|(_, p)| p.name != name.trim());
        if known.is_some_and(|(_, p)| !self.may_rename(&p.id)) {
            return Some(renamed_often());
        }
        let me = self.clone();
        let r = work(move || {
            if store::clean_name(&name).is_ok() && me.name_is_taken(&share, &name) {
                return Err(error(409, store::NAME_TAKEN));
            }
            let j = me.store.join(&share.id, &name, pass.as_deref()).map_err(refusal)?;
            me.note_share(&share.id);
            let person = j.share.person(&j.person).cloned().ok_or_else(|| error(410, "this link has closed"))?;
            Ok((me.me_view(Some(&Visitor { share: j.share, person })), j.pass))
        })
        .await?;
        let (v, pass) = match r {
            Ok(x) => x,
            Err(e) => return Some(say(Err(e), 201)),
        };
        let mut res = answer(201, &v);
        if let Some(p) = pass
            && let Ok(c) = HeaderValue::from_str(&format!("{COOKIE_NAME}{sid}={p}; Max-Age={MONTH_S}; Path=/; Secure; HttpOnly; SameSite=Strict"))
        {
            res.headers_mut().insert(SET_COOKIE, c);
        }
        Some(res)
    }

    /// One read's turn, on the share's own routes too.
    async fn turn(&self, v: &Visitor) -> Option<tokio::sync::OwnedSemaphorePermit> {
        self.gate.get()?.turn(v).await
    }

    /// Every try counts, so nobody can go through names to learn who is here.
    fn may_rename(&self, person: &str) -> bool {
        self.store.count("rename", person, 5, now_ms())
    }

    async fn uploads(self: &Arc<Self>, v: Visitor, req: Request<Incoming>) -> Answer {
        let h = req.headers();
        let text = |n: &str| h.get(n).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
        let kind = text(CONTENT_TYPE.as_str()).split(';').next().unwrap_or_default().trim().to_lowercase();
        let name = files::decode_uri_component(&text("x-file-name")).filter(|n| !n.is_empty());
        if !files::is_image_type(&kind) && kind != "application/octet-stream" {
            return Some(answer(415, &json!({ "error": *files::UNSUPPORTED })));
        }
        if self.store.full("upload", &v.person.id, 20, now_ms()) {
            return Some(too_often());
        }
        // Until here nothing of the body was read, and nothing is while it waits.
        let place = tokio::select! {
            p = self.line.place(&v) => p,
            _ = self.until_out(&v) => return None,
        };
        let Some(place) = place else {
            return Some(answer(429, &json!({ "error": "other files are still coming in; try this one again in a moment", "line": true })));
        };
        // Only now: one the line refused doesn't count.
        if !self.store.count("upload", &v.person.id, 20, now_ms()) {
            return Some(too_often());
        }
        // The share has no room already: the file isn't even taken in.
        let said = h.get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(1);
        let (me, sid) = (self.clone(), v.share.id.clone());
        if let Err(e) = work(move || me.room_for(&sid, said)).await? {
            return Some(say(Err(e), 201));
        }
        let big = || answer(413, &json!({ "error": "file is larger than 25 MB" }));
        let comes = tokio::time::timeout(std::time::Duration::from_secs(300), Limited::new(req.into_body(), files::MAX_ATTACHMENT_BYTES).collect());
        let got = tokio::select! {
            g = comes => g,
            _ = self.until_out(&v) => return None,
        };
        let bytes = match got {
            Ok(Ok(b)) => b.to_bytes(),
            Ok(Err(_)) => return Some(big()),
            Err(_) => return None,
        };
        let me = self.clone();
        let r = work(move || {
            // Here, so a visitor who hangs up now doesn't free it before the file is saved.
            let _place = place;
            // Removed while the file came in.
            if !me.is_in(&v.share.id, &v.person.id) {
                return None;
            }
            let ext = files::upload_ext(&kind, name.as_deref());
            Some(me.keep_upload(&v.share.id, ext.as_deref(), &bytes).map(|n| {
                let url = format!("/api/attachments/{n}");
                me.give(&v.share.id, url.clone());
                let mut out = json!({ "url": url });
                if ext.is_some_and(|e| files::cut_off(&e, &bytes)) {
                    out["incomplete"] = json!(true);
                }
                out
            }))
        })
        .await??;
        Some(say(r, 201))
    }
}

/// The names of the board's files a message holds, in its text too.
fn files_in(n: &New) -> Vec<String> {
    files::referenced_attachments(&[n.text.clone(), n.files.iter().map(|f| format!("({f})")).collect()])
}

fn renamed_often() -> Response<Body> {
    answer(429, &json!({ "error": "you changed your name often; wait ten minutes and try again" }))
}

fn param(req: &Request<Incoming>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

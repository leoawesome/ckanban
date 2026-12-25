//! The user's side of sharing ("The user's side" in `contracts/api.md`): only the user, never a run, a chat, an agent or
//! another program, also not with a live pass. Inviting somebody and sending their words on is theirs alone.

use std::sync::Arc;
use std::time::Duration;

use ckanban_board::index::family::parent_in;
use serde_json::{Value, json};

use super::address::Trouble;
use super::store::{LetIn, Share, State};
use super::{Refused, Shares, error, refusal};

/// How long making a share waits for its address to answer from outside.
const OPEN_WAIT: Duration = Duration::from_secs(20);

pub enum Route {
    List,
    Address,
    /// A ticket's share: board, ticket, what follows `/share`.
    Ticket(String, String, Vec<String>),
}

/// The sharing routes on the board's own listeners.
pub fn claims(path: &str) -> Option<Route> {
    let parts = ckanban_board::index::routes::path_parts(path)?;
    let p: Vec<&str> = parts.iter().map(String::as_str).collect();
    match p.as_slice() {
        ["shares"] => Some(Route::List),
        ["shares", "address"] => Some(Route::Address),
        ["profiles", slug, "tickets", id, "share", rest @ ..] => Some(Route::Ticket(slug.to_string(), id.to_string(), rest.iter().map(|s| s.to_string()).collect())),
        _ => None,
    }
}

fn trouble(t: Trouble) -> Refused {
    let mut v = json!({ "error": t.message, "code": t.code });
    if let Some(h) = t.hostname {
        v["hostname"] = json!(h);
    }
    (409, v)
}

fn coded(code: &str, msg: &str) -> Refused {
    (409, json!({ "error": msg, "code": code }))
}

async fn work<T: Send + 'static>(f: impl FnOnce() -> Result<T, Refused> + Send + 'static) -> Result<T, Refused> {
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|e| Err(error(500, e.to_string())))
}

impl Shares {
    /// The caller was checked to be the user. `query`: `before` of the messages.
    pub async fn owner_answer(self: &Arc<Self>, route: Route, method: &str, before: Option<String>, body: Value) -> (u16, Value) {
        let r = match route {
            Route::List if method == "GET" => {
                let me = self.clone();
                work(move || Ok((200, me.all_views()))).await
            }
            Route::Address if method == "POST" => match self.choose_address(body.get("hostname").and_then(Value::as_str).unwrap_or_default()).await {
                Ok(()) => {
                    self.changed();
                    Ok((200, json!({ "address": self.address_view() })))
                }
                Err((400, t)) => Err(error(400, t.message)),
                Err((_, t)) => Err(trouble(t)),
            },
            Route::Ticket(slug, id, rest) => self.ticket_share(slug, id, rest, method, before, body).await,
            _ => Err(error(404, "not found")),
        };
        r.unwrap_or_else(|e| e)
    }

    async fn ticket_share(self: &Arc<Self>, slug: String, id: String, rest: Vec<String>, method: &str, before: Option<String>, body: Value) -> Result<(u16, Value), Refused> {
        let me = self.clone();
        let rest: Vec<&str> = rest.iter().map(String::as_str).collect();
        // Every one of them is about a ticket of the board (a made-up name never reaches a folder).
        let (m2, s2, i2) = (me.clone(), slug.clone(), id.clone());
        if work(move || Ok(m2.ticket(&s2, &i2).is_none())).await? {
            return Err(error(404, format!("ticket {id} not found")));
        }
        let shared = me.store.of_ticket(&slug, &id);
        let need = || shared.clone().ok_or_else(|| error(404, "this ticket isn't shared"));
        let done = move |me: &Arc<Shares>, s: Share, link: Option<String>| {
            me.note_share(&s.id);
            let mut v = json!({ "share": me.share_view(&s) });
            if let Some(l) = link {
                v["link"] = json!(l);
            }
            Ok((200, v))
        };
        match (method, rest.as_slice()) {
            ("GET", []) => work(move || Ok((200, json!({ "share": shared.map(|s| me.share_view(&s)), "address": me.address_view(), "ownerName": me.store.with(|f| f.owner_name.clone()) })))).await,
            ("POST", []) => self.share(slug, id, body).await,
            ("PATCH", []) => {
                let s = need()?;
                work(move || {
                    let (ask, keep) = (body.get("ask"), body.get("keep"));
                    let name = body.get("ownerName");
                    if ask.is_some_and(|a| !a.is_boolean()) || keep.is_some_and(|k| *k != json!(true)) || (ask.is_none() && keep.is_none() && name.is_none()) {
                        return Err(error(400, "send ask (true or false), ownerName or keep: true"));
                    }
                    if let Some(n) = name {
                        let n = super::store::clean_name(n.as_str().unwrap_or_default()).map_err(|e| error(400, e))?;
                        me.store
                            .change(|f| {
                                f.owner_name = Some(n);
                                Ok(())
                            })
                            .map_err(refusal)?;
                        for x in me.store.open_shares() {
                            me.note_share(&x.id);
                        }
                    }
                    let s = me
                        .store
                        .edit(&s.id, |x| {
                            if let Some(a) = ask.and_then(Value::as_bool) {
                                x.ask = a;
                            }
                            if keep.is_some() {
                                x.asked_at = Some(super::now_iso());
                            }
                            Ok(())
                        })
                        .map_err(refusal)?;
                    done(&me, s, None)
                })
                .await
            }
            ("DELETE", []) => {
                let s = need()?;
                work(move || {
                    me.end("stopped", |x| x.id == s.id);
                    Ok((200, json!({ "ended": true })))
                })
                .await
            }
            ("POST", ["link"]) => {
                let s = need()?;
                work(move || {
                    let (s, secret) = me.store.new_link(&s.id).map_err(refusal)?;
                    let link = me.link(&s, &secret)?;
                    done(&me, s, Some(link))
                })
                .await
            }
            ("POST", ["joins", person]) => {
                let (s, person) = (need()?, person.to_string());
                // Let in goes with the name the user saw: people can change it while they wait.
                let seen = match (body.get("answer").and_then(Value::as_str), body.get("name").and_then(Value::as_str)) {
                    (Some("let-in"), Some(name)) => Some(name.to_string()),
                    (Some("let-in"), None) => return Err(error(400, "send the name you saw, too")),
                    (Some("not-now"), _) => None,
                    _ => return Err(error(400, "answer must be let-in or not-now")),
                };
                work(move || {
                    let gone = |(status, e): super::store::Refusal| if status == 404 { error(404, "this person isn't asking any more") } else { error(status, e) };
                    let s = match seen {
                        None => me.store.put_out(&s.id, &person, &[State::Waiting], State::Declined).map_err(gone)?,
                        Some(seen) => me.store.let_in(&s.id, &person, &seen).map_err(|e| match e {
                            LetIn::No(e) => gone(e),
                            LetIn::Renamed(name) => {
                                let mut v = json!({ "error": format!("they changed their name to \"{name}\". Look again before you let them in"), "name": name });
                                if let Some(s) = me.store.share(&s.id) {
                                    v["share"] = me.share_view(&s);
                                }
                                (409, v)
                            }
                        })?,
                    };
                    done(&me, s, None)
                })
                .await
            }
            ("PATCH", ["people", person]) => {
                let (s, person) = (need()?, person.to_string());
                let on = body.get("auto").and_then(Value::as_bool).ok_or_else(|| error(400, "auto must be true or false"))?;
                work(move || {
                    let s = me.store.set_auto(&s.id, &person, on).map_err(refusal)?;
                    if !on {
                        me.stop_auto(&slug, &id, Some(&person));
                    }
                    done(&me, s, None)
                })
                .await
            }
            ("DELETE", ["people", person]) => {
                let (s, person) = (need()?, person.to_string());
                work(move || {
                    let s = me.store.put_out(&s.id, &person, &[State::In], State::Removed).map_err(refusal)?;
                    me.store.forget_presence(&s.id, Some(&person));
                    me.stop_auto(&slug, &id, Some(&person));
                    done(&me, s, None)
                })
                .await
            }
            ("GET", ["messages"]) => {
                work(move || {
                    let log = me.log(&slug, &id)?;
                    let (list, before) = log.lock().page(before.as_deref(), |_| true);
                    Ok((200, json!({ "messages": list.iter().map(|m| m.view()).collect::<Vec<_>>(), "before": before })))
                })
                .await
            }
            ("POST", ["messages", "send"]) => {
                work(move || {
                    let item = |x: &Value| Some((x.get("id")?.as_str()?.to_string(), x.get("version")?.as_u64()?));
                    let items: Option<Vec<_>> = body.get("items").and_then(Value::as_array).map(|a| a.iter().map(item).collect()).unwrap_or(None);
                    let items = items.ok_or_else(|| error(400, "items must be a list of {id, version}"))?;
                    let text = body.get("text").filter(|t| !t.is_null());
                    if text.is_some_and(|t| !t.is_string()) {
                        return Err(error(400, "text must be text"));
                    }
                    views(202, me.send(&slug, &id, &items, text.and_then(Value::as_str))?)
                })
                .await
            }
            ("POST", ["messages", mid, "undo"]) => {
                let mid = mid.to_string();
                work(move || views(200, me.undo(&slug, &id, &mid)?)).await
            }
            ("POST", ["messages", mid, "skip"]) => {
                let mid = mid.to_string();
                work(move || views(200, me.skip(&slug, &id, &mid)?)).await
            }
            _ => Err(error(404, "not found")),
        }
    }

    fn link(&self, s: &Share, secret: &str) -> Result<String, Refused> {
        let host = self.hostname().ok_or_else(|| coded("no-address", "the share address isn't open yet; try again in a moment"))?;
        Ok(format!("https://{host}/t/{}#{secret}", s.id))
    }

    /// Shares a ticket: the record, the port, then the address. When the address can't be made nothing stays shared.
    async fn share(self: &Arc<Self>, slug: String, id: String, body: Value) -> Result<(u16, Value), Refused> {
        let owner = super::store::clean_name(body.get("ownerName").and_then(Value::as_str).unwrap_or_default()).map_err(|e| error(400, e))?;
        let ask = match body.get("ask") {
            None => true,
            Some(a) => a.as_bool().ok_or_else(|| error(400, "ask must be true or false"))?,
        };
        if self.cf.ready().is_err() {
            return Err(coded("no-address", "Set up the board's web address first: Settings, Phone access."));
        }
        // The port first: the address must never lead to another program. The regular look closes it again when
        // nothing gets shared.
        if let Some(g) = self.gate.get()
            && !g.listen()
        {
            return Err(coded("port", &g.taken()));
        }
        let me = self.clone();
        let (s, secret) = work(move || {
            let b = me.board().ok_or_else(|| error(503, "the board is still starting; try again in a moment"))?;
            let list = b.core.index.list(&slug);
            let t = b.core.tickets.get(&slug, &id).ok_or_else(|| error(404, "ticket not found"))?;
            if t.status == "done" {
                return Err(coded("not-shareable", "This ticket is Done. Move it back first, then share it."));
            }
            if t.tool || (!t.main && parent_in(&list, &t).is_some()) {
                return Err(coded("not-shareable", "This is a task. Share its feature: its tasks come with it."));
            }
            me.store.create(&slug, &id, &owner, ask).map_err(|(status, e)| match e.as_str() {
                "already" => coded("already", "This ticket is shared already."),
                "too-many" => coded("too-many", "20 tickets are shared already. Stop sharing one first."),
                _ => error(status, e),
            })
        })
        .await?;
        // In its own task: a page that closes meanwhile can't leave it half made.
        let me = self.clone();
        let made = tokio::spawn(async move {
            let r = me.open_address().await;
            if r.is_ok() {
                me.wait_open(OPEN_WAIT).await;
            }
            let (m2, sid) = (me.clone(), s.id.clone());
            match r {
                Ok(()) => {
                    work(move || {
                        // Stopped or Done while the address was made.
                        let s = m2.store.share(&sid).filter(|s| s.open()).ok_or_else(|| error(409, "sharing was stopped meanwhile"))?;
                        eprintln!("[share] {}/{} is shared", s.profile, s.ticket_id);
                        m2.card_again(&s.profile, &s.ticket_id);
                        m2.changed();
                        Ok((201, json!({ "share": m2.share_view(&s), "link": m2.link(&s, &secret)? })))
                    })
                    .await
                }
                Err(t) => {
                    work(move || {
                        m2.end("stopped", |x| x.id == sid);
                        Err(trouble(t))
                    })
                    .await
                }
            }
        });
        made.await.unwrap_or_else(|e| Err(error(500, e.to_string())))
    }
}

fn views(status: u16, list: Vec<super::messages::Message>) -> Result<(u16, Value), Refused> {
    Ok((status, json!({ "messages": list.iter().map(|m| m.view()).collect::<Vec<_>>() })))
}

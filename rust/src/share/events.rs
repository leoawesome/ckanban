//! A colleague's live stream. Each connection follows the board's events and the share's own notes, keeps what belongs
//! to its share, and builds its own text: cut to what a colleague may see, keys hidden. Before every event it is asked
//! again whether the person is still in; once not, the last thing sent is `share.ended`.

use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use ckanban_board::bus::BusEvent;
use ckanban_board::events::PING_EVERY;
use ckanban_board::index::family;
use http_body_util::BodyExt;
use hyper::Response;
use hyper::body::Frame;
use hyper::header::{CONTENT_TYPE, HeaderValue};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};

use super::keyfiles::{self, Touch};
use super::store::State;
use super::view::strip;
use super::{Note, Shares, Visitor};
use crate::board_mode::BoardMode;
use crate::web::Body;

/// A person's pages open at once (tabs, a phone, a connection that wasn't noticed gone yet).
pub(super) const STREAMS: u32 = 10;
/// A connection that takes nothing for this long is closed; its page comes back.
const STUCK: Duration = Duration::from_millis(1500);

/// The body: what the task sends, or, once cut, only the last words. What still waits in the channel is dropped then.
struct Stream {
    rx: mpsc::Receiver<Bytes>,
    last: Arc<Mutex<Option<Bytes>>>,
    over: bool,
}

impl hyper::body::Body for Stream {
    type Data = Bytes;
    type Error = hyper::Error;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        if self.over {
            return Poll::Ready(None);
        }
        let got = self.rx.poll_recv(cx);
        // Set before the channel closed, so a poll that waits is woken for it.
        let last = self.last.lock().take();
        if let Some(b) = last {
            self.over = true;
            return Poll::Ready(Some(Ok(Frame::data(b))));
        }
        got.map(|o| o.map(|b| Ok(Frame::data(b))))
    }
}

fn text(v: &Value) -> Bytes {
    Bytes::from(format!("data: {v}\n\n"))
}

pub(super) fn open(me: &Arc<Shares>, b: &Arc<BoardMode>, who: &Visitor, pass: String) -> Response<Body> {
    let (tx, rx) = mpsc::channel::<Bytes>(64);
    let last = Arc::new(Mutex::new(None));
    // Subscribed before anything is read, so nothing falls between.
    let s = Follow { notes: me.notes.subscribe(), bus: b.core.bus.subscribe(), me: me.clone(), board: b.clone(), sid: who.share.id.clone(), person: who.person.id.clone(), pass, tx, last: last.clone(), known: HashSet::new(), huddles: HashMap::new(), steps: HashMap::new() };
    tokio::spawn(s.run());
    let mut res = Response::new(Stream { rx, last, over: false }.boxed());
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    res
}

struct Follow {
    me: Arc<Shares>,
    board: Arc<BoardMode>,
    sid: String,
    person: String,
    pass: String,
    notes: broadcast::Receiver<Note>,
    bus: broadcast::Receiver<Arc<BusEvent>>,
    tx: mpsc::Sender<Bytes>,
    last: Arc<Mutex<Option<Bytes>>>,
    /// The share's tickets seen so far: a deleted one can't be looked up any more.
    known: HashSet<String>,
    /// Which huddles belong to the share.
    huddles: HashMap<String, bool>,
    /// The run's steps that haven't answered yet, and whether they have to do with a file that holds keys.
    steps: HashMap<String, Touch>,
}

/// Counts the open page for "who is here".
struct Here(Arc<Shares>, String, String);
impl Drop for Here {
    fn drop(&mut self) {
        self.0.store.stream(&self.1, &self.2, false);
    }
}

enum Next {
    On,
    Over,
}

impl Follow {
    async fn run(mut self) {
        self.me.store.stream(&self.sid, &self.person, true);
        let _here = Here(self.me.clone(), self.sid.clone(), self.person.clone());
        if !self.send(Bytes::from_static(b": connected\n\n")).await {
            return;
        }
        let (mut told, mut people) = (Value::Null, Value::Null);
        if matches!(self.look(&mut told, &mut people).await, Next::Over) {
            return;
        }
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
        loop {
            let ok = tokio::select! {
                biased;
                n = self.notes.recv() => match n {
                    Ok(Note::Changed { share }) if share == self.sid => matches!(self.look(&mut told, &mut people).await, Next::On),
                    Ok(Note::Message { share, message }) if share == self.sid => {
                        if self.is_in() && message.seen_by(Some(&self.person)) {
                            self.send_value(json!({ "type": "share.message", "message": message.view_for_people() })).await
                        } else {
                            true
                        }
                    }
                    Ok(_) => true,
                    // Missed some: the state as it is now says it all; messages are fetched again by the page.
                    Err(broadcast::error::RecvError::Lagged(_)) | Err(broadcast::error::RecvError::Closed) => false,
                },
                e = self.bus.recv() => match e {
                    Ok(e) => !self.is_in() || self.event(e).await,
                    Err(_) => false,
                },
                _ = ping.tick() => self.send(Bytes::from_static(b": ping\n\n")).await,
                _ = self.tx.closed() => false,
            };
            if !ok {
                return;
            }
        }
    }

    fn is_in(&self) -> bool {
        self.me.is_in(&self.sid, &self.person)
    }

    async fn send(&self, b: Bytes) -> bool {
        matches!(tokio::time::timeout(STUCK, self.tx.send(b)).await, Ok(Ok(())))
    }

    /// Hides keys and sends, when the person is still in.
    async fn send_value(&self, mut v: Value) -> bool {
        let (me, sid) = (self.me.clone(), self.sid.clone());
        let Ok(b) = tokio::task::spawn_blocking(move || {
            me.mask().value(&mut v);
            let b = text(&v);
            me.give(&sid, String::from_utf8_lossy(&b).into_owned());
            b
        })
        .await
        else {
            return true;
        };
        !self.is_in() || self.send(b).await
    }

    /// The person's state and who else is there, sent when they differ from what was sent before.
    async fn look(&mut self, told: &mut Value, people: &mut Value) -> Next {
        let who = self.me.store.holder(&self.sid, &self.pass).map(|(share, person)| Visitor { share, person });
        let (me, w) = (self.me.clone(), who.clone());
        let Ok((now, there)) = tokio::task::spawn_blocking(move || {
            let v = me.me_view(w.as_ref());
            let there = w.filter(|w| w.share.open() && w.person.state == State::In).map(|w| me.people_view(&w.share));
            (v, there)
        })
        .await
        else {
            return Next::On;
        };
        let was_in = told["state"] == "in";
        if now["state"] == "ended" || now["state"] == "none" {
            let mut me = now.clone();
            me["type"] = json!("share.me");
            let mut end = json!({ "type": "share.ended" });
            if let Some(why) = now.get("why") {
                end["why"] = why.clone();
            }
            let mut out = text(&me).to_vec();
            out.extend_from_slice(&text(&end));
            *self.last.lock() = Some(Bytes::from(out));
            return Next::Over;
        }
        if now["state"] == "in" && !was_in {
            let (b, s) = (self.board.clone(), who.map(|w| w.share));
            if let Some(s) = s {
                self.known = tokio::task::spawn_blocking(move || {
                    let list = b.core.index.list(&s.profile);
                    family::shared_rows(&list, &s.ticket_id).into_iter().map(|i| list.at(i).id.clone()).collect()
                })
                .await
                .unwrap_or_default();
            }
        }
        if now != *told {
            *told = now.clone();
            let mut v = now;
            v["type"] = json!("share.me");
            if !self.send(text(&v)).await {
                return Next::Over;
            }
        }
        if let Some(p) = there.filter(|p| p != people) {
            *people = p.clone();
            if !self.send(text(&p)).await {
                return Next::Over;
            }
        }
        Next::On
    }

    /// One event of the board: false closes the stream.
    async fn event(&mut self, e: Arc<BusEvent>) -> bool {
        if !matches!(
            e.ty.as_str(),
            "ticket.updated" | "ticket.deleted" | "session.updated" | "draft" | "activity" | "run-undo" | "huddle.updated" | "huddle.message" | "huddle.activity" | "huddle.session"
        ) {
            return true;
        }
        let Some(share) = self.me.store.share(&self.sid) else { return true };
        if e.body.get("profile").and_then(Value::as_str) != Some(&share.profile) {
            return true;
        }
        let (me, b, known, huddles, steps) = (self.me.clone(), self.board.clone(), std::mem::take(&mut self.known), std::mem::take(&mut self.huddles), std::mem::take(&mut self.steps));
        let Ok((known, huddles, steps, out)) = tokio::task::spawn_blocking(move || {
            let mut m = Make { me: &me, b: &b, share: &share, known, huddles, steps };
            let out: Vec<Bytes> = m.make(&e);
            for t in &out {
                me.give(&share.id, String::from_utf8_lossy(t).into_owned());
            }
            (m.known, m.huddles, m.steps, out)
        })
        .await
        else {
            return false;
        };
        (self.known, self.huddles, self.steps) = (known, huddles, steps);
        for t in out {
            if self.is_in() && !self.send(t).await {
                return false;
            }
        }
        true
    }
}

/// What one board event is for one share. Blocking.
struct Make<'a> {
    me: &'a Arc<Shares>,
    b: &'a Arc<BoardMode>,
    share: &'a super::Share,
    known: HashSet<String>,
    huddles: HashMap<String, bool>,
    steps: HashMap<String, Touch>,
}

impl Make<'_> {
    fn covers(&self, id: &str) -> bool {
        self.me.covers(self.share, &self.share.profile, id)
    }

    fn masked(&self, mut v: Value) -> Bytes {
        self.me.mask().value(&mut v);
        text(&v)
    }

    fn ticket(&mut self, id: &str) -> Option<Bytes> {
        if !self.covers(id) {
            return None;
        }
        self.known.insert(id.to_string());
        let t = self.me.share_ticket(self.b, self.share, id)?;
        Some(self.masked(json!({ "type": "ticket.updated", "profile": self.share.profile, "ticket": t })))
    }

    fn make(&mut self, e: &BusEvent) -> Vec<Bytes> {
        let s = |p: &str| e.body.pointer(p).and_then(Value::as_str).unwrap_or_default().to_string();
        match e.ty.as_str() {
            "ticket.updated" => self.ticket(&s("/ticket/id")).into_iter().collect(),
            "session.updated" => self.ticket(&s("/id")).into_iter().collect(),
            "ticket.deleted" if self.known.remove(&s("/id")) => vec![text(&json!({ "type": "ticket.deleted", "profile": self.share.profile, "id": s("/id") }))],
            "draft" if self.covers(&s("/id")) => {
                let mut v = e.body.clone();
                self.me.mask().growing().value(&mut v);
                vec![text(&v)]
            }
            "run-undo" if self.covers(&s("/id")) => vec![self.masked(e.body.clone())],
            "activity" if self.covers(&s("/id")) => {
                // A run's first event lists this Mac's folders, tools and connections.
                if s("/event/type") == "system" && s("/event/subtype") == "init" {
                    return vec![];
                }
                let mut v = e.body.clone();
                drop_ids(&mut v);
                if let Some(e) = v.get_mut("event") {
                    keyfiles::event(e, &mut self.steps);
                }
                // Whole first, then cut: a cut never leaves part of a key.
                self.me.mask().value(&mut v);
                vec![Bytes::from(format!("data: {}\n\n", self.b.hooks.cut.live_json(&v, &|t: &str| t.to_string())))]
            }
            "huddle.updated" => {
                let host = s("/huddle/hostTicket");
                if !self.covers(&host) {
                    return vec![];
                }
                let mut v = e.body.clone();
                strip(&mut v);
                let mut out = vec![self.masked(v)];
                out.extend(self.ticket(&host));
                out
            }
            "huddle.message" | "huddle.activity" | "huddle.session" => {
                let hid = s("/huddleId");
                let ours = match self.huddles.get(&hid) {
                    Some(o) => *o,
                    None => {
                        let host = self.b.huddles.get(&self.share.profile, &hid).ok().and_then(|h| h.get("hostTicket").and_then(Value::as_str).map(str::to_string));
                        let ours = host.is_some_and(|h| self.covers(&h));
                        self.huddles.insert(hid, ours);
                        ours
                    }
                };
                if !ours {
                    return vec![];
                }
                let mut v = e.body.clone();
                strip(&mut v);
                vec![self.masked(v)]
            }
            _ => vec![],
        }
    }
}

fn drop_ids(v: &mut Value) {
    match v {
        Value::Object(m) => {
            for k in ["session_id", "sessionId", "cwd"] {
                m.shift_remove(k);
            }
            m.values_mut().for_each(drop_ids);
        }
        Value::Array(a) => a.iter_mut().for_each(drop_ids),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_last_words_replace_what_still_waits() {
        let (tx, rx) = mpsc::channel::<Bytes>(8);
        let last = Arc::new(Mutex::new(None));
        let mut body = Stream { rx, last: last.clone(), over: false }.boxed();
        tx.send(Bytes::from("one")).await.unwrap();
        assert_eq!(body.frame().await.unwrap().unwrap().into_data().unwrap(), "one");
        tx.send(Bytes::from("two")).await.unwrap();
        *last.lock() = Some(Bytes::from("ended"));
        drop(tx);
        assert_eq!(body.frame().await.unwrap().unwrap().into_data().unwrap(), "ended");
        assert!(body.frame().await.is_none());
    }
}

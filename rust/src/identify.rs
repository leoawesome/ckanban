//! Who a request comes from, decided once, before any route (`BoardMode::route`). A run, a chat reply, a visiting
//! teammate, a teammate in a huddle and a quick chat may do on the board what the user may, so each proves it is one:
//!
//! - With its live pass (`x-ckanban-team-pass`, `runloop::live_pass`), which the board gives each run and forgets when
//!   it ends. The pass says which run it is; the identity headers are then written from the pass, whatever was sent.
//! - A program on this Mac that the board did not start (the user's own terminal) may name a run that works now
//!   without a pass. The name says who to credit and which run a start counts against. It proves nothing
//!   (`Live::named`): what the program can't do without the name, it can't do with it (`proven_of`).
//!
//! Everything else that names a run, huddle or chat (a forged header, a finished run, a program the board started, a
//! request from the phone's address) changes nothing: 403. A read goes on with its headers and no proof, so it keeps
//! to what the routes show an unproven caller. A caller that names nothing is checked by each route as before.

use std::net::SocketAddr;

use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue};
use hyper::{Method, Request};

use crate::board_mode::{BoardMode, QUICK_CHAT_HEADER};
use crate::guard;
use ckanban_board::gate::request::{self, Listener};
use ckanban_board::index::attention::plan_active;
use ckanban_board::runloop::ask::ASK_HEADER;
use ckanban_board::runloop::live_pass::{self, Live, Seat};
use ckanban_board::sessions::routes::{HUDDLE_HEADER, RUN_HEADER};
use ckanban_board::tickets::rights::{is_manager, not_live, split_run};
use ckanban_board::tickets::routes::AGENT_HEADER;

pub const PASS_HEADER: &str = "x-ckanban-team-pass";

const ENDED: &str = "this run or chat has ended, or its pass is not the board's: only the user, and a run or chat that is working right now, may change the board";

/// The caller `identify` found, on the request it was found for: proven by its pass, or only named by the user's own
/// program (`Live::named`).
pub fn live_of<B>(req: &Request<B>) -> Option<Live> {
    req.extensions().get::<Live>().cloned()
}

/// The caller, when its pass proved it: for what the user's own terminal may not do either.
pub fn proven_of<B>(req: &Request<B>) -> Option<Live> {
    live_of(req).filter(Live::proven)
}

fn sent(h: &HeaderMap, name: &str) -> Option<String> {
    request::header_text(h, name).filter(|v| !v.is_empty())
}

/// Whether the caller names a run, a huddle seat or a quick chat.
pub fn names_someone(h: &HeaderMap) -> bool {
    [RUN_HEADER, HUDDLE_HEADER, QUICK_CHAT_HEADER].iter().any(|n| sent(h, n).is_some())
}

/// The run `pass` proves, when the identity headers sent with it say nothing else.
fn proven(h: &HeaderMap, pass: &str) -> Option<Live> {
    let live = live_pass::find(pass)?;
    let same = |name: &str, own: Option<String>| sent(h, name).is_none_or(|v| Some(v) == own);
    let owner = Some(live.owner());
    let (run, quick) = if live.seat == Seat::Quick { (None, owner) } else { (owner, None) };
    let huddle = if let Seat::Huddle(x) = &live.seat { Some(x.clone()) } else { None };
    (same(RUN_HEADER, run) && same(QUICK_CHAT_HEADER, quick) && same(HUDDLE_HEADER, huddle)).then_some(live)
}

/// Writes the identity headers from what was proven, so every route reads the same caller.
fn write_headers(h: &mut HeaderMap, live: &Live) {
    for n in [RUN_HEADER, HUDDLE_HEADER, QUICK_CHAT_HEADER] {
        h.remove(n);
    }
    let mut put = |n: &'static str, v: &str| {
        if let Ok(v) = HeaderValue::from_str(v) {
            h.insert(n, v);
        }
    };
    put(if live.seat == Seat::Quick { QUICK_CHAT_HEADER } else { RUN_HEADER }, &live.owner());
    if let Seat::Huddle(x) = &live.seat {
        put(HUDDLE_HEADER, x);
    }
}

impl BoardMode {
    /// Finds out who sent `req` and puts it on the request (`live_of`); Err: the words of the 403.
    pub(crate) async fn identify(&self, req: &mut Request<Incoming>, peer: SocketAddr, via: Listener) -> Result<(), String> {
        req.extensions_mut().remove::<Live>();
        let mutation = req.method() != Method::GET && req.method() != Method::HEAD;
        let h = req.headers();
        if h.contains_key(PASS_HEADER) {
            // A pass is worth something only on this Mac's own port, and never beside another kind of caller.
            let alone = via == Listener::Local && !h.contains_key(AGENT_HEADER) && !h.contains_key(ASK_HEADER);
            let live = sent(h, PASS_HEADER).filter(|_| alone).and_then(|p| proven(h, &p));
            return match live {
                Some(live) => {
                    write_headers(req.headers_mut(), &live);
                    req.extensions_mut().insert(live);
                    Ok(())
                }
                None if mutation => Err(ENDED.into()),
                None => Ok(()),
            };
        }
        if !mutation || !names_someone(h) || h.contains_key(AGENT_HEADER) || h.contains_key(ASK_HEADER) {
            return Ok(());
        }
        let run = sent(h, RUN_HEADER);
        if via != Listener::Local || !guard::outside_board(peer.port(), std::process::id()).await {
            return Err(not_live(run.as_deref()).1);
        }
        // The user's own program: a run it names counts when it works now, or is a main ticket whose plan goes on.
        // A huddle seat or quick chat it names proves nothing; the huddle's routes check the seat's own token.
        if let Some(run) = run
            && sent(h, HUDDLE_HEADER).is_none()
            && sent(h, QUICK_CHAT_HEADER).is_none()
        {
            let (board, id) = split_run(&run);
            let tickets = &self.core.tickets;
            let works = !board.is_empty()
                && !id.is_empty()
                && (tickets.hooks().run_state(&board, &id).active || tickets.get(&board, &id).is_some_and(|t| is_manager(&t) && plan_active(&t)));
            if works {
                req.extensions_mut().insert(Live { board, id, seat: Seat::Run, named: true });
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ckanban_board::provider::Identity;
    use ckanban_board::runloop::live_pass::LivePass;

    fn headers(list: &[(&'static str, &str)]) -> HeaderMap {
        list.iter().map(|(k, v)| (hyper::header::HeaderName::from_static(k), HeaderValue::from_str(v).unwrap())).collect()
    }

    #[test]
    fn a_pass_proves_only_its_own_run() {
        let mut me = Identity { ticket: Some("b/t_1".into()), ..Default::default() };
        let pass = LivePass::issue(&mut me, None).unwrap();
        let key = me.team_pass.clone().unwrap();
        assert_eq!(proven(&headers(&[]), &key).unwrap().owner(), "b/t_1");
        assert!(proven(&headers(&[(RUN_HEADER, "b/t_1")]), &key).is_some());
        for forged in [[(RUN_HEADER, "b/t_2")], [(QUICK_CHAT_HEADER, "b/t_1")], [(HUDDLE_HEADER, "h/x/y")]] {
            assert!(proven(&headers(&forged), &key).is_none(), "{forged:?}");
        }
        assert!(proven(&headers(&[(RUN_HEADER, "b/t_1")]), "made up").is_none());
        drop(pass);
        assert!(proven(&headers(&[(RUN_HEADER, "b/t_1")]), &key).is_none(), "the run has ended");
    }

    #[test]
    fn the_headers_come_from_the_pass() {
        let mut me = Identity { ticket: Some("b/t_1".into()), ..Default::default() };
        let _pass = LivePass::issue(&mut me, Some(Seat::Huddle("h1/maya/tok".into()))).unwrap();
        let live = live_pass::find(me.team_pass.as_deref().unwrap()).unwrap();
        let mut h = headers(&[(QUICK_CHAT_HEADER, "")]);
        write_headers(&mut h, &live);
        assert_eq!(h.get(RUN_HEADER).unwrap(), "b/t_1");
        assert_eq!(h.get(HUDDLE_HEADER).unwrap(), "h1/maya/tok");
        assert!(!h.contains_key(QUICK_CHAT_HEADER));
    }
}

//! The phone access listener (R13): a second loopback port (CKANBAN_REMOTE_PORT, config.json
//! `remotePort`, else the board's port + 1) that only `tailscale serve` points at, so a tailnet request can't pass as
//! local by sending `Host: localhost`. Each request is checked as a phone request (`BoardMode::handle` with
//! `Listener::Remote`: phone access on in `remote.json`, the tailnet host, the owner's Tailscale login, the tailnet
//! Origin of a change) and every answer carries `x-ckanban-listener: remote`. An open connection (the terminal, the
//! user's browser, events) isn't asked again, so it ends once phone access goes off or its host or login changes. One opened
//! while phone access is off carries a single answer.

use std::sync::Arc;
use std::time::Duration;

use ckanban_board::gate::request::Listener;
use hyper::header::{CONNECTION, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::board_mode::BoardMode;
use crate::guarded::Guarded;
use crate::web::Web;
use crate::routes::Native;

/// How often open connections follow `remote.json` (changed by the board, by `ckanban remote` or by hand).
const LOOK_EVERY: Duration = Duration::from_secs(1);

pub async fn serve(listener: TcpListener, web: Arc<Web>, native: Arc<Native>, board: Arc<BoardMode>) {
    // What connections are let in under; None while phone access is off.
    let under = Arc::new(watch::Sender::new(board.phone_access()));
    tokio::spawn({
        let (board, under) = (board.clone(), under.clone());
        async move {
            loop {
                tokio::time::sleep(LOOK_EVERY).await;
                follow(&board, &under);
            }
        }
    });
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                eprintln!("ckanban-rs: phone access accept: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        // Now, so a connection made right after a change isn't ended by the next look.
        follow(&board, &under);
        // Opened while phone access is off: it ends once access goes on, so it carries one answer only and says so. A
        // client that kept it would send its next request into that end and lose it.
        let off = under.borrow().is_none();
        let (stream, _) = Guarded::until_changed(stream, &under);
        let (web, native, board) = (web.clone(), native.clone(), board.clone());
        tokio::spawn(async move {
            let cleared = crate::board_mode::Cleared::default();
            let svc = service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
                req.extensions_mut().insert(cleared.clone());
                crate::web::normalize_target(&mut req);
                let (web, native, board) = (web.clone(), native.clone(), board.clone());
                async move {
                    let mut res = board.handle(req, peer, Listener::Remote, &native, &web).await;
                    if off {
                        res.headers_mut().insert(CONNECTION, HeaderValue::from_static("close"));
                    }
                    Ok::<_, std::convert::Infallible>(res)
                }
            });
            // One `Conn` per connection: what the caller check found out is kept while it is open.
            let _ = crate::guard::per_connection(http1::Builder::new().half_close(true).serve_connection(TokioIo::new(stream), svc).with_upgrades()).await;
        });
    }
}

fn follow(board: &BoardMode, under: &watch::Sender<Option<(String, String)>>) {
    let now = board.phone_access();
    under.send_if_modified(|was| {
        let changed = *was != now;
        *was = now;
        changed
    });
}

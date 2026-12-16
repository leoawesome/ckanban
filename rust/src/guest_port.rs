//! The guest port: a loopback port the system picks at each start, the only one a walled chat guest can reach
//! (`provider::wall`, Gemini and Grok). It answers only requests with an Ask pass (`ask_gate` then allows reads of that
//! guest's ticket and nothing else), so there is no way to act as the user here, whoever calls.

use std::sync::Arc;
use std::time::Duration;

use ckanban_board::gate::request::Listener;
use hyper::StatusCode;
use hyper::header::{HOST, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;

use crate::board_mode::BoardMode;
use crate::routes::Native;
use crate::web::Web;

pub async fn serve(listener: TcpListener, public_port: u16, web: Arc<Web>, native: Arc<Native>, board: Arc<BoardMode>) {
    let own = listener.local_addr().map(|a| format!("127.0.0.1:{}", a.port())).unwrap_or_default();
    let as_board = HeaderValue::from_str(&format!("127.0.0.1:{public_port}")).expect("a port is a header value");
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                eprintln!("ckanban-rs: guest port accept: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let (web, native, board, own, as_board) = (web.clone(), native.clone(), board.clone(), own.clone(), as_board.clone());
        tokio::spawn(async move {
            let svc = service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
                crate::web::normalize_target(&mut req);
                let (web, native, board) = (web.clone(), native.clone(), board.clone());
                let ok = req.headers().contains_key(ckanban_board::runloop::ask::ASK_HEADER) && req.headers().get(HOST).is_some_and(|h| h.as_bytes() == own.as_bytes());
                // The board's gate checks the Host against its own port.
                req.headers_mut().insert(HOST, as_board.clone());
                async move {
                    Ok::<_, std::convert::Infallible>(if ok {
                        board.handle(req, peer, Listener::Local, &native, &web).await
                    } else {
                        board.error(StatusCode::FORBIDDEN, "only a chat guest's board tools may use this port")
                    })
                }
            });
            let _ = http1::Builder::new().half_close(true).serve_connection(TokioIo::new(stream), svc).await;
        });
    }
}

//! `/api/mac-files`: any file on this Mac, for the board's owner only, from a chat on the Mac or on their own phone:
//! look up what a message names, show it, save a small change, open it with its usual app or show it in Finder. The file
//! work and its rules are `ckanban_board::git::mac_files`; this file decides who may ask (contracts/api.md "Files on the
//! Mac"). People a ticket was shared with never get here: the share port has its own routes (`share/reads.rs`).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Weak};
use std::time::Duration;

use ckanban_board::gate::request::Listener;
use ckanban_board::git::files::{FileError, FileRoot, open_with_app};
use ckanban_board::git::mac_files::{self, Found, NotSaved};
use ckanban_board::git::routes::{Body, query_param};
use ckanban_board::git::share;
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HeaderMap};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::board_mode::BoardMode;
use crate::guard;

/// A text of 1 MB, every letter of it escaped in JSON.
const BODY_LIMIT: usize = 8 << 20;
/// Paths looked up in one request.
const MOST_PATHS: usize = 200;
const LONGEST_PATH: usize = 4096;

pub const NOT_HERE: &str = "this opens a window on the Mac the board runs on, so it only works from the board opened there";
const NOT_FOUND: &str = "this file isn't there any more";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Find,
    Read,
    Save,
    Open,
}

pub fn route_of(method: &Method, path: &str) -> Option<Route> {
    match (method.as_str(), path.strip_prefix("/api/mac-files/")?) {
        ("POST", "find") => Some(Route::Find),
        ("GET", "file") => Some(Route::Read),
        ("PUT", "file") => Some(Route::Save),
        ("POST", "open") => Some(Route::Open),
        _ => None,
    }
}

/// The two older ways to open a window on this Mac from a board's page: `open-file`, and an output's Show in Finder.
pub fn opens_here(method: &Method, path: &str, query: Option<&str>) -> bool {
    // Decoded first, as the routes behind it do.
    let parts: Vec<_> = path.split('/').filter(|p| !p.is_empty()).map(|p| percent_encoding::percent_decode_str(p).decode_utf8_lossy()).collect();
    let parts: Vec<&str> = parts.iter().map(|p| p.as_ref()).collect();
    method == Method::POST
        && match parts[..] {
            ["api", "profiles", _, "open-file"] => true,
            ["api", "profiles", _, "tickets", _, "outputs", _, ..] => query_param(query, "action").as_deref() == Some("reveal"),
            _ => false,
        }
}

/// Another site's page (one on another port of this Mac, a sandboxed preview) asks: a browser says so itself.
fn from_elsewhere(h: &HeaderMap) -> bool {
    h.get("sec-fetch-site").is_some_and(|v| !matches!(v.as_bytes(), b"same-origin" | b"none"))
}

/// One save of a file at a time: two would both pass the look at its version. Other files don't wait for it.
type Turns = parking_lot::Mutex<HashMap<PathBuf, Weak<tokio::sync::Mutex<()>>>>;
static SAVING: LazyLock<Turns> = LazyLock::new(Default::default);

fn turn_of(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let mut all = SAVING.lock();
    all.retain(|_, w| w.strong_count() > 0);
    if let Some(t) = all.get(path).and_then(Weak::upgrade) {
        return t;
    }
    let t = Arc::new(tokio::sync::Mutex::new(()));
    all.insert(path.to_path_buf(), Arc::downgrade(&t));
    t
}

/// A network disk that is gone, or macOS asking the user first, can keep a look at a file waiting for minutes.
const PATIENCE: Duration = Duration::from_secs(20);

fn too_slow() -> FileError {
    FileError { status: 504, message: "the disk with this file doesn't answer. Try again in a moment".into() }
}

async fn off<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, FileError> {
    match tokio::time::timeout(PATIENCE, tokio::task::spawn_blocking(f)).await {
        Ok(r) => r.map_err(|e| FileError { status: 500, message: e.to_string() }),
        Err(_) => Err(too_slow()),
    }
}

fn text<'a>(b: &'a Value, name: &str) -> &'a str {
    b.get(name).and_then(Value::as_str).unwrap_or("")
}

impl BoardMode {
    pub(crate) async fn answer_mac_files(&self, route: Route, req: Request<Incoming>, peer: SocketAddr, via: Listener) -> Response<Body> {
        let h = req.headers();
        let may = match route {
            Route::Read => !from_elsewhere(h) && guard::user_reads(via, h, peer.port(), self.phone_port()).await,
            _ => guard::user_on(via, h, peer.port(), self.phone_port()).await,
        };
        if !may {
            return self.error(StatusCode::FORBIDDEN, &guard::refusal("Opening files outside a ticket's own folders"));
        }
        if route == Route::Open && !crate::screenshot::on_this_mac(via, peer, h) {
            return self.error(StatusCode::FORBIDDEN, NOT_HERE);
        }
        let r = match route {
            Route::Read => self.read_mac_file(req.uri().query()).await,
            _ => {
                let json = h.get(CONTENT_TYPE).is_some_and(|v| v.to_str().is_ok_and(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json")));
                if !json {
                    return self.error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "send JSON");
                }
                let Ok(bytes) = Limited::new(req.into_body(), BODY_LIMIT).collect().await else {
                    return self.error(StatusCode::PAYLOAD_TOO_LARGE, "this text is too long to save here (1 MB at most)");
                };
                match serde_json::from_slice::<Value>(&bytes.to_bytes()) {
                    Ok(b) if b.is_object() => match route {
                        Route::Find => self.find_mac_files(&b).await,
                        Route::Save => self.save_mac_file(&b).await,
                        _ => self.open_mac_file(&b).await,
                    },
                    _ => Err(FileError { status: 400, message: "send JSON".into() }),
                }
            }
        };
        r.unwrap_or_else(|e| self.error(StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &e.message))
    }

    /// The folders a relative path is looked up in: the ticket's own, or the board's.
    async fn look_in(&self, board: &str, ticket: &str) -> Result<Vec<FileRoot>, FileError> {
        let (git, board, ticket) = (self.git.clone(), board.to_string(), ticket.to_string());
        off(move || git.roots_of(&board, &ticket)).await
    }

    async fn found(&self, board: &str, ticket: &str, path: &str) -> Result<Found, FileError> {
        let roots = self.look_in(board, ticket).await?;
        let path = path.to_string();
        off(move || mac_files::find(&roots, &path, &ckanban_core::home::home_dir())).await?.ok_or(FileError { status: 404, message: NOT_FOUND.into() })
    }

    async fn find_mac_files(&self, b: &Value) -> Result<Response<Body>, FileError> {
        let roots = self.look_in(text(b, "board"), text(b, "ticket")).await?;
        let paths: Vec<String> = b.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter(|p| p.len() <= LONGEST_PATH).take(MOST_PATHS).map(str::to_string).collect();
        let found = off(move || {
            let home = ckanban_core::home::home_dir();
            paths.into_iter().filter_map(|p| mac_files::find(&roots, &p, &home).map(|f| (p, f.json()))).collect::<Map<String, Value>>()
        })
        .await?;
        Ok(self.plain_json(200, &json!({ "found": found })))
    }

    async fn read_mac_file(&self, q: Option<&str>) -> Result<Response<Body>, FileError> {
        let param = |n: &str| query_param(q, n).unwrap_or_default();
        let f = self.found(&param("board"), &param("ticket"), &param("path")).await?;
        if f.folder {
            return Err(FileError { status: 400, message: "this is a folder, not a file".into() });
        }
        if param("raw") == "1" {
            // Sent piece by piece as it is read: a film may be bigger than the memory.
            return Ok(ckanban_board::git::routes::raw_file(&f.path, param("download") == "1").await);
        }
        if param("edit") == "1" {
            // Not masked: a saved key shown as *** would be saved as ***.
            let v = off(move || mac_files::text_to_edit(&f.path)).await??;
            return Ok(self.plain_json(200, &v));
        }
        let v = off(move || mac_files::view(&f)).await??;
        Ok(self.json_at(StatusCode::OK, &v))
    }

    async fn save_mac_file(&self, b: &Value) -> Result<Response<Body>, FileError> {
        let (Some(new), Some(version)) = (b.get("text").and_then(Value::as_str).map(str::to_string), b.get("version").and_then(Value::as_str).map(str::to_string)) else {
            return Err(FileError { status: 400, message: "text and version are needed".into() });
        };
        let f = self.found(text(b, "board"), text(b, "ticket"), text(b, "path")).await?;
        if f.folder {
            return Err(FileError { status: 400, message: "this is a folder, not a file".into() });
        }
        // Held until the write is over, also when the page goes away meanwhile.
        let one = tokio::time::timeout(PATIENCE, turn_of(&f.path).lock_owned()).await.map_err(|_| too_slow())?;
        let r = off(move || {
            let _one = one;
            mac_files::save(&f.path, &new, &version)
        })
        .await?;
        match r {
            Ok(version) => Ok(self.plain_json(200, &json!({ "version": version }))),
            Err(NotSaved::Changed(version)) => Ok(self.plain_json(409, &json!({ "error": "this file was changed meanwhile", "changed": true, "version": version }))),
            Err(NotSaved::Error(e)) => Err(e),
        }
    }

    async fn open_mac_file(&self, b: &Value) -> Result<Response<Body>, FileError> {
        let action = text(b, "action");
        if !matches!(action, "open" | "reveal") {
            return Err(FileError { status: 400, message: "action must be open or reveal".into() });
        }
        let f = self.found(text(b, "board"), text(b, "ticket"), text(b, "path")).await?;
        if action == "reveal" {
            share::reveal_file(&f.path).await.map_err(|e| FileError { status: e.status, message: e.message })?;
        } else {
            let bin = std::env::var("CKANBAN_OPEN_BIN").ok().filter(|b| !b.is_empty());
            off(move || open_with_app(&f.path, bin.as_deref())).await??;
        }
        Ok(self.plain_json(200, &json!({ "ok": true })))
    }

    /// An answer as it is, for text that goes back into a file and for paths that are asked for again.
    fn plain_json(&self, status: u16, v: &Value) -> Response<Body> {
        crate::passes::json_answer(StatusCode::from_u16(status).unwrap_or(StatusCode::OK), v, &[])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderName;

    #[test]
    fn which_requests_open_a_window_here() {
        let post = |p: &str, q: Option<&str>| opens_here(&Method::POST, p, q);
        assert!(post("/api/profiles/b/open-file", None));
        assert!(post("/api/profiles/b/tickets/t/outputs/a/b.md", Some("action=reveal")));
        assert!(post("/api/profiles/b/open%2Dfile", None));
        assert!(!post("/api/profiles/b/tickets/t/outputs/a.md", Some("action=publish")));
        assert!(!opens_here(&Method::GET, "/api/profiles/b/tickets/t/outputs/a.md", Some("action=reveal")));
        assert!(!post("/api/profiles/b/tickets", None));
    }

    #[test]
    fn a_browser_says_when_another_page_asks() {
        let from = |v: &str| from_elsewhere(&HeaderMap::from_iter([(HeaderName::from_static("sec-fetch-site"), v.parse().unwrap())]));
        assert!(from("cross-site") && from("same-site"));
        assert!(!from("same-origin") && !from("none") && !from_elsewhere(&HeaderMap::new()));
    }
}

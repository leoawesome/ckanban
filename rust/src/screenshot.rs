//! The message boxes' screenshot button: `GET /api/screenshot` says whether this page can take one, `POST
//! /api/screenshot` runs macOS `screencapture -i -x` (the user drags a region, Esc cancels) and keeps the picture as
//! an attachment, like an upload.
//!
//! The capture puts a crosshair on this Mac's screen, so it answers only a request made on this Mac: the board's own
//! port (never phone access or the Cloudflare port), a loopback caller, and no header a forwarder adds. One capture at
//! a time; the wait for the user's drag holds no lock and runs as an async child process.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ckanban_board::gate::request::Listener;
use ckanban_board::tickets::files::{attachments_dir, save_attachment};
use hyper::{HeaderMap, Method};
use serde_json::{Value, json};
use tokio::process::Command;

pub const PATH: &str = "/api/screenshot";

/// Headers a forwarder (`tailscale serve`, cloudflared, a proxy) adds: a request carrying one came from elsewhere.
const FORWARDED: [&str; 5] = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", ckanban_board::gate::request::LOGIN_HEADER];

pub const NOT_HERE: &str = "a screenshot can only be taken from the board opened on the Mac it runs on";
pub const NOT_MAC: &str = "screenshots only work on a Mac";
pub const BUSY: &str = "a screenshot is already being taken: finish or cancel it first";
pub const NO_PERMISSION: &str =
    "Couldn't take the screenshot. Allow the board in System Settings, Privacy & Security, Screen Recording, then try again.";

/// How long the crosshair may stay open before the capture is given up.
const WAIT: Duration = Duration::from_secs(300);

#[derive(Debug, PartialEq)]
pub enum Route {
    Info,
    Capture,
}

pub fn route_of(method: &Method, path: &str) -> Option<Route> {
    if path != PATH {
        return None;
    }
    match *method {
        Method::GET => Some(Route::Info),
        Method::POST => Some(Route::Capture),
        _ => None,
    }
}

fn supported() -> bool {
    cfg!(target_os = "macos")
}

/// Whether the page this request came from can show the button.
pub fn available(via: Listener, peer: SocketAddr, headers: &HeaderMap) -> bool {
    refusal(via, peer, headers).is_none()
}

/// Whether this request was made on this Mac itself: what it opens then shows in front of the person who asked.
pub fn on_this_mac(via: Listener, peer: SocketAddr, headers: &HeaderMap) -> bool {
    via == Listener::Local && peer.ip().is_loopback() && !FORWARDED.iter().any(|h| headers.contains_key(*h))
}

/// Why this request may not start a capture; None when it may.
pub fn refusal(via: Listener, peer: SocketAddr, headers: &HeaderMap) -> Option<&'static str> {
    if !on_this_mac(via, peer, headers) {
        return Some(NOT_HERE);
    }
    if !supported() {
        return Some(NOT_MAC);
    }
    None
}

static TAKING: AtomicBool = AtomicBool::new(false);

/// The one capture at a time; let go when dropped (also when the page goes away mid-capture).
struct Taking;

impl Taking {
    fn claim() -> Option<Taking> {
        TAKING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).ok().map(|_| Taking)
    }
}

impl Drop for Taking {
    fn drop(&mut self) {
        TAKING.store(false, Ordering::Release);
    }
}

/// A fresh folder only this user can open, removed when dropped. A new random name, made with `mkdir` (which fails on
/// anything already there, a link included), so nothing else picks where the picture is written.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> std::io::Result<Scratch> {
        use std::os::unix::fs::DirBuilderExt;
        let mut raw = [0u8; 16];
        getrandom::fill(&mut raw).map_err(|e| std::io::Error::other(e.to_string()))?;
        let name = format!("ckanban-shot-{}", raw.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let dir = std::env::temp_dir().join(name);
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What came of `screencapture`, from its exit, its error text and the file it wrote (if any).
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Picture(Vec<u8>),
    Cancelled,
    Failed(String),
}

/// Esc or a click without a drag writes no file; a failure says so on stderr with a failing exit.
pub fn outcome(ok: bool, stderr: &str, picture: Option<Vec<u8>>) -> Outcome {
    match picture.filter(|b| !b.is_empty()) {
        Some(b) => Outcome::Picture(b),
        None if ok || stderr.trim().is_empty() => Outcome::Cancelled,
        None => Outcome::Failed(stderr.trim().to_string()),
    }
}

/// The picture `screencapture` left in the scratch folder: a plain file only.
fn read_picture(file: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::symlink_metadata(file).ok()?;
    if !meta.is_file() {
        return None;
    }
    std::fs::read(file).ok()
}

/// Take the shot and keep it: 201 `{url}`, 200 `{cancelled: true}`, 409 while another is open, 500 on a failure.
pub async fn capture(root: PathBuf) -> (u16, Value) {
    let Some(_taking) = Taking::claim() else { return (409, json!({ "error": BUSY })) };
    let scratch = match tokio::task::spawn_blocking(Scratch::new).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return (500, json!({ "error": format!("couldn't make a place for the screenshot: {e}") })),
        Err(e) => return (500, json!({ "error": e.to_string() })),
    };
    let file = scratch.0.join("shot.png");
    let child = Command::new("/usr/sbin/screencapture")
        .arg("-i")
        .arg("-x")
        .arg(&file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let child = match child {
        Ok(c) => c,
        Err(e) => return (500, json!({ "error": format!("{NO_PERMISSION} ({e})") })),
    };
    // Left open too long (or the page went away, which drops this future): the crosshair is closed with it.
    let out = match tokio::time::timeout(WAIT, child.wait_with_output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return (500, json!({ "error": format!("{NO_PERMISSION} ({e})") })),
        Err(_) => return (200, json!({ "cancelled": true })),
    };
    let ok = out.status.success();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let r = tokio::task::spawn_blocking(move || {
        let picture = read_picture(&file);
        drop(scratch);
        match outcome(ok, &stderr, picture) {
            Outcome::Cancelled => (200, json!({ "cancelled": true })),
            Outcome::Failed(why) => {
                eprintln!("ckanban-rs: screenshot failed: {why}");
                (500, json!({ "error": NO_PERMISSION }))
            }
            Outcome::Picture(bytes) => match save_attachment(&attachments_dir(&root), Some("png"), &bytes) {
                Ok(name) => (201, json!({ "url": format!("/api/attachments/{name}") })),
                Err((status, e)) => (status, json!({ "error": e })),
            },
        }
    })
    .await;
    r.unwrap_or_else(|e| (500, json!({ "error": e.to_string() })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn routes() {
        assert_eq!(route_of(&Method::GET, "/api/screenshot"), Some(Route::Info));
        assert_eq!(route_of(&Method::POST, "/api/screenshot"), Some(Route::Capture));
        assert_eq!(route_of(&Method::DELETE, "/api/screenshot"), None);
        assert_eq!(route_of(&Method::POST, "/api/screenshot/x"), None);
        assert_eq!(route_of(&Method::POST, "/api/screenshots"), None);
    }

    #[test]
    fn only_this_mac_may_capture() {
        let local = addr("127.0.0.1:50000");
        let none = HeaderMap::new();
        if supported() {
            assert_eq!(refusal(Listener::Local, local, &none), None);
            assert_eq!(refusal(Listener::Local, addr("[::1]:50000"), &none), None);
        }
        // Another host, phone access, the Cloudflare port.
        assert_eq!(refusal(Listener::Local, addr("192.168.1.20:50000"), &none), Some(NOT_HERE));
        assert_eq!(refusal(Listener::Local, addr("100.101.102.103:50000"), &none), Some(NOT_HERE));
        assert_eq!(refusal(Listener::Remote, local, &none), Some(NOT_HERE));
        assert_eq!(refusal(Listener::Cloudflare, local, &none), Some(NOT_HERE));
        // A loopback caller that forwards someone else's request.
        for h in FORWARDED {
            assert_eq!(refusal(Listener::Local, local, &headers(&[(h, "127.0.0.1")])), Some(NOT_HERE), "{h}");
        }
        assert!(!available(Listener::Remote, local, &none));
    }

    #[test]
    fn one_capture_at_a_time() {
        let first = Taking::claim().expect("free");
        assert!(Taking::claim().is_none());
        drop(first);
        assert!(Taking::claim().is_some());
    }

    #[test]
    fn outcomes() {
        assert_eq!(outcome(true, "", Some(vec![1, 2])), Outcome::Picture(vec![1, 2]));
        // Esc: no file, whatever the exit.
        assert_eq!(outcome(true, "", None), Outcome::Cancelled);
        assert_eq!(outcome(false, "", None), Outcome::Cancelled);
        assert_eq!(outcome(false, "", Some(vec![])), Outcome::Cancelled);
        assert_eq!(outcome(false, "could not create image from display\n", None), Outcome::Failed("could not create image from display".into()));
    }

    #[test]
    fn scratch_is_private_and_goes_away() {
        use std::os::unix::fs::PermissionsExt;
        let s = Scratch::new().unwrap();
        let dir = s.0.clone();
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::write(dir.join("shot.png"), b"x").unwrap();
        drop(s);
        assert!(!dir.exists());
    }

    #[test]
    fn a_linked_picture_is_not_read() {
        let s = Scratch::new().unwrap();
        let target = s.0.join("real");
        std::fs::write(&target, b"secret").unwrap();
        let link = s.0.join("shot.png");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(read_picture(&link), None);
        assert_eq!(read_picture(&target), Some(b"secret".to_vec()));
    }
}

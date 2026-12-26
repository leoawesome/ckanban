//! A click on a frame that has a process of its own: one sealed with `sandbox`, or of another site. Chrome passes a
//! press sent to the tab on to such a frame only sometimes (not in a hidden tab with a set size: the frame gets the
//! focus and nothing else), so the press goes to the frame's own session, at the point in the frame's own page.
//!
//! The frame's session lasts for one click. It opens nothing that a click in a normal window doesn't reach.

use ckanban_board::browsers::cdp::Cdp;
use serde_json::{Value, json};

use super::ms;

const POINT_JS: &str = include_str!("frame-point.js");
/// Frames within frames, each with a process of its own.
const DEEPEST: usize = 5;
/// Names what the scripts here keep in the page, so it can be let go of.
const KEPT: &str = "ckanban-frame";

/// Where to press.
pub(super) struct Spot {
    /// The deepest frame's session; None: the tab's own is the one to press in.
    pub session: Option<String>,
    pub x: f64,
    pub y: f64,
    /// The frame there may have a process of its own, but Chrome didn't answer: it may not get the press.
    pub unsure: bool,
    /// Every session opened on the way.
    opened: Vec<String>,
}

impl Spot {
    pub(super) async fn close(&self, cdp: &Cdp) {
        for s in self.opened.iter().rev() {
            // A frame that went away took its session along.
            let _ = cdp.send("Target.detachFromTarget", json!({ "sessionId": s }), None, ms(5000)).await;
        }
    }
}

/// The frame at a point of the tab, and the point in it. A failure on the way leaves the press where it got to.
pub(super) async fn spot(cdp: &Cdp, tab: &str, x: f64, y: f64) -> Spot {
    let mut at = Spot { session: None, x, y, unsure: false, opened: Vec::new() };
    // The tab's zoom (a page without a phone layout is shown smaller at phone size) also counts for its frames' sessions.
    let mut zoom = None;
    let (mut x, mut y) = (x, y);
    for _ in 0..DEEPEST {
        let session = at.session.clone().unwrap_or_else(|| tab.to_string());
        let Some(found) = frame_at(cdp, &session, x, y).await else { break };
        let zoom = *zoom.get_or_insert(if found.zoom > 0.0 { found.zoom } else { 1.0 });
        let own = match open(cdp, &session, &found.id).await {
            Own::Session(own) => own,
            // Its page gets what is sent to the page around it.
            Own::None => break,
            Own::Unknown => {
                at.unsure = true;
                break;
            }
        };
        at.opened.push(own.clone());
        (x, y) = (found.x, found.y);
        (at.session, at.x, at.y) = (Some(own), x / zoom, y / zoom);
    }
    at
}

struct Found {
    /// Chrome's id of the frame, also the id of its target when it has a process of its own.
    id: String,
    x: f64,
    y: f64,
    zoom: f64,
}

async fn frame_at(cdp: &Cdp, session: &str, x: f64, y: f64) -> Option<Found> {
    let send = |method: &'static str, params: Value| cdp.send(method, params, Some(session), ms(5000));
    let js = format!("(() => {{\n{}\n}})()", POINT_JS.replacen("x = X, y = Y", &format!("x = {x}, y = {y}"), 1));
    let r = send("Runtime.evaluate", json!({ "expression": js, "objectGroup": KEPT })).await.ok()?;
    let list = r.pointer("/result/objectId")?.as_str()?.to_string();
    let part = |what: &'static str, value: bool| json!({ "objectId": list, "functionDeclaration": what, "returnByValue": value, "objectGroup": KEPT });
    let found = async {
        let numbers = send("Runtime.callFunctionOn", part("function () { return this.slice(1); }", true)).await.ok()?;
        let n = |i: usize| numbers.pointer(&format!("/result/value/{i}")).and_then(Value::as_f64);
        let (x, y, zoom) = (n(0)?, n(1)?, n(2)?);
        let el = send("Runtime.callFunctionOn", part("function () { return this[0]; }", false)).await.ok()?;
        let node = send("DOM.describeNode", json!({ "objectId": el.pointer("/result/objectId")? })).await.ok()?;
        Some(Found { id: node.pointer("/node/frameId")?.as_str()?.to_string(), x, y, zoom })
    }
    .await;
    let _ = send("Runtime.releaseObjectGroup", json!({ "objectGroup": KEPT })).await;
    found
}

enum Own {
    /// A session with the frame's own process.
    Session(String),
    /// It has no process of its own (a sealed frame in a sealed one).
    None,
    Unknown,
}

async fn open(cdp: &Cdp, session: &str, frame: &str) -> Own {
    // Chrome knows such a frame by its id only once somebody asked for the page's frames.
    let ask = json!({ "autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true, "filter": [{ "type": "iframe" }] });
    if cdp.send("Target.setAutoAttach", ask, Some(session), ms(5000)).await.is_err() {
        return Own::Unknown;
    }
    let own = cdp.send("Target.attachToTarget", json!({ "targetId": frame, "flatten": true }), None, ms(5000)).await;
    // Ends the sessions that asking opened, not the one just made.
    let _ = cdp.send("Target.setAutoAttach", json!({ "autoAttach": false, "waitForDebuggerOnStart": false, "flatten": true }), Some(session), ms(5000)).await;
    match own {
        Ok(r) => r.get("sessionId").and_then(Value::as_str).map_or(Own::Unknown, |s| Own::Session(s.to_string())),
        Err(e) if e.0.contains("No target with given id") => Own::None,
        Err(_) => Own::Unknown,
    }
}

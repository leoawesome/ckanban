//! What the user does in the page, one thing after another: taps, scrolling, typing. Each is sent to the tab's own
//! session. Nothing here is logged, and no type here prints what was typed.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::page::{Hand, Page};
use super::session::{Did, Ev, Typed};

/// The most characters of one `text` or `fill`.
const TEXT_MAX: usize = 2000;
const FILL_MAX: usize = 20_000;
const WAIT: Duration = Duration::from_secs(5);

pub enum Act {
    Tap { x: f64, y: f64, count: u32, button: Button },
    Move { x: f64, y: f64 },
    Drag { from: (f64, f64), to: (f64, f64) },
    Scroll { x: f64, y: f64, dx: f64, dy: f64 },
    Text(String),
    Key(Key),
    Fill(String),
    Choose(u32),
    Pick { x: f64, y: f64 },
    Find(Value),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Button {
    Left,
    Middle,
    Right,
}

pub struct Key {
    name: String,
    shift: bool,
    alt: bool,
    ctrl: bool,
    meta: bool,
}

/// A thing to do, for the page that was there when the user did it.
pub struct Job {
    pub page: Arc<Page>,
    pub phone: bool,
    pub turn: u64,
    /// The user typed on this page: a login they send may be a new one.
    pub typed: bool,
    pub act: Act,
}

/// A share of the picture, 0 to 1.
fn share(v: &Value) -> Option<f64> {
    v.as_f64().filter(|x| x.is_finite()).map(|x| x.clamp(0.0, 1.0))
}

fn point(m: &Value) -> Option<(f64, f64)> {
    Some((share(&m["x"])?, share(&m["y"])?))
}

fn text(v: &Value, max: usize) -> Option<String> {
    v.as_str().map(|s| super::cut(s, max))
}

impl Act {
    /// What a message of the window asks for; None when it isn't something done in the page.
    pub fn of(m: &Value) -> Option<Act> {
        let far = |k: &str| m.get(k).and_then(Value::as_f64).filter(|x| x.is_finite()).unwrap_or(0.0).clamp(-20_000.0, 20_000.0);
        Some(match m.get("t")?.as_str()? {
            "tap" => {
                let (x, y) = point(m)?;
                let button = match m["button"].as_str() {
                    Some("right") => Button::Right,
                    Some("middle") => Button::Middle,
                    _ => Button::Left,
                };
                Act::Tap { x, y, count: m["count"].as_u64().unwrap_or(1).clamp(1, 3) as u32, button }
            }
            "move" => point(m).map(|(x, y)| Act::Move { x, y })?,
            "drag" => Act::Drag { from: point(&m["from"])?, to: point(&m["to"])? },
            "scroll" => point(m).map(|(x, y)| Act::Scroll { x, y, dx: far("dx"), dy: far("dy") })?,
            "text" => Act::Text(text(&m["text"], TEXT_MAX)?),
            "fill" => Act::Fill(text(&m["text"], FILL_MAX)?),
            "choose" => Act::Choose(m["index"].as_u64()?.min(100_000) as u32),
            "key" => {
                let on = |k: &str| m[k] == json!(true);
                Act::Key(Key { name: text(&m["key"], 20)?, shift: on("shift"), alt: on("alt"), ctrl: on("ctrl"), meta: on("meta") })
            }
            "pick" => point(m).map(|(x, y)| Act::Pick { x, y })?,
            "find" => Act::Find(find_list(&m["parts"])),
            _ => return None,
        })
    }

    /// The user writes: no list of saved logins stands in the way.
    pub fn writes(&self) -> bool {
        match self {
            Act::Text(_) | Act::Fill(_) => true,
            Act::Key(k) => matches!(k.name.as_str(), "Enter" | "Backspace" | "Delete"),
            _ => false,
        }
    }

    /// Return: it sends a form.
    fn sends(&self) -> bool {
        match self {
            Act::Text(t) => t.ends_with(['\n', '\r']),
            Act::Key(k) => k.name == "Enter",
            _ => false,
        }
    }

    /// Still possible while the picture stands still for comments.
    pub fn while_held(&self) -> bool {
        matches!(self, Act::Scroll { .. } | Act::Pick { .. } | Act::Find(_))
    }
}

/// The parts to look for: at most 50, each with its own kind of id, everything cut to length.
fn find_list(v: &Value) -> Value {
    let id = |s: &str| s.strip_prefix("m_").is_some_and(|r| (1..=12).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase()));
    let list = v.as_array().map(Vec::as_slice).unwrap_or_default().iter().take(50).filter(|p| p["id"].as_str().is_some_and(id));
    Value::Array(list.map(|p| json!({ "id": p["id"], "selector": text(&p["selector"], 300).unwrap_or_default(), "key": text(&p["key"], 200).unwrap_or_default() })).collect())
}

/// Does the jobs in order. A job for a page that has gone, or from before a question came up, is dropped.
pub async fn work(mut jobs: mpsc::Receiver<Job>, turn: Arc<AtomicU64>, done: mpsc::Sender<Ev>) {
    while let Some(j) = jobs.recv().await {
        let now = || turn.load(Ordering::SeqCst) == j.turn;
        if !now() {
            continue;
        }
        if j.typed && j.act.sends() {
            sent(&j.page, &done).await;
        }
        let ev = act(&j, &now, &done).await;
        if let Some(ev) = ev
            && done.send(ev).await.is_err()
        {
            return;
        }
    }
}

/// What stands in the login, right before the page gets it: after that the page may be gone.
async fn sent(p: &Page, done: &mpsc::Sender<Ev>) {
    if let Ok((_, v, place)) = p.deep_at("typed", &[]).await
        && let Some(t) = Typed::of(&v, place)
    {
        let _ = done.send(Ev::Sent(p.target.clone(), Some(t))).await;
    }
}

async fn act(j: &Job, now: &(dyn Fn() -> bool + Sync), done: &mpsc::Sender<Ev>) -> Option<Ev> {
    let p = &j.page;
    let shown = || *p.shown.lock();
    match &j.act {
        Act::Pick { x, y } => {
            let v = p.call("pick", &[json!(x), json!(y)]).await.unwrap_or(json!({}));
            return Some(Ev::Picked(p.target.clone(), v));
        }
        Act::Find(list) => {
            let v = p.call("find", std::slice::from_ref(list)).await.ok()?;
            return Some(Ev::Found(p.target.clone(), v));
        }
        Act::Move { x, y } => {
            if !j.phone {
                let hand = p.hand().await;
                let (w, h) = shown();
                mouse(&hand, "mouseMoved", (x * w, y * h), "none", 0, 0);
            }
            return None;
        }
        Act::Scroll { x, y, dx, dy } => {
            let hand = p.hand().await;
            if !now() {
                return None;
            }
            let (w, h) = shown();
            hand.put("Input.dispatchMouseEvent", json!({ "type": "mouseWheel", "x": x * w, "y": y * h, "deltaX": dx, "deltaY": dy, "pointerType": "mouse" }));
        }
        Act::Tap { x, y, count, button } => {
            let (first, last) = p.deep("press", &[json!(x), json!(y), json!(false), json!(*button == Button::Right)]).await.ok()?;
            let at = place(p, &first, (*x, *y));
            if j.typed && last["link"] == json!(true) {
                let _ = done.send(Ev::Sent(p.target.clone(), None)).await;
            } else if j.typed && *button == Button::Left {
                sent(p, done).await;
            }
            let hand = p.hand().await;
            // Checked again: the look took a moment, and the page or a question may have come in between.
            if now() && last["taken"] == json!(false) {
                tap(&hand, at, *count, *button, j.phone);
            }
        }
        Act::Drag { from, to } => {
            let (first, last) = p.deep("press", &[json!(from.0), json!(from.1), json!(false), json!(false)]).await.ok()?;
            let (a, b) = (place(p, &first, *from), place(p, &first, *to));
            let hand = p.hand().await;
            if now() && last["taken"] == json!(false) {
                drag(&hand, a, b, j.phone).await;
            }
        }
        Act::Fill(text) => {
            let (_, how) = p.deep("fill", &[json!(text)]).await.ok()?;
            if how == json!("type") && now() {
                if text.is_empty() {
                    key(p, &Key { name: "Delete".into(), shift: false, alt: false, ctrl: false, meta: false });
                } else {
                    insert(p, text).await;
                }
            }
        }
        Act::Choose(i) => {
            p.deep("choose", &[json!(i), json!(0)]).await.ok()?;
        }
        Act::Text(text) => {
            let (_, at) = p.deep("target", &[]).await.ok()?;
            if !now() {
                return None;
            }
            let mut one = text.chars();
            let single = one.next().filter(|_| one.next().is_none());
            match (at.as_str(), single) {
                // A list would open Chrome's own menu on the Mac; the window has its own.
                (Some("select"), _) => {}
                // A date or colour opens its own window on a space.
                (Some("window"), Some(c)) if c.is_ascii_digit() || ":/-.".contains(c) || c.is_ascii_alphabetic() => letter(p, c),
                (Some("window"), _) => {}
                (_, Some('\n' | '\r')) => key(p, &Key { name: "Enter".into(), shift: false, alt: false, ctrl: false, meta: false }),
                (_, Some(c)) if c == ' ' || c.is_ascii_graphic() => letter(p, c),
                (Some("field"), _) => insert(p, text).await,
                _ => {}
            }
        }
        Act::Key(k) => {
            let (_, at) = p.deep("target", &[]).await.ok()?;
            if !now() {
                return None;
            }
            let step = match k.name.as_str() {
                "ArrowUp" | "ArrowLeft" => -1,
                "ArrowDown" | "ArrowRight" => 1,
                _ => 0,
            };
            match at.as_str() {
                Some("select") if step != 0 => {
                    p.deep("choose", &[json!(0), json!(step)]).await.ok()?;
                }
                // These open Chrome's own list, calendar or colours on the Mac.
                Some("select" | "window") if k.name == "Enter" || k.name == " " || (k.alt && step != 0) => {}
                _ => key(p, k),
            }
        }
    }
    let did = match j.act {
        Act::Tap { .. } => Did::Tap,
        Act::Key(ref k) if k.name == "Tab" => Did::Next,
        Act::Scroll { .. } => Did::Scroll,
        _ => Did::Other,
    };
    Some(Ev::Acted(p.target.clone(), did))
}

/// Shares of the picture in the page's own pixels, which the script just measured.
fn place(p: &Page, first: &Value, (x, y): (f64, f64)) -> (f64, f64) {
    let (mut w, mut h) = *p.shown.lock();
    if let (Some(a), Some(b)) = (first["w"].as_f64(), first["h"].as_f64()) {
        (w, h) = (a, b);
        *p.shown.lock() = (a, b);
    }
    (x * w, y * h)
}

fn mouse(p: &Hand, kind: &str, (x, y): (f64, f64), button: &str, buttons: u32, count: u32) {
    p.put("Input.dispatchMouseEvent", json!({ "type": kind, "x": x, "y": y, "button": button, "buttons": buttons, "clickCount": count, "pointerType": "mouse" }));
}

fn touch(p: &Hand, kind: &str, at: Option<(f64, f64)>) {
    let points: Vec<Value> = at.iter().map(|(x, y)| json!({ "x": x, "y": y })).collect();
    p.put("Input.dispatchTouchEvent", json!({ "type": kind, "touchPoints": points }));
}

/// Sent without waiting for Chrome's answers: a tap that brings up a question gets none until that is answered.
fn tap(p: &Hand, at: (f64, f64), count: u32, button: Button, phone: bool) {
    if phone && button == Button::Left {
        for _ in 0..count {
            touch(p, "touchStart", Some(at));
            touch(p, "touchEnd", None);
        }
        return;
    }
    let (name, bit) = if button == Button::Middle { ("middle", 4) } else { ("left", 1) };
    mouse(p, "mouseMoved", at, "none", 0, 0);
    for n in 1..=count {
        mouse(p, "mousePressed", at, name, bit, n);
        mouse(p, "mouseReleased", at, name, 0, n);
    }
}

async fn drag(p: &Hand, a: (f64, f64), b: (f64, f64), phone: bool) {
    const STEPS: u32 = 8;
    if phone {
        touch(p, "touchStart", Some(a));
    } else {
        mouse(p, "mouseMoved", a, "none", 0, 0);
        mouse(p, "mousePressed", a, "left", 1, 1);
    }
    for i in 1..=STEPS {
        let t = f64::from(i) / f64::from(STEPS);
        let at = (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t);
        if phone { touch(p, "touchMove", Some(at)) } else { mouse(p, "mouseMoved", at, "left", 1, 0) }
        // A slider follows moves the page has time to see.
        tokio::time::sleep(Duration::from_millis(8)).await;
    }
    if phone { touch(p, "touchEnd", None) } else { mouse(p, "mouseReleased", b, "left", 0, 1) }
}

/// Waits (not for long), so a field is read after its text is in.
async fn insert(p: &Page, text: &str) {
    let _ = p.send("Input.insertText", json!({ "text": text }), WAIT).await;
}

/// One typed character, as a key press: pages that listen for keys see it too.
fn letter(p: &Page, c: char) {
    let up = c.to_ascii_uppercase();
    let code = match c {
        ' ' => "Space".to_string(),
        c if c.is_ascii_alphabetic() => format!("Key{up}"),
        c if c.is_ascii_digit() => format!("Digit{c}"),
        _ => String::new(),
    };
    let vk = if c == ' ' || c.is_ascii_alphanumeric() { up as u32 } else { 0 };
    let shift = if c.is_ascii_uppercase() { 8 } else { 0 };
    let t = c.to_string();
    p.post("Input.dispatchKeyEvent", json!({ "type": "keyDown", "key": t, "code": code, "windowsVirtualKeyCode": vk, "modifiers": shift, "text": t, "unmodifiedText": t }));
    p.post("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": t, "code": code, "windowsVirtualKeyCode": vk, "modifiers": shift }));
}

/// A key's code, number and text.
fn named(name: &str) -> Option<(&'static str, u32, &'static str)> {
    Some(match name {
        "Enter" => ("Enter", 13, "\r"),
        "Backspace" => ("Backspace", 8, ""),
        "Delete" => ("Delete", 46, ""),
        "Tab" => ("Tab", 9, ""),
        "Escape" => ("Escape", 27, ""),
        "ArrowLeft" => ("ArrowLeft", 37, ""),
        "ArrowUp" => ("ArrowUp", 38, ""),
        "ArrowRight" => ("ArrowRight", 39, ""),
        "ArrowDown" => ("ArrowDown", 40, ""),
        "Home" => ("Home", 36, ""),
        "End" => ("End", 35, ""),
        "PageUp" => ("PageUp", 33, ""),
        "PageDown" => ("PageDown", 34, ""),
        _ => return None,
    })
}

/// What a key with its modifiers does to a text on a Mac: a key sent this way misses the system's own shortcuts. Copy
/// and cut do nothing: they would write the Mac's clipboard.
fn command(k: &Key) -> Option<&'static str> {
    let main = k.meta || k.ctrl;
    Some(match (k.name.to_ascii_lowercase().as_str(), main, k.alt, k.shift) {
        ("a", true, false, _) => "selectAll",
        ("z", true, false, false) => "undo",
        ("z", true, false, true) | ("y", true, false, _) => "redo",
        ("b", true, false, _) => "toggleBold",
        ("i", true, false, _) => "toggleItalic",
        ("u", true, false, _) => "toggleUnderline",
        ("arrowleft", true, _, false) => "moveToBeginningOfLine",
        ("arrowleft", true, _, true) => "moveToBeginningOfLineAndModifySelection",
        ("arrowright", true, _, false) => "moveToEndOfLine",
        ("arrowright", true, _, true) => "moveToEndOfLineAndModifySelection",
        ("arrowup", true, _, false) => "moveToBeginningOfDocument",
        ("arrowup", true, _, true) => "moveToBeginningOfDocumentAndModifySelection",
        ("arrowdown", true, _, false) => "moveToEndOfDocument",
        ("arrowdown", true, _, true) => "moveToEndOfDocumentAndModifySelection",
        ("arrowleft", false, true, false) => "moveWordLeft",
        ("arrowleft", false, true, true) => "moveWordLeftAndModifySelection",
        ("arrowright", false, true, false) => "moveWordRight",
        ("arrowright", false, true, true) => "moveWordRightAndModifySelection",
        ("backspace", true, _, _) => "deleteToBeginningOfLine",
        ("backspace", false, true, _) => "deleteWordBackward",
        ("delete", false, true, _) => "deleteWordForward",
        _ => return None,
    })
}

fn key(p: &Page, k: &Key) {
    let modifiers = u32::from(k.alt) | u32::from(k.ctrl) << 1 | u32::from(k.meta) << 2 | u32::from(k.shift) << 3;
    let mut one = k.name.chars();
    let letter = one.next().filter(|c| one.next().is_none() && c.is_ascii_alphanumeric());
    let (name, code, vk, text) = match (named(&k.name), letter) {
        (Some((code, vk, text)), _) => (k.name.clone(), code.to_string(), vk, text),
        // A letter alone is typed with `text`.
        (None, Some(c)) if k.ctrl || k.meta => {
            let up = c.to_ascii_uppercase();
            (c.to_string(), if c.is_ascii_digit() { format!("Digit{c}") } else { format!("Key{up}") }, up as u32, "")
        }
        _ => return,
    };
    let mut down = json!({ "type": if text.is_empty() { "rawKeyDown" } else { "keyDown" }, "key": name, "code": code, "windowsVirtualKeyCode": vk, "modifiers": modifiers });
    if !text.is_empty() {
        down["text"] = json!(text);
        down["unmodifiedText"] = json!(text);
    }
    if let Some(c) = command(k) {
        down["commands"] = json!([c]);
    }
    p.post("Input.dispatchKeyEvent", down);
    p.post("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": name, "code": code, "windowsVirtualKeyCode": vk, "modifiers": modifiers }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_are_held_to_their_limits() {
        assert!(matches!(Act::of(&json!({ "t": "tap", "x": 2, "y": -1, "count": 99 })), Some(Act::Tap { x: 1.0, y: 0.0, count: 3, button: Button::Left })));
        assert!(Act::of(&json!({ "t": "tap", "x": "1", "y": 0 })).is_none());
        assert!(Act::of(&json!({ "t": "drag", "from": { "x": 0, "y": 0 } })).is_none());
        let Some(Act::Text(t)) = Act::of(&json!({ "t": "text", "text": "é".repeat(5000) })) else { panic!() };
        assert_eq!(t.chars().count(), 2000);
        assert!(Act::of(&json!({ "t": "go", "url": "x" })).is_none());
        let Some(Act::Find(list)) = Act::of(&json!({ "t": "find", "parts": [{ "id": "m_ab1", "selector": "p".repeat(900), "key": 3 }, { "id": "x" }, { "id": "m_<b>" }] })) else { panic!() };
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["selector"].as_str().unwrap().len(), 300);
        assert_eq!(list[0]["key"], json!(""));
    }

    #[test]
    fn copy_and_cut_leave_the_clipboard_alone() {
        let k = |name: &str| Key { name: name.into(), shift: false, alt: false, ctrl: false, meta: true };
        assert_eq!(command(&k("a")), Some("selectAll"));
        assert_eq!(command(&k("c")), None);
        assert_eq!(command(&k("x")), None);
        assert_eq!(command(&k("v")), None);
    }
}

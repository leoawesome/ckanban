//! Drawing a hidden tab while an AI works in it. Chrome draws no frames for a background tab, so a page that loads more
//! when something comes into view (a feed, a long list) stops at its first screen. Asking for a picture makes Chrome
//! draw one frame, so one of the lowest quality is taken and thrown away every 250 ms: while a script or a wait runs, and for 2 seconds
//! after an open, a click, a key or a script. The page still sees that it is hidden (a chat isn't marked as read), and a
//! tab that shows in a window is left alone. It all happens in the background and failures are ignored: some pictures
//! take seconds on a real page.
//!
//! The pictures have a session of their own and no `clip`. For a picture with a clip, or in a session that gave the tab
//! phone size, Chrome changes the tab's size and puts it back afterwards; two such pictures at once
//! left the page 1x1 pixel small. (The board's live picture has no clip either: `page_shot` in cdp.rs.)

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ckanban_board::browsers::cdp::Cdp;
use serde_json::{Value, json};

use super::{BrowserMcp, State, ms};

const EVERY: Duration = Duration::from_millis(250);
/// The least rest after a slow picture.
const REST: Duration = Duration::from_millis(100);
const TAIL: Duration = Duration::from_secs(2);

/// Kept per tab, as long as its connection lives.
#[derive(Clone, Default)]
pub struct Drawer {
    session: Arc<tokio::sync::OnceCell<String>>,
    /// Held until Chrome is done with a picture, also when the drawing ended before that.
    picture: Arc<tokio::sync::Mutex<()>>,
    /// Told when the tab shows another page.
    new_page: Arc<tokio::sync::Notify>,
}

impl Drawer {
    /// Chrome never answers a picture of a page that went away: don't wait for it.
    pub(super) fn page_changed(&self) {
        self.new_page.notify_waiters();
    }
}

/// The drawing of one tab. There is one at most; work in another tab ends it.
pub struct Drawing {
    session: String,
    /// How many calls it runs for right now, besides `until`.
    calls: usize,
    until: Instant,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Drawing {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Draws the tab until dropped.
pub struct During {
    state: Arc<Mutex<State>>,
    session: String,
}

impl Drop for During {
    fn drop(&mut self) {
        let mut st = self.state.lock().expect("state");
        if let Some(d) = st.draw.as_mut().filter(|d| d.session == self.session) {
            d.calls = d.calls.saturating_sub(1);
        }
    }
}

impl BrowserMcp {
    /// Draws the run's tab while the answer is kept.
    pub(super) fn draw_during(&self, tab: &(String, String)) -> During {
        self.draw(tab, 1, Duration::ZERO);
        During { state: self.state.clone(), session: tab.1.clone() }
    }

    /// Draws the run's tab for 2 seconds from now.
    pub(super) fn draw_on(&self, tab: &(String, String)) {
        self.draw(tab, 0, TAIL);
    }

    /// Has a hidden tab with frames drawn once, before a press. Chrome finds the frame at a point in the last picture
    /// it drew: after a scroll without a new one, the press went to the frame that was there before.
    pub(super) async fn draw_for_press(&self, cdp: &Arc<Cdp>, (target, session): &(String, String)) {
        let ask = json!({ "expression": "document.visibilityState === 'hidden' && window.length > 0", "returnByValue": true });
        let ask = cdp.send("Runtime.evaluate", ask, Some(session), ms(5000)).await;
        if ask.is_ok_and(|r| r.pointer("/result/value") == Some(&Value::Bool(true))) {
            let drawer = self.st().tabs.entry(target.clone()).or_default().drawer.clone();
            picture(cdp, target, &drawer, ms(3000)).await;
        }
    }

    pub(super) fn stop_drawing(&self) {
        self.st().draw = None;
    }

    fn draw(&self, (target, session): &(String, String), calls: usize, tail: Duration) {
        let mut st = self.st();
        // Another call may have gone to another tab meanwhile.
        if st.current.as_ref().is_none_or(|c| c.1 != *session) {
            return;
        }
        let until = Instant::now() + tail;
        if let Some(d) = st.draw.as_mut().filter(|d| d.session == *session) {
            d.calls += calls;
            d.until = d.until.max(until);
            return;
        }
        let Some(cdp) = st.cdp.clone() else { return };
        let drawer = st.tabs.entry(target.clone()).or_default().drawer.clone();
        let task = tokio::spawn(go_on(self.state.clone(), cdp, target.clone(), session.clone(), drawer));
        st.draw = Some(Drawing { session: session.clone(), calls, until, task });
    }
}

/// Whether to take another picture. Ends the drawing when nothing needs it or the run left the tab.
fn wanted(state: &Mutex<State>, cdp: &Cdp, session: &str) -> bool {
    let mut st = state.lock().expect("state");
    // Aborted meanwhile: what is there now belongs to another one.
    let Some(d) = st.draw.as_ref().filter(|d| d.session == session) else { return false };
    let here = st.current.as_ref().is_some_and(|c| c.1 == session);
    if here && !cdp.closed() && (d.calls > 0 || Instant::now() < d.until) {
        return true;
    }
    st.draw = None;
    false
}

async fn go_on(state: Arc<Mutex<State>>, cdp: Arc<Cdp>, target: String, session: String, drawer: Drawer) {
    while wanted(&state, &cdp, &session) {
        let start = Instant::now();
        let hidden = json!({ "expression": "document.visibilityState === 'hidden'", "returnByValue": true });
        let hidden = cdp.send("Runtime.evaluate", hidden, Some(&session), ms(5000)).await;
        if hidden.is_ok_and(|r| r.pointer("/result/value") == Some(&Value::Bool(true))) {
            picture(&cdp, &target, &drawer, ms(10_000)).await;
        }
        tokio::time::sleep(EVERY.saturating_sub(start.elapsed()).max(REST)).await;
    }
}

/// Draws the tab once over the drawing's own session, after any picture under way. It goes on when the caller stops
/// waiting, so the next one still comes after it.
async fn picture(cdp: &Arc<Cdp>, target: &str, drawer: &Drawer, timeout: Duration) {
    let alone = drawer.picture.clone().lock_owned().await;
    let own = drawer.session.get_or_try_init(|| async {
        let r = cdp.send("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None, ms(5000)).await.map_err(|_| ())?;
        r.get("sessionId").and_then(Value::as_str).map(String::from).ok_or(())
    });
    if let Ok(own) = own.await.cloned() {
        let (cdp, new_page) = (cdp.clone(), drawer.new_page.clone());
        let _ = tokio::spawn(async move {
            tokio::select! {
                _ = one_frame(&cdp, &own, timeout) => {}
                _ = new_page.notified() => {}
            }
            drop(alone);
        })
        .await;
    }
}

/// Has Chrome draw the tab once.
pub(super) async fn one_frame(cdp: &Cdp, session: &str, timeout: Duration) {
    let p = json!({ "format": "jpeg", "quality": 1, "optimizeForSpeed": true });
    let _ = cdp.send("Page.captureScreenshot", p, Some(session), timeout).await;
}

//! One hidden tab: opening it, and calling the script that looks at its page (`page.js`) in a world of its own, also in
//! frames of other sites.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::FutureExt;
use futures_util::future::join_all;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{OwnedRwLockReadGuard, RwLock};

use super::View;
use crate::browsers::cdp::{Cdp, CdpError};

const SCRIPT: &str = include_str!("page.js");
/// Runs in the page's own world before its scripts, in every frame: a passkey would ask on the Mac's screen, so the page
/// hears at once that the user said no, and `page.js` that one was asked for.
const NO_PASSKEYS: &str = r#"(() => {
  const C = globalThis.CredentialsContainer?.prototype, say = document.dispatchEvent.bind(document), E = Event;
  if (!C) return;
  for (const k of ["get", "create"]) {
    const real = C[k];
    if (typeof real !== "function") continue;
    C[k] = new Proxy(real, { apply(f, self, args) {
      const o = args[0];
      if (!o?.publicKey || o.mediation === "conditional") return Reflect.apply(f, self, args);
      say(new E("MARK"));
      return Promise.reject(new DOMException("The operation either timed out or was not allowed.", "NotAllowedError"));
    } });
  }
})()"#;
const WORLD: &str = "ckanban";
/// How long a call into the page may take: one that is busy answers late, or never.
pub const CALL_LIMIT: Duration = Duration::from_secs(5);
/// How long a sharp picture waits for the page to take what the user did: a tap that brings up a question gets no answer.
const TAKEN_LIMIT: Duration = Duration::from_secs(1);
/// How long a page may take to say it is there, before its tab is closed.
const ANSWERS: Duration = Duration::from_millis(500);
/// How long a script may take to stop.
const STOPS: Duration = Duration::from_millis(300);
/// Frames inside frames, at most.
const DEEP_MAX: usize = 5;

pub struct Page {
    pub cdp: Arc<Cdp>,
    /// The tab's id, and that of its main frame.
    pub target: String,
    pub session: String,
    /// Per frame: the script's world in it.
    worlds: Mutex<HashMap<String, i64>>,
    /// Frames of other sites run on their own: frame id -> session.
    pub frames: Mutex<HashMap<String, String>>,
    /// What the picture shows, in the page's own pixels (a page made for computers is wider than a phone's view).
    pub shown: Mutex<(f64, f64)>,
    /// The size it should have.
    size: Mutex<View>,
    /// The name of `NO_PASSKEYS`' event, which the page doesn't know.
    mark: String,
    /// Chrome's version, for the name a phone's browser gives itself.
    major: String,
    /// The site has no phone page: it hears the computer's name.
    computer: Mutex<bool>,
    /// While Chrome takes a sharp picture, it counts places in the screen's pixels (a tap lands at half its way on a fine
    /// screen), and it puts the size from before back afterwards. So that waits for places and sizes, and they for it.
    still: Arc<RwLock<()>>,
}

/// A frame, and the session that reaches it.
#[derive(Clone)]
pub struct Place {
    pub session: String,
    pub frame: String,
}

/// The script in one frame's page, by a handle that ends with that page (`Page::hold`).
pub struct HeldFrame {
    cdp: Arc<Cdp>,
    session: String,
    object: String,
    /// The login there has a password field.
    pub password: bool,
}

impl HeldFrame {
    /// The arguments go beside the code, never in it. None for any error: what Chrome says of it could repeat them.
    async fn call(&self, name: &str, args: &[Value]) -> Option<Value> {
        let args: Vec<Value> = args.iter().map(|a| json!({ "value": a })).collect();
        let p = json!({ "objectId": self.object, "functionDeclaration": format!("function(...a) {{ return this.{name}(...a); }}"), "arguments": args, "returnByValue": true, "silent": true });
        let r = self.cdp.send("Runtime.callFunctionOn", p, Some(&self.session), CALL_LIMIT).await.ok()?;
        r.get("exceptionDetails").is_none().then(|| r["result"]["value"].clone())
    }
}

impl Drop for HeldFrame {
    fn drop(&mut self) {
        self.cdp.post("Runtime.releaseObject", json!({ "objectId": self.object }), Some(&self.session));
    }
}

/// The right to say places to the page: no sharp picture is taken until Chrome answered all that was said with it.
#[derive(Clone)]
pub struct Hand {
    page: Arc<Page>,
    held: Arc<OwnedRwLockReadGuard<()>>,
}

impl Hand {
    /// Sent at once and in order; the answer is waited for beside.
    pub fn put(&self, method: &'static str, params: Value) {
        let me = self.clone();
        let mut call = Box::pin(async move {
            let _ = me.page.send(method, params, TAKEN_LIMIT).await;
            drop(me.held);
        });
        // The first look sends it.
        if call.as_mut().now_or_never().is_none() {
            tokio::spawn(call);
        }
    }

    fn size(&self) {
        let v = *self.page.size.lock();
        self.put("Emulation.setDeviceMetricsOverride", json!({ "width": v.w, "height": v.h, "deviceScaleFactor": v.dpr, "mobile": v.phone }));
        self.put("Emulation.setTouchEmulationEnabled", json!({ "enabled": v.phone }));
        self.put("Emulation.setUserAgentOverride", self.page.name());
    }
}

/// Why a tab couldn't be opened.
pub enum NoPage {
    /// This Chrome doesn't know hidden tabs: one would show up in its window.
    Old,
    Failed,
}

impl From<CdpError> for NoPage {
    fn from(_: CdpError) -> Self {
        NoPage::Failed
    }
}

/// The name of a browser on a phone, for a site to send its phone page.
fn phone_name(major: &str) -> Value {
    let brands = |v: &str| json!([{ "brand": "Chromium", "version": v }, { "brand": "Google Chrome", "version": v }]);
    let full = format!("{major}.0.0.0");
    json!({
        "userAgent": format!("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{full} Mobile Safari/537.36"),
        "platform": "Linux armv81",
        "userAgentMetadata": { "brands": brands(major), "fullVersionList": brands(&full), "platform": "Android", "platformVersion": "10.0.0", "architecture": "", "model": "K", "mobile": true },
    })
}

/// What every session of the tab needs (the page's and those of its frames): Chrome shows nothing of its own.
fn guards() -> Vec<(&'static str, Value)> {
    let documents = |stage: &str| json!({ "urlPattern": "*", "resourceType": "Document", "requestStage": stage });
    vec![
        ("Page.enable", json!({})),
        // The page is told the user picked nothing.
        ("Page.setInterceptFileChooserDialog", json!({ "enabled": true, "cancel": true })),
        // Documents only: their answers are read for a redirect to something that isn't a web page, a file to save or a
        // password question (which Chrome only tells about when it also held the request itself).
        ("Fetch.enable", json!({ "patterns": [documents("Request"), documents("Response")], "handleAuthRequests": true })),
        // Frames wait until they are guarded too. Chrome holds the page's workers as well then, also when only frames are
        // asked for, and tells nobody: so they are asked for, to let them go (`worker_in`).
        ("Target.setAutoAttach", json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true, "filter": [{ "type": "iframe" }, { "type": "worker" }] })),
    ]
}

impl Page {
    /// A new hidden tab on a blank page.
    pub async fn open(cdp: &Arc<Cdp>, view: &View) -> Result<Arc<Page>, NoPage> {
        let wait = Duration::from_secs(15);
        let t = cdp.send("Target.createTarget", json!({ "url": "about:blank", "hidden": true, "background": true }), None, wait).await?;
        let target = t["targetId"].as_str().ok_or(NoPage::Failed)?.to_string();
        let close = || cdp.post("Target.closeTarget", json!({ "targetId": target }), None);
        let info = cdp.send("Target.getTargetInfo", json!({ "targetId": target }), None, wait).await?;
        if info["targetInfo"]["type"] == json!("page") {
            close();
            return Err(NoPage::Old);
        }
        let s = cdp.send("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None, wait).await?;
        let session = s["sessionId"].as_str().ok_or(NoPage::Failed)?.to_string();
        // Asked each time: it is one small call.
        let version = cdp.send("Browser.getVersion", json!({}), None, wait).await?;
        let major: String = version["product"].as_str().and_then(|p| p.split_once('/')).map(|(_, v)| v.chars().take_while(char::is_ascii_digit).collect()).unwrap_or_default();
        let page = Arc::new(Page {
            cdp: cdp.clone(),
            target: target.clone(),
            session,
            worlds: Mutex::default(),
            frames: Mutex::default(),
            shown: Mutex::new((view.w.into(), view.h.into())),
            size: Mutex::new(*view),
            mark: crate::browsers::board_browsers::new_token(),
            major,
            computer: Mutex::new(false),
            still: Arc::default(),
        });
        // Without one of these Chrome could open a window on the Mac, so the tab isn't used then.
        let mut needed = guards();
        // A hidden tab paints only when it thinks it has the cursor. Only this tab does.
        needed.push(("Emulation.setFocusEmulationEnabled", json!({ "enabled": true })));
        needed.push(("Inspector.enable", json!({})));
        needed.push(page.no_passkeys());
        let done = join_all(needed.into_iter().map(|(m, p)| page.send(m, p, wait))).await;
        if done.iter().any(Result::is_err) {
            close();
            return Err(NoPage::Old);
        }
        // A site's question for a USB or Bluetooth device; not every Chrome has this.
        page.post("DeviceAccess.enable", json!({}));
        // A scrollbar that takes room (with a mouse connected, or the page's own) makes the page narrower than its picture:
        // every tap and box would be off by it. The user scrolls the picture, so none is needed.
        page.post("Emulation.setScrollbarsHidden", json!({ "hidden": true }));
        page.resize(view);
        Ok(page)
    }

    fn no_passkeys(&self) -> (&'static str, Value) {
        ("Page.addScriptToEvaluateOnNewDocument", json!({ "source": NO_PASSKEYS.replace("MARK", &self.mark) }))
    }

    /// `Emulation.setUserAgentOverride`: a phone's name on a phone, else Chrome's own.
    fn name(&self) -> Value {
        if self.size.lock().phone && !*self.computer.lock() { phone_name(&self.major) } else { json!({ "userAgent": "" }) }
    }

    /// The page is about to go to `url`. WhatsApp's page for phones only sends people to its app.
    pub fn named_for(&self, url: &url::Url) {
        let computer = url.host_str() == Some("web.whatsapp.com");
        if std::mem::replace(&mut *self.computer.lock(), computer) != computer {
            self.post("Emulation.setUserAgentOverride", self.name());
        }
    }

    pub async fn send(&self, method: &str, params: Value, wait: Duration) -> Result<Value, CdpError> {
        self.cdp.send(method, params, Some(&self.session), wait).await
    }

    pub fn post(&self, method: &str, params: Value) {
        self.cdp.post(method, params, Some(&self.session));
    }

    /// Waits for a sharp picture that is being taken.
    pub async fn hand(self: &Arc<Self>) -> Hand {
        Hand { page: self.clone(), held: Arc::new(self.still.clone().read_owned().await) }
    }

    /// Nothing the user does reaches the page meanwhile.
    pub async fn sharp_picture(&self, quality: u32, wait: Duration) -> Result<Value, CdpError> {
        let _still = self.still.write().await;
        self.send("Page.captureScreenshot", json!({ "format": "jpeg", "quality": quality }), wait).await
    }

    /// Stops the scripts of this tab that don't end within `wait`; false when one doesn't stop. Chrome gives several pages of
    /// a site one process, also the page of a new tab: a script without end goes on there after its own tab closed, and
    /// no page that comes into that process ever shows. Only for a page that is being left, and before it goes: on its
    /// way to another one, Chrome passes nothing on to it. A script that asks something without end stops only when its
    /// tab closes, and then only if it was told to before.
    pub async fn free(&self, wait: Duration) -> bool {
        let mut all: Vec<String> = self.frames.lock().values().cloned().collect();
        all.push(self.session.clone());
        let asked = all.into_iter().map(|s| async move {
            let r = self.cdp.send("Runtime.evaluate", json!({ "expression": "0", "silent": true }), Some(&s), wait).await;
            // Another error is an answer too: it says the page or frame is gone.
            r.is_err_and(|e| e.0.ends_with("in time")).then_some(s)
        });
        let stuck: Vec<String> = join_all(asked).await.into_iter().flatten().collect();
        if stuck.is_empty() {
            return true;
        }
        // Answered once the script has ended.
        let stopped = join_all(stuck.iter().map(|s| self.cdp.send("Runtime.terminateExecution", json!({}), Some(s), STOPS)));
        stopped.await.iter().all(Result::is_ok)
    }

    /// Closes the tab, and leaves no script of it running.
    pub async fn shut(&self) {
        // Still on its way somewhere, it would seem stuck.
        self.post("Page.stopLoading", json!({}));
        self.free(ANSWERS).await;
        let _ = self.cdp.send("Target.closeTarget", json!({ "targetId": self.target }), None, Duration::from_secs(3)).await;
    }

    pub fn resize(self: &Arc<Self>, v: &View) {
        *self.shown.lock() = (v.w.into(), v.h.into());
        *self.size.lock() = *v;
        match self.still.clone().try_read_owned() {
            Ok(g) => Hand { page: self.clone(), held: Arc::new(g) }.size(),
            Err(_) => {
                let page = self.clone();
                // The newest size by then, so two that wait can't come in the wrong order.
                tokio::spawn(async move { page.hand().await.size() });
            }
        }
    }

    /// A frame of another site joined the page: it waits until it is guarded too.
    pub fn frame_in(&self, frame: &str, session: &str) {
        for (m, p) in guards().into_iter().chain([self.no_passkeys(), ("Emulation.setUserAgentOverride", self.name())]) {
            self.cdp.post(m, p, Some(session));
        }
        self.cdp.post("Runtime.runIfWaitingForDebugger", json!({}), Some(session));
        self.frames.lock().insert(frame.into(), session.into());
    }

    /// A worker of the page or of a frame (`parent`) waits to start: it shows nothing, so it goes, and is left alone.
    pub fn worker_in(&self, parent: &str, session: &str) {
        self.cdp.post("Runtime.runIfWaitingForDebugger", json!({}), Some(session));
        self.cdp.post("Target.detachFromTarget", json!({ "sessionId": session }), Some(parent));
    }

    pub fn frame_out(&self, session: &str) {
        self.frames.lock().retain(|_, s| s != session);
    }

    /// Whether a session is this tab's: its own or one of its frames'.
    pub fn owns(&self, session: &str) -> bool {
        self.session == session || self.frames.lock().values().any(|s| s == session)
    }

    /// The page is another one now: the script's worlds went with it.
    pub fn moved_on(&self) {
        self.worlds.lock().clear();
    }

    /// The script's world in a frame, made and filled if it isn't there.
    async fn world(&self, session: &str, frame: &str) -> Result<i64, CdpError> {
        if let Some(w) = self.worlds.lock().get(frame) {
            return Ok(*w);
        }
        let w = self.cdp.send("Page.createIsolatedWorld", json!({ "frameId": frame, "worldName": WORLD }), Some(session), CALL_LIMIT).await?;
        let id = w["executionContextId"].as_i64().ok_or_else(|| CdpError("no world".into()))?;
        let expression = format!("globalThis.ck = {SCRIPT};ck.hear({});0", json!(self.mark));
        self.cdp.send("Runtime.evaluate", json!({ "expression": expression, "contextId": id, "silent": true }), Some(session), CALL_LIMIT).await?;
        let mut worlds = self.worlds.lock();
        // Frames come and go for as long as a page is open: forgetting them only means making a world again.
        if worlds.len() >= 100 {
            worlds.clear();
        }
        worlds.insert(frame.into(), id);
        Ok(id)
    }

    /// `ck.<name>(args)` in one frame. The errors say nothing about the arguments: they can hold typed text.
    async fn run(&self, session: &str, frame: &str, name: &str, args: &[Value]) -> Result<Value, CdpError> {
        let args: Vec<String> = args.iter().map(Value::to_string).collect();
        let expression = format!("ck.{name}({})", args.join(","));
        for again in [true, false] {
            let world = self.world(session, frame).await?;
            let p = json!({ "expression": expression, "contextId": world, "returnByValue": true, "silent": true });
            let r = match self.cdp.send("Runtime.evaluate", p, Some(session), CALL_LIMIT).await {
                Ok(r) => r,
                Err(e) if again && e.0.contains("context") => {
                    self.worlds.lock().remove(frame);
                    continue;
                }
                Err(e) => return Err(e),
            };
            if r.get("exceptionDetails").is_some() {
                break;
            }
            return Ok(r["result"]["value"].clone());
        }
        Err(CdpError("the page couldn't be read".into()))
    }

    /// Takes hold of the script in the very frame the list is for, once it says that its field is still there (`ck.wants`).
    /// By Chrome's own handle, not by a number: that one could mean another page's script by the time a password comes.
    pub async fn hold(&self, args: &[Value]) -> Option<HeldFrame> {
        let (_, v, at) = self.deep_at("wants", args).await.ok()?;
        let at = at.filter(|_| v["there"] == json!(true))?;
        let world = self.worlds.lock().get(&at.frame).copied()?;
        let r = self.cdp.send("Runtime.evaluate", json!({ "expression": "ck", "contextId": world, "silent": true }), Some(&at.session), CALL_LIMIT).await.ok()?;
        let held = HeldFrame { cdp: self.cdp.clone(), session: at.session, object: r["result"]["objectId"].as_str()?.to_string(), password: v["password"] == json!(true) };
        // The handle itself must know the field's secret name: then it is the board's script, and no page's.
        (held.call("wants", args).await? == v).then_some(held)
    }

    /// `ck.signIn(args)` in the frame held: false when the page there is gone or no longer fits.
    pub async fn sign_in(&self, at: &HeldFrame, args: &[Value]) -> bool {
        at.call("signIn", args).await == Some(json!(true))
    }

    /// `ck.<name>()` in a frame that was looked at before, whatever page is in it now.
    pub async fn run_in(&self, at: &Place, name: &str) -> Result<Value, CdpError> {
        self.run(&at.session, &at.frame, name, &[]).await
    }

    /// Whether this frame is still in the page. One of another site isn't found: a login's never is.
    pub async fn has_frame(&self, frame: &str) -> bool {
        fn has(tree: &Value, id: &str) -> bool {
            tree["frame"]["id"] == json!(id) || tree["childFrames"].as_array().is_some_and(|l| l.iter().any(|t| has(t, id)))
        }
        // No answer: nobody knows, so it counts as there.
        self.cdp.send("Page.getFrameTree", json!({}), Some(&self.session), CALL_LIMIT).await.map_or(true, |t| has(&t["frameTree"], frame))
    }

    /// `ck.<name>(args)` in the page itself.
    pub async fn call(&self, name: &str, args: &[Value]) -> Result<Value, CdpError> {
        self.run(&self.session, &self.target, name, args).await
    }

    /// The same, going on in the frame the script ended in (`ck.frame`): what the page said first, and the last one.
    /// `press` gets the point as that frame sees it.
    pub async fn deep(&self, name: &str, args: &[Value]) -> Result<(Value, Value), CdpError> {
        self.deep_at(name, args).await.map(|(first, last, _)| (first, last))
    }

    /// And the frame it ended in.
    pub async fn deep_at(&self, name: &str, args: &[Value]) -> Result<(Value, Value, Option<Place>), CdpError> {
        let (mut session, mut frame) = (self.session.clone(), self.target.clone());
        let mut args = args.to_vec();
        let mut first = None;
        for _ in 0..DEEP_MAX {
            let v = self.run(&session, &frame, name, &args).await?;
            let first = first.get_or_insert_with(|| v.clone()).clone();
            if v != json!("frame") && v["frame"] != json!(true) {
                return Ok((first, v, Some(Place { session, frame })));
            }
            let Some(inside) = self.frame_there(&session, &frame).await else { return Ok((first, Value::Null, None)) };
            if name == "press" {
                args = vec![v["x"].clone(), v["y"].clone(), json!(true), args[3].clone()];
            }
            // A frame of the same site as its parent has no session of its own.
            if let Some(s) = self.frames.lock().get(&inside) {
                session = s.clone();
            }
            frame = inside;
        }
        Ok((first.unwrap_or(Value::Null), Value::Null, None))
    }

    async fn frame_there(&self, session: &str, frame: &str) -> Option<String> {
        let world = self.world(session, frame).await.ok()?;
        let r = self.cdp.send("Runtime.evaluate", json!({ "expression": "ck.frame", "contextId": world, "silent": true }), Some(session), CALL_LIMIT).await.ok()?;
        let object = r["result"]["objectId"].as_str()?;
        let node = self.cdp.send("DOM.describeNode", json!({ "objectId": object }), Some(session), CALL_LIMIT).await.ok();
        self.cdp.post("Runtime.releaseObject", json!({ "objectId": object }), Some(session));
        node?["node"]["frameId"].as_str().map(str::to_string)
    }
}

//! A saved password on its way from Chrome into the user's page, or a new one on its way to Chrome.
//!
//! Chrome fills saved passwords only in an ordinary tab, never in the hidden one the user sees. So a **helper tab** opens at
//! the login's own address. Nothing of that site is in it: every request is answered here, with a small form of the board's
//! own. Chrome matches the address and the user name, fills the password in, and it is read out of that form. The site never
//! hears of it, runs no script there, and no form is ever sent. The tab goes at once, also after an error, and by its own
//! clock if the board stops halfway. Its address says what it is (`cdp::HELPER`), so no list of tabs shows it.
//!
//! Saving goes through Chrome's own password page in a hidden tab.
//!
//! A password is only ever in a `Secret`: it can't be printed, and no error or log line here is made from one.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use serde_json::{Value, json};
use tokio::time::Instant;

use super::saved;
use crate::browsers::board_browsers::{BoardBrowsers, new_token};
use crate::browsers::cdp::{Cdp, HELPER, is_helper};

const WAIT: Duration = Duration::from_secs(5);
/// A helper tab that Chrome opened after `WAIT` is looked for once more.
const LATE: Duration = Duration::from_secs(20);
/// Chrome fills in a fifth of a second; on a busy Mac it takes longer.
const FILLS: Duration = Duration::from_secs(6);
/// The helper's page leaves by itself after this long.
const ALONE_MS: u32 = 9_000;
const MANAGER: &str = "chrome://password-manager/passwords";

/// Not `Debug`, `Display` or `Serialize`: it can't end up in a log line, an error or an answer by accident.
#[derive(Clone, PartialEq)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: &str) -> Option<Secret> {
        (!s.is_empty()).then(|| Secret(s.to_string()))
    }

    /// For the call into the page or into Chrome, and nothing else.
    pub fn tell(&self) -> Value {
        json!(self.0)
    }
}

/// What is kept of a password that was filled in: enough to see that the same one is sent, and no way back to it.
pub struct Print([u8; 32], Vec<u8>);

fn mixed(salt: &[u8; 32], s: &Secret) -> Vec<u8> {
    aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, &[salt.as_slice(), s.0.as_bytes()].concat()).as_ref().to_vec()
}

impl Secret {
    pub fn print(&self) -> Option<Print> {
        let mut salt = [0; 32];
        getrandom::fill(&mut salt).ok()?;
        Some(Print(salt, mixed(&salt, self)))
    }
}

impl Print {
    pub fn is_of(&self, s: &Secret) -> bool {
        self.1 == mixed(&self.0, s)
    }
}

/// One helper tab at a time, so that any other is one that was left behind. Held while the tab works; it guards no data.
static HELPING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Closes helper tabs left behind: Chrome opened it too late, or the board stopped in between. Only while `HELPING` is held.
async fn sweep(cdp: &Cdp) {
    let Ok(v) = cdp.send("Target.getTargets", json!({}), None, WAIT).await else { return };
    for t in v["targetInfos"].as_array().into_iter().flatten().filter(|t| t["url"].as_str().is_some_and(is_helper)) {
        let _ = cdp.send("Target.closeTarget", json!({ "targetId": t["targetId"] }), None, WAIT).await;
    }
}

/// Where the browser is, for a connection of its own: when that ends, a hidden tab on it ends too.
#[derive(Clone)]
pub struct Way {
    pub bb: Arc<BoardBrowsers>,
    pub browser: String,
    pub port: u16,
    pub path: String,
}

/// Closes its tab and its connection, however the work ends.
struct Tab {
    cdp: Arc<Cdp>,
    target: String,
    session: String,
}

impl Drop for Tab {
    fn drop(&mut self) {
        self.cdp.post("Target.closeTarget", json!({ "targetId": self.target }), None);
        self.cdp.close();
    }
}

impl Tab {
    async fn send(&self, method: &str, params: Value) -> Option<Value> {
        self.cdp.send(method, params, Some(&self.session), WAIT).await.ok()
    }

    async fn eval(&self, expression: &str) -> Option<Value> {
        let r = self.send("Runtime.evaluate", json!({ "expression": expression, "returnByValue": true, "awaitPromise": true, "silent": true })).await?;
        r.get("exceptionDetails").is_none().then(|| r["result"]["value"].clone())
    }
}

/// `text` in a value of the form's HTML.
fn attr(text: &str) -> String {
    text.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

fn form(mark: &str, name: &str) -> String {
    format!(
        "<!doctype html><meta charset=utf-8><title>{HELPER}</title><link rel=icon href=\"data:,\">\
         <script>setTimeout(()=>{{window.close();location.replace('about:blank')}},{ALONE_MS})</script>\
         <form id=\"{mark}\" onsubmit=\"return false\"><input name=username autocomplete=username value=\"{}\">\
         <input name=password type=password autocomplete=current-password></form>",
        attr(name)
    )
}

/// The password Chrome has saved for this login. None when it gives none, whatever the reason.
pub async fn fetch(way: &Way, login: &saved::Login) -> Option<Secret> {
    let _one = HELPING.lock().await;
    let (cdp, mut events) = Cdp::connect(way.port, &way.path).await.ok()?;
    sweep(&cdp).await;
    let made = cdp.send("Target.createTarget", json!({ "url": format!("about:blank#{HELPER}"), "background": true }), None, WAIT).await;
    let Some(target) = made.ok().and_then(|t| t["targetId"].as_str().map(str::to_string)) else {
        // A busy Chrome may still open it.
        tokio::spawn(async move {
            tokio::time::sleep(LATE).await;
            let _one = HELPING.lock().await;
            sweep(&cdp).await;
            cdp.close();
        });
        return None;
    };
    // Its session is filled in below; from here on it closes with this value.
    let mut tab = Tab { cdp: cdp.clone(), target, session: String::new() };
    way.bb.own_tab(&way.browser, &tab.target);
    let s = cdp.send("Target.attachToTarget", json!({ "targetId": tab.target, "flatten": true }), None, WAIT).await.ok()?;
    tab.session = s["sessionId"].as_str()?.to_string();
    // Its own name, so that a page the site's own helper script gave in place of this one is told apart.
    let mark = new_token();
    let page = base64::engine::general_purpose::STANDARD.encode(form(&mark, &login.name));
    let url = format!("{}/.{HELPER}", login.origin);
    // Nothing goes out: every request of this tab stops here, and only the page asked for gets an answer.
    tab.send("Fetch.enable", json!({ "patterns": [{ "urlPattern": "*" }] })).await?;
    tab.send("Network.enable", json!({})).await?;
    tab.send("Network.setBypassServiceWorker", json!({ "bypass": true })).await?;
    tab.send("Emulation.setFocusEmulationEnabled", json!({ "enabled": true })).await?;
    let (answers, session, to) = (cdp.clone(), tab.session.clone(), url.clone());
    let serve = async move {
        while let Some((method, p, from)) = events.recv().await {
            if method != "Fetch.requestPaused" || from.as_deref() != Some(&session) {
                continue;
            }
            let id = &p["requestId"];
            if p["request"]["url"] == json!(to) {
                let headers = json!([{ "name": "content-type", "value": "text/html" }, { "name": "cache-control", "value": "no-store" }]);
                answers.post("Fetch.fulfillRequest", json!({ "requestId": id, "responseCode": 200, "responseHeaders": headers, "body": page }), Some(&session));
            } else {
                answers.post("Fetch.failRequest", json!({ "requestId": id, "errorReason": "BlockedByClient" }), Some(&session));
            }
        }
    };
    let work = async {
        tab.cdp.post("Page.navigate", json!({ "url": url }), Some(&tab.session));
        read(&tab, &mark, login).await
    };
    let got = tokio::select! {
        r = tokio::time::timeout(FILLS, work) => r.ok().flatten(),
        () = serve => None,
    };
    // Waited for, so that the tab is gone before anything else happens.
    let _ = cdp.send("Target.closeTarget", json!({ "targetId": tab.target }), None, WAIT).await;
    got
}

/// Waits until Chrome filled the board's own form, then takes the password for just this user name at just this address.
async fn read(tab: &Tab, mark: &str, login: &saved::Login) -> Option<Secret> {
    let look = format!(
        "(() => {{ const f = document.getElementById({}); if (!f || location.origin !== {}) return null; const [u, p] = f.elements; \
         return {{ filled: p.matches(':autofill'), password: u.value === {} ? p.value : '' }}; }})()",
        json!(mark),
        json!(login.origin),
        json!(login.name)
    );
    let mut pressed = Instant::now() - WAIT;
    loop {
        let v = tab.eval(&look).await.unwrap_or(Value::Null);
        if let Some(s) = v["password"].as_str().and_then(Secret::new) {
            return Some(s);
        }
        // Chrome hands a filled password over only once somebody pressed something in the page: an empty place of it.
        if v["filled"] == json!(true) && pressed.elapsed() > Duration::from_millis(500) {
            pressed = Instant::now();
            for kind in ["mousePressed", "mouseReleased"] {
                tab.send("Input.dispatchMouseEvent", json!({ "type": kind, "x": 40, "y": 200, "button": "left", "clickCount": 1 })).await;
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

/// Chrome's password page in a hidden tab, ready to use.
async fn manager(way: &Way) -> Option<Tab> {
    let (cdp, _events) = Cdp::connect(way.port, &way.path).await.ok()?;
    let made = cdp.send("Target.createTarget", json!({ "url": MANAGER, "hidden": true, "background": true }), None, WAIT).await;
    let Some(target) = made.ok().and_then(|t| t["targetId"].as_str().map(str::to_string)) else {
        cdp.close();
        return None;
    };
    let mut tab = Tab { cdp: cdp.clone(), target, session: String::new() };
    let s = cdp.send("Target.attachToTarget", json!({ "targetId": tab.target, "flatten": true }), None, WAIT).await.ok()?;
    tab.session = s["sessionId"].as_str()?.to_string();
    let until = Instant::now() + WAIT;
    while tab.eval("typeof chrome.passwordsPrivate?.addPassword").await != Some(json!("function")) {
        if Instant::now() > until {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Some(tab)
}

/// The login already saved under this name at this address. In both stores: the one whose name was read (`Login::account`).
fn entry_js(login: &saved::Login) -> String {
    format!(
        "const all = (await chrome.passwordsPrivate.getCredentialGroups()).flatMap((g) => g.entries).filter((e) => !e.isPasskey && e.username === {} && e.affiliatedDomains?.some((d) => d.signonRealm === {})); \
         const e = all.find((e) => String(e.storedIn).includes({})) ?? all[0];",
        json!(login.name),
        json!(format!("{}/", login.origin)),
        json!(if login.account { "ACCOUNT" } else { "DEVICE" })
    )
}

/// Where a new password would go: true for the Google account, false for this browser only. None: Chrome can't save here.
pub async fn goes_to_account(way: &Way) -> Option<bool> {
    let tab = manager(way).await?;
    let v = tab.eval("import('chrome://resources/js/cr.js').then((m) => m.sendWithPromise('GetSyncInfo')).then((i) => i.isSyncingPasswords === true, () => false)").await?;
    v.as_bool()
}

/// Saves a login, or the new password of one that is there. `account` as the user was told; true when Chrome took it.
pub async fn save(way: &Way, login: &saved::Login, secret: &Secret, update: bool) -> bool {
    let Some(tab) = manager(way).await else { return false };
    let js = if update {
        format!("(async () => {{ {} if (!e) return false; await chrome.passwordsPrivate.changeCredential({{ ...e, password: {} }}); return true; }})()", entry_js(login), secret.tell())
    } else {
        format!(
            "(async () => {{ await chrome.passwordsPrivate.addPassword({{ url: {}, username: {}, password: {}, note: '', useAccountStore: {} }}); return true; }})()",
            json!(format!("{}/", login.origin)),
            json!(login.name),
            secret.tell(),
            login.account
        )
    };
    tab.eval(&js).await == Some(json!(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_form_holds_the_name_as_text_and_sends_nothing() {
        let f = form("m1", "\"><script>x</script>&amp;");
        assert!(f.contains("value=\"&quot;&gt;&lt;script&gt;x&lt;/script&gt;&amp;amp;\""));
        assert_eq!(f.matches("<script>").count(), 1);
        assert!(f.contains("onsubmit=\"return false\"") && !f.contains("action"));
    }

    #[test]
    fn no_secret_out_of_nothing() {
        assert!(Secret::new("").is_none());
        assert!(Secret::new(" ").is_some());
    }

    #[test]
    fn a_print_knows_its_own_password_only() {
        let (a, b) = (Secret::new("made-up-1").unwrap(), Secret::new("made-up-2").unwrap());
        let p = a.print().unwrap();
        assert!(p.is_of(&a) && !p.is_of(&b));
        assert!(!p.1.windows(4).any(|w| w == b"made"));
    }
}

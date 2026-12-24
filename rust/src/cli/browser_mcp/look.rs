//! Phone size and dark mode for one tab (`size` and `dark` of browser_navigate and browser_take_screenshot). Chrome keeps
//! them for the session that set them, so the tab has them until they are changed or the run ends, and other tabs don't.

use serde_json::{Value, json};

use super::draw::one_frame;
use super::{BrowserMcp, R, cdp_err, ms};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Look {
    phone: bool,
    /// None: as the Mac has it.
    dark: Option<bool>,
}

/// What a call asked to change.
#[derive(Clone, Copy)]
pub struct Asked {
    phone: Option<bool>,
    dark: Option<bool>,
}

impl Asked {
    pub fn from(a: &Value) -> R<Asked> {
        let phone = match a.get("size") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_str() {
                Some("phone") => Some(true),
                Some("desktop") => Some(false),
                _ => return Err("size is \"phone\" or \"desktop\"".into()),
            },
        };
        let dark = match a.get("dark") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_bool().ok_or("dark is true or false")?),
        };
        Ok(Asked { phone, dark })
    }
}

impl BrowserMcp {
    pub(super) fn look_of(&self, target: &str) -> Look {
        self.st().tabs.get(target).map(|t| t.look).unwrap_or_default()
    }

    /// The line every answer gets while the run's tab has phone size.
    pub(super) fn look_said(&self) -> Option<Value> {
        let target = self.st().current.as_ref()?.0.clone();
        let look = self.look_of(&target);
        let mode = match look.dark {
            Some(true) => ", dark",
            Some(false) => ", light",
            None => "",
        };
        look.phone.then(|| json!({ "type": "text", "text": format!("(This tab has phone size, 390x844{mode}. size \"desktop\" brings the normal window back.)") }))
    }

    /// Gives the tab the size and look a call asked for; whether that changed anything.
    pub(super) async fn change_look(&self, tab: &(String, String), asked: Asked) -> R<bool> {
        let old = self.look_of(&tab.0);
        let new = Look { phone: asked.phone.unwrap_or(old.phone), dark: asked.dark.or(old.dark) };
        if new == old {
            return Ok(false);
        }
        self.set_look(tab, new).await?;
        Ok(true)
    }

    pub(super) async fn set_look(&self, (target, session): &(String, String), new: Look) -> R<()> {
        let cdp = self.connect().await?;
        let send = |method: &'static str, params: Value| {
            let cdp = cdp.clone();
            async move { cdp.send(method, params, Some(session), ms(10_000)).await.map_err(cdp_err) }
        };
        let old = self.look_of(target);
        let keep = || {
            if let Some(t) = self.st().tabs.get_mut(target) {
                t.look = new;
            }
        };
        if new.phone {
            // Kept before it is sent: if a call fails halfway, asking for desktop still clears the size.
            keep();
            send("Emulation.setDeviceMetricsOverride", json!({ "width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": true })).await?;
            send("Emulation.setTouchEmulationEnabled", json!({ "enabled": true })).await?;
        } else if old.phone {
            send("Emulation.clearDeviceMetricsOverride", json!({})).await?;
            send("Emulation.setTouchEmulationEnabled", json!({ "enabled": false })).await?;
        }
        if new.dark != old.dark || new.dark.is_some() {
            let features = match new.dark {
                Some(dark) => json!([{ "name": "prefers-color-scheme", "value": if dark { "dark" } else { "light" } }]),
                None => json!([]),
            };
            send("Emulation.setEmulatedMedia", json!({ "features": features })).await?;
        }
        keep();
        if old.phone && !new.phone {
            // A hidden tab goes back to the window's size only with its next frame. If this one takes long, the drawing
            // brings the next.
            one_frame(&cdp, session, ms(1000)).await;
        }
        Ok(())
    }

    /// A tab reached over a new session: the old session's size went with it.
    pub(super) async fn restore_look(&self, tab: &(String, String)) {
        let look = self.look_of(&tab.0);
        if look == Look::default() || self.set_look(tab, look).await.is_ok() {
            return;
        }
        if let Some(t) = self.st().tabs.get_mut(&tab.0) {
            t.look = Look::default();
        }
    }
}

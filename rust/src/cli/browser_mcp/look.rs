//! Another size and dark mode for one tab (`size` and `dark` of browser_navigate and browser_take_screenshot). Chrome keeps
//! them for the session that set them, so the tab has them until they are changed or the run ends, and other tabs don't.

use serde_json::{Value, json};

use super::draw::one_frame;
use super::{BrowserMcp, R, cdp_err, ms};

/// The shortest and longest side a tab can get.
const SIDE: std::ops::RangeInclusive<u32> = 200..=4000;
/// Narrower than this, a size has touch, as phones and tablets do.
const TOUCH_UNDER: u32 = 1024;
const PHONE: Size = Size { w: 390, h: 844 };

#[derive(Clone, Copy, Debug, PartialEq)]
struct Size {
    w: u32,
    h: u32,
}

impl Size {
    fn touch(self) -> bool {
        self.w < TOUCH_UNDER
    }

    /// "390x465".
    fn from(s: &str) -> Option<Size> {
        let side = |s: &str| s.bytes().all(|b| b.is_ascii_digit()).then(|| s.parse().ok())?.filter(|n| SIDE.contains(n));
        let (w, h) = s.split_once('x')?;
        Some(Size { w: side(w)?, h: side(h)? })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Look {
    /// None: the normal window.
    size: Option<Size>,
    /// None: as the Mac has it.
    dark: Option<bool>,
}

impl Look {
    /// The tab has a size that was asked for.
    pub(super) fn sized(&self) -> bool {
        self.size.is_some()
    }
}

/// What a call asked to change.
#[derive(Clone, Copy)]
pub struct Asked {
    size: Option<Option<Size>>,
    dark: Option<bool>,
}

impl Asked {
    pub fn from(a: &Value) -> R<Asked> {
        let size = match a.get("size") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_str() {
                Some("phone") => Some(Some(PHONE)),
                Some("desktop") => Some(None),
                s => match s.and_then(Size::from) {
                    Some(size) => Some(Some(size)),
                    None => return Err(format!("size is \"phone\", \"desktop\" or width x height such as \"390x465\", each side {} to {}", SIDE.start(), SIDE.end())),
                },
            },
        };
        let dark = match a.get("dark") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_bool().ok_or("dark is true or false")?),
        };
        Ok(Asked { size, dark })
    }
}

impl BrowserMcp {
    pub(super) fn look_of(&self, target: &str) -> Look {
        self.st().tabs.get(target).map(|t| t.look).unwrap_or_default()
    }

    /// The line every answer gets while the run's tab has another size than the window.
    pub(super) fn look_said(&self) -> Option<Value> {
        let target = self.st().current.as_ref()?.0.clone();
        let look = self.look_of(&target);
        let mode = match look.dark {
            Some(true) => ", dark",
            Some(false) => ", light",
            None => "",
        };
        let size = look.size?;
        let name = match size {
            PHONE => "phone size, 390x844".to_string(),
            Size { w, h } => format!("size {w}x{h}{}", if size.touch() { " with touch" } else { "" }),
        };
        Some(json!({ "type": "text", "text": format!("(This tab has {name}{mode}. size \"desktop\" brings the normal window back.)") }))
    }

    /// Gives the tab the size and look a call asked for; whether that changed anything.
    pub(super) async fn change_look(&self, tab: &(String, String), asked: Asked) -> R<bool> {
        let old = self.look_of(&tab.0);
        let new = Look { size: asked.size.unwrap_or(old.size), dark: asked.dark.or(old.dark) };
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
        if let Some(size) = new.size {
            // Kept before it is sent: if a call fails halfway, asking for desktop still clears the size.
            keep();
            send("Emulation.setDeviceMetricsOverride", json!({ "width": size.w, "height": size.h, "deviceScaleFactor": 1, "mobile": size.touch() })).await?;
            send("Emulation.setTouchEmulationEnabled", json!({ "enabled": size.touch() })).await?;
        } else if old.size.is_some() {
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
        if old.size.is_some() && new.size.is_none() {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes() {
        let size = |s: &str| Asked::from(&json!({ "size": s })).map(|a| a.size.unwrap());
        assert_eq!(size("phone").unwrap(), Some(PHONE));
        assert_eq!(size("desktop").unwrap(), None);
        for (s, w, h, touch) in [("390x465", 390, 465, true), ("768x1024", 768, 1024, true), ("1023x200", 1023, 200, true), ("1024x768", 1024, 768, false), ("4000x4000", 4000, 4000, false)] {
            assert_eq!(size(s).unwrap(), Some(Size { w, h }));
            assert_eq!(Size { w, h }.touch(), touch, "{s}");
        }
        for s in ["", "x", "390", "390x", "199x400", "400x4001", "+390x844", "390x844x2", "390 x 844", "99999999999x400", "tablet"] {
            assert_eq!(size(s).unwrap_err(), "size is \"phone\", \"desktop\" or width x height such as \"390x465\", each side 200 to 4000", "{s}");
        }
    }
}

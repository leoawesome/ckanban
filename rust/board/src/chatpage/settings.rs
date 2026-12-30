//! The switch, the board the chats are kept on (their home), the page's own main teammate and what the user has seen: `<data>/chat-page/`
//! (`contracts/data-files.md`, "Chat page").

use std::path::{Path, PathBuf};

use std::sync::atomic::Ordering;

use ckanban_core::datafile::{self, Format, Layout, Replace};
use ckanban_core::home::Profile;
use serde_json::{Value, json};

use super::{ChatPage, Fail};
use crate::team::bots::{Bot, Store};
use crate::team::own_board;

const PRETTY: Format = Format { layout: Layout::Indent(2), newline: true, replace: Replace::Atomic, private: false };
const COMPACT: Format = Format { layout: Layout::Compact, newline: true, replace: Replace::Atomic, private: false };

#[derive(Clone)]
pub struct Files {
    pub dir: PathBuf,
}

impl Files {
    pub fn new(root: &Path) -> Files {
        Files { dir: root.join("chat-page") }
    }

    /// Err when the file is there but can't be read, so nothing writes over it.
    pub fn load(&self, name: &str) -> Result<Value, String> {
        let f = self.dir.join(name);
        match std::fs::read_to_string(&f) {
            Ok(t) => datafile::parse_json(&t).ok_or_else(|| format!("{} isn't readable JSON", f.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
            Err(e) => Err(format!("{}: {e}", f.display())),
        }
    }

    pub fn save(&self, name: &str, v: &Value) -> Result<(), String> {
        datafile::write_json(&self.dir.join(name), v, PRETTY).map_err(|e| format!("couldn't save chat-page/{name}: {e}"))
    }

    /// Without spaces, for a file with thousands of entries.
    pub fn save_compact(&self, name: &str, v: &Value) -> Result<(), String> {
        datafile::write_json(&self.dir.join(name), v, COMPACT).map_err(|e| format!("couldn't save chat-page/{name}: {e}"))
    }
}

/// A board as `(slug, name)`.
fn named(p: &Profile) -> (String, String) {
    let slug = p.slug().unwrap_or_default().to_string();
    let name = p.record.str("name").filter(|n| !n.is_empty()).unwrap_or(&slug).to_string();
    (slug, name)
}

impl ChatPage {
    /// `(on, home, its name)`. On unless the user switched it off. The home is the saved one; the first time, and when its
    /// board is gone, it is picked (`pick_home`) and saved, so nothing that changes later moves the chats. None while the
    /// page is off and its board gone, and while there is no teammate. Never call it with `self.lock` held.
    pub fn settings(&self) -> Result<(bool, Option<(String, String)>), String> {
        let v = self.files.load("settings.json")?;
        let on = v["on"] != false;
        if let Some(p) = v["home"].as_str().and_then(|h| self.data().profile(h)) {
            // A teammate's own board whose folder was lost gets it back.
            let whole = p.of_teammate().is_none() || p.record.str("path").is_some_and(|d| Path::new(d).is_dir());
            if whole || !on {
                return Ok((on, Some(named(&p))));
            }
        }
        if on { self.settle().map(|h| (true, h)) } else { Ok((false, None)) }
    }

    /// Picks the home and saves it.
    fn settle(&self) -> Result<Option<(String, String)>, String> {
        let _l = self.lock.lock();
        // Read again: another request may just have done it.
        let mut v = self.object("settings.json").map_err(|e| e.1)?;
        let was = v["home"].as_str().map(str::to_string);
        let Some(slug) = self.pick_home(&v, was.as_deref())? else { return Ok(None) };
        // Made (or made whole) when it is a teammate's own.
        self.own_board_there(&slug)?;
        let p = self.data().profile(&slug).ok_or(format!("board {slug} can't be read"))?;
        if was.as_deref() != Some(&slug) {
            if let Some(h) = &was {
                eprintln!("[board] chat page: board {h} is gone, so the chats start on {slug}");
            }
            v["home"] = slug.into();
            self.files.save("settings.json", &v)?;
            self.emit(None);
        }
        Ok(Some(named(&p)))
    }

    /// Where the chats are kept: the saved board, when it is there. Else the main teammate's own board, but for an install
    /// from before there were such boards: its chats stay on the oldest board, where they were kept without a word of it in
    /// the file.
    fn pick_home(&self, v: &Value, was: Option<&str>) -> Result<Option<String>, String> {
        let data = self.data();
        let boards = match data.user_boards() {
            // No board was ever made.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            r => r.map_err(|e| format!("the boards can't be read: {e}"))?,
        };
        if let Some(h) = was {
            // There but not readable now: the chats don't move for that.
            if data.profile(h).is_some() || data.profile_dir(h).join("profile.json").try_exists().map_err(|e| e.to_string())? {
                return Ok(Some(h.to_string()));
            }
            if own_board::bot_of(h).is_some_and(|b| Store::new(&data.root).labels().is_ok_and(|l| l.contains_key(b))) {
                return Ok(Some(h.to_string()));
            }
        }
        let age = |p: &&Profile| (p.record.get("lessUsed") == Some(&Value::Bool(true)), p.created_at().to_string());
        let oldest = boards.iter().filter(|p| p.slug().is_some()).min_by_key(age).and_then(|p| p.slug());
        let before = match was {
            // Deleted while the old app ran: it went on with the oldest board, and what the user saw there says so.
            Some(h) => !self.watch.started.load(Ordering::SeqCst) && !self.watch.is_gone(h) && oldest.is_some_and(|o| self.files.load("seen.json").is_ok_and(|s| s[o].is_object())),
            // A page that was never on has no `on`; one that began as new has a `home` (`change_settings`).
            None => v.get("on").is_some() && v.get("home").is_none(),
        };
        if let Some(o) = oldest.filter(|_| before) {
            return Ok(Some(o.to_string()));
        }
        let (bots, default) = self.d.chats.page_bots().map_err(|e| e.to_string())?;
        let picked = v["main"].as_str().filter(|m| bots.iter().any(|b| b.id == *m)).map(str::to_string);
        Ok(picked.or(default).or_else(|| bots.first().map(|b| b.id.clone())).map(|b| own_board::slug_of(&b)))
    }

    /// A teammate's own board and its folder are there; every other slug is left alone.
    fn own_board_there(&self, slug: &str) -> Result<(), String> {
        let Some(bot) = own_board::bot_of(slug) else { return Ok(()) };
        if let Some((p, true)) = own_board::ensure(&self.d.core.root, bot).map_err(|e| e.to_string())? {
            self.d.core.bus.emit_json(json!({ "type": "profile.updated", "slug": slug, "profile": p }));
        }
        Ok(())
    }

    /// The main teammate of this page: the one the user picked here (`main`), else, also while that one is hidden or
    /// deleted, the default teammate. `bots` and `default`: as `page_bots` gives them.
    pub(crate) fn main_of(&self, bots: &[Bot], default: Option<String>) -> Option<String> {
        let picked = self.files.load("settings.json").ok().and_then(|v| v["main"].as_str().map(str::to_string));
        picked.filter(|m| bots.iter().any(|b| b.id == *m)).or(default)
    }

    /// The chats' home while the page is on; None: everything here keeps still.
    pub fn home(&self) -> Option<String> {
        match self.settings() {
            Ok((true, Some((slug, _)))) => Some(slug),
            _ => None,
        }
    }

    /// `PATCH /api/chat-page` (blocking). Nothing is saved unless all of it is good.
    pub fn change_settings(&self, body: &Value) -> Result<Value, Fail> {
        let on = match body.get("on") {
            None => None,
            Some(v) => Some(v.as_bool().ok_or((400, "on must be true or false".to_string()))?),
        };
        let home = match body.get("home") {
            None => None,
            Some(v) => Some(v.as_str().ok_or((400, "home must be a board's slug".to_string()))?),
        };
        if let Some(h) = home
            && !self.boards().iter().any(|b| b.0 == h)
        {
            return Err((404, format!("board {h} not found")));
        }
        let main = match body.get("main") {
            None => None,
            Some(v) => Some(v.as_str().ok_or((400, "main must be a teammate's id".to_string()))?),
        };
        if let Some(m) = main
            && !self.d.chats.page_bots().map_err(|e| (500, e.to_string()))?.0.iter().any(|b| b.id == m)
        {
            return Err((404, "no such teammate".to_string()));
        }
        let was = {
            let _l = self.lock.lock();
            let mut v = self.object("settings.json")?;
            let was = v["on"] != false;
            // Known as a page that began as new, when this is saved before it has a home (`pick_home`).
            if v.get("on").is_none() && v.get("home").is_none() {
                v["home"] = Value::Null;
            }
            if let Some(on) = on {
                v["on"] = on.into();
            }
            if let Some(h) = home {
                v["home"] = h.into();
            }
            if let Some(m) = main {
                v["main"] = m.into();
            }
            self.files.save("settings.json", &v).map_err(|e| (500, e))?;
            was
        };
        if let Some(on) = on.filter(|on| *on != was) {
            self.switched(on);
        }
        self.emit(None);
        self.view()
    }

    /// A file here as an object, `{}` when there is none (the caller holds the lock when it writes it back).
    pub(crate) fn object(&self, name: &str) -> Result<Value, Fail> {
        let v = self.files.load(name).map_err(|e| (500, e))?;
        Ok(if v.is_object() { v } else { json!({}) })
    }
}

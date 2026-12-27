//! The switch, the chats' home board, the page's own main teammate and what the user has seen: `<data>/chat-page/`
//! (`contracts/data-files.md`, "Chat page").

use std::path::{Path, PathBuf};

use ckanban_core::datafile::{self, Format, Layout, Replace};
use serde_json::{Value, json};

use super::{ChatPage, Fail};
use crate::team::bots::Bot;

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

impl ChatPage {
    /// `(on, home, its name)`. A home that was never picked, or whose board is gone, is the
    /// oldest main board (moving boards up or down never moves the chats); None without boards.
    pub fn settings(&self) -> Result<(bool, Option<(String, String)>), String> {
        let v = self.files.load("settings.json")?;
        let boards = self.boards();
        let home = v["home"].as_str().and_then(|h| boards.iter().find(|b| b.0 == h)).cloned();
        let home = home.or_else(|| self.oldest_board(&boards));
        Ok((v["on"] == true, home))
    }

    /// The home when none is picked: the oldest main board, wherever the user puts it in the list.
    fn oldest_board(&self, boards: &[(String, String)]) -> Option<(String, String)> {
        let all = self.data().list_profiles().unwrap_or_default();
        let age = |p: &ckanban_core::home::Profile| (p.record.get("lessUsed") == Some(&Value::Bool(true)), p.created_at().to_string());
        let oldest = all.iter().filter(|p| p.slug().is_some()).min_by_key(|p| age(p))?;
        boards.iter().find(|b| Some(b.0.as_str()) == oldest.slug()).cloned()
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
            let was = v["on"] == true;
            if let Some(on) = on {
                v["on"] = on.into();
            }
            if let Some(h) = home {
                v["home"] = h.into();
            }
            if let Some(m) = main {
                v["main"] = m.into();
            }
            // The oldest board becomes the chats' home for good: another one may be that later.
            if v["on"] == true {
                let boards = self.boards();
                if !boards.iter().any(|b| v["home"] == b.0.as_str())
                    && let Some(first) = self.oldest_board(&boards)
                {
                    v["home"] = first.0.into();
                }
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

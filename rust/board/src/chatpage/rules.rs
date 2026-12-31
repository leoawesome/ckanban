//! What the user told a teammate to keep for this page ("website work goes to Rex"): a page of its own beside the
//! teammate's instructions (`Page::ChatPage`), with history and Undo. Only turns on this page get it (`rules_text`): no
//! ticket, no floating chat, no other home chat. It goes with the teammate when the chats' home moves.

use std::io;

use serde_json::{Value, json};

use super::decide::{DECIDES, is_line};
use super::{ChatPage, Fail, Place, lines::Line};
use crate::team::bots::{Page, Store};

/// The longest line a teammate can keep.
const LINE_MAX: usize = 500;

fn fail(e: io::Error) -> Fail {
    let m = e.to_string();
    // The store's words for "somebody else saved first".
    if m.contains("changed") || m.contains("Changed") {
        (409, "What is kept changed meanwhile. Open it again.".into())
    } else if m.contains("overlap") || m.contains("recent change") {
        (409, "This can't be taken back any more: later changes touch the same words.".into())
    } else {
        (400, m)
    }
}

fn number(v: &Value, k: &str) -> Result<u64, Fail> {
    v[k].as_u64().ok_or((400, format!("{k} must be a whole number")))
}

/// One line, without a list mark of its own.
fn one_line(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ").trim_start_matches("- ").to_string()
}

impl ChatPage {
    fn bots(&self) -> Store {
        Store::new(&self.d.core.root)
    }

    /// The text for the AI; "" for nothing. Whole: a line that was saved must reach it (the store holds 64 KB at most).
    pub fn rules_text(&self, _home: &str, bot: &str) -> String {
        self.bots().get(bot, Page::ChatPage).map(|d| d.text).unwrap_or_default()
    }

    /// `GET .../chats/:bot/rules`.
    pub fn rules(&self, at: &Place) -> Result<Value, Fail> {
        let d = self.bots().get(&at.bot, Page::ChatPage).map_err(fail)?;
        Ok(json!({ "revision": d.revision, "text": d.text, "undo": (d.revision > 0).then_some(d.revision) }))
    }

    /// `PUT .../chats/:bot/rules` `{revision, text}`.
    pub fn save_rules(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let text = body["text"].as_str().ok_or((400, "text is required".to_string()))?;
        self.bots().edit(&at.bot, Page::ChatPage, number(body, "revision")?, text.trim().to_string(), false).map_err(fail)?;
        self.forget_deciders();
        self.emit(Some(&at.bot));
        self.rules(at)
    }

    /// `POST .../chats/:bot/rules/undo` `{revision, target}`: takes the change that made `target` back.
    pub fn undo_rules(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        self.bots().undo(&at.bot, Page::ChatPage, number(body, "revision")?, number(body, "target")?).map_err(fail)?;
        self.forget_deciders();
        self.emit(Some(&at.bot));
        self.rules(at)
    }

    /// `POST .../chats/:bot/rules` `{keep?, instead?, decide?}`, from the teammate's reply (`decide`: the line `DECIDES` is
    /// kept or taken out): adds the line `keep`, in the place of
    /// the kept line `instead` when that is named; `instead` alone takes the line out. Every change
    /// stands under the reply, so no line goes without the user seeing it.
    pub fn keep_rule(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let line = |k: &str| body[k].as_str().map(one_line).filter(|t| !t.is_empty());
        let (keep, instead) = match body["decide"].as_bool() {
            Some(true) => (Some(DECIDES.to_string()), None),
            Some(false) => (None, self.rules_text(&at.home, &at.bot).lines().find(|l| is_line(l)).map(one_line).or(Some(DECIDES.into()))),
            None => (line("keep"), line("instead")),
        };
        // The user's own yes: never from a wake, a visit or another teammate's message.
        if keep.as_deref().is_some_and(is_line) && self.d.chats.page_turn(&at.home, &at.bot).is_none() {
            return Err((409, "Only when the user tells you so in this chat: this reply wasn't started by a message of theirs.".into()));
        }
        if keep.is_none() && instead.is_none() {
            return Err((400, "Say which line to keep, or which kept line to take out.".into()));
        }
        if keep.as_ref().is_some_and(|k| k.chars().count() > LINE_MAX) {
            return Err((400, format!("Keep it to one line of at most {LINE_MAX} characters.")));
        }
        let mut gone = None;
        {
            // Two calls of one reply come at the same time: one after the other.
            let _l = self.lock.lock();
            let d = self.bots().get(&at.bot, Page::ChatPage).map_err(fail)?;
            let mut lines: Vec<String> = d.text.lines().map(str::to_string).collect();
            let same = |l: &str, t: &str| one_line(l).to_lowercase() == t.to_lowercase();
            if let Some(old) = &instead {
                let i = lines.iter().position(|l| same(l, old)).ok_or((404, "No kept line has exactly these words. Copy it from what you were given.".to_string()))?;
                gone = Some(one_line(&lines[i]));
                match &keep {
                    Some(k) => lines[i] = format!("- {k}"),
                    None => drop(lines.remove(i)),
                }
            } else if let Some(k) = &keep {
                if lines.iter().any(|l| same(l, k)) {
                    return self.rules(at);
                }
                lines.push(format!("- {k}"));
            }
            self.bots().edit_by(&at.bot, Page::ChatPage, d.revision, lines.join("\n"), Some("by the teammate, in this chat")).map_err(fail)?;
        }
        let text = match (keep, gone) {
            (Some(new), Some(old)) => format!("{new} (instead of: {old})"),
            (Some(new), None) => new,
            (None, old) => format!("No longer kept: {}", old.unwrap_or_default()),
        };
        self.forget_deciders();
        self.write_line(at, Line { what: "saved".into(), text, ..Line::default() }).map_err(|e| (500, e))?;
        self.rules(at)
    }
}

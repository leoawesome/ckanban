//! What the board wrote in the chats: news of tickets, reminders, which tickets a reply handed out and what it saved.
//! One JSON line each, only ever added, in a file per chat and month: `<data>/chat-page/<home>/<bot>/<YYYY-MM>.jsonl`.
//! A read opens the newest month first and goes back only as far as it has to.
//!
//! A line says what happened at its time. How the ticket is now isn't in it: the page gets that beside the lines.

use std::io::Write;
use std::path::{Path, PathBuf};

use ckanban_core::time;
use serde_json::{Value, json};

use super::Place;

/// The kinds that are rows of their own in the chat. `handed` and `saved` belong to the reply they came with.
pub const NEWS: [&str; 5] = ["asks", "ready", "stuck", "done", "reminder"];

#[derive(Clone, Debug, Default)]
pub struct Line {
    /// `asks`, `ready`, `stuck`, `done` (a ticket), `reminder`, `handed` (a ticket) or `saved`.
    pub what: String,
    /// The ticket: its board and id.
    pub ticket: Option<(String, String)>,
    /// Its title then, for a ticket that is deleted later.
    pub title: String,
    /// The reminder's words, or the line that was saved.
    pub text: String,
    /// What it stands for: a second line with the same key isn't written, also after a restart.
    pub key: Option<String>,
}

pub struct Lines {
    dir: PathBuf,
}

pub fn ms(l: &Value) -> f64 {
    l["ms"].as_f64().unwrap_or(0.0)
}

pub fn is_news(l: &Value) -> bool {
    l["what"].as_str().is_some_and(|w| NEWS.contains(&w))
}

/// A board's slug and a teammate's id are folder names here.
fn safe(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && !s.starts_with('.') && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

impl Lines {
    pub fn new(root: &Path) -> Lines {
        Lines { dir: root.join("chat-page") }
    }

    fn folder(&self, at: &Place) -> Option<PathBuf> {
        (safe(&at.home) && safe(&at.bot)).then(|| self.dir.join(&at.home).join(&at.bot))
    }

    /// The teammates with lines on this board (names only, one folder listing).
    pub fn chats(&self, home: &str) -> Vec<String> {
        let dir = safe(home).then(|| self.dir.join(home));
        dir.and_then(|d| std::fs::read_dir(d).ok()).map(|d| d.flatten().filter_map(|e| e.file_name().into_string().ok()).collect()).unwrap_or_default()
    }

    /// The months with lines, newest first (names only).
    fn months(&self, at: &Place) -> Vec<PathBuf> {
        let Some(dir) = self.folder(at) else { return Vec::new() };
        let mut out: Vec<PathBuf> = std::fs::read_dir(dir).map(|d| d.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect()).unwrap_or_default();
        out.sort();
        out.reverse();
        out
    }

    /// A month's lines, oldest first. A line cut off by a power cut is left out, also one cut in the middle of a letter.
    fn read(f: &Path) -> Vec<Value> {
        String::from_utf8_lossy(&std::fs::read(f).unwrap_or_default()).lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    /// Adds a line; the one that is there already when its key was written this month or the month before (the caller
    /// holds the page's lock).
    pub fn add(&self, at: &Place, l: Line) -> Result<Value, String> {
        let dir = self.folder(at).ok_or("not a chat")?;
        if let Some(key) = &l.key
            && let Some(old) = self.months(at).iter().take(2).flat_map(|f| Self::read(f)).find(|x| x["key"].as_str() == Some(key))
        {
            return Ok(old);
        }
        let now = time::now_ms();
        let iso = time::iso(now);
        let v = json!({
            "uuid": crate::runs::js::random_uuid(), "ms": now, "at": iso, "what": l.what,
            "board": l.ticket.as_ref().map(|t| &t.0), "ticketId": l.ticket.as_ref().map(|t| &t.1),
            "title": l.title, "text": l.text, "key": l.key,
        });
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let f = dir.join(format!("{}.jsonl", &iso[..7]));
        // A last line without its end (a power cut) must not swallow this one.
        let cut = std::fs::read(&f).is_ok_and(|b| b.last().is_some_and(|c| *c != b'\n'));
        let mut out = std::fs::OpenOptions::new().create(true).append(true).open(&f).map_err(|e| e.to_string())?;
        out.write_all(format!("{}{v}\n", if cut { "\n" } else { "" }).as_bytes()).map_err(|e| e.to_string())?;
        Ok(v)
    }

    /// The newest `limit` lines `keep` lets through, newest first.
    pub fn newest(&self, at: &Place, limit: usize, keep: impl Fn(&Value) -> bool) -> Vec<Value> {
        let mut out = Vec::new();
        for f in self.months(at) {
            for l in Self::read(&f).into_iter().rev() {
                if out.len() == limit {
                    return out;
                }
                if keep(&l) {
                    out.push(l);
                }
            }
        }
        out
    }

    /// The lines from `from` on, oldest first (opens only the months it needs).
    pub fn since(&self, at: &Place, from: f64) -> Vec<Value> {
        let month = time::iso(from)[..7].to_string();
        let mut files = self.months(at);
        files.retain(|f| f.file_stem().and_then(|n| n.to_str()).is_some_and(|n| n >= month.as_str()));
        files.reverse();
        files.iter().flat_map(|f| Self::read(f)).filter(|l| ms(l) >= from).collect()
    }
}

//! What the board wrote in the chats: news of tickets, reminders, which tickets a reply handed out and what it saved.
//! One JSON line each, only ever added, in a file per chat and month: `<data>/chat-page/<home>/<bot>/<YYYY-MM>.jsonl`.
//! A read opens the newest month first and goes back only as far as it has to.
//!
//! A line says what happened at its time. How the ticket is now isn't in it: the page gets that beside the lines.

use std::cell::OnceCell;
use std::io::Write;
use std::path::{Path, PathBuf};

use ckanban_core::time;
use serde_json::{Value, json};

use super::Place;

/// The kinds that are rows of their own in the chat. `handed` and `saved` belong to the reply they came with.
pub const NEWS: [&str; 5] = ["asks", "ready", "stuck", "done", "reminder"];
/// Another teammate's question about a ticket this chat handed out stands in that one's own chat (`desk.rs`). A row of its
/// own that is no news, and an `asks` line above it about the same ticket is none any more.
pub const ASKING: &str = "asking";
/// Another teammate wrote to this one (`asked.rs`). A row of its own that is no news: it counts nowhere.
pub const ASKED: &str = "asked";

#[derive(Clone, Debug, Default)]
pub struct Line {
    /// `asks`, `ready`, `stuck`, `done` (a ticket), `reminder`, `handed` (a ticket), `saved`, `asking` (a ticket) or `asked`.
    pub what: String,
    /// The ticket: its board and id.
    pub ticket: Option<(String, String)>,
    /// Its title then, for a ticket that is deleted later.
    pub title: String,
    /// The reminder's words, or the line that was saved.
    pub text: String,
    /// The job that delivered a reminder and its words before any lateness note.
    pub reminder: Option<(String, String)>,
    /// What it stands for: a second line with the same key isn't written, also after a restart.
    pub key: Option<String>,
    /// The exchange of an `asked` line.
    pub talk: Option<Talk>,
}

/// An exchange: its board, its chat, and the teammate who asked.
#[derive(Clone, Debug, Default)]
pub struct Talk {
    pub board: String,
    pub chat: String,
    pub bot: String,
    pub label: String,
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

/// Whether the page shows it as a row of its own.
pub fn is_row(l: &Value) -> bool {
    is_news(l) || l["what"] == ASKED || l["what"] == ASKING
}

/// The news among lines that come newest first, without a question that went to another chat since (`ASKING`).
pub fn news_still_here() -> impl Fn(&Value) -> bool {
    let gone = std::cell::RefCell::new(std::collections::HashSet::new());
    move |l| {
        let k = || (l["board"].to_string(), l["ticketId"].to_string());
        if l["what"] == ASKING {
            gone.borrow_mut().insert(k());
        }
        is_news(l) && !(l["what"] == "asks" && gone.borrow().contains(&k()))
    }
}

/// A board's slug and a teammate's id are folder names here.
pub(super) fn safe(s: &str) -> bool {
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
        #[cfg(test)]
        READS.with_borrow_mut(|r| r.push(f.file_stem().unwrap_or_default().to_string_lossy().into_owned()));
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
        let mut v = json!({
            "uuid": crate::runs::js::random_uuid(), "ms": now, "at": iso, "what": l.what,
            "board": l.ticket.as_ref().map(|t| &t.0), "ticketId": l.ticket.as_ref().map(|t| &t.1),
            "title": l.title, "text": l.text, "key": l.key,
        });
        if let Some(t) = l.talk {
            v["board"] = t.board.into();
            v["chat"] = t.chat.into();
            v["from"] = json!({ "bot": t.bot, "label": t.label });
        }
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        if let Some((job, words)) = l.reminder {
            let id = v["uuid"].as_str().unwrap();
            super::settings::Files { dir: self.dir.clone() }.save(&super::remind::file(at, id), &json!({"text":words, "rev":0, "deliveredBy":job}))?;
            v["actionable"] = true.into();
        }
        let f = dir.join(format!("{}.jsonl", &iso[..7]));
        // A last line without its end (a power cut) must not swallow this one.
        let cut = std::fs::read(&f).is_ok_and(|b| b.last().is_some_and(|c| *c != b'\n'));
        let mut out = std::fs::OpenOptions::new().create(true).append(true).open(&f).map_err(|e| e.to_string())?;
        out.write_all(format!("{}{v}\n", if cut { "\n" } else { "" }).as_bytes()).map_err(|e| e.to_string())?;
        Ok(v)
    }

    /// A reader for one request.
    pub fn reading<'a>(&'a self, at: &'a Place) -> Reading<'a> {
        Reading { lines: self, at, months: OnceCell::new() }
    }

    /// The newest `limit` lines `keep` lets through, newest first.
    pub fn newest(&self, at: &Place, limit: usize, keep: impl Fn(&Value) -> bool) -> Vec<Value> {
        self.reading(at).newest(f64::NEG_INFINITY, f64::INFINITY, limit, keep).into_iter().cloned().collect()
    }

    /// The lines after `from` and up to `to`, or None when one of them may be missing.
    pub fn between_sure(&self, at: &Place, from: f64, to: f64) -> Option<Vec<Value>> {
        let dir = self.folder(at)?;
        match std::fs::read_dir(&dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
            Err(_) => return None,
            Ok(_) => {}
        }
        let first = time::iso(from);
        let mut out = Vec::new();
        for f in self.months(at).into_iter().take_while(|f| f.file_stem().is_some_and(|m| *m.to_string_lossy() >= first[..7])) {
            for l in std::fs::read_to_string(f).ok()?.lines().filter(|l| !l.is_empty()) {
                out.push(serde_json::from_str::<Value>(l).ok()?);
            }
        }
        out.retain(|l| ms(l) > from && ms(l) <= to);
        Some(out)
    }

    /// The lines from `from` on, oldest first (opens only the months it needs).
    pub fn since(&self, at: &Place, from: f64) -> Vec<Value> {
        self.reading(at).between(from, f64::INFINITY).cloned().collect()
    }
}

struct Month {
    /// `YYYY-MM`.
    name: String,
    file: PathBuf,
    lines: OnceCell<Vec<Value>>,
}

/// One request's look at a chat's lines: a month's file is opened when it is first needed, and at most once. Make a new
/// one for every request and don't keep it, so nothing in it can go stale.
pub struct Reading<'a> {
    lines: &'a Lines,
    at: &'a Place,
    /// Newest first.
    months: OnceCell<Vec<Month>>,
}

/// The month a time is in, as the files are named. None for a time no file can have (no limit on that side).
fn month(ms: f64) -> Option<String> {
    time::iso(ms).get(..7).filter(|m| m.starts_with(|c: char| c.is_ascii_digit())).map(str::to_string)
}

impl Reading<'_> {
    /// The months from the one of `from` to the one of `to`, newest first.
    fn months(&self, from: f64, to: f64) -> impl DoubleEndedIterator<Item = &Month> {
        let (from, to) = (month(from), month(to));
        let all = self.months.get_or_init(|| {
            let name = |f: &Path| f.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            self.lines.months(self.at).into_iter().map(|file| Month { name: name(&file), file, lines: OnceCell::new() }).collect()
        });
        all.iter().filter(move |m| from.as_ref().is_none_or(|f| m.name >= *f) && to.as_ref().is_none_or(|t| m.name <= *t))
    }

    /// The newest `limit` lines `keep` lets through, newest first, from the months of `from` to `to`.
    pub fn newest(&self, from: f64, to: f64, limit: usize, keep: impl Fn(&Value) -> bool) -> Vec<&Value> {
        self.months(from, to).flat_map(|m| m.lines().iter().rev()).filter(|l| keep(l)).take(limit).collect()
    }

    /// The lines from `from` on, oldest first, up to the end of the month of `to`.
    pub fn between(&self, from: f64, to: f64) -> impl Iterator<Item = &Value> {
        self.months(from, to).rev().flat_map(|m| m.lines()).filter(move |l| ms(l) >= from)
    }
}

impl Month {
    fn lines(&self) -> &[Value] {
        self.lines.get_or_init(|| Lines::read(&self.file))
    }
}

#[cfg(test)]
thread_local! {
    /// The months this test read from disk, in order.
    pub(super) static READS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_that_went_to_another_chat_is_no_news_here_and_the_next_one_is() {
        let l = |what: &str, id: &str| json!({ "what": what, "board": "one", "ticketId": id });
        let news = |lines: &[Value]| {
            let keep = news_still_here();
            lines.iter().rev().filter(|l| keep(l)).map(|l| format!("{}:{}", l["what"].as_str().unwrap(), l["ticketId"].as_str().unwrap())).collect::<Vec<_>>()
        };
        assert_eq!(news(&[l("stuck", "a"), l("asks", "a"), l("asks", "b"), l("asking", "a")]), ["asks:b", "stuck:a"]);
        assert_eq!(news(&[l("asking", "a"), l("asks", "a")]), ["asks:a"]);
    }

    #[test]
    fn a_line_that_may_be_missing_is_told_apart_from_no_line() {
        let d = tempfile::tempdir().unwrap();
        let (l, at) = (Lines::new(d.path()), Place { home: "one".into(), bot: "pip".into() });
        let from = time::parse_date("2026-12-01T08:00:00.000Z").unwrap();
        let sure = |to: f64| l.between_sure(&at, from, to).map(|v| v.len());
        assert_eq!(sure(from + 10.0), Some(0), "no line was ever written");
        let folder = d.path().join("chat-page/one/pip");
        std::fs::create_dir_all(&folder).unwrap();
        // An older month isn't needed, so it may be broken.
        std::fs::write(folder.join("2026-11.jsonl"), "{\"ms\":").unwrap();
        let line = |ms: f64| format!("{}\n", json!({ "ms": ms, "what": "asks" }));
        std::fs::write(folder.join("2026-12.jsonl"), line(from) + &line(from + 5.0) + &line(from + 10.0) + &line(from + 11.0)).unwrap();
        assert_eq!(sure(from + 10.0), Some(2));
        std::fs::write(folder.join("2026-12.jsonl"), line(from + 5.0) + "{\"ms\":").unwrap();
        assert_eq!(sure(from + 10.0), None);
    }
}

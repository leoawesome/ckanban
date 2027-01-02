//! Cross-board history. Select the page by (UTC time, stable key) before opening any result or message.
mod dreams;
mod logs;
#[cfg(test)]
mod tests;
mod tickets;

use crate::dreaming::store::{is_date, list, s};
use crate::index::{
    Reads,
    desk::People,
    routes::{Answer, activity_who, param},
    store::BoardList,
};
use ckanban_core::{
    DataDir,
    time::{iso, parse_date},
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

type Position = (String, String);
fn utc(at: &str) -> Option<String> {
    parse_date(at).map(iso)
}
fn cursor(v: &str) -> Option<Position> {
    let (at, key) = v.split_once('~')?;
    if utc(at)? != at {
        return None;
    }
    let (kind, tail) = key.split_once(':')?;
    let parts: Vec<_> = tail.split('/').collect();
    let number = |v: &str| v.parse::<u64>().is_ok();
    let ok = match (kind, parts.as_slice()) {
        ("ticket", [b, t]) => !b.is_empty() && !t.is_empty(),
        ("look", [b, p]) => !b.is_empty() && number(p),
        ("sent", [p]) => number(p),
        ("schedule", [b, id, p]) => !b.is_empty() && !id.is_empty() && number(p),
        ("dream", [d, n, b]) => is_date(d) && number(n) && !b.is_empty(),
        _ => false,
    };
    (ok && !tail.contains(['~', ' ', '\n'])).then(|| (at.into(), key.into()))
}

#[derive(Default)]
pub struct History {
    logs: Mutex<HashMap<PathBuf, Arc<Mutex<logs::Log>>>>,
    days: Mutex<dreams::Calendar>,
    cards: Mutex<HashMap<String, Arc<tickets::Cards>>>,
}

struct Board {
    name: Value,
    profile: serde_json::Map<String, Value>,
    list: Option<Arc<BoardList>>,
    people: People,
    cards: Arc<tickets::Cards>,
}
struct Page<'a> {
    reads: &'a Reads,
    boards: HashMap<String, Board>,
    global: People,
    kind: Option<String>,
    before: Position,
    limit: usize,
    picks: BTreeMap<Position, Pick>,
    missing: BTreeSet<&'static str>,
}
enum Pick {
    Ticket(String, usize, usize),
    Line(Arc<logs::Source>, u64, usize),
    Dream(Arc<Value>),
}
impl Page<'_> {
    fn wants(&self, k: &str) -> bool {
        self.kind.as_deref().is_none_or(|v| v == k)
    }
    fn add(&mut self, pos: Position, pick: Pick) {
        if pos >= self.before {
            return;
        }
        self.picks.insert(pos, pick);
        if self.picks.len() > self.limit + 1 {
            self.picks.pop_first();
        }
    }
    fn who(&self, board: &str, bot: Option<&str>, ai: Option<&str>) -> Value {
        let people = self.boards.get(board).map(|b| &b.people).unwrap_or(&self.global);
        activity_who(people, bot, ai)
    }
    fn answer(mut self) -> Answer {
        let more = self.picks.len() > self.limit;
        let mut rows = vec![];
        for ((at, key), pick) in std::mem::take(&mut self.picks).into_iter().rev().take(self.limit) {
            let mut row = match pick {
                Pick::Ticket(b, c, i) => self.ticket(&b, c, i),
                Pick::Line(source, start, len) => match self.line(&source, start, len) {
                    Ok(v) => v,
                    Err(_) => {
                        self.missing.insert(source.kind());
                        continue;
                    }
                },
                Pick::Dream(v) => (*v).clone(),
            };
            row["key"] = key.into();
            row["at"] = at.into();
            if row.get("boardName").is_none() {
                row["boardName"] = self.boards.get(s(&row, "board")).map_or(Value::Null, |b| b.name.clone());
            }
            rows.push(row);
        }
        let before = rows.last().filter(|_| more).map(|r| format!("{}~{}", s(r, "at"), s(r, "key")));
        (200, json!({"rows":rows,"before":before,"missing":self.missing}))
    }
}

impl History {
    /// Initial indexing belongs to startup, even if nobody has visited the page yet.
    pub fn warm(&self, reads: &Reads) {
        self.select(reads, None, None, 0);
    }
    pub fn answer(&self, reads: &Reads, query: &str) -> Answer {
        let kind = param(query, "kind");
        if kind.as_deref().is_some_and(|k| !matches!(k, "look" | "finished" | "sent" | "scheduled" | "learned")) {
            return (400, json!({"error":"Unknown activity kind"}));
        }
        let before = param(query, "before");
        let pos = before.as_deref().and_then(cursor);
        if before.is_some() && pos.is_none() {
            return (400, json!({"error":"Invalid activity cursor"}));
        }
        let Some(limit) = param(query, "limit").map_or(Some(30), |n| n.parse::<usize>().ok()).filter(|n| (1..=100).contains(n)) else {
            return (400, json!({"error":"limit must be 1 to 100"}));
        };
        self.select(reads, kind, pos, limit).answer()
    }
    fn select<'a>(&self, reads: &'a Reads, kind: Option<String>, before: Option<Position>, limit: usize) -> Page<'a> {
        let root = reads.index.root();
        let mut page = Page {
            reads,
            kind,
            before: before.unwrap_or_else(|| ("~".into(), String::new())),
            limit,
            boards: HashMap::new(),
            global: reads.index.people(crate::team::store::NO_BOARD),
            picks: BTreeMap::new(),
            missing: BTreeSet::new(),
        };
        let profiles = DataDir::new(root.to_owned()).list_profiles().unwrap_or_else(|e| {
            if e.kind() != io::ErrorKind::NotFound {
                for k in ["finished", "scheduled", "look"] {
                    if page.wants(k) {
                        page.missing.insert(k);
                    }
                }
            }
            vec![]
        });
        let tickets = page.wants("finished") || page.wants("scheduled") || page.wants("look");
        for p in profiles {
            let Some(b) = p.slug().filter(|b| safe(b)) else { continue };
            let list = reads.index.peek(b);
            let cards = if tickets { self.cards(b, list.as_ref()) } else { Arc::default() };
            if tickets && list.is_none() && reads.index.tickets_dir(b).exists() {
                page.missing.insert("finished");
            }
            page.boards.insert(b.into(), Board { name: p.name(), profile: p.record.0.clone(), list, people: reads.index.people(b), cards });
        }
        if tickets {
            page.tickets();
        }
        self.logs(&mut page, root);
        if page.wants("learned") && self.dreams(&mut page, root).is_err() {
            page.missing.insert("learned");
        }
        page
    }
}
fn safe(id: &str) -> bool {
    !id.is_empty() && !matches!(id, "." | "..") && !id.contains(['/', '\\', '\0'])
}
fn entries(dir: &Path) -> io::Result<impl Iterator<Item = io::Result<std::fs::DirEntry>>> {
    Ok(match std::fs::read_dir(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        r => Some(r?),
    }
    .into_iter()
    .flatten())
}

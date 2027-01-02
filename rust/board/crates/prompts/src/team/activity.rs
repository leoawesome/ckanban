//! Append-only Look around activity. A page can use an earlier file end even after another run of
//! the same ticket. Keep offsets and totals, never the full rows, and date actions by first appearance.
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use serde_json::Value;

pub struct Page {
    pub rows: Vec<Value>,
    pub before: Option<u64>,
    pub top: u64,
}

struct Row {
    start: u64,
    len: usize,
    next: Option<u64>,
    cost: f64,
}

#[derive(Default)]
struct Ticket {
    last: Option<usize>,
    seen: HashSet<Arc<str>>,
    actions: Vec<(u64, Arc<str>)>,
}

#[derive(Default)]
struct Index {
    identity: (u64, u64),
    end: u64,
    partial: Vec<u8>,
    rows: Vec<Row>,
    tickets: HashMap<(String, String), Ticket>,
}

fn key(row: &Value) -> Option<(String, String)> {
    let board = row["board"].as_str()?;
    let ticket = row["ticket"].as_str()?;
    (!board.is_empty() && !ticket.is_empty()).then(|| (board.to_owned(), ticket.to_owned()))
}

impl Index {
    fn add(&mut self, row: Value) {
        let start = self.end;
        let mut cost = row["costUsd"].as_f64().unwrap_or_default();
        if let Some(key) = key(&row) {
            let ticket = self.tickets.entry(key).or_default();
            if let Some(prev) = ticket.last.replace(self.rows.len()) {
                self.rows[prev].next = Some(start);
                cost += self.rows[prev].cost;
            }
            if let Some(items) = row["acted"].as_array() {
                for action in items.iter().filter_map(Value::as_str) {
                    let action = Arc::<str>::from(action);
                    if ticket.seen.insert(action.clone()) {
                        ticket.actions.push((start, action));
                    }
                }
            }
        }
        self.rows.push(Row { start, len: self.partial.len(), next: None, cost });
    }

    fn refresh(&mut self, file: &mut File) -> io::Result<()> {
        let meta = file.metadata()?;
        let identity = (meta.dev(), meta.ino());
        if self.identity != identity || meta.len() < self.end + self.partial.len() as u64 {
            *self = Self { identity, ..Self::default() };
        }
        let from = self.end + self.partial.len() as u64;
        if from == meta.len() {
            return Ok(());
        }
        file.seek(SeekFrom::Start(from))?;
        let mut input = BufReader::new(file.take(meta.len() - from));
        while input.read_until(b'\n', &mut self.partial)? != 0 {
            if !self.partial.ends_with(b"\n") {
                break;
            }
            if let Ok(row @ Value::Object(_)) = serde_json::from_slice(&self.partial) {
                self.add(row);
            }
            self.end += self.partial.len() as u64;
            self.partial.clear();
        }
        Ok(())
    }

    fn page(&self, file: &mut File, before: Option<u64>, top: Option<u64>, count: usize) -> io::Result<Page> {
        let top = top.unwrap_or(self.end).min(self.end);
        let stop = before.unwrap_or(top).min(top);
        let end = self.rows.partition_point(|r| r.start + r.len as u64 <= stop);
        let mut visible = self.rows[..end].iter().rev().filter(|r| r.next.is_none_or(|next| next >= top));
        let mut rows = Vec::new();
        let mut bytes = Vec::new();
        let mut oldest = None;
        for entry in visible.by_ref().take(count) {
            oldest = Some(entry.start);
            file.seek(SeekFrom::Start(entry.start))?;
            bytes.resize(entry.len, 0);
            file.read_exact(&mut bytes)?;
            let mut row: serde_json::Map<String, Value> = serde_json::from_slice(&bytes)?;
            let total = (entry.cost * 10_000.0).round() / 10_000.0;
            if total == 0.0 {
                row.remove("costUsd");
            } else {
                row.insert("costUsd".into(), ckanban_core::jsnum::num(total));
            }
            let mut row = Value::Object(row);
            if let Some(ticket) = key(&row).and_then(|k| self.tickets.get(&k)) {
                let actions = ticket.actions.iter().take_while(|(at, _)| *at <= entry.start);
                if ticket.actions.first().is_some_and(|(at, _)| *at <= entry.start) {
                    row["acted"] = actions.map(|(_, s)| Value::from(s.as_ref())).collect();
                }
            }
            rows.push(row);
        }
        let before = visible.next().and(oldest);
        Ok(Page { rows, before, top })
    }
}

pub fn read(path: PathBuf, before: Option<u64>, top: Option<u64>, count: usize) -> io::Result<Page> {
    static FILES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<Index>>>>> = LazyLock::new(Default::default);
    let index = FILES.lock().entry(path.clone()).or_default().clone();
    let mut index = index.lock();
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            *index = Index::default();
            return Ok(Page { rows: vec![], before: None, top: 0 });
        }
        Err(e) => return Err(e),
    };
    index.refresh(&mut file)?;
    index.page(&mut file, before, top, count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    #[test]
    fn distinct_boards_and_missing_keys_stand_alone() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("rows");
        let rows = [
            json!({"ticket":"a","board":"red"}),
            json!({"ticket":"a","board":"blue"}),
            json!({"ticket":"a"}),
            json!({"ticket":"a"}),
            json!({"board":"red"}),
            json!({"board":"red"}),
        ];
        for row in &rows {
            ckanban_core::jsonl::append(&path, row).unwrap();
        }
        let page = read(path, None, None, rows.len()).unwrap();
        assert_eq!(page.rows, rows.into_iter().rev().collect::<Vec<_>>());
        assert_eq!(page.before, None);
    }

    #[test]
    fn partial_line_waits_and_file_changes_reset_the_index() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("rows");
        let page = || read(path.clone(), None, None, 3).unwrap();
        let first = json!({"board":"red","ticket":"a","costUsd":1});
        let second = json!({"board":"red","ticket":"a","costUsd":2});
        fs::write(&path, format!("{first}\n{second}")).unwrap();
        assert_eq!(page().top, first.to_string().len() as u64 + 1);
        assert_eq!(page().rows, [first]);
        writeln!(OpenOptions::new().append(true).open(&path).unwrap()).unwrap();
        assert_eq!(page().rows[0]["costUsd"], 3);
        fs::write(&path, format!("{second}\n")).unwrap();
        assert_eq!(page().rows, [second.clone()]);
        let replacement = d.path().join("new");
        fs::write(&replacement, format!("{second}\n{second}\n")).unwrap();
        fs::rename(replacement, &path).unwrap();
        assert_eq!(page().rows[0]["costUsd"], 4);
        fs::remove_file(&path).unwrap();
        assert_eq!(page().top, 0);
        fs::write(&path, "{\"costUsd\":0}\n").unwrap();
        assert_eq!(page().rows, [json!({})]);
    }

    #[test]
    fn no_older_page_for_superseded_rows() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("rows");
        fs::write(&path, "{\"board\":\"red\",\"ticket\":\"a\",\"costUsd\":0.1}\n".repeat(2000)).unwrap();
        let page = read(path, None, None, 1).unwrap();
        assert_eq!(page.rows[0]["costUsd"], 200);
        assert_eq!(page.before, None);
    }
}

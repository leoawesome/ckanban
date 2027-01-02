//! Like team::activity, retain offsets, not message contents. Unlike the individual
//! feeds we need a time index (including lexical offset ties) and cross-file suppression.
use super::*;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::time::SystemTime;

enum Feed {
    Sent,
    Look(String),
    Schedule(String, String),
}
pub(super) struct Source {
    path: PathBuf,
    feed: Feed,
}
impl Source {
    pub(super) fn kind(&self) -> &'static str {
        match self.feed {
            Feed::Sent => "sent",
            Feed::Look(_) => "look",
            Feed::Schedule(..) => "scheduled",
        }
    }
    fn key(&self, offset: u64) -> String {
        match &self.feed {
            Feed::Sent => format!("sent:{offset}"),
            Feed::Look(bot) => format!("look:{bot}/{offset}"),
            Feed::Schedule(b, id) => format!("schedule:{b}/{id}/{offset}"),
        }
    }
}
#[derive(Default, Clone, Copy, PartialEq)]
struct Stamp {
    dev: u64,
    ino: u64,
    len: u64,
    modified: Option<SystemTime>,
}
struct Line {
    start: u64,
    len: usize,
    ticket: Option<(String, String)>,
}
#[derive(Default)]
pub(super) struct Log {
    stamp: Stamp,
    end: u64,
    rows: BTreeMap<Position, Line>,
    latest: HashMap<(String, String), Position>,
}

fn look_outcome(r: &Value) -> Option<&'static str> {
    Some(match s(r, "kind") {
        "error" if r["title"] == "Stopped" => "stopped",
        "error" if r["title"] == "Reached the usage limit" => "limit",
        "error" => "failed",
        "stuck" => "blocked",
        "finished" => "finished",
        "nothing" | "skipped" => "nothing",
        "did" | "suggested" => "did",
        _ => return None,
    })
}

fn entry(source: &Source, r: &Value, start: u64, len: usize) -> Option<(Position, Line)> {
    let at = utc(s(r, "at"))?;
    let ticket = match &source.feed {
        Feed::Sent => {
            r["text"].as_str()?;
            None
        }
        Feed::Look(_) => {
            look_outcome(r)?;
            r["board"].as_str().zip(r["ticket"].as_str()).map(|(b, t)| (b.into(), t.into()))
        }
        Feed::Schedule(b, _) => match s(r, "kind") {
            "quiet" | "fired" => Some((b.clone(), r["ticketId"].as_str()?.into())),
            "error" => None,
            _ => return None,
        },
    };
    Some(((at, source.key(start)), Line { start, len, ticket }))
}

fn refresh(cache: &Mutex<Log>, source: &Source) -> io::Result<()> {
    let mut file = File::open(&source.path)?;
    let m = file.metadata()?;
    if !m.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let stamp = Stamp { dev: m.dev(), ino: m.ino(), len: m.len(), modified: m.modified().ok() };
    let (old, end) = {
        let log = cache.lock();
        (log.stamp, log.end)
    };
    if old == stamp {
        return Ok(());
    }
    let append = old.dev == stamp.dev && old.ino == stamp.ino && old.len < stamp.len;
    let mut start = if append { end } else { 0 };
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::new(file.take(stamp.len - start));
    let mut bytes = vec![];
    let mut delta = vec![];
    loop {
        bytes.clear();
        let len = reader.read_until(b'\n', &mut bytes)?;
        if len == 0 {
            break;
        }
        let complete = bytes.ends_with(b"\n");
        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
            if let Some(row) = entry(source, &v, start, len) {
                delta.push(row)
            }
        } else if !complete {
            break;
        } // an append still in progress
        start += len as u64;
    }
    let mut log = cache.lock();
    if log.stamp != old {
        return Ok(());
    } // another reader published its snapshot first
    if !append {
        *log = Log::default();
    }
    for (pos, line) in delta {
        // A quiet result replaces its fired line, even across pages. A round
        // can also update the same ticket several times before it disappears.
        if let Some(ticket) = &line.ticket
            && let Some(old) = log.latest.insert(ticket.clone(), pos.clone())
        {
            log.rows.remove(&old);
        }
        log.rows.insert(pos, line);
    }
    log.stamp = stamp;
    log.end = start;
    Ok(())
}

impl History {
    fn log(&self, page: &mut Page, path: PathBuf, feed: Feed) {
        let cache = self.logs.lock().entry(path.clone()).or_default().clone();
        let source = Arc::new(Source { path, feed });
        if let Err(e) = refresh(&cache, &source) {
            if e.kind() != io::ErrorKind::NotFound {
                page.missing.insert(source.kind());
            }
            return;
        }
        let log = cache.lock();
        let mut added = 0;
        for (pos, l) in log.rows.range(..page.before.clone()).rev() {
            if page.picks.len() > page.limit && page.picks.first_key_value().is_some_and(|(k, _)| pos <= k) {
                break;
            }
            if let Some((b, id)) = &l.ticket
                && let Some(board) = page.boards.get(b)
            {
                if board.cards.covered.contains(id) {
                    continue;
                }
                if matches!(source.feed, Feed::Schedule(..)) && board.list.as_ref().is_some_and(|l| l.get(id).is_some()) {
                    continue;
                }
            }
            page.add(pos.clone(), Pick::Line(source.clone(), l.start, l.len));
            added += 1;
            if added > page.limit {
                break;
            }
        }
    }
    pub(super) fn logs(&self, page: &mut Page, root: &Path) {
        if page.wants("sent") {
            self.log(page, root.join("sent-messages.jsonl"), Feed::Sent)
        }
        if page.wants("look") {
            let bots = entries(&root.join("bots-v1/active")).and_then(|it| {
                for e in it {
                    let e = e?;
                    if !e.file_type()?.is_dir() {
                        continue;
                    }
                    let bot = e.file_name().to_string_lossy().into_owned();
                    self.log(page, e.path().join("look.activity.jsonl"), Feed::Look(bot));
                }
                Ok(())
            });
            if bots.is_err() {
                page.missing.insert("look");
            }
        }
        if page.wants("scheduled") {
            for b in page.boards.keys().cloned().collect::<Vec<_>>() {
                let files = entries(&root.join("profiles").join(&b).join("schedules")).and_then(|it| {
                    for e in it {
                        let e = e?;
                        let name = e.file_name();
                        let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".history.jsonl")) else { continue };
                        if id.strip_prefix("look").is_some_and(crate::team::memory::personal_id) {
                            continue;
                        }
                        let meta = ckanban_core::datafile::read_json(&e.path().with_file_name(format!("{id}.json")))?;
                        if meta.is_some_and(|v| v["lookAround"].is_string()) {
                            continue;
                        }
                        self.log(page, e.path(), Feed::Schedule(b.clone(), id.into()));
                    }
                    Ok(())
                });
                if files.is_err() {
                    page.missing.insert("scheduled");
                }
            }
        }
    }
}

impl Page<'_> {
    pub(super) fn line(&self, source: &Source, start: u64, len: usize) -> io::Result<Value> {
        let mut f = File::open(&source.path)?;
        f.seek(SeekFrom::Start(start))?;
        let mut buf = vec![0; len];
        f.read_exact(&mut buf)?;
        let r: Value = serde_json::from_slice(&buf)?;
        let b = s(&r, "board");
        let mut row = json!({"kinds":[source.kind()],"board":r["board"],"title":s(&r,"title"),"text":s(&r,"text"),"open":{"to":"here"}});
        match &source.feed {
            Feed::Sent => {
                let sender = r["bot"].as_str();
                row["who"] = if let Some(list) = self.boards.get(b).and_then(|b| b.list.as_ref())
                    && let Some(t) = list.get(s(&r, "ticketId"))
                {
                    self.ticket_who(b, list, t, sender)
                } else {
                    self.who(b, sender, None)
                };
                row["outcome"] = "sent".into();
                row["message"] = r;
            }
            Feed::Look(bot) => {
                row["who"] = self.who(b, Some(bot), None);
                row["outcome"] = look_outcome(&r).into();
                if let Some(list) = self.boards.get(b).and_then(|board| board.list.as_ref())
                    && let Some(i) = list.idx(s(&r, "ticket"))
                {
                    let card = crate::index::recap::card_of(list, i).unwrap_or(i);
                    row["open"] = json!({"to":"ticket","board":b,"id":list.at(card).id});
                } else if row["outcome"] == "nothing" {
                    row["fold"] = format!("look:{bot}").into();
                }
            }
            Feed::Schedule(b, id) => {
                let meta = ckanban_core::datafile::read_json(&source.path.with_file_name(format!("{id}.json")))?.unwrap_or_default();
                let bot = meta["teammate"].as_str().filter(|v| !v.is_empty());
                let provider = meta["provider"].as_str();
                let ai = if bot.is_none() && meta.is_object() {
                    let board = self.boards[b].profile.get("provider").and_then(Value::as_str);
                    Some(crate::provider::resolve_provider(provider, None, None, board))
                } else {
                    provider
                };
                row["who"] = self.who(b, bot, ai);
                row["title"] = meta["name"].as_str().or(meta["title"].as_str()).unwrap_or("Scheduled check").into();
                row["board"] = b.clone().into();
                let (outcome, text) = match s(&r, "kind") {
                    "quiet" => {
                        row["fold"] = format!("schedule:{b}/{id}").into();
                        ("nothing", s(&r, "summary"))
                    }
                    "error" => ("failed", s(&r, "message")),
                    _ => {
                        let note = s(&r, "note");
                        ("did", if note.trim().is_empty() { "Its ticket was deleted." } else { note })
                    }
                };
                row["outcome"] = outcome.into();
                row["text"] = text.into();
            }
        }
        Ok(row)
    }
}

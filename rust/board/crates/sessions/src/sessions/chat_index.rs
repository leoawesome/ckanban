//! Chat search over every ticket's chat on every board (⌘K's "In chats" group, `GET /api/chat-search?q=`).
//!
//! A background pass keeps a small index of the messages people read in each ticket's chat: the user's messages and
//! Claude's replies, never tool output. A transcript is parsed again only when its size or mtime moved; a session
//! written to in the last minute (a run going) is looked at again at most once a minute; the sessions of Done tickets
//! are looked at only every 10 minutes. Each session's messages are also saved under `<data>/chat-index/` so a restart
//! doesn't parse gigabytes of transcripts again (the first pass after the update does that once, one file at a time).
//!
//! A search runs over the index in memory (on a blocking thread, no lock held while it scans): every word of the
//! query must start a word of the message (a Chinese word may stand anywhere), in any order. Newest first, at most a few hits per ticket.
//!
//! Memory: the index keeps every indexed message's text (tens of MB on a board with thousands of tickets). Fine at
//! today's sizes; a board with far more text would want the text on disk and only a word index in memory.

use std::collections::{HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::cache::{SessionCache, mtime_ms};
use super::search::who_wrote;
use super::ticket_files::{earlier_sessions, session_id};
use super::js;
use crate::index::text::is_chinese;
use crate::index::ticket::Tk;
use crate::provider::HistoryFiles;

/// The saved files' format: a change to what is kept makes every session be parsed again.
const FORMAT: u32 = 1;
pub const INDEX_DIR: &str = "chat-index";
/// A session written to this recently is looked at again at most every ACTIVE_EVERY_MS.
const ACTIVE_MS: f64 = 60_000.0;
const ACTIVE_EVERY_MS: f64 = 60_000.0;
/// How often the sessions of Done tickets are looked at.
const DONE_EVERY_MS: f64 = 10.0 * 60_000.0;
/// Hits per ticket, and in all, that one search sends.
const PER_TICKET: usize = 2;
pub const DEFAULT_LIMIT: usize = 8;
const MAX_LIMIT: usize = 50;
/// The snippet: about this many characters around the tightest group of hits.
const SNIPPET_CHARS: usize = 160;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Msg {
    pub uuid: String,
    pub at: String,
    /// The user wrote it (else Claude).
    pub user: bool,
    pub text: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct Doc {
    format: u32,
    /// `size:mtimeMs` of the transcript when it was read.
    v: String,
    msgs: Vec<Msg>,
}

struct Session {
    v: String,
    /// When it was last parsed (ms).
    at: f64,
    msgs: Arc<Vec<Msg>>,
}

#[derive(Clone)]
struct Owner {
    board: String,
    id: String,
    title: String,
    status: String,
    created: String,
    /// A task not shown on the board: the ticket whose chat shows it (its main ticket).
    open_in: Option<String>,
    sessions: Vec<String>,
}

#[derive(Default)]
struct State {
    sessions: HashMap<String, Session>,
    owners: Arc<Vec<Owner>>,
    /// The saved files were read in.
    loaded: bool,
    /// Every session of every ticket was looked at once since the start.
    ready: bool,
    last_done: f64,
}

/// Every board's tickets, as the pass needs them: (board, tickets' fields).
pub type Lister = Arc<dyn Fn() -> Vec<(String, Vec<Arc<Tk>>)> + Send + Sync>;

pub struct ChatIndex {
    files: Arc<dyn HistoryFiles>,
    cache: Arc<SessionCache>,
    dir: Option<PathBuf>,
    state: Mutex<State>,
    /// One pass at a time.
    pass: Mutex<()>,
    now: fn() -> f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Hit {
    pub board: String,
    #[serde(rename = "ticketId")]
    pub ticket_id: String,
    pub title: String,
    pub status: String,
    /// A task not shown on the board opens in this ticket's chat (its main ticket), in the task's own panel.
    #[serde(rename = "openIn", skip_serializing_if = "Option::is_none")]
    pub open_in: Option<String>,
    pub uuid: String,
    pub at: String,
    pub who: &'static str,
    pub snippet: String,
}

/// What a message's text becomes in the index: the board's own context block cut off, spaces kept.
fn shown_text(e: &Value) -> Option<(bool, String)> {
    // Not a board note, a built-in command's output or a huddle's digest.
    if e.get("kind").and_then(Value::as_str) != Some("text") || js::truthy(e.get("commandOutput")) || js::truthy(e.get("huddleId")) {
        return None;
    }
    let who = who_wrote(e);
    let user = match who.as_str() {
        "User" => true,
        "Claude" if e.get("peer").is_none_or(|p| !js::truthy(Some(p))) => false,
        _ => return None,
    };
    let text = e.get("text").and_then(Value::as_str).unwrap_or("");
    let text = text.split("<ckanban-context").next().unwrap_or("");
    // The chat hides a run's result line only in the AI's messages: what the user typed stays whole.
    let text = if user { Some(js::trim(text)).filter(|t| !t.is_empty()).map(str::to_string) } else { without_result_line(text) };
    text.map(|t| (user, t))
}

/// The text without a run's own result line, which the chat never shows; None when nothing else is in it.
fn without_result_line(text: &str) -> Option<String> {
    let text = crate::index::ask::without_result(text);
    let text = js::trim(&text);
    (!text.is_empty()).then(|| text.to_string())
}

/// The messages worth searching among a session's parsed entries.
pub fn messages(entries: &[Value]) -> Vec<Msg> {
    entries
        .iter()
        .filter_map(|e| {
            let (user, text) = shown_text(e)?;
            let uuid = e.get("uuid").and_then(Value::as_str)?.to_string();
            Some(Msg { uuid, at: e.get("at").and_then(Value::as_str).unwrap_or("").to_string(), user, text })
        })
        .collect()
}

fn version(m: &std::fs::Metadata) -> String {
    format!("{}:{}", m.size(), ckanban_core::jsnum::js_string(mtime_ms(m)))
}

/// A word of the query: matches where a word of the text starts with it, any case.
struct Word(Regex);

impl Word {
    /// None when the word can't be made into a pattern (never for the short words `words` gives).
    fn new(w: &str) -> Option<Self> {
        Regex::new(&format!("(?i){}", regex::escape(w))).ok().map(Word)
    }

    /// Byte offset of the first place the word starts a word of `text`.
    fn find(&self, text: &str) -> Option<usize> {
        self.next(text, 0).map(|m| m.start())
    }

    fn next<'a>(&self, text: &'a str, mut from: usize) -> Option<regex::Match<'a>> {
        while from <= text.len() {
            let m = self.0.find_at(text, from)?;
            let first = text[m.start()..].chars().next();
            let before = text[..m.start()].chars().next_back();
            // A word starts here when the character before isn't a letter or digit (or the word itself starts with
            // punctuation, e.g. "#123" or ".rs", or with a Chinese character: no spaces between words there).
            let starts = first.is_none_or(|c| !c.is_alphanumeric() || is_chinese(c)) || before.is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
            if starts {
                return Some(m);
            }
            from = m.start() + first.map_or(1, char::len_utf8);
        }
        None
    }
}

/// The query's words (lower case, no repeats); at most 8 are used, each cut to 64 characters.
pub fn words(q: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    q.to_lowercase()
        .split(|c: char| c.is_whitespace())
        .map(|w| w.trim_matches(|c: char| c == '"' || c == '\'' || c == '“' || c == '”'))
        .filter(|w| !w.is_empty() && seen.insert(w.to_string()))
        .take(8)
        .map(|w| w.chars().take(64).collect())
        .collect()
}

/// Merge at most eight forward cursors by match end. At each end the latest
/// start for each word gives the shortest complete window ending there.
/// Both edges only advance, so counting characters (not bytes) is linear too.
fn closest(text: &str, words: &[Word]) -> usize {
    let mut next: Vec<_> = words.iter().map(|w| w.next(text, 0)).collect();
    let mut latest = vec![None; words.len()];
    let (mut left, mut right, mut width) = (0, 0, 0);
    let mut best = (usize::MAX, 0);
    while let Some((i, m)) = next.iter().enumerate().filter_map(|(i, m)| m.map(|m| (i, m))).min_by_key(|(_, m)| m.end()) {
        latest[i] = Some(m.start());
        if let Some(Some(start)) = latest.iter().copied().min() {
            width += text[right..m.end()].chars().count();
            width -= text[left..start].chars().count();
            (left, right) = (start, m.end());
            if width < best.0 {
                best = (width, start);
            }
        }
        // Overlapping matches count too, e.g. repeated Han characters.
        next[i] = words[i].next(text, m.start() + m.as_str().chars().next().unwrap().len_utf8());
    }
    best.1
}

/// One line around byte offset `at`, about SNIPPET_CHARS long, with "…" where it was cut.
fn snippet(text: &str, at: usize) -> String {
    let before = text[..at].chars().rev().take(SNIPPET_CHARS / 3).count();
    let after = text[at..].chars().take(SNIPPET_CHARS - before).count();
    let start = text[..at].char_indices().rev().take(SNIPPET_CHARS - after).last().map_or(at, |(i, _)| i);
    let end = at + text[at..].char_indices().nth(after).map_or(text.len() - at, |(i, _)| i);
    let mut s: String = text[start..end].chars().map(|c| if c.is_whitespace() { ' ' } else { c }).collect();
    // Markdown's bold and code marks read as noise in one line of plain text.
    s = s.replace("**", "").replace('`', "");
    s = s.split(' ').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    format!("{}{}{}", if start > 0 { "…" } else { "" }, s, if end < text.len() { "…" } else { "" })
}

impl ChatIndex {
    /// `dir`: where each session's messages are saved (None: memory only, for tests).
    pub fn new(files: Arc<dyn HistoryFiles>, cache: Arc<SessionCache>, dir: Option<PathBuf>) -> Arc<Self> {
        Arc::new(ChatIndex { files, cache, dir, state: Mutex::new(State::default()), pass: Mutex::new(()), now: ckanban_core::time::now_ms })
    }

    fn saved_file(&self, sid: &str) -> Option<PathBuf> {
        let ok = !sid.is_empty() && sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        ok.then(|| self.dir.as_ref().map(|d| d.join(format!("{sid}.json")))).flatten()
    }

    /// Reads the saved sessions in (once).
    fn load(&self) {
        if self.state.lock().loaded {
            return;
        }
        let mut found = HashMap::new();
        if let Some(dir) = &self.dir
            && let Ok(rd) = std::fs::read_dir(dir)
        {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let Some(sid) = name.strip_suffix(".json") else { continue };
                let Ok(raw) = std::fs::read(e.path()) else { continue };
                match serde_json::from_slice::<Doc>(&raw) {
                    Ok(d) if d.format == FORMAT => {
                        // Files saved before the result line was left out still hold it (the same format, so no chat
                        // is parsed again for it).
                        let msgs = d.msgs.into_iter().filter_map(|m| if !m.user && m.text.contains("CKANBAN_RESULT:") { without_result_line(&m.text).map(|text| Msg { text, ..m }) } else { Some(m) }).collect();
                        found.insert(sid.to_string(), Session { v: d.v, at: 0.0, msgs: Arc::new(msgs) });
                    }
                    // An older format or a broken file: parsed again in the pass.
                    _ => {}
                }
            }
        }
        let mut st = self.state.lock();
        for (k, v) in found {
            st.sessions.entry(k).or_insert(v);
        }
        st.loaded = true;
    }

    fn save(&self, sid: &str, v: &str, msgs: &[Msg]) {
        let Some(f) = self.saved_file(sid) else { return };
        if let Some(d) = f.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let doc = json!({ "format": FORMAT, "v": v, "msgs": msgs });
        let _ = ckanban_core::atomic::atomic_write(&f, serde_json::to_vec(&doc).unwrap_or_default());
    }

    /// A transcript parsed on its own (not through the cache, so a pass over old chats doesn't push the open ones out).
    fn parse_cold(&self, f: &Path) -> Option<Vec<Msg>> {
        use std::io::Read;
        let mut file = std::fs::File::open(f).ok()?;
        let mut reader = self.files.reader();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = file.read(&mut buf).ok()?;
            if n == 0 {
                break;
            }
            reader.feed(&buf[..n]);
        }
        Some(messages(&reader.result().entries))
    }

    /// One pass: looks at the tickets' sessions and indexes the ones that changed. Blocking (stats, reads, parses).
    pub fn pass(&self, list: &Lister) {
        let Some(_one) = self.pass.try_lock() else { return };
        self.load();
        let now = (self.now)();
        let mut owners = Vec::new();
        for (board, tickets) in list() {
            let by_id: HashMap<&str, &Arc<Tk>> = tickets.iter().map(|t| (t.id.as_str(), t)).collect();
            // A hidden task's chat opens in the first ticket up its parents that has a card of its own.
            let open_in = |tk: &Tk| -> Option<String> {
                let mut cur = tk;
                let mut hops = 0;
                while cur.tool && !cur.show_true && hops < 10 {
                    cur = by_id.get(cur.parent_id.as_deref()?)?;
                    hops += 1;
                }
                (cur.id != tk.id).then(|| cur.id.clone())
            };
            for tk in &tickets {
                let t = &tk.json;
                let mut sessions: Vec<String> = earlier_sessions(t).into_iter().map(|(s, _)| s).collect();
                sessions.extend(session_id(t));
                if sessions.is_empty() {
                    continue;
                }
                let s = |k: &str| t.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                owners.push(Owner { board: board.clone(), id: s("id"), title: s("title"), status: s("status"), created: s("createdAt"), open_in: open_in(tk), sessions });
            }
        }
        // Older tickets first: a branched ticket's copied messages are found in the ticket they were written in.
        owners.sort_by(|a, b| a.created.cmp(&b.created));
        let (ready, done_due) = {
            let st = self.state.lock();
            (st.ready, !st.ready || now - st.last_done >= DONE_EVERY_MS)
        };
        let owned: HashSet<&str> = owners.iter().flat_map(|o| o.sessions.iter().map(String::as_str)).collect();
        let todo: Vec<String> = owners
            .iter()
            .filter(|o| done_due || o.status != "done")
            .flat_map(|o| o.sessions.iter().cloned())
            .collect();
        for sid in &todo {
            self.look(sid, now);
        }
        let mut st = self.state.lock();
        // Chats of deleted tickets leave the index (and their saved files go below).
        // (Not when no ticket was listed at all: a board that failed to list mustn't throw the saved index away.)
        let gone: Vec<String> = if ready && !owners.is_empty() { st.sessions.keys().filter(|k| !owned.contains(k.as_str())).cloned().collect() } else { vec![] };
        for k in &gone {
            st.sessions.remove(k);
        }
        st.owners = Arc::new(owners);
        st.ready = true;
        if done_due {
            st.last_done = now;
        }
        drop(st);
        for k in gone {
            if let Some(f) = self.saved_file(&k) {
                let _ = std::fs::remove_file(f);
            }
        }
    }

    /// Indexes one session again when its transcript changed.
    fn look(&self, sid: &str, now: f64) {
        let Some(f) = self.cache.file(sid) else { return };
        let Ok(meta) = std::fs::metadata(&f) else { return };
        let v = version(&meta);
        let known = {
            let st = self.state.lock();
            st.sessions.get(sid).map(|s| (s.v == v, s.at))
        };
        if let Some((same, at)) = known {
            if same {
                return;
            }
            // A run is writing to it: once a minute is enough.
            if now - mtime_ms(&meta) < ACTIVE_MS && now - at < ACTIVE_EVERY_MS {
                return;
            }
        }
        // A chat the cache already holds (open or running) is read from there: only what it gained is parsed.
        let msgs = match known {
            Some(_) => self.cache.parsed_own(sid).map(|p| messages(&p.entries)),
            None => self.parse_cold(&f),
        };
        let Some(msgs) = msgs else { return };
        self.save(sid, &v, &msgs);
        self.state.lock().sessions.insert(sid.to_string(), Session { v, at: now, msgs: Arc::new(msgs) });
    }

    /// Whether a pass runs now.
    pub fn busy(&self) -> bool {
        self.pass.is_locked()
    }

    /// Whether the first pass is still going.
    pub fn indexing(&self) -> bool {
        !self.state.lock().ready
    }

    /// Messages with every word of `q`, newest first, at most `limit` (PER_TICKET a ticket), and how many there are.
    pub fn search(&self, q: &str, limit: usize) -> (Vec<Hit>, usize) {
        let ws = words(q);
        if ws.is_empty() {
            return (vec![], 0);
        }
        let limit = limit.clamp(1, MAX_LIMIT);
        let Some(re) = ws.iter().map(|w| Word::new(w)).collect::<Option<Vec<Word>>>() else { return (vec![], 0) };
        // Copied out under the lock, scanned outside it.
        let (owners, sessions) = {
            let st = self.state.lock();
            let sessions: HashMap<String, Arc<Vec<Msg>>> = st.sessions.iter().map(|(k, s)| (k.clone(), s.msgs.clone())).collect();
            (st.owners.clone(), sessions)
        };
        let mut seen = HashSet::new();
        let mut found: Vec<(&Owner, &Msg, usize)> = Vec::new();
        for o in owners.iter() {
            for sid in &o.sessions {
                let Some(msgs) = sessions.get(sid) else { continue };
                for m in msgs.iter() {
                    let mut first = None;
                    if !re.iter().all(|r| r.find(&m.text).inspect(|at| first = Some(first.map_or(*at, |f: usize| f.min(*at)))).is_some()) {
                        continue;
                    }
                    if !seen.insert(m.uuid.as_str()) {
                        continue;
                    }
                    found.push((o, m, first.unwrap_or(0)));
                }
            }
        }
        let total = found.len();
        found.sort_by(|a, b| b.1.at.cmp(&a.1.at));
        let mut per: HashMap<(&str, &str), usize> = HashMap::new();
        let mut hits = Vec::new();
        for (o, m, at) in found {
            let n = per.entry((o.board.as_str(), o.id.as_str())).or_default();
            if *n >= PER_TICKET {
                continue;
            }
            *n += 1;
            hits.push(Hit {
                board: o.board.clone(),
                ticket_id: o.id.clone(),
                title: o.title.clone(),
                status: o.status.clone(),
                open_in: o.open_in.clone(),
                uuid: m.uuid.clone(),
                at: m.at.clone(),
                who: if m.user { "you" } else { "claude" },
                snippet: snippet(&m.text, if re.len() == 1 { at } else { closest(&m.text, &re) }),
            });
            if hits.len() >= limit {
                break;
            }
        }
        (hits, total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(text: &str) -> Value {
        json!({ "uuid": "u1", "role": "assistant", "kind": "text", "text": text, "at": "2026-12-01T00:00:00Z" })
    }

    #[test]
    fn keeps_user_and_claude_messages_only() {
        let entries = vec![
            json!({ "uuid": "a", "role": "user", "kind": "text", "text": "hello there<ckanban-context>secret run rules</ckanban-context>", "at": "1" }),
            json!({ "uuid": "b", "role": "assistant", "kind": "text", "text": "a reply", "at": "2" }),
            json!({ "uuid": "c", "role": "assistant", "kind": "tool", "text": "Bash ls", "at": "3" }),
            json!({ "uuid": "d", "role": "assistant", "kind": "text", "text": "/cost output", "commandOutput": true, "at": "4" }),
            json!({ "uuid": "e", "role": "user", "kind": "text", "text": "from a ticket", "peer": { "ticketId": "t_1", "dir": "in" }, "at": "5" }),
            json!({ "uuid": "f", "role": "assistant", "kind": "board", "text": "Fresh chat", "at": "6" }),
            json!({ "uuid": "g", "role": "user", "kind": "text", "text": "Huddle digest", "huddleId": "h1", "at": "7" }),
        ];
        let m = messages(&entries);
        assert_eq!(m.iter().map(|m| m.uuid.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(m[0].text, "hello there");
        assert!(m[0].user && !m[1].user);
        assert!(messages(&[msg("   ")]).is_empty());
    }

    #[test]
    fn the_hidden_result_line_is_left_out_of_new_text_and_of_saved_files() {
        let line = r#"CKANBAN_RESULT: {"status":"done","summary":"Status page built"}"#;
        let m = messages(&[msg(&format!("The page is built.\n\n{line}")), msg(line)]);
        assert_eq!(m.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["The page is built."]);
        // What the user typed is shown whole, so it is found whole.
        let typed = format!("What does this line mean?\n{line}");
        let m = messages(&[json!({ "uuid": "u", "role": "user", "kind": "text", "text": typed, "at": "1" })]);
        assert_eq!(m.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), [typed.as_str()]);
        // A file an older version saved, in the same format.
        let d = tempfile::tempdir().unwrap();
        let saved = json!({ "format": 1, "v": "1:1", "msgs": [
            { "uuid": "a", "at": "1", "user": false, "text": format!("The page is built.\n\n{line}") },
            { "uuid": "b", "at": "2", "user": false, "text": line },
            { "uuid": "c", "at": "3", "user": true, "text": "  as it was" },
            { "uuid": "d", "at": "4", "user": true, "text": format!("What does this line mean?\n{line}") },
        ] });
        std::fs::write(d.path().join("s1.json"), saved.to_string()).unwrap();
        let files = crate::provider::claude_files(Some(d.path()));
        let cache = SessionCache::with_files(files.clone(), None, Arc::new(|| 0.0), Arc::new(|s: &str| s.to_string()));
        let ix = ChatIndex::new(files, cache, Some(d.path().to_path_buf()));
        ix.load();
        let st = ix.state.lock();
        let s = &st.sessions["s1"];
        assert_eq!(s.msgs.iter().map(|m| (m.uuid.as_str(), m.text.as_str())).collect::<Vec<_>>(), [("a", "The page is built."), ("c", "  as it was"), ("d", typed.as_str())]);
        assert_eq!(s.v, "1:1", "its chat isn't parsed again");
    }

    #[test]
    fn words_match_at_word_starts_in_any_order_and_case() {
        let w = Word::new("index").unwrap();
        assert_eq!(w.find("An SQLite Index here"), Some(10));
        assert_eq!(w.find("reindex"), None);
        assert_eq!(w.find("reindex, indexes"), Some(9));
        assert_eq!(Word::new("#12").unwrap().find("see PR#12"), Some(6));
        assert_eq!(Word::new("ü").unwrap().find("über"), Some(0));
        assert_eq!(words(&"x".repeat(100_000))[0].len(), 64);
        assert_eq!(words("  SQLite  index sqlite \"quoted\" "), ["sqlite", "index", "quoted"]);
    }

    #[test]
    fn a_chinese_word_is_found_inside_a_sentence() {
        let text = "普通手把也包了";
        assert_eq!(Word::new("手把").unwrap().find(text), text.find("手把"));
        assert_eq!(Word::new("柜").unwrap().find("A4柜"), Some(2));
        // The typed word's first character decides; English words still start a word.
        assert_eq!(Word::new("把A").unwrap().find("手把A4"), Some(3));
        assert_eq!(Word::new("dex").unwrap().find("index 手把"), None);
        assert_eq!(Word::new("plywood").unwrap().find("用plywood做"), None);
    }

    #[test]
    fn snippet_cuts_around_the_hit() {
        let long = format!("{} needle {}", "a ".repeat(200), "b ".repeat(200));
        let at = long.find("needle").unwrap();
        let s = snippet(&long, at);
        assert!(s.starts_with('…') && s.ends_with('…') && s.contains("needle"), "{s}");
        assert!(s.chars().count() <= SNIPPET_CHARS + 2);
        assert_eq!(snippet("short\n\ntext", 0), "short text");
        assert_eq!(snippet("keep an **SQLite index** in `db.rs`", 0), "keep an SQLite index in db.rs");
    }

    fn index_with(sessions: Vec<(&str, Vec<Msg>)>, owners: Vec<Owner>) -> Arc<ChatIndex> {
        let dir = tempfile::tempdir().unwrap();
        let files = crate::provider::claude_files(Some(dir.path()));
        let cache = SessionCache::with_files(files.clone(), None, Arc::new(|| 0.0), Arc::new(|s: &str| s.to_string()));
        let ix = ChatIndex::new(files, cache, None);
        {
            let mut st = ix.state.lock();
            for (sid, msgs) in sessions {
                st.sessions.insert(sid.into(), Session { v: String::new(), at: 0.0, msgs: Arc::new(msgs) });
            }
            st.owners = Arc::new(owners);
            st.ready = true;
        }
        ix
    }

    fn m(uuid: &str, at: &str, text: &str) -> Msg {
        Msg { uuid: uuid.into(), at: at.into(), user: false, text: text.into() }
    }

    fn owner(board: &str, id: &str, sessions: &[&str]) -> Owner {
        Owner { board: board.into(), id: id.into(), title: format!("T {id}"), status: "done".into(), created: id.into(), open_in: None, sessions: sessions.iter().map(|s| s.to_string()).collect() }
    }

    #[test]
    fn snippets_start_near_the_shortest_complete_match() {
        for (early, query, close) in [
            ("It was late.", "bakeries do it", "bakeries do it"),
            ("The first", "reloads the page", "reloads the page"),
            ("round one", "one older one", "older one"),
            ("看见", "见 店", "新店见"),
        ] {
            let text = format!("{early} {} {close} {} second {close}", "extra ".repeat(100), "extra ".repeat(100));
            let ix = index_with(vec![("s", vec![m("a", "1", &text)])], vec![owner("b", "t", &["s"])]);
            let snippet = &ix.search(query, 1).0[0].snippet;
            assert!(snippet.contains(close) && !snippet.contains("second"), "{snippet}");
        }
    }

    #[test]
    fn search_finds_every_word_newest_first_a_few_per_ticket() {
        let ix = index_with(
            vec![
                ("s1", vec![m("a", "2026-01-01", "keep an sqlite index"), m("b", "2026-01-03", "Index in SQLite, again"), m("c", "2026-01-04", "sqlite only"), m("d", "2026-01-05", "index sqlite three")]),
                ("s2", vec![m("e", "2026-01-02", "sqlite indexes elsewhere")]),
                // A branched ticket's copy of message "a": found once, in the older ticket.
                ("s3", vec![m("a", "2026-01-01", "keep an sqlite index")]),
            ],
            vec![owner("kanban", "t_1", &["s1"]), owner("other", "t_2", &["s2"]), owner("kanban", "t_3", &["s3"])],
        );
        let (hits, total) = ix.search("SQLite index", 10);
        assert_eq!(total, 4);
        let got: Vec<(&str, &str)> = hits.iter().map(|h| (h.ticket_id.as_str(), h.uuid.as_str())).collect();
        assert_eq!(got, [("t_1", "d"), ("t_1", "b"), ("t_2", "e")]);
        assert_eq!(hits[2].board, "other");
        assert_eq!(hits[0].who, "claude");
        assert_eq!(ix.search("sqlite index", 1).0.len(), 1);
        assert!(ix.search("   ", 5).0.is_empty());
        assert_eq!(ix.search("nothing-like-this", 5).1, 0);
    }

    #[test]
    fn pass_indexes_saves_and_drops_deleted_tickets() {
        let home = tempfile::tempdir().unwrap();
        let projects = home.path().join("projects");
        let folder = projects.join("-tmp-proj");
        std::fs::create_dir_all(&folder).unwrap();
        let line = |uuid: &str, role: &str, text: &str| {
            json!({ "type": role, "uuid": uuid, "timestamp": "2026-12-01T10:00:00.000Z", "sessionId": "s-1",
                "message": { "role": role, "content": [{ "type": "text", "text": text }] } })
            .to_string()
        };
        let body = [line("u1", "user", "where is the needle"), line("u2", "assistant", "The needle is in the haystack")].join("\n") + "\n";
        std::fs::write(folder.join("s-1.jsonl"), body).unwrap();
        let files = crate::provider::claude_files(Some(&projects));
        let cache = SessionCache::with_files(files.clone(), None, Arc::new(ckanban_core::time::now_ms), Arc::new(|s: &str| s.to_string()));
        let saved = home.path().join(INDEX_DIR);
        let ix = ChatIndex::new(files.clone(), cache.clone(), Some(saved.clone()));
        let tk = |v: Value| Arc::new(Tk::from_json(serde_json::from_value::<super::super::Obj>(v).unwrap(), false));
        let tickets = Arc::new(Mutex::new(vec![
            tk(json!({ "id": "t_2", "title": "No transcript", "status": "backlog", "sessionId": "s-2" })),
            tk(json!({ "id": "t_1", "title": "Find it", "status": "done", "sessionId": "s-1", "tool": true, "parentId": "t_2" })),
        ]));
        let t2 = tickets.clone();
        let list: Lister = Arc::new(move || vec![("kanban".to_string(), t2.lock().clone())]);
        ix.pass(&list);
        let (hits, total) = ix.search("needle haystack", 5);
        assert_eq!(total, 1, "{hits:?}");
        assert_eq!((hits[0].uuid.as_str(), hits[0].who, hits[0].title.as_str()), ("u2", "claude", "Find it"));
        // A task without a card of its own opens in its main ticket's chat.
        assert_eq!(hits[0].open_in.as_deref(), Some("t_2"));
        assert!(saved.join("s-1.json").exists());
        // A restart reads the saved file in instead of parsing again.
        let again = ChatIndex::new(files, cache, Some(saved.clone()));
        again.load();
        assert_eq!(again.state.lock().sessions.get("s-1").map(|s| s.msgs.len()), Some(2));
        // The ticket is deleted: its chat leaves the index and the saved file goes.
        tickets.lock().retain(|t| t.id != "t_1");
        ix.pass(&list);
        assert_eq!(ix.search("needle", 5).1, 0);
        assert!(!saved.join("s-1.json").exists());
    }
}

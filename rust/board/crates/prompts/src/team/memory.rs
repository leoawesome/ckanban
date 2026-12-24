//! What the teammates remember: one memory per board that every teammate gets, and one for all boards.
//!
//! - Rules say how to work and are always in the prompt in full: the board's `profiles/<slug>/learned-rules.md`, and
//!   `<home>/huddle-notes/_all.md` for all boards (`notes.rs`).
//! - Facts say what is true and are in the prompt by title only: `memory-facts.json` beside each (`facts.rs`). A run
//!   opens one with `open`.
//! - Claude's own memory of the project is shown and opened too, and never written.
//!
//! `for_run` is the one place that gives it to a run. `change` is the one place that changes it: it writes the change
//! to `learned/changes.json` first, with what Undo needs, then the files. Until Dec 2026 each teammate also had lines
//! of its own; `move_own` makes them facts once.
//!
//! Every call here blocks on a few small files: run it off the async runtime.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

use ckanban_core::DataDir;
use ckanban_core::datafile::{Layout, Replace, write_text};
use ckanban_core::layout::Level as FileLevel;
use parking_lot::{ReentrantMutex, ReentrantMutexGuard};
use serde_json::{Map, Value, json};

use super::asks::asks_first;
use super::facts::{self, Fact};
use super::layers::Level;
use super::notes::{self, ALL_ROLES, Note, Scope, note_key, note_role, note_text, parse_notes};
use super::store::{Fail, Team};
use crate::prompts::js;

/// The learner's name for the board's own file: never a teammate's (`note_role` refuses it), so one called "rules" has
/// files of its own.
pub const RULES: &str = "_rules";
/// The most rules a board (or all boards together) may have, and how many of each reach a run, newest first.
pub const RULES_CAP: usize = 30;
/// How many the clean-up aims for.
pub const RULES_AIM: usize = 20;
/// A rule's text, whoever writes it. A longer one is refused with this number, never cut. Older, longer lines stay
/// until the clean-up shortens them.
pub const RULE_MAX: usize = notes::LESSON_MAX;
/// Changes kept in the log.
pub const CHANGES_CAP: usize = 500;
/// The topic of a rule that became a fact because there were too many rules.
const OLDER_RULES: &str = "Older rules";
/// A deleted teammate's own lines are kept this long.
pub const ASIDE_DAYS: f64 = 30.0;
const DAY: f64 = 86_400_000.0;

static FILES: ReentrantMutex<()> = ReentrantMutex::new(());

/// One change at a time to the memory files, across the whole process. Held over a read and the write that follows,
/// never across an `.await`. A thread that has it may take it again.
pub fn lock() -> ReentrantMutexGuard<'static, ()> {
    FILES.lock()
}

// ---- the files ----

/// Whether these lines are in the board's own file.
pub fn in_board_file(role: &str, scope: Scope) -> bool {
    role == RULES || (role == ALL_ROLES && scope == Scope::Repo)
}

/// The file with a scope's rules (`_all`), or a single teammate's lines from before they were shared.
pub fn file(dir: &DataDir, slug: &str, role: &str, scope: Scope) -> PathBuf {
    if in_board_file(role, scope) {
        return dir.learned_rules(slug);
    }
    dir.huddle_notes(if scope == Scope::General { FileLevel::Global } else { FileLevel::Board(slug) }, role)
}

/// The file's whole text.
pub fn to_text(role: &str, scope: Scope, ns: &[Note]) -> String {
    if in_board_file(role, scope) { notes::serialize_rules(ns) } else { notes::serialize_notes(role, scope, ns) }
}

/// None: no file. An error for one that can't be read, so nobody writes over lines they didn't see.
pub fn read(path: &Path) -> io::Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// A file's lines, newest first (none when it can't be read).
pub fn lines(dir: &DataDir, slug: &str, role: &str, scope: Scope) -> Vec<Note> {
    read(&file(dir, slug, role, scope)).ok().flatten().map(|t| every_line(&t)).unwrap_or_default()
}

fn valid_name(n: &str) -> bool {
    n != ALL_ROLES && note_role(Some(&Value::from(n))).is_some()
}

/// Puts a line in a newest-first list by its date: after the lines of the same day, before the first older one; one
/// without a date goes last. The others keep their order.
pub fn add_by_date(list: &mut Vec<Note>, n: Note) {
    let at = n.date.as_deref().and_then(|d| list.iter().position(|x| x.date.as_deref().unwrap_or("") < d)).unwrap_or(list.len());
    list.insert(at, n);
}

// ---- the log of changes ----

fn changes_file(dir: &DataDir) -> PathBuf {
    dir.root.join("learned").join("changes.json")
}

/// Every change kept, oldest first; only to show (none when the file can't be read). A change uses `changes_to_add`.
pub fn changes(dir: &DataDir) -> Vec<Value> {
    read(&changes_file(dir)).ok().flatten().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// The log for a write that replaces it: it has the only copy of what was removed or merged. A file that can't be read
/// is an error; a damaged one is first put aside as `changes.unreadable-<time>-<id>.json`.
fn changes_to_add(dir: &DataDir) -> io::Result<Vec<Value>> {
    let path = changes_file(dir);
    let bytes = match std::fs::read(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r?,
    };
    if let Ok(list) = serde_json::from_slice(&bytes) {
        return Ok(list);
    }
    let at = ckanban_core::time::iso(ckanban_core::time::now_ms()).replace(':', "-");
    let aside = path.with_file_name(format!("changes.unreadable-{at}-{}.json", ckanban_core::atomic::new_id()));
    std::fs::rename(&path, &aside)?;
    eprintln!("[memory] {} can't be read; it is kept as {}", path.display(), aside.display());
    Ok(Vec::new())
}

pub fn write_changes(dir: &DataDir, cs: &[Value]) -> io::Result<()> {
    let from = cs.len().saturating_sub(CHANGES_CAP);
    let text = ckanban_core::datafile::to_text(&Value::Array(cs[from..].to_vec()), Layout::Indent(2));
    write_text(&changes_file(dir), format!("{text}\n").as_bytes(), Replace::Atomic, false)
}

/// Adds something to the log that changed no file (two rules that clash).
pub fn log(dir: &DataDir, about: Value) -> io::Result<()> {
    let _l = lock();
    let mut all = changes_to_add(dir)?;
    all.push(about);
    write_changes(dir, &all)
}

// ---- one change ----

/// One place's memory: the board's, or all boards'.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shelf {
    pub rules: Vec<Note>,
    pub facts: Vec<Fact>,
    /// The rules file as it is on disk.
    raw: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Memory {
    pub board: Shelf,
    pub all: Shelf,
}

impl Memory {
    pub fn at(&self, s: Scope) -> &Shelf {
        if s == Scope::Repo { &self.board } else { &self.all }
    }
    pub fn at_mut(&mut self, s: Scope) -> &mut Shelf {
        if s == Scope::Repo { &mut self.board } else { &mut self.all }
    }
}

pub fn load(dir: &DataDir, slug: &str) -> io::Result<Memory> {
    let shelf = |scope: Scope| -> io::Result<Shelf> {
        let raw = read(&file(dir, slug, ALL_ROLES, scope))?;
        Ok(Shelf { rules: raw.as_deref().map(every_line).unwrap_or_default(), facts: facts::read(&facts::file(dir, slug, scope))?, raw })
    };
    let _l = lock();
    Ok(Memory { board: shelf(Scope::Repo)?, all: shelf(Scope::General)? })
}

/// A rule becomes a fact: its words and where it came from stay.
pub fn rule_to_fact(n: &Note, topic: &str, title: &str) -> Fact {
    Fact::from_note(n, topic, title, &n.text)
}

/// Rules over the most a shelf may have become facts, the oldest first; rules about asking first, the user's own words
/// and the newest rule go last. Their titles.
fn make_room(s: &mut Shelf) -> Vec<String> {
    let mut out = Vec::new();
    while s.rules.len() > RULES_CAP {
        let oldest = |may: &dyn Fn(&Note) -> bool| s.rules.iter().rposition(may).filter(|i| *i > 0);
        let theirs = |n: &Note| n.by != "you" || n.older;
        let at = oldest(&|n| theirs(n) && !asks_first(&n.text)).or_else(|| oldest(&|n| !asks_first(&n.text))).or_else(|| oldest(&theirs)).unwrap_or(s.rules.len() - 1);
        let f = rule_to_fact(&s.rules.remove(at), OLDER_RULES, "");
        out.push(f.title.clone());
        facts::add_by_date(&mut s.facts, f);
    }
    out
}

/// What `change` did.
pub struct Changed<T> {
    pub value: T,
    /// The logged change, None when nothing changed.
    pub change: Option<Value>,
    /// Rules that became facts to make room.
    pub moved: Vec<String>,
}

fn broken(e: io::Error) -> Fail {
    Fail::new(500, format!("couldn't change the memory: {e}"))
}

enum Write {
    Rules(PathBuf, String),
    Facts(PathBuf, Vec<Fact>),
}

impl Write {
    fn go(&self) -> io::Result<()> {
        match self {
            Write::Rules(p, t) => write_text(p, t.as_bytes(), Replace::Atomic, false),
            Write::Facts(p, f) => facts::write(p, f),
        }
    }
}

/// Changes a board's memory and the one for all boards with `f`, and logs it. `about` is the change as the log keeps it
/// (`kind`, `text`, `old`, `why`...); its id, time, board and edits are filled in here. The log is written before the
/// first file, with everything as it was, so Undo has the old lines whatever happens next. A file that can't be written
/// ends it: the log keeps only what was done.
pub fn change<T>(dir: &DataDir, slug: &str, about: Value, f: impl FnOnce(&mut Memory) -> Result<T, Fail>) -> Result<Changed<T>, Fail> {
    let _l = lock();
    let was = load(dir, slug).map_err(broken)?;
    let mut now = was.clone();
    let value = f(&mut now)?;
    let mut moved = Vec::new();
    // Each with when it is written: 0 a file that only gains lines, 1 one that gains and loses some, 2 one that only
    // loses some. A stop between two leaves a line that moved in both files, never in neither, also between two boards.
    let mut writes: Vec<(u8, Write, Value)> = Vec::new();
    let order = |gains: bool, loses: bool| if !gains { 2 } else { u8::from(loses) };
    for scope in [Scope::Repo, Scope::General] {
        let (a, b) = (was.at(scope), now.at_mut(scope));
        if b.rules.len() > a.rules.len() {
            moved.extend(make_room(b));
        }
        let role = if scope == Scope::Repo { "rules" } else { ALL_ROLES };
        if a.rules != b.rules {
            let path = file(dir, slug, ALL_ROLES, scope);
            let text = to_text(ALL_ROLES, scope, &b.rules);
            let edit = json!({ "file": path.to_string_lossy(), "role": role, "scope": scope.name(), "slug": slug, "before": a.raw, "after": text });
            let has = |l: &[Note], n: &Note| l.iter().any(|x| x.text == n.text);
            writes.push((order(b.rules.iter().any(|n| !has(&a.rules, n)), a.rules.iter().any(|n| !has(&b.rules, n))), Write::Rules(path, text), edit));
        }
        if let Some((before, after)) = facts::diff(&a.facts, &b.facts) {
            // No `file` here: a version from before facts would take it for a rules file, and its Undo would remove it.
            let edit = json!({ "role": "facts", "scope": scope.name(), "slug": slug, "before": before, "after": after });
            writes.push((order(!after.is_empty(), false), Write::Facts(facts::file(dir, slug, scope), b.facts.clone()), edit));
        }
    }
    writes.sort_by_key(|(n, _, _)| *n);
    if writes.is_empty() {
        return Ok(Changed { value, change: None, moved });
    }
    let edits: Vec<Value> = writes.iter().map(|(_, _, e)| e.clone()).collect();
    let everywhere = edits.iter().all(|e| e["scope"] == "general");
    let mut c = Map::new();
    let given = |k: &str| about.get(k).cloned().filter(|v| !v.is_null());
    c.insert("id".into(), given("id").unwrap_or_else(|| ckanban_core::atomic::new_id().into()));
    c.insert("at".into(), given("at").unwrap_or_else(|| ckanban_core::time::iso(ckanban_core::time::now_ms()).into()));
    c.insert("kind".into(), Value::Null);
    c.insert("slug".into(), if everywhere { Value::Null } else { slug.into() });
    c.insert("edits".into(), edits.clone().into());
    for (k, v) in about.as_object().into_iter().flatten() {
        if !matches!(k.as_str(), "id" | "at" | "slug" | "edits") {
            c.insert(k.clone(), v.clone());
        }
    }
    if !moved.is_empty() {
        c.insert("moved".into(), json!(moved));
    }
    let c = Value::Object(c);
    let mut log = changes_to_add(dir).map_err(broken)?;
    log.push(c.clone());
    write_changes(dir, &log).map_err(broken)?;
    for (done, (_, w, _)) in writes.iter().enumerate() {
        if let Err(e) = w.go() {
            let mut log = changes(dir);
            if done == 0 {
                log.retain(|x| x["id"] != c["id"]);
            } else if let Some(x) = log.iter_mut().find(|x| x["id"] == c["id"]) {
                x["edits"] = json!(edits[..done]);
            }
            let _ = write_changes(dir, &log);
            return Err(broken(e));
        }
    }
    Ok(Changed { value, change: Some(c), moved })
}

/// A shelf with too many rules (after an undo, or a clean-up that couldn't bring it down) gets back to the most it may
/// have, as a change of its own. Whether it had to.
pub fn keep_cap(dir: &DataDir, slug: &str) -> Result<bool, Fail> {
    let about = json!({ "kind": "moved", "text": "", "old": [], "why": "There were more than 30 rules, so the oldest ones are facts now." });
    let c = change(dir, slug, about, |m| {
        let mut out = make_room(&mut m.board);
        out.extend(make_room(&mut m.all));
        Ok(!out.is_empty())
    })?;
    Ok(c.value)
}

// ---- the move into the board's file ----

/// Every line of a file as notes: a hand-written line that isn't "- text" becomes one too, so none is lost when the file
/// is written again.
pub fn every_line(md: &str) -> Vec<Note> {
    let ours = |l: &str| l.starts_with("# Huddle notes:") || l == "# Lessons learned on this board" || (l.starts_with("<!--") && l.ends_with("-->"));
    md.lines()
        .filter_map(|l| {
            let t = l.trim();
            if t.is_empty() || ours(t) {
                return None;
            }
            parse_notes(l).into_iter().next().or_else(|| {
                let t = if t.starts_with('#') { t.trim_start_matches('#').strip_prefix(' ').unwrap_or(t) } else { t };
                let text = note_text(t.trim_start_matches(['-', '*', '+', ' ']));
                (!text.is_empty()).then(|| Note { text, by: "you".into(), older: true, ..Default::default() })
            })
        })
        .collect()
}

/// Moves a board's own `huddle-notes/_all.md` into its `learned-rules.md`, each line by its date and only if the board's
/// file doesn't say it yet. First both files are copied to `profiles/<slug>/memory-backup/<time>/` (`_all.md` last: a
/// folder with it is a whole backup); the old file is removed only after the merged one is written. Stopped anywhere,
/// the next call finishes it; with no old file there is nothing to do. How many lines were added.
pub fn move_shared(dir: &DataDir, slug: &str) -> io::Result<usize> {
    let _l = lock();
    let old = dir.huddle_notes(FileLevel::Board(slug), ALL_ROLES);
    let Some(from) = read(&old)? else { return Ok(0) };
    let to = dir.learned_rules(slug);
    let have = read(&to)?;
    let backups = dir.profile_dir(slug).join("memory-backup");
    let kept = std::fs::read_dir(&backups).map(|rd| rd.flatten().any(|e| std::fs::read_to_string(e.path().join("_all.md")).is_ok_and(|t| t == from))).unwrap_or(false);
    if !kept {
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms()).replace(':', "-");
        let b = backups.join(format!("{at}-{}", ckanban_core::atomic::new_id()));
        if let Some(t) = &have {
            write_text(&b.join("learned-rules.md"), t.as_bytes(), Replace::Atomic, false)?;
        }
        write_text(&b.join("_all.md"), from.as_bytes(), Replace::Atomic, false)?;
    }
    let mut out = have.as_deref().map(every_line).unwrap_or_default();
    let mut keys: HashSet<String> = out.iter().map(|n| note_key(&n.text)).collect();
    let mut added = 0;
    for mut n in every_line(&from) {
        if !keys.insert(note_key(&n.text)) {
            continue;
        }
        // Until now every meeting seat got it, so every run does.
        n.replies = n.replies.or(Some(false));
        add_by_date(&mut out, n);
        added += 1;
    }
    if added > 0 {
        write_text(&to, notes::serialize_rules(&out).as_bytes(), Replace::Atomic, false)?;
    }
    std::fs::remove_file(&old)?;
    Ok(added)
}

/// `move_shared` for every board, then `move_own`, as the daemon does at its start.
pub fn move_all(dir: &DataDir) {
    for p in dir.list_profiles().unwrap_or_default() {
        let Some(slug) = p.slug() else { continue };
        match move_shared(dir, slug) {
            Ok(0) => {}
            Ok(n) => eprintln!("[memory] {slug}: {n} lines of Notes for all moved into the board's file"),
            Err(e) => eprintln!("[memory] {slug}: couldn't move Notes for all into the board's file (they stay where they are): {e}"),
        }
    }
    match move_own(dir) {
        0 => {}
        n => eprintln!("[memory] {n} lines that only one teammate had are facts for every teammate now"),
    }
}

// ---- each teammate's own lines, once ----

/// A page's text as separate notes: each list line, and each paragraph of other text.
fn blocks(text: &str) -> Vec<Note> {
    let mut out: Vec<Note> = Vec::new();
    let mut para: Vec<&str> = Vec::new();
    let end = |para: &mut Vec<&str>, out: &mut Vec<Note>| {
        let t = facts::clean_text(&para.join("\n"));
        if !t.is_empty() {
            out.push(Note { text: t, by: "you".into(), older: true, ..Default::default() });
        }
        para.clear();
    };
    // A heading belongs to what stands under it.
    let mut heading = false;
    for l in text.lines() {
        let t = l.trim();
        let note = parse_notes(t).into_iter().next();
        let title = t.trim_start_matches('#').strip_prefix(' ').filter(|_| t.starts_with('#'));
        if t.is_empty() && heading {
            continue;
        }
        let plain = !(t.is_empty() || note.is_some() || (t.starts_with("<!--") && t.ends_with("-->")));
        if !plain || title.is_some() {
            end(&mut para, &mut out);
            out.extend(note);
        }
        if plain {
            para.push(title.unwrap_or(l));
        }
        heading = title.is_some();
    }
    end(&mut para, &mut out);
    out
}

/// One file with lines only one teammate got: they become facts of `scope`, then the file goes to the backup folder
/// (a rename). The facts' ids come from their words, so a stop between the two adds none twice.
fn move_one(dir: &DataDir, slug: &str, scope: Scope, from: &Path, keep_as: &Path, who: &str, notes: Vec<Note>) -> io::Result<usize> {
    let path = facts::file(dir, slug, scope);
    let mut have = facts::read(&path)?;
    let mut added = 0;
    for n in notes {
        let id = format!("f_{}", &crate::chat::sha256::hex(format!("{who}\n{}", note_key(&n.text)).as_bytes())[..12]);
        let f = Fact { id, ..Fact::from_note(&n, OWN_LINES, "", &n.text) };
        if f.text.is_empty() || have.iter().any(|x| x.id == f.id || facts::same(x, &f)) {
            continue;
        }
        facts::add_by_date(&mut have, f);
        added += 1;
    }
    if added > 0 {
        facts::write(&path, &have)?;
    }
    if let Some(d) = keep_as.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::rename(from, keep_as)?;
    Ok(added)
}

/// The topic of lines that only one teammate had; the next clean-up gives them a better one.
pub const OWN_LINES: &str = "Learned by one teammate";

/// Everything only one teammate remembered becomes facts every teammate can open: the `huddle-notes/<name>.md` files
/// and the Memory pages of `bots-v1`. The files themselves go to `memory-backup/<time>/`. Runs at every start; with
/// nothing left to move it does nothing.
pub fn move_own(dir: &DataDir) -> usize {
    let _l = lock();
    let at = format!("{}-{}", ckanban_core::time::iso(ckanban_core::time::now_ms()).replace(':', "-"), ckanban_core::atomic::new_id());
    let backup = dir.root.join("memory-backup").join(at);
    let boards: Vec<String> = dir.list_profiles().unwrap_or_default().iter().filter_map(|p| p.slug().map(String::from)).collect();
    let mut todo: Vec<(String, Scope, PathBuf, PathBuf, String)> = Vec::new();
    let mut roles = |slug: &str, scope: Scope| {
        let folder = file(dir, slug, "x", scope);
        let Some(rd) = folder.parent().and_then(|d| std::fs::read_dir(d).ok()) else { return };
        for e in rd.flatten() {
            let Ok(f) = e.file_name().into_string() else { continue };
            let Some(name) = f.strip_suffix(".md").filter(|n| *n != ALL_ROLES) else { continue };
            let to = if scope == Scope::General { backup.join("huddle-notes").join(&f) } else { backup.join("profiles").join(slug).join("huddle-notes").join(&f) };
            todo.push((slug.to_string(), scope, e.path(), to, name.to_string()));
        }
    };
    roles("", Scope::General);
    for b in &boards {
        roles(b, Scope::Repo);
    }
    let bots = dir.root.join("bots-v1").join("active");
    for id in std::fs::read_dir(&bots).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| personal_id(n)) {
        let page = |rel: PathBuf| (bots.join(&id).join(&rel), backup.join("bots-v1").join(&id).join(&rel));
        let (from, to) = page("memory.json".into());
        todo.push((String::new(), Scope::General, from, to, id.clone()));
        for b in &boards {
            let (from, to) = page(Path::new("boards").join(b).join("memory.json"));
            todo.push((b.clone(), Scope::Repo, from, to, id.clone()));
        }
    }
    let mut n = 0;
    for (slug, scope, from, to, who) in todo {
        let r = read(&from).and_then(|t| {
            let Some(t) = t else { return Ok(0) };
            let notes = if from.extension().is_some_and(|e| e == "json") {
                let page: Value = serde_json::from_str(&t).map_err(io::Error::other)?;
                blocks(page["text"].as_str().unwrap_or(""))
            } else {
                every_line(&t)
            };
            move_one(dir, &slug, scope, &from, &to, &who, notes)
        });
        match r {
            Ok(k) => n += k,
            Err(e) => eprintln!("[memory] couldn't move {} (it stays where it is): {e}", from.display()),
        }
    }
    n
}

// ---- what a run gets ----

pub fn personal_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Who a run works as: the teammate at its desk (`desk`: `RunLoop::at_desk`), else the AI that works it, by its id
/// (`claude`): a board without teammates yet, or a name that can't have a file.
pub fn whose(desk: Option<&str>, ai: &str) -> String {
    desk.filter(|n| personal_id(n) || valid_name(n)).unwrap_or(ai).to_string()
}

/// Claude's own memory of the board's project (none for a board without a folder).
fn own_memory(dir: &DataDir, slug: &str) -> Vec<facts::Own> {
    let Some(project) = dir.profile(slug).and_then(|p| p.record.str("path").map(PathBuf::from)).filter(|p| !p.as_os_str().is_empty()) else { return Vec::new() };
    facts::own_folder(&facts::claude_projects(), &project).map(|f| facts::own_list(&f)).unwrap_or_default()
}

/// Facts by topic: the topics in order of their newest fact.
fn by_topic(all: &[Fact]) -> Vec<(&str, Vec<&Fact>)> {
    let mut out: Vec<(&str, Vec<&Fact>)> = Vec::new();
    for f in all {
        match out.iter_mut().find(|(t, _)| t.eq_ignore_ascii_case(&f.topic)) {
            Some((_, l)) => l.push(f),
            None => out.push((&f.topic, vec![f])),
        }
    }
    out
}

/// The memory of a run on a board ("" for none): the rules in full, then the titles of the facts. `ai`: what the run
/// works on. Claude reads its own memory of the project itself, so only the others get those titles. `with_user`: the
/// user talks to this run; without it the rules marked so stay out. `teammate`: whose instructions to add (its id).
pub fn for_run(dir: &DataDir, slug: &str, ai: &str, teammate: Option<&str>, with_user: bool) -> String {
    let mut seen: HashSet<String> = HashSet::new();
    let mut text = |ns: Vec<Note>, max: usize| {
        let ns = ns.into_iter().filter(|n| with_user || n.for_unattended()).take(max);
        ns.filter(|n| seen.insert(note_key(&n.text))).map(|n| format!("- {}", note_text(&n.text))).collect::<Vec<_>>()
    };
    let mut shared = text(lines(dir, slug, ALL_ROLES, Scope::Repo), RULES_CAP);
    shared.extend(text(lines(dir, slug, ALL_ROLES, Scope::General), RULES_CAP));
    // A board whose move failed still has its old file.
    if let Ok(Some(t)) = read(&dir.huddle_notes(FileLevel::Board(slug), ALL_ROLES)) {
        shared.extend(text(parse_notes(&t), RULES_CAP));
    }
    let mut parts = Vec::new();
    if !shared.is_empty() {
        parts.push(format!(
            "# Lessons learned on this board\nThe board saved these from corrections the user made and from earlier work. Follow them unless this ticket or the user says otherwise:\n{}",
            shared.join("\n")
        ));
    }
    let known: Vec<Fact> = [Scope::Repo, Scope::General].into_iter().flat_map(|s| facts::read(&facts::file(dir, slug, s)).unwrap_or_default()).collect();
    let mut titles: Vec<String> = by_topic(&known).into_iter().map(|(t, l)| format!("{t}\n{}", l.iter().map(|f| format!("- [{}] {}", f.id, f.title)).collect::<Vec<_>>().join("\n"))).collect();
    if ai != crate::provider::CLAUDE {
        let own = own_memory(dir, slug);
        if !own.is_empty() {
            let list: Vec<String> = own.iter().map(|o| format!("- [{}] {}", o.id, o.title)).collect();
            titles.push(format!("From Claude's own memory of this project (a fact above is newer when the two differ)\n{}", list.join("\n")));
        }
    }
    if !titles.is_empty() {
        parts.push(format!(
            "# Facts the board knows\nThese are only titles. When one touches your work, open it first with the ckanban tool open_memory and its id in brackets; don't guess what it says.\n\n{}",
            titles.join("\n\n")
        ));
    }
    if let Some(id) = teammate.filter(|id| personal_id(id))
        && let Ok(pages) = super::bots::Store::new(&dir.root).snapshot(id, slug)
    {
        parts.extend(Some(pages.context_for(with_user)).filter(|s| !s.is_empty()));
    }
    parts.join("\n\n")
}

// ---- opening a fact ----

/// A fact or a file of Claude's own memory, whole, by its id. `count`: an AI opened it, so it counts.
pub fn open(dir: &DataDir, slug: &str, id: &str, count: bool) -> Result<Value, Fail> {
    for scope in [Scope::Repo, Scope::General] {
        let all = facts::read(&facts::file(dir, slug, scope)).map_err(|e| Fail::new(500, format!("couldn't read the facts: {e}")))?;
        if let Some(f) = all.into_iter().find(|f| f.id == id) {
            if count {
                facts::count(dir, id);
            }
            return Ok(fact_json(&f, scope, &facts::opened(dir)));
        }
    }
    let o = own_memory(dir, slug).into_iter().find(|o| o.id == id).ok_or_else(|| Fail::new(404, "there is no fact with that id; it may have been changed or forgotten since"))?;
    let text = facts::own_text(&o).map_err(|e| Fail::new(500, format!("couldn't read it: {e}")))?;
    if count {
        facts::count(dir, &own_key(slug, id));
    }
    let mut v = own_json(&o, slug, &facts::opened(dir));
    v["text"] = text.into();
    Ok(v)
}

/// Two boards can have files of the same name.
fn own_key(slug: &str, id: &str) -> String {
    format!("{slug}/{id}")
}

// ---- the Memory page ----

/// A rule with the name the routes give it and where it is.
struct Entry {
    id: String,
    scope: Scope,
    at: usize,
    note: Note,
}

fn scope_word(s: Scope) -> &'static str {
    if s == Scope::Repo { "board" } else { "all" }
}

/// The board's rules, then the ones for all boards. A rule's id is made from its text, so it stays when others come and
/// go and is gone when the rule is changed (an edit of one that changed meanwhile finds nothing).
fn entries(m: &Memory) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    for scope in [Scope::Repo, Scope::General] {
        for (at, note) in m.at(scope).rules.iter().cloned().enumerate() {
            let base = crate::chat::sha256::hex(format!("{}\n{}", scope_word(scope), note_key(&note.text)).as_bytes())[..12].to_string();
            let mut id = base.clone();
            let mut n = 1;
            while out.iter().any(|e| e.id == id) {
                n += 1;
                id = format!("{base}-{n}");
            }
            out.push(Entry { id, scope, at, note });
        }
    }
    out
}

/// Where a line came from: `user` (they wrote it), `chat` (a teammate saved it when the user said so), `ticket` (a
/// correction), `meeting`, `teammate`, or `older` when nobody noted it down.
fn source_json(n: &Note) -> Value {
    let kind = if n.older {
        "older"
    } else if n.by == "you" {
        "user"
    } else if n.by == CHAT {
        "chat"
    } else if n.ticket.is_some() {
        "ticket"
    } else if n.huddle.is_some() {
        "meeting"
    } else if n.by == "board" {
        // The board learned it on a ticket it didn't note down then.
        "older"
    } else {
        "teammate"
    };
    json!({ "kind": kind, "by": if n.older { Value::Null } else { Value::from(n.by.clone()) }, "ticket": n.ticket, "huddle": n.huddle })
}

fn rule_json(e: &Entry) -> Value {
    json!({
        "id": e.id, "kind": "rule", "text": e.note.text, "scope": scope_word(e.scope), "source": source_json(&e.note), "date": e.note.date,
        "withUser": e.note.replies == Some(true),
    })
}

fn fact_json(f: &Fact, scope: Scope, opened: &Map<String, Value>) -> Value {
    json!({
        "id": f.id, "kind": "fact", "topic": f.topic, "title": f.title, "text": f.text, "scope": scope_word(scope), "source": source_json(&f.source()),
        "date": f.date, "opened": facts::times(opened, &f.id),
    })
}

fn own_json(o: &facts::Own, slug: &str, opened: &Map<String, Value>) -> Value {
    json!({ "id": o.id, "kind": "claude", "title": o.title, "about": o.about, "opened": facts::times(opened, &own_key(slug, &o.id)) })
}

/// `GET /memory`: the rules, the facts by topic, the titles of Claude's own memory, and the limits.
pub fn view(dir: &DataDir, slug: &str) -> Result<Value, Fail> {
    let m = load(dir, slug).map_err(|e| Fail::new(500, format!("couldn't read the memory: {e}")))?;
    let opened = facts::opened(dir);
    let facts: Vec<Value> = [Scope::Repo, Scope::General].into_iter().flat_map(|s| m.at(s).facts.iter().map(move |f| (f, s))).map(|(f, s)| fact_json(f, s, &opened)).collect();
    Ok(json!({
        "rules": entries(&m).iter().map(rule_json).collect::<Vec<_>>(), "facts": facts,
        "claude": own_memory(dir, slug).iter().map(|o| own_json(o, slug, &opened)).collect::<Vec<_>>(),
        "cap": RULES_CAP, "ruleMax": RULE_MAX, "factMax": facts::FACT_MAX, "titleMax": facts::TITLE_MAX, "topicMax": facts::TOPIC_MAX,
    }))
}

/// Who changes the memory: the user on the page, or a teammate in a run or chat.
#[derive(Clone, Debug, Default)]
pub struct Author {
    pub chat: bool,
    /// The ticket the chat is about.
    pub ticket: Option<String>,
}

/// `Note::by` of a line a teammate saved from a run or chat.
pub const CHAT: &str = "chat";

impl Author {
    fn note(&self, text: &str) -> Note {
        Note { text: text.into(), by: if self.chat { CHAT } else { "you" }.into(), date: Some(today()), ticket: self.ticket.clone(), replies: Some(false), ..Default::default() }
    }
    fn about(&self, kind: &str, text: &str, old: &[&str]) -> Value {
        json!({ "kind": kind, "text": text, "old": old, "by": if self.chat { CHAT } else { "you" }, "ticket": self.ticket })
    }
}

fn str_in<'a>(body: &'a Value, k: &str) -> Result<Option<&'a str>, Fail> {
    match body.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(Fail::new(400, format!("{k} must be text"))),
    }
}

fn over(what: &str, text: &str, max: usize, tip: &str) -> Result<(), Fail> {
    let n = js::len16(text);
    if n > max { Err(Fail::new(400, format!("{what} is {n} characters, over the limit of {max}{tip}"))) } else { Ok(()) }
}

/// A rule's text, checked: one line, at most `RULE_MAX`.
pub fn rule_text(s: &str) -> Result<String, Fail> {
    let t = note_text(s);
    if t.is_empty() {
        return Err(Fail::new(400, "the line is empty"));
    }
    over("the rule", &t, RULE_MAX, "; say it shorter, or save it as a fact")?;
    Ok(t)
}

fn fact_text(s: &str) -> Result<String, Fail> {
    let t = facts::clean_text(s);
    if t.is_empty() {
        return Err(Fail::new(400, "the fact is empty"));
    }
    over("the fact", &t, facts::FACT_MAX, "")?;
    Ok(t)
}

fn scope_in(body: &Value) -> Result<Option<Scope>, Fail> {
    match str_in(body, "scope")? {
        None => Ok(None),
        Some("board") => Ok(Some(Scope::Repo)),
        Some("all") => Ok(Some(Scope::General)),
        Some(_) => Err(Fail::new(400, "scope must be board or all")),
    }
}

/// Some(true): a rule. Some(false): a fact.
fn kind_in(body: &Value) -> Result<Option<bool>, Fail> {
    match str_in(body, "kind")? {
        None => Ok(None),
        Some("rule") => Ok(Some(true)),
        Some("fact") => Ok(Some(false)),
        Some(_) => Err(Fail::new(400, "kind must be rule or fact")),
    }
}

/// Refuses what the memory already says in the same words.
fn known(m: &Memory, text: &str) -> Result<(), Fail> {
    let k = note_key(text);
    let has = [&m.board, &m.all].iter().any(|s| s.rules.iter().any(|n| note_key(&n.text) == k) || s.facts.iter().any(|f| note_key(&f.text) == k));
    if has { Err(Fail::new(409, "that is already in the memory")) } else { Ok(()) }
}

const GONE: &str = "that line is gone or was changed meanwhile; load the list again";

/// The answer of a change: the line as it is now, the change to undo it with, and rules that became facts.
fn answer(dir: &DataDir, slug: &str, id: &str, c: Changed<()>) -> Result<Value, Fail> {
    let m = load(dir, slug).map_err(broken)?;
    let mut v = line(&m, id, &facts::opened(dir)).ok_or_else(|| Fail::new(500, "the saved line is missing"))?;
    v["changeId"] = c.change.map_or(Value::Null, |c| c["id"].clone());
    v["moved"] = json!(c.moved);
    Ok(v)
}

fn line(m: &Memory, id: &str, opened: &Map<String, Value>) -> Option<Value> {
    if let Some(e) = entries(m).iter().find(|e| e.id == id) {
        return Some(rule_json(e));
    }
    [Scope::Repo, Scope::General].into_iter().find_map(|s| m.at(s).facts.iter().find(|f| f.id == id).map(|f| fact_json(f, s, opened)))
}

/// The id a rule with this text has now.
fn rule_id(dir: &DataDir, slug: &str, scope: Scope, text: &str) -> Result<String, Fail> {
    let m = load(dir, slug).map_err(broken)?;
    let k = note_key(text);
    entries(&m).into_iter().find(|e| e.scope == scope && note_key(&e.note.text) == k).map(|e| e.id).ok_or_else(|| Fail::new(500, "the saved line is missing"))
}

/// `POST /memory`: `{kind, text, title?, topic?, scope?}`, at the top.
pub fn add(dir: &DataDir, slug: &str, body: &Value, who: &Author) -> Result<Value, Fail> {
    let _l = lock();
    let rule = kind_in(body)?.unwrap_or(true);
    let scope = scope_in(body)?.unwrap_or(Scope::Repo);
    let raw = str_in(body, "text")?.ok_or_else(|| Fail::new(400, "text is required"))?;
    if rule {
        let text = rule_text(raw)?;
        let c = change(dir, slug, who.about("added", &text, &[]), |m| {
            known(m, &text)?;
            m.at_mut(scope).rules.insert(0, who.note(&text));
            Ok(())
        })?;
        let id = rule_id(dir, slug, scope, &text)?;
        return answer(dir, slug, &id, c);
    }
    let text = fact_text(raw)?;
    let f = Fact::from_note(&who.note(&text), str_in(body, "topic")?.unwrap_or(""), str_in(body, "title")?.unwrap_or(""), &text);
    let id = f.id.clone();
    let c = change(dir, slug, who.about("added", &f.title.clone(), &[]), |m| {
        known(m, &text)?;
        m.at_mut(scope).facts.insert(0, f);
        Ok(())
    })?;
    answer(dir, slug, &id, c)
}

/// `PUT /memory/:id`: `{text?, title?, topic?, kind?, scope?}`. The line keeps its date and where it came from; with
/// another kind or scope it moves there.
pub fn edit(dir: &DataDir, slug: &str, id: &str, body: &Value, who: &Author) -> Result<Value, Fail> {
    let _l = lock();
    let (kind, scope, raw) = (kind_in(body)?, scope_in(body)?, str_in(body, "text")?);
    let (title, topic) = (str_in(body, "title")?, str_in(body, "topic")?);
    let mark = match body.get("withUser") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(Fail::new(400, "withUser must be true or false")),
    };
    if kind.is_none() && scope.is_none() && raw.is_none() && title.is_none() && topic.is_none() && mark.is_none() {
        return Err(Fail::new(400, "send what to change"));
    }
    let m = load(dir, slug).map_err(broken)?;
    let was_rule = entries(&m).into_iter().find(|e| e.id == id);
    let was_fact = [Scope::Repo, Scope::General].into_iter().find_map(|s| m.at(s).facts.iter().position(|f| f.id == id).map(|i| (s, i)));
    // What it is now, as a note, and its place.
    let (from, at, mut note) = match (&was_rule, was_fact) {
        (Some(e), _) => (e.scope, e.at, e.note.clone()),
        (None, Some((s, i))) => (s, i, m.at(s).facts[i].source()),
        _ => return Err(Fail::new(404, GONE)),
    };
    let old = was_fact.map_or_else(|| note.text.clone(), |(s, i)| m.at(s).facts[i].title.clone());
    let (to, rule) = (scope.unwrap_or(from), kind.unwrap_or(was_rule.is_some()));
    let raw = raw.unwrap_or(&note.text).to_string();
    if note_key(&raw) != note_key(&note.text) {
        // Its own words aside, the new ones must be new.
        known(&m, &raw)?;
    }
    if rule {
        // An older rule over the limit may still be moved or marked as it is.
        let text = if note_text(&raw) == note.text && was_rule.is_some() { note.text.clone() } else { rule_text(&raw)? };
        note.text = text.clone();
        note.replies = mark.or(note.replies).or(Some(false));
        let c = change(dir, slug, who.about("edited", &text, &[&old]), |m| {
            take(m, was_rule.is_some(), from, at);
            let list = &mut m.at_mut(to).rules;
            if was_rule.is_some() && to == from { list.insert(at.min(list.len()), note) } else { add_by_date(list, note) }
            Ok(())
        })?;
        let id = rule_id(dir, slug, to, &text)?;
        return answer(dir, slug, &id, c);
    }
    let text = fact_text(&raw)?;
    let now = match was_fact {
        Some((s, i)) => {
            let f = m.at(s).facts[i].clone();
            Fact {
                topic: topic.map_or_else(|| f.topic.clone(), facts::clean_topic),
                title: title.map_or_else(|| f.title.clone(), |t| facts::clean_title(t, &text)),
                text: text.clone(),
                ..f
            }
        }
        None => Fact::from_note(&note, topic.unwrap_or(""), title.unwrap_or(""), &text),
    };
    let id = now.id.clone();
    let c = change(dir, slug, who.about("edited", &now.title.clone(), &[&old]), |m| {
        take(m, was_rule.is_some(), from, at);
        let list = &mut m.at_mut(to).facts;
        if was_fact.is_some() && to == from { list.insert(at.min(list.len()), now) } else { facts::add_by_date(list, now) }
        Ok(())
    })?;
    answer(dir, slug, &id, c)
}

fn take(m: &mut Memory, rule: bool, scope: Scope, at: usize) {
    let s = m.at_mut(scope);
    if rule {
        s.rules.remove(at);
    } else {
        s.facts.remove(at);
    }
}

/// `DELETE /memory/:id`: the line is forgotten; the answer is the line and the change that brings it back.
pub fn forget(dir: &DataDir, slug: &str, id: &str, who: &Author) -> Result<Value, Fail> {
    let _l = lock();
    let m = load(dir, slug).map_err(broken)?;
    let mut v = line(&m, id, &facts::opened(dir)).ok_or_else(|| Fail::new(404, GONE))?;
    let what = v["title"].as_str().or(v["text"].as_str()).unwrap_or("").to_string();
    let c = change(dir, slug, who.about("forgot", &what, &[&what]), |m| {
        if let Some(e) = entries(m).into_iter().find(|e| e.id == id) {
            m.at_mut(e.scope).rules.remove(e.at);
        }
        for s in [Scope::Repo, Scope::General] {
            m.at_mut(s).facts.retain(|f| f.id != id);
        }
        Ok(())
    })?;
    v["changeId"] = c.change.map_or(Value::Null, |c| c["id"].clone());
    Ok(v)
}

/// The day a line is saved, where the board runs (not in UTC).
fn today() -> String {
    ckanban_core::time::day_key(ckanban_core::time::now_ms())
}

// ---- a teammate renamed or deleted ----

/// Which of a teammate's files are its own when it is renamed or deleted at `lvl` (`Team::own_files`).
pub(super) struct OwnFiles {
    /// The all-boards file goes with it.
    pub general: bool,
    /// ...but another teammate of the same name still reads it.
    pub general_shared: bool,
    pub boards: Vec<String>,
}

/// What makes a notes file's line a duplicate: a note's text as `note_text` writes it, else the line itself.
fn line_key(line: &str) -> String {
    match parse_notes(line).into_iter().next() {
        Some(n) => format!("note:{}", note_text(&n.text)),
        None => format!("line:{}", line.trim()),
    }
}

/// One teammate's file from `from` (named `old`) to `to` (named `new`), every line kept. No file there: it goes as it
/// is (its header names the new teammate). A file there: its text stays and each line of the moved file it doesn't have
/// yet is added after it (a note line is a duplicate when its text matches; a line that isn't a note when it is the same
/// line). The old file is removed only after the new one is written, and kept when `keep_old`. Whether there was a file.
pub(super) fn move_file(from: &Path, to: &Path, scope: Scope, old: &str, new: &str, keep_old: bool) -> Result<bool, String> {
    let _l = lock();
    let Some(text) = read(from).map_err(|e| e.to_string())? else { return Ok(false) };
    let old_head = notes::serialize_notes(old, scope, &[]);
    let old_head: Vec<&str> = old_head.lines().filter(|l| !l.is_empty()).collect();
    let out = match read(to).map_err(|e| e.to_string())? {
        Some(mut target) => {
            let have: HashSet<String> = target.lines().map(line_key).collect();
            for l in text.lines() {
                if l.trim().is_empty() || old_head.contains(&l) {
                    continue;
                }
                if !have.contains(&line_key(l)) {
                    if !target.is_empty() && !target.ends_with('\n') {
                        target.push('\n');
                    }
                    target.push_str(l);
                    target.push('\n');
                }
            }
            target
        }
        None => {
            let new_head = notes::serialize_notes(new, scope, &[]);
            match (text.split_once('\n'), new_head.lines().next()) {
                (Some((first, rest)), Some(h)) if Some(&first) == old_head.first() => format!("{h}\n{rest}"),
                _ => text,
            }
        }
    };
    write_text(to, out.as_bytes(), Replace::Atomic, false).map_err(|e| e.to_string())?;
    if keep_old {
        return Ok(true);
    }
    // The lines are in the new file now: a failed remove leaves them in both, never in neither.
    std::fs::remove_file(from).map_err(|e| format!("written to {}, old file left: {e}", to.display()))?;
    Ok(true)
}

/// Deleted teammates' own lines, one folder per deletion: `<YYYY-MM-DD>-<id>/` with `about.json`, `general.md` and a
/// `board-<slug>.md` per board.
fn aside_root(dir: &DataDir) -> PathBuf {
    dir.root.join("huddle-notes").join("set-aside")
}

const GENERAL_FILE: &str = "general.md";

/// A deletion's lines, as `Team::memory_aside` lists them.
#[derive(Clone, Debug, PartialEq)]
pub struct Aside {
    pub id: String,
    pub name: String,
    pub level: Level,
    /// The board of a board teammate.
    pub board: Option<String>,
    /// When it was deleted (ISO).
    pub at: String,
}

fn read_aside(folder: &Path) -> Option<Aside> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(folder.join("about.json")).ok()?).ok()?;
    let f = |k: &str| v.get(k).and_then(Value::as_str).map(String::from);
    Some(Aside { id: folder.file_name()?.to_str()?.to_string(), name: f("name")?, level: Level::of(v.get("level"))?, board: f("board"), at: f("at")? })
}

fn aside_folders(dir: &DataDir) -> Vec<PathBuf> {
    std::fs::read_dir(aside_root(dir)).map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()).unwrap_or_default()
}

/// Removes for good what was set aside more than `ASIDE_DAYS` days ago (daily; `delete` false only says what it would
/// remove). How many.
pub fn drop_old_asides(dir: &DataDir, now_ms: f64, delete: bool) -> usize {
    let _l = lock();
    let mut n = 0;
    for p in aside_folders(dir) {
        // The day is also in the folder's name, for one whose about.json can't be read. Neither: it stays.
        let name = p.file_name().and_then(|f| f.to_str()).unwrap_or("").to_string();
        let at = read_aside(&p).map(|a| a.at).or_else(|| name.get(..10).map(String::from)).and_then(|d| ckanban_core::time::parse_date(&d));
        if !at.is_some_and(|at| now_ms - at > ASIDE_DAYS * DAY) {
            continue;
        }
        if !delete {
            eprintln!("[memory] would remove the deleted teammate's lines in {}", p.display());
        } else if let Err(e) = std::fs::remove_dir_all(&p) {
            eprintln!("[memory] couldn't remove {}: {e}", p.display());
            continue;
        }
        n += 1;
    }
    n
}

/// A new id for what one deletion sets aside: the day and a few letters.
pub fn new_aside() -> String {
    let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
    format!("{}-{}", &now[..10], ckanban_core::atomic::new_id())
}

impl Team {
    /// A teammate is deleted at `level`: its own lines leave the files runs read and are kept for `ASIDE_DAYS` days.
    /// The deletion's id for `put_back_memory`, None when it had learned nothing. The all-boards lines stay while
    /// another teammate has the name. On an error nothing is set aside.
    pub fn set_aside_memory(&self, slug: &str, level: Level, name: &str) -> Result<Option<String>, Fail> {
        self.set_aside_memory_as(slug, level, name, &new_aside())
    }

    /// `set_aside_memory` under an id the caller wrote down before (`new_aside`): again after a stop halfway, the files
    /// that hadn't moved yet follow.
    pub fn set_aside_memory_as(&self, slug: &str, level: Level, name: &str, id: &str) -> Result<Option<String>, Fail> {
        let _l = lock();
        if !valid_name(name) {
            return Err(Fail::new(400, format!("\"{name}\" is not a teammate's name")));
        }
        let own = self.own_files(slug, level, name);
        let dir = self.data_dir();
        let mut files: Vec<(Scope, PathBuf, String)> = Vec::new();
        if own.general && !own.general_shared {
            files.push((Scope::General, file(dir, slug, name, Scope::General), GENERAL_FILE.into()));
        }
        files.extend(own.boards.iter().map(|b| (Scope::Repo, file(dir, b, name, Scope::Repo), format!("board-{b}.md"))));
        files.retain(|(_, p, _)| p.exists());
        let folder = aside_root(dir).join(id);
        if files.is_empty() {
            return Ok(folder.is_dir().then(|| id.to_string()));
        }
        let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let about = json!({ "name": name, "level": level.name(), "board": (level == Level::Board).then_some(slug), "at": now });
        write_text(&folder.join("about.json"), format!("{about}\n").as_bytes(), Replace::Atomic, false).map_err(|e| Fail::new(500, format!("couldn't keep what @{name} learned: {e}")))?;
        for (scope, from, to) in files {
            if let Err(e) = move_file(&from, &folder.join(to), scope, name, name, false) {
                let back = self.put_back_memory(id).err().map(|e| format!("; putting it back failed too, it is in {}: {}", folder.display(), e.message)).unwrap_or_default();
                return Err(Fail::new(500, format!("couldn't keep what @{name} learned: {e}{back}")));
            }
        }
        Ok(Some(id.to_string()))
    }

    /// What is set aside, newest first.
    pub fn memory_aside(&self) -> Vec<Aside> {
        let mut out: Vec<Aside> = aside_folders(self.data_dir()).iter().filter_map(|p| read_aside(p)).collect();
        out.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.id.cmp(&a.id)));
        out
    }

    /// A deletion taken back: its lines return to their files, merged into what the teammate of that name learned since.
    /// A removed board's file stays set aside. How many files went back.
    pub fn put_back_memory(&self, id: &str) -> Result<usize, Fail> {
        let _l = lock();
        let dir = self.data_dir();
        let folder = aside_root(dir).join(id);
        let safe = !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-');
        let Some(a) = safe.then(|| read_aside(&folder)).flatten() else { return Err(Fail::new(404, "nothing is set aside under that id")) };
        let (mut back, mut left) = (0, false);
        for e in std::fs::read_dir(&folder).map_err(|e| Fail::new(500, e.to_string()))?.flatten() {
            let f = e.file_name().to_string_lossy().into_owned();
            let (scope, to) = if f == GENERAL_FILE {
                (Scope::General, file(dir, "", &a.name, Scope::General))
            } else if let Some(b) = f.strip_prefix("board-").and_then(|f| f.strip_suffix(".md")) {
                if !self.has_board(b) {
                    left = true;
                    continue;
                }
                (Scope::Repo, file(dir, b, &a.name, Scope::Repo))
            } else {
                continue;
            };
            move_file(&e.path(), &to, scope, &a.name, &a.name, false).map_err(|e| Fail::new(500, format!("couldn't put back what @{} learned: {e}", a.name)))?;
            back += 1;
        }
        if !left {
            let _ = std::fs::remove_dir_all(&folder);
        }
        // Set aside before the memory was shared: every teammate gets them now.
        move_own(dir);
        Ok(back)
    }

    /// A teammate renamed at `level`: its own lines follow it, merged into a file already under the new name. The files
    /// that couldn't move, each still whole under the old name. `rename_preset` calls it.
    pub fn rename_memory(&self, slug: &str, level: Level, old: &str, new: &str) -> Vec<String> {
        if old == ALL_ROLES || new == ALL_ROLES {
            return Vec::new();
        }
        let _l = lock();
        let own = self.own_files(slug, level, old);
        let dir = self.data_dir();
        let go = |s: &str, scope: Scope, keep: bool| move_file(&file(dir, s, old, scope), &file(dir, s, new, scope), scope, old, new, keep);
        let mut out = Vec::new();
        if own.general && let Err(e) = go(slug, Scope::General, own.general_shared) {
            out.push(format!("all boards' notes of {old}: {e}"));
        }
        for b in &own.boards {
            if let Err(e) = go(b, Scope::Repo, false) {
                out.push(format!("board {b}'s notes of {old}: {e}"));
            }
        }
        out
    }
}

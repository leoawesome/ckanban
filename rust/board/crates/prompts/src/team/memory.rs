//! What the teammates remember: one memory in two parts, and the one function that gives it to a run (`for_run`).
//!
//! - "Every teammate knows": the board's file `profiles/<slug>/learned-rules.md` and the lines for all boards
//!   `<home>/huddle-notes/_all.md`.
//! - "Only this one learned": `huddle-notes/<name>.md`, for all boards and per board.
//!
//! A board's own `huddle-notes/_all.md` was a third place until Dec 2026: `move_shared` moves its lines into the
//! board's file once, and everything that names it since (the old `/huddle-notes/_all/repo` route, a lesson for every
//! teammate on one board, an undo of an older change) reads and writes the board's file (`file`).
//!
//! All writers (the user's routes, the learner, a rename) hold `lock` over their read and write. Every call here
//! blocks on a few small files: run it off the async runtime.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

use ckanban_core::DataDir;
use ckanban_core::datafile::{Replace, write_text};
use ckanban_core::layout::Level as FileLevel;
use parking_lot::{ReentrantMutex, ReentrantMutexGuard};
use serde_json::{Value, json};

use super::layers::Level;
use super::notes::{self, ALL_ROLES, NOTE_MAX, NOTES_CAP, Note, Scope, note_key, note_role, note_text, parse_notes};
use super::store::{Fail, Team};
use crate::prompts::js;

/// The learner's name for the board's own file: never a teammate's (`note_role` refuses it), so one called "rules" has
/// files of its own.
pub const RULES: &str = "_rules";
/// How many of the board's lines reach a run, newest first; the learner tidies a board with more within the hour. The
/// other files have the same cap (`NOTES_CAP`).
pub const RULES_CAP: usize = 30;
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

/// The file a teammate's lines (or every teammate's, `_all`) are in.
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
    read(&file(dir, slug, role, scope)).ok().flatten().map(|t| parse_notes(&t)).unwrap_or_default()
}

/// Names with a file in one scope, `_all` left out.
fn names(dir: &DataDir, slug: &str, scope: Scope) -> Vec<String> {
    let folder = file(dir, slug, "x", scope);
    let Some(rd) = folder.parent().and_then(|d| std::fs::read_dir(d).ok()) else { return Vec::new() };
    rd.flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter_map(|f| f.strip_suffix(".md").map(String::from))
        .filter(|n| n != ALL_ROLES && valid_name(n))
        .collect()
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

// ---- the move into the board's file ----

/// Every line of a file as notes: a hand-written line that isn't "- text" becomes one too, so none is lost.
fn every_line(md: &str) -> Vec<Note> {
    let ours = |l: &str| l.starts_with("# Huddle notes:") || l == "# Lessons learned on this board" || (l.starts_with("<!--") && l.ends_with("-->"));
    md.lines()
        .filter_map(|l| {
            let t = l.trim();
            if t.is_empty() || ours(t) {
                return None;
            }
            parse_notes(l).into_iter().next().or_else(|| {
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

/// `move_shared` for every board, as the daemon does at its start.
pub fn move_all(dir: &DataDir) {
    for p in dir.list_profiles().unwrap_or_default() {
        let Some(slug) = p.slug() else { continue };
        match move_shared(dir, slug) {
            Ok(0) => {}
            Ok(n) => eprintln!("[memory] {slug}: {n} lines of Notes for all moved into the board's file"),
            Err(e) => eprintln!("[memory] {slug}: couldn't move Notes for all into the board's file (they stay where they are): {e}"),
        }
    }
}

// ---- what a run gets ----

pub fn personal_id(id:&str)->bool {
    id.len()==32 && id.bytes().all(|b|b.is_ascii_hexdigit())
}

/// Whose memory a run gets: the teammate at its desk (`desk`: `RunLoop::at_desk`), else the AI that works it, by its id
/// (`claude`): a board without teammates yet, or a name that can't have a file.
pub fn whose(desk: Option<&str>, ai: &str) -> String {
    desk.filter(|n| personal_id(n) || valid_name(n)).unwrap_or(ai).to_string()
}

/// The memory of a run that works as `teammate` on a board ("" for none): what every teammate knows, then what only
/// this one learned. `with_user`: the user talks to this run; without it the lines marked so stay out. `teammate` None
/// (a one-off seat): only the first part.
pub fn for_run(dir: &DataDir, slug: &str, teammate: Option<&str>, with_user: bool) -> String {
    let get = |role: &str, scope: Scope| -> Vec<Note> {
        let mut ns = lines(dir, slug, role, scope);
        ns.retain(|n| with_user || n.for_unattended());
        ns.truncate(if role == RULES { RULES_CAP } else { NOTES_CAP });
        ns
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut text = |ns: Vec<Note>| ns.iter().filter(|n| seen.insert(note_key(&n.text))).map(|n| format!("- {}", note_text(&n.text))).collect::<Vec<_>>();
    let mut shared = text(get(RULES, Scope::Repo));
    shared.extend(text(get(ALL_ROLES, Scope::General)));
    // A board whose move failed still has its old file.
    if let Ok(Some(t)) = read(&dir.huddle_notes(FileLevel::Board(slug), ALL_ROLES)) {
        shared.extend(text(parse_notes(&t).into_iter().filter(|n| with_user || n.for_unattended()).take(NOTES_CAP).collect()));
    }
    let mut parts = Vec::new();
    if !shared.is_empty() {
        parts.push(format!(
            "# Lessons learned on this board\nThe board saved these from corrections the user made and from earlier work. Follow them unless this ticket or the user says otherwise:\n{}",
            shared.join("\n")
        ));
    }
    if let Some(id)=teammate.filter(|id|personal_id(id)) {
        if let Ok(notes)=super::bots::Store::new(&dir.root).snapshot(id,slug){
            parts.push(notes.context_for(with_user));
        }
    } else if let Some(name) = teammate.filter(|n| valid_name(n)) {
        let mut own = text(get(name, Scope::Repo));
        own.extend(text(get(name, Scope::General)));
        if !own.is_empty() {
            parts.push(format!("# What only @{name} learned\nYou work here as @{name}; only you get these, from your own earlier work. Follow them the same way:\n{}", own.join("\n")));
        }
    }
    parts.join("\n\n")
}

// ---- the Memory screens ----

/// A line with the name the routes give it and where it is.
struct Entry {
    id: String,
    scope: Scope,
    at: usize,
    note: Note,
}

fn scope_word(s: Scope) -> &'static str {
    if s == Scope::Repo { "board" } else { "all" }
}

/// One part's lines: the board's, then the ones for all boards. A line's id is made from its text, so it stays when
/// others come and go and is gone when the line is changed (an edit of a line that changed meanwhile finds nothing).
fn entries(dir: &DataDir, slug: &str, role: &str) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    for scope in [Scope::Repo, Scope::General] {
        for (at, note) in lines(dir, slug, role, scope).into_iter().enumerate() {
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

fn source_json(n: &Note) -> Value {
    let kind = if n.older {
        "older"
    } else if n.by == "you" {
        "user"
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

fn line_json(e: &Entry) -> Value {
    json!({
        "id": e.id, "text": e.note.text, "scope": scope_word(e.scope), "source": source_json(&e.note), "date": e.note.date,
        "withUser": e.note.replies == Some(true),
    })
}

/// `GET /memory`: what every teammate knows, how many lines each teammate learned, and the limits.
pub fn view(dir: &DataDir, slug: &str) -> Value {
    let mut who = names(dir, slug, Scope::General);
    who.extend(names(dir, slug, Scope::Repo));
    who.sort();
    who.dedup();
    let learned: Vec<Value> = who
        .into_iter()
        .filter_map(|n| {
            let count = lines(dir, slug, &n, Scope::General).len() + lines(dir, slug, &n, Scope::Repo).len();
            (count > 0).then(|| json!({ "name": n, "learned": count }))
        })
        .collect();
    json!({ "lines": entries(dir, slug, ALL_ROLES).iter().map(line_json).collect::<Vec<_>>(), "teammates": learned, "cap": RULES_CAP, "maxLength": NOTE_MAX })
}

/// `GET /memory/:name`: the lines only that teammate learned.
pub fn view_of(dir: &DataDir, slug: &str, name: &str) -> Result<Value, Fail> {
    let name = part(name)?;
    Ok(json!({ "name": name, "lines": entries(dir, slug, &name).iter().map(line_json).collect::<Vec<_>>(), "cap": NOTES_CAP, "maxLength": NOTE_MAX }))
}

/// A part's name in a path: a teammate, or `_all` for what every teammate knows.
fn part(name: &str) -> Result<String, Fail> {
    note_role(Some(&Value::from(name))).ok_or_else(|| Fail::new(400, format!("\"{name}\" is not a teammate's name")))
}

fn text_in(body: &Value) -> Result<Option<String>, Fail> {
    let Some(v) = body.get("text") else { return Ok(None) };
    let t = note_text(v.as_str().ok_or_else(|| Fail::new(400, "text must be text"))?);
    if t.is_empty() {
        return Err(Fail::new(400, "the line is empty"));
    }
    let n = js::len16(&t);
    if n > NOTE_MAX {
        return Err(Fail::new(400, format!("the line is {n} characters, over the limit of {NOTE_MAX}")));
    }
    Ok(Some(t))
}

fn mark_in(body: &Value) -> Result<Option<bool>, Fail> {
    match body.get("withUser") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(Fail::new(400, "withUser must be true or false")),
    }
}

/// Reads one file, changes it with `f` and writes it.
fn change(dir: &DataDir, slug: &str, role: &str, scope: Scope, f: impl FnOnce(&mut Vec<Note>)) -> Result<(), Fail> {
    let path = file(dir, slug, role, scope);
    let fail = |e: io::Error| Fail::new(500, format!("couldn't change the memory: {e}"));
    let mut ns = read(&path).map_err(fail)?.map(|t| parse_notes(&t)).unwrap_or_default();
    f(&mut ns);
    write_text(&path, to_text(role, scope, &ns).as_bytes(), Replace::Atomic, false).map_err(fail)
}

fn known(list: &[Entry], text: &str, but: Option<&str>) -> Result<(), Fail> {
    let k = note_key(text);
    match list.iter().any(|e| Some(e.id.as_str()) != but && note_key(&e.note.text) == k) {
        true => Err(Fail::new(409, "that line is already there")),
        false => Ok(()),
    }
}

fn find(list: Vec<Entry>, id: &str) -> Result<Entry, Fail> {
    list.into_iter().find(|e| e.id == id).ok_or_else(|| Fail::new(404, "that line is gone or was changed meanwhile; load the list again"))
}

/// The line with `text` in `scope`, as it is now.
fn saved(dir: &DataDir, slug: &str, role: &str, scope: Scope, text: &str) -> Result<Value, Fail> {
    let k = note_key(text);
    entries(dir, slug, role).iter().find(|e| e.scope == scope && note_key(&e.note.text) == k).map(line_json).ok_or_else(|| Fail::new(500, "the saved line is missing"))
}

/// `POST /memory/:name`: a line the user adds, at the top: `{text, scope?, withUser?}`. With `source` and `date` (a
/// line as `forget` gave it back) it is put back where it was, with where it came from.
pub fn add(dir: &DataDir, slug: &str, name: &str, body: &Value) -> Result<Value, Fail> {
    let _l = lock();
    let role = part(name)?;
    let text = text_in(body)?.ok_or_else(|| Fail::new(400, "text is required"))?;
    let scope = match body.get("scope").and_then(Value::as_str) {
        None if body.get("scope").is_none_or(Value::is_null) => Scope::Repo,
        Some("board") => Scope::Repo,
        Some("all") => Scope::General,
        _ => return Err(Fail::new(400, "scope must be board or all")),
    };
    let replies = Some(mark_in(body)?.unwrap_or(false));
    known(&entries(dir, slug, &role), &text, None)?;
    let back = body.get("source").filter(|s| s.is_object());
    let note = match back {
        Some(src) => {
            // The same checks as a whole list from the old screen.
            let one = json!([{ "text": text, "by": src.get("by"), "date": body.get("date"), "huddle": src.get("huddle"), "ticket": src.get("ticket") }]);
            let mut n = notes::clean_notes(Some(&one)).map_err(|e| Fail::new(400, e))?.remove(0);
            n.older = src.get("kind").and_then(Value::as_str) == Some("older") && n.by == "you";
            Note { replies, ..n }
        }
        None => Note { text: text.clone(), by: "you".into(), date: Some(today()), replies, ..Default::default() },
    };
    change(dir, slug, &role, scope, |ns| if back.is_some() { add_by_date(ns, note) } else { ns.insert(0, note) })?;
    saved(dir, slug, &role, scope, &text)
}

/// `PUT /memory/:name/:id`: `{text?, withUser?}`. The line keeps its place, its date and where it came from.
pub fn edit(dir: &DataDir, slug: &str, name: &str, id: &str, body: &Value) -> Result<Value, Fail> {
    let _l = lock();
    let role = part(name)?;
    let (text, mark) = (text_in(body)?, mark_in(body)?);
    if text.is_none() && mark.is_none() {
        return Err(Fail::new(400, "send text or withUser"));
    }
    let list = entries(dir, slug, &role);
    if let Some(t) = &text {
        known(&list, t, Some(id))?;
    }
    let e = find(list, id)?;
    let text = text.unwrap_or_else(|| e.note.text.clone());
    change(dir, slug, &role, e.scope, |ns| {
        if let Some(n) = ns.get_mut(e.at) {
            n.text = text.clone();
            n.replies = mark.or(n.replies);
        }
    })?;
    saved(dir, slug, &role, e.scope, &text)
}

/// `DELETE /memory/:name/:id`: the line is forgotten; the answer is the line, which `add` can put back.
pub fn forget(dir: &DataDir, slug: &str, name: &str, id: &str) -> Result<Value, Fail> {
    let _l = lock();
    let role = part(name)?;
    let e = find(entries(dir, slug, &role), id)?;
    change(dir, slug, &role, e.scope, |ns| {
        if e.at < ns.len() {
            ns.remove(e.at);
        }
    })?;
    Ok(line_json(&e))
}

fn today() -> String {
    ckanban_core::time::iso(ckanban_core::time::now_ms())[..10].to_string()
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

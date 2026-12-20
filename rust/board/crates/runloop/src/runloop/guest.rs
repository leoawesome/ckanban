//! The chat guest: a message the user types in a ticket chat that names `@codex`, `@gemini`, `@grok`, `@claude`
//! or a teammate (`@reviewer`) goes to that guest instead of the ticket's own AI. The
//! guest reads the ticket, its chat and files, may change files, and answers as its own chat message. The ticket's own
//! AI, conversation and model never change, and nothing reaches it until the user's next message (the note,
//! `guest_notes`).
//!
//! - A desk has one owner, and each teammate sits at it once: naming the one who sits there (`seat_key`) is an ordinary
//!   message to them, and the @ picker doesn't offer them. Only an `@` the user typed calls a guest: form answers,
//!   ready replies they tapped (`typed: false`) and quoted lines never do (`routes.rs`, `parse_mentions`).
//! - One guest per message: the first mention that names an AI or teammate (`pick_guest`); `@main` and unknown names
//!   are ordinary words. A teammate's handle comes first; an AI's name that no teammate has means that AI's own
//!   teammate (`aiOf`), so `@codex` still finds it after a rename. An AI with no teammate gets one when it is asked
//!   (`ask_guest`). An AI's own teammate keeps the AI's id as its desk key, so its conversation goes on after a rename.
//! - What the ticket keeps: `guestTurns` (the newest `TURNS_KEEP` turn stubs, the user's line written before the run
//!   starts) and `guests` (the desk: one entry per guest with its own conversation), both in the ticket file and only
//!   written through `tickets.update_with` (merged by id or key inside the closure); answer bodies are lines of
//!   `<ticket dir>/guest-turns.jsonl`.
//! - Each guest keeps one conversation per ticket (the huddle helper's shape): resumed when it exists on the same AI,
//!   else a fresh one with the full context and one status line saying so; a resume the AI no longer has is retried
//!   once fresh. A guest's conversation is never the ticket's own and never another guest's.
//! - The run: the teammate's own AI (never the ticket's), model, effort, and prompt, otherwise a run of the ticket as its own AI gets it (`guest_setup`: the
//!   same limits in Planning, Backlog and on a main ticket, tool servers, saved keys), board tools through an Ask pass
//!   on this ticket (`ask_gate`), and `RunSetup.guest` (git's guest hooks: never saves or pushes, `provider::guest`).
//!   30 minutes at most. A second mention of the same guest waits and runs next (at most `QUEUE_MAX` waiting);
//!   different guests run side by side.
//! - While the ticket's AI is mid-turn, the guest is told which files that turn changed and asked to leave them alone.
//!   Nothing waits and nothing is locked. A file of those that changed again during the guest's turn is in its list
//!   with `both: true`, and the chat line and the note say so: neither change may be lost silently.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use super::ask_pass::{drop_pass, new_pass};
use super::board::{RunError, RunLoop, obj, ts};
use crate::index::ticket::Tk;
use crate::provider::choice::{self, AiInfo};
use crate::provider::{CLAUDE, Conversation, Features, Identity, RunSetup, RunWatch, provider_name};
use crate::runs::js;
use crate::team::ai::{RunOn, Saved, ai_label, run_on, saved_for};

/// A guest's answer is stopped after this long.
pub const GUEST_TIMEOUT_MS: u64 = 30 * 60_000;
/// Turn stubs a ticket keeps (`guestTurns`).
pub const TURNS_KEEP: usize = 30;
/// Messages that may wait for one busy guest; one more is refused.
pub const QUEUE_MAX: usize = 3;
/// An answer is cut after this many characters (with "…").
pub const ANSWER_MAX: usize = 6000;
/// The note to the ticket's AI carries at most this much of an answer.
pub const NOTE_MAX: usize = 1500;
/// File names listed (mid-turn files, a guest's changes), then "and N more".
pub const FILES_MAX: usize = 30;
/// Chat entries a prompt carries at most, each cut to `DIGEST_CLIP` characters.
const DIGEST_MAX: usize = 20;
const DIGEST_CLIP: usize = 600;
/// The user's line kept in the stub.
const TEXT_MAX: usize = 4000;
/// Live status writes at most this often.
const STATUS_THROTTLE_MS: f64 = super::rules::ACTIVITY_THROTTLE_MS as f64;
/// The answers file in the ticket's folder.
pub const TURNS_FILE: &str = "guest-turns.jsonl";
/// Past this size the answers file is rewritten with only the answers of turns the ticket still keeps.
const TURNS_FILE_COMPACT: u64 = 2 * 1024 * 1024;
/// A read of the answers file reads at most its last this many bytes (the kept turns' answers fit well inside).
const TURNS_FILE_TAIL: u64 = 1024 * 1024;

fn ts_of<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

// ---- mentions ----

/// The `@names` in a message, lowercased, first seen first, each once. Code spans, fenced code and quoted lines (`> `) are skipped; a name
/// right after a letter, digit, `@`, `.`, `/` or `-` is not a mention (an email such as a@b.com), nor one followed by
/// `/` or `@` (`@types/node`). Pure.
pub fn parse_mentions(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fence = false;
    for line in text.split('\n') {
        let t = line.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = !fence;
            continue;
        }
        if !fence && !t.starts_with('>') {
            scan(&without_code_spans(line), &mut out);
        }
    }
    out
}

/// The line with each closed code span (a run of backticks up to the next run of the same length) blanked.
fn without_code_spans(line: &str) -> String {
    let c: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < c.len() {
        if c[i] != '`' {
            out.push(c[i]);
            i += 1;
            continue;
        }
        let mut n = 0;
        while i + n < c.len() && c[i + n] == '`' {
            n += 1;
        }
        // Look for the closing run of exactly n backticks.
        let mut j = i + n;
        let mut close = None;
        while j < c.len() {
            if c[j] == '`' {
                let mut m = 0;
                while j + m < c.len() && c[j + m] == '`' {
                    m += 1;
                }
                if m == n {
                    close = Some(j + m);
                    break;
                }
                j += m;
            } else {
                j += 1;
            }
        }
        match close {
            Some(end) => {
                out.push(' ');
                i = end;
            }
            None => {
                out.extend(std::iter::repeat_n('`', n));
                i += n;
            }
        }
    }
    out
}

fn scan(s: &str, out: &mut Vec<String>) {
    let c: Vec<char> = s.chars().collect();
    for i in 0..c.len() {
        if c[i] != '@' {
            continue;
        }
        if i > 0 && (c[i - 1].is_alphanumeric() || matches!(c[i - 1], '_' | '@' | '.' | '/' | '-')) {
            continue;
        }
        let mut j = i + 1;
        let mut name = String::new();
        if j < c.len() && c[j].is_ascii_alphanumeric() {
            while j < c.len() && (c[j].is_ascii_alphanumeric() || matches!(c[j], '_' | '-')) {
                name.push(c[j].to_ascii_lowercase());
                j += 1;
            }
        }
        if j < c.len() && matches!(c[j], '/' | '@') {
            continue;
        }
        let name = name.trim_end_matches(['-', '_']).to_string();
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    }
}

/// Who a mention names.
#[derive(Debug, Clone, PartialEq)]
pub enum GuestWho {
    /// An AI's own teammate by the AI's id (`codex`), also when it has another handle now.
    Ai(&'static str),
    /// A teammate by name: its own AI, model, effort and prompt.
    Teammate(String),
}

/// The guest a message asks.
#[derive(Debug, Clone, PartialEq)]
pub struct Pick {
    /// The desk key: the AI id or the teammate's name.
    pub key: String,
    /// The name the user wrote.
    pub handle: String,
    pub who: GuestWho,
    /// The other guests it named, which were not asked.
    pub others: Vec<String>,
}

impl Pick {
    /// "Only @codex was asked; mention @gemini in its own message." when the message named more than one guest.
    pub fn notice(&self) -> Option<String> {
        let o: Vec<String> = self.others.iter().map(|n| super::seat::mention(None, n)).collect();
        match o.len() {
            0 => None,
            1 => Some(format!("Only {} was asked; mention {} in its own message.", super::seat::mention(None, &self.handle), o[0])),
            _ => Some(format!("Only {} was asked; mention {} and {} each in its own message.", super::seat::mention(None, &self.handle), o[..o.len() - 1].join(", "), o[o.len() - 1])),
        }
    }
}

/// The board's teammate by a name: an AI's own one (its AI), or another.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Mate {
    OfAi(&'static str),
    Own,
}

/// The guest among `names` (as `parse_mentions` gives them): the first that names a teammate (`teammate` finds the
/// board's by its handle) or an AI. `@main` and unknown names never are. None too when the first is `seat`, the desk key
/// of whoever sits here: the message is for them. Pure.
pub fn pick_guest(names: &[String], seat: &str, teammate: impl Fn(&str) -> Option<Mate>) -> Option<Pick> {
    let mut found: Vec<(String, String, GuestWho)> = Vec::new();
    for n in names {
        if n == crate::team::presets::MAIN_PRESET {
            continue;
        }
        let who = match (teammate(n), choice::ai_id(n)) {
            (Some(Mate::OfAi(ai)), _) | (None, Some(ai)) => GuestWho::Ai(ai),
            (Some(Mate::Own), _) => GuestWho::Teammate(n.clone()),
            (None, None) => continue,
        };
        // "@hoot" and "@codex" are the same one when Hoot is Codex's own teammate.
        let key = if let GuestWho::Ai(ai) = who { ai.to_string() } else { n.clone() };
        if !found.iter().any(|(k, _, _)| *k == key) {
            found.push((key, n.clone(), who));
        }
    }
    let mut it = found.into_iter();
    let (key, handle, who) = it.next().filter(|(k, _, _)| k != seat)?;
    Some(Pick { key, handle, who, others: it.filter(|(k, _, _)| k != seat).map(|(_, n, _)| n).collect() })
}

// ---- files changed in a turn ----

/// How a file changed.
pub type How = &'static str;

/// A folder's version history state at a moment: HEAD, every ref (hashed) and the paths with changes then, and how.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snap {
    pub git: bool,
    pub head: Option<String>,
    pub refs: Option<u64>,
    pub dirty: HashMap<String, How>,
}

/// Never a program the folder's own settings name (a file watcher, a hook): a guest may have worked there.
fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git").args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C"]).arg(dir).args(args).env("GIT_OPTIONAL_LOCKS", "0").stdin(std::process::Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

fn toplevel(dir: &Path) -> Option<PathBuf> {
    git(dir, &["rev-parse", "--show-toplevel"]).map(|s| PathBuf::from(s.trim())).filter(|p| !p.as_os_str().is_empty())
}

/// `git status --porcelain -z` as (path, how).
fn porcelain(dir: &Path) -> Vec<(String, How)> {
    let Some(out) = git(dir, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]) else { return Vec::new() };
    let mut list = Vec::new();
    let mut parts = out.split('\0');
    while let Some(e) = parts.next() {
        if e.len() < 4 {
            continue;
        }
        let (x, y) = (e.as_bytes()[0], e.as_bytes()[1]);
        let path = e[3..].to_string();
        // A rename or copy names where it came from next.
        if matches!(x, b'R' | b'C') {
            parts.next();
        }
        let how = if x == b'?' || x == b'A' || matches!(x, b'R' | b'C') {
            "added"
        } else if x == b'D' || y == b'D' {
            "deleted"
        } else {
            "changed"
        };
        list.push((path, how));
    }
    list
}

fn hash(s: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

/// The folder's version history now (blocking). `with_dirty`: also the paths with changes (one `git status`).
pub fn snap(dir: &Path, with_dirty: bool) -> Snap {
    let Some(_) = toplevel(dir) else { return Snap::default() };
    let head = git(dir, &["rev-parse", "HEAD"]).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    // Only what a guest in this folder could move: its branch (by name, so a switch counts). Other copies' branches,
    // tags, the stash and the board's own refs are shared by the whole repository and move on their own (the guest's
    // git guard refuses a stash anyway).
    let branch = git(dir, &["symbolic-ref", "-q", "HEAD"]).map(|s| s.trim().to_string()).unwrap_or_default();
    let refs = if branch.is_empty() {
        Some(hash(""))
    } else {
        git(dir, &["for-each-ref", "--format=%(objectname) %(refname)", &branch]).map(|s| hash(&format!("{branch}\n{s}")))
    };
    let dirty = if with_dirty { porcelain(dir).into_iter().collect() } else { HashMap::new() };
    Snap { git: true, head, refs, dirty }
}

/// Paths a status look stats at most for their time: past it the rest are left out (a folder with thousands of new
/// files is rare; the list says "and N more" anyway).
const STAT_MAX: usize = 2000;

/// The files changed in `dir` since `since_ms` (blocking), sorted by path. Version history: what was saved since
/// `head` plus the changed paths whose file is newer than `since_ms`. With `before` (the changed paths at `since_ms`)
/// also a path deleted since then, and one that had unsaved changes then and has none now without being saved (its
/// changes were thrown away, or a new file was deleted). A plain folder: the bounded walk of
/// `done_check::files_changed_since` (it misses changes past its cap in a big folder).
pub fn turn_files(dir: &Path, since_ms: f64, head: Option<&str>, before: Option<&HashMap<String, How>>) -> Vec<(String, How)> {
    let since = UNIX_EPOCH + Duration::from_millis(since_ms.max(0.0) as u64);
    let mut out: HashMap<String, How> = HashMap::new();
    if let Some(top) = toplevel(dir) {
        if let Some(h) = head
            && let Some(diff) = git(dir, &["diff", "--name-status", "-z", h, "HEAD"])
        {
            let mut parts = diff.split('\0').filter(|s| !s.is_empty());
            while let Some(st) = parts.next() {
                let how = match st.as_bytes().first() {
                    Some(b'A') => "added",
                    Some(b'D') => "deleted",
                    _ => "changed",
                };
                if st.starts_with('R') || st.starts_with('C') {
                    parts.next();
                }
                if let Some(p) = parts.next() {
                    out.insert(p.to_string(), how);
                }
            }
        }
        let mut stats = 0usize;
        let now = porcelain(dir);
        if let Some(b) = before {
            let still: HashSet<&str> = now.iter().map(|(p, _)| p.as_str()).collect();
            for (p, was) in b {
                if !still.contains(p.as_str()) && !out.contains_key(p) {
                    let there = top.join(p).symlink_metadata().is_ok();
                    out.insert(p.clone(), if there { if *was == "deleted" { "added" } else { "changed" } } else { "deleted" });
                }
            }
        }
        for (p, how) in now {
            if how == "deleted" {
                if before.is_some_and(|b| b.get(&p) != Some(&"deleted")) {
                    out.insert(p, how);
                }
                continue;
            }
            stats += 1;
            if stats > STAT_MAX {
                break;
            }
            let newer = std::fs::symlink_metadata(top.join(&p)).ok().and_then(|m| m.modified().ok()).is_some_and(|m| m >= since);
            if newer {
                out.entry(p).or_insert(how);
            }
        }
    } else {
        for (p, new) in super::done_check::files_changed_since(dir, since) {
            out.insert(p, if new { "added" } else { "changed" });
        }
    }
    let mut list: Vec<(String, How)> = out.into_iter().collect();
    list.sort();
    list
}

/// The paths saved between two points of version history.
pub fn saved_between(dir: &Path, from: Option<&str>, to: Option<&str>) -> HashSet<String> {
    let (Some(a), Some(b)) = (from, to) else { return HashSet::new() };
    if a == b {
        return HashSet::new();
    }
    git(dir, &["diff", "--name-only", "--no-renames", "-z", a, b]).map(|o| o.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect()).unwrap_or_default()
}

/// What the ticket's AI changed during a guest's turn: what was saved to version history meanwhile and the files its
/// run's edit tools named (`edits`). Nothing while it was idle (`busy` false): a save then can only be the guest's.
pub fn ticket_changes(dir: &Path, from: Option<&str>, to: Option<&str>, busy: bool, edits: Vec<String>) -> HashSet<String> {
    if !busy {
        return HashSet::new();
    }
    let mut out = saved_between(dir, from, to);
    out.extend(edits);
    out
}

/// "a.ts, b.ts and 3 more" (at most `FILES_MAX` names).
pub fn names_line(paths: &[String]) -> String {
    let shown: Vec<&str> = paths.iter().take(FILES_MAX).map(String::as_str).collect();
    let more = paths.len().saturating_sub(FILES_MAX);
    let mut s = shown.join(", ");
    if more > 0 {
        s.push_str(&format!(" and {more} more"));
    }
    s
}

fn files_json(list: &[(String, How)]) -> (Value, usize) {
    files_json_both(list, &HashSet::new())
}

/// The files a guest's turn lists out of those changed during it, and the ones among them the ticket's AI had changed in
/// its own turn when the guest began (`avoided`). A guest that only reads changes nothing: what changed meanwhile is the
/// ticket's AI's own.
pub fn guest_files(files: Vec<(String, How)>, avoided: &[String], read_only: bool) -> (Vec<(String, How)>, Vec<String>) {
    if read_only {
        return (Vec::new(), Vec::new());
    }
    let both = files.iter().filter(|(p, _)| avoided.contains(p)).map(|(p, _)| p.clone()).collect();
    (files, both)
}

/// `files_json` with `both: true` on the paths in `both` (listed first, so the cut never drops one for another).
fn files_json_both(list: &[(String, How)], both: &HashSet<String>) -> (Value, usize) {
    let (first, rest): (Vec<_>, Vec<_>) = list.iter().partition(|(p, _)| both.contains(p));
    let shown: Vec<Value> = first
        .into_iter()
        .map(|(p, h)| json!({ "path": p, "how": h, "both": true }))
        .chain(rest.into_iter().map(|(p, h)| json!({ "path": p, "how": h })))
        .take(FILES_MAX)
        .collect();
    (Value::Array(shown), list.len().saturating_sub(FILES_MAX))
}

/// The files a guest's own edit tools named (Edit, Write, Delete... as the board's events call them on every AI),
/// relative to `dir`.
pub fn own_edits(events: &[Value], dir: &Path) -> HashSet<String> {
    let real = dir.canonicalize().ok();
    let rel = |p: &str| -> Option<String> {
        let path = Path::new(p);
        let r = if path.is_absolute() {
            path.strip_prefix(dir).ok().or_else(|| real.as_deref().and_then(|r| path.strip_prefix(r).ok()))?
        } else {
            path.strip_prefix("./").unwrap_or(path)
        };
        let r = r.to_string_lossy().into_owned();
        (!r.is_empty() && !r.split('/').any(|c| c == "..")).then_some(r)
    };
    let mut out = HashSet::new();
    for e in events.iter().filter(|e| e.get("type").and_then(Value::as_str) == Some("assistant")) {
        let Some(content) = e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else { continue };
        for b in content {
            let edit = b.get("type").and_then(Value::as_str) == Some("tool_use")
                && matches!(b.get("name").and_then(Value::as_str), Some("Edit" | "Write" | "NotebookEdit" | "MultiEdit" | "Delete"));
            let Some(input) = b.get("input").filter(|_| edit) else { continue };
            // One path (`file_path`, `notebook_path`), or every file of a Codex change (`paths`).
            let one = input.get("file_path").or_else(|| input.get("notebook_path")).and_then(Value::as_str);
            let many = input.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
            out.extend(one.into_iter().chain(many).filter_map(rel));
        }
    }
    out
}

/// Of the files changed in the folder during a guest's turn (`folder`), the guest's own: those its edit tools named
/// (`own`), and of the rest those the ticket's AI didn't change in the same time (`ticket`: what it saved to version
/// history and what its edit tools named), so a file only the guest's commands made still shows. A file the ticket's AI
/// had changed when the guest began (`avoided`) always stays, so its "both changed" warning shows.
pub fn guest_own_files(folder: Vec<(String, How)>, own: &HashSet<String>, ticket: &HashSet<String>, avoided: &[String]) -> Vec<(String, How)> {
    folder.into_iter().filter(|(p, _)| own.contains(p) || avoided.contains(p) || !ticket.contains(p)).collect()
}

/// Whether the ticket's AI worked during a guest's turn that began at `start_ms`: its run was on when the guest began
/// (`at_start`) or ended (`at_end`), or the ticket shows a run started since (`last_run_at`, its `lastRunAt` or
/// `runStartedAt`), one that began and ended inside the guest's turn.
pub fn ticket_worked(at_start: bool, at_end: bool, last_run_at: &[Option<&Value>], start_ms: f64) -> bool {
    at_start || at_end || last_run_at.iter().any(|v| ckanban_core::time::value_ms(*v).is_some_and(|ms| ms >= start_ms))
}

/// The "saved to version history" line of a guest's turn: the guest when only it was working, "the guest or the
/// ticket's AI" when both were, nothing when it couldn't have been the guest (one that only reads has no git).
pub fn saved_words(moved: bool, read_only: bool, busy: bool, who: &str, ticket_ai: &str) -> Option<String> {
    (moved && !read_only).then(|| {
        if busy {
            format!("Version history changed while {who} worked ({who} or {ticket_ai} saved to it); the board did not undo it.")
        } else {
            format!("{who} saved to version history; the board did not undo it.")
        }
    })
}

/// The chat line's warning about files the ticket's AI had changed in its turn and that changed again during the
/// guest's: "Claude had also changed a.ts in its turn: check that no change was lost."
pub fn both_line(ticket_ai: &str, both: &[String]) -> String {
    format!("{ticket_ai} had also changed {} in its turn: check that no change was lost.", names_line(both))
}

// ---- texts ----

fn clip(s: &str, n: usize) -> String {
    let s = js::trim(s);
    if js::len16(s) > n { format!("{}…", js::head16(s, n - 1)) } else { s.to_string() }
}

/// The guest as status lines name it: "Codex", or "@reviewer" for a teammate.
pub fn who_name(p: &Pick) -> String {
    match &p.who {
        GuestWho::Ai(ai) => provider_name(ai).to_string(),
        GuestWho::Teammate(_) => super::seat::mention(None, &p.handle),
    }
}

/// "Codex is not signed in", "Codex is at its limit till 16:00": why `ai` can't answer now.
pub fn cant_run_words(ais: &[AiInfo], ai: &str, now: f64) -> String {
    let name = provider_name(ai);
    match ais.iter().find(|a| a.id == ai) {
        Some(i) if i.ready && i.at_limit => match i.reset_at.as_deref().and_then(ckanban_core::time::parse_date).filter(|r| *r > now) {
            Some(r) => format!("{name} is at its limit till {}", super::limit::clock_time(r, now)),
            None => format!("{name} is at its usage limit"),
        },
        Some(i) => i.why.as_deref().map(|w| js::trim(w).trim_end_matches('.').to_string()).filter(|w| !w.is_empty()).unwrap_or_else(|| format!("{name} is not signed in")),
        None => format!("{name} isn't set up on this board"),
    }
}

/// What makes a guest's run its own, over a run of its ticket (`guest_setup`).
pub struct GuestRun {
    pub cwd: PathBuf,
    pub conversation: Conversation,
    pub prompt: String,
    pub instructions: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Its Ask pass (`<board>/<ticket>/<secret>`): its board tools read only this ticket.
    pub pass: String,
    pub cap: Option<f64>,
}

/// A guest's run (Leo, 2026-12-16): `base`, a run of its ticket as `run_setup` makes it for the ticket's own AI (the
/// limits of its column, Planning and Backlog, a main ticket's no edits; the board's tool servers, the user's own with
/// them; the board's saved keys and settings), with the guest's own conversation, prompt, instructions, AI model and
/// effort, spend cap, its Ask pass in place of the ticket's identity (the outputs folder stays, for a run
/// that may write only there), and `guest` set (git's guest hooks, `provider::guest`). Board browsers and Claude in
/// Chrome stay out (`base` is made without them): they wait in the board's line for a browser, which a guest's pass
/// can't use.
pub fn guest_setup(base: RunSetup, g: GuestRun) -> RunSetup {
    RunSetup {
        cwd: g.cwd,
        conversation: Some(g.conversation),
        prompt: Some(g.prompt),
        instructions: Some(g.instructions),
        model: g.model,
        effort: g.effort,
        identity: Identity { ask: Some(g.pass), output_dir: base.identity.output_dir.clone(), ..Default::default() },
        cap_usd: g.cap,
        features: Features { chrome: false, ..base.features.clone() },
        guest: true,
        ..base
    }
}

/// Why a guest may only read here (None: it may change files): Planning, Backlog, or a main ticket.
pub fn read_only_why(t: &Tk) -> Option<String> {
    match t.status.as_str() {
        "planning" => Some("read only in Planning".into()),
        "backlog" => Some("read only in Backlog".into()),
        // A main ticket's own AI doesn't edit either: its tasks do.
        _ if !crate::prompts::rules::run_changes_files(t.main, t.tool, false) => Some("read only here: this ticket plans the work, and its tasks change the files".into()),
        _ => None,
    }
}

fn column(status: &str) -> String {
    let s = status.replace('_', " ");
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

/// The instructions a guest runs with (its system prompt on top of its AI's own).
#[allow(clippy::too_many_arguments)]
pub fn guest_instructions(handle: &str, ticket: (&str, &str), ticket_ai: &str, dir: &str, read_only: Option<&str>, teammate_prompt: Option<&str>) -> String {
    let (id, title) = ticket;
    let mut s = format!(
        "You are @{handle}, a teammate visiting ticket {id} \"{title}\" on the user's ckanban board: they asked you into its chat. {ticket_ai} sits at the ticket's desk and keeps working on it; you are not {ticket_ai} and you don't take over its work. Your answer goes into the ticket chat as your own message, and {ticket_ai} reads it with the user's next message.\n\n# How to work\n- Answer the user's message in plain words, as long as it needs. Don't write a CKANBAN_RESULT line.\n- Read the ticket with the board tools: get_ticket (id: \"{id}\") for its description, column and comments; search_chat (ticket: \"{id}\") and read_chat for its chat. They only read this one ticket.\n- The ticket's files are in {dir}.\n"
    );
    match read_only {
        Some(why) => s.push_str(&format!("- You only read here ({why}): read and answer, and don't change the ticket's files; {ticket_ai} doesn't change them here either.\n")),
        None => s.push_str(&format!("- You may change files when the user asks for it. List every file you changed in your answer.\n- Commands may use the internet, install packages and run tests, as {ticket_ai} does.\n")),
    }
    s.push_str(&format!("- Never save to version history or send changes anywhere: no git commit, push, merge, rebase, reset, stash, tag or new branch, and no pull requests or releases (git fetch and git clone are fine). {ticket_ai} saves the work.\n"));
    s.push_str("- Never move, create, start, stop or change tickets, and don't send messages to other tickets: your board tools only read this one.\n");
    if let Some(p) = teammate_prompt.map(js::trim).filter(|p| !p.is_empty()) {
        s.push_str(&format!("\n# Your role (@{handle})\n{p}\n"));
    }
    s
}

/// One chat entry as a prompt line: "- You (14:02): text" / "- Claude: text".
fn entry_line(e: &Value, ticket_ai: &str, now: f64) -> Option<String> {
    if e.get("kind").and_then(Value::as_str) != Some("text") {
        return None;
    }
    let raw = e.get("text").and_then(Value::as_str).unwrap_or("");
    let text = strip_context(raw);
    let text = js::squash_ws(&text);
    if js::trim(&text).is_empty() {
        return None;
    }
    let who = if e.get("role").and_then(Value::as_str) == Some("user") { "The user" } else { ticket_ai };
    let at = e.get("at").and_then(Value::as_str).and_then(ckanban_core::time::parse_date).map(|t| format!(" ({})", super::limit::clock_time(t, now))).unwrap_or_default();
    Some(format!("- {who}{at}: {}", clip(&text, DIGEST_CLIP)))
}

/// The text without the board's hidden `<ckanban-context ...>...</ckanban-context>` blocks.
fn strip_context(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find("<ckanban-context") {
        out.push_str(&rest[..i]);
        match rest[i..].find("</ckanban-context>") {
            Some(j) => rest = &rest[i + j + "</ckanban-context>".len()..],
            None => {
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// The ticket chat's text entries newer than `after` (an ISO time; None: all), the last `DIGEST_MAX`, as prompt lines,
/// and the newest entry's time.
fn chat_digest(entries: &[Value], after: Option<&str>, ticket_ai: &str, now: f64) -> (Vec<String>, Option<String>) {
    let after_ms = after.and_then(ckanban_core::time::parse_date);
    let newer: Vec<&Value> = entries
        .iter()
        .filter(|e| after_ms.is_none_or(|a| e.get("at").and_then(Value::as_str).and_then(ckanban_core::time::parse_date).is_some_and(|t| t > a)))
        .collect();
    let lines: Vec<String> = newer.iter().filter_map(|e| entry_line(e, ticket_ai, now)).collect();
    let cut = lines.len().saturating_sub(DIGEST_MAX);
    let newest = entries.iter().rev().find_map(|e| e.get("at").and_then(Value::as_str)).map(str::to_string);
    (lines[cut..].to_vec(), newest)
}

/// What the guest is told about the ticket's AI mid-turn.
pub fn mid_turn_note(ticket_ai: &str, files: &[String]) -> String {
    if files.is_empty() {
        format!("{ticket_ai}, who sits at this ticket's desk, is mid-turn right now and hasn't changed a file in this turn yet. Stay away from the files it is working on; if you must change one it touches, say so plainly in your answer.")
    } else {
        format!(
            "{ticket_ai}, who sits at this ticket's desk, is mid-turn right now and has changed these files in this turn: {}. Leave those files alone; if you have to change one of them, say so plainly in your answer.",
            names_line(files)
        )
    }
}

/// The status line while a guest works: "Codex is answering. Claude is mid-turn and changed 2 files, so Codex leaves
/// those alone."
pub fn working_line(who: &str, ticket_ai: &str, mid: Option<usize>, read_only: Option<&str>, starts: Option<&str>) -> String {
    let mut s = match read_only {
        Some(why) => format!("{who} is answering ({why})."),
        None => format!("{who} is answering."),
    };
    match (mid, read_only) {
        (Some(0), None) => s.push_str(&format!(" {ticket_ai} is mid-turn, so {who} stays away from what it works on.")),
        (Some(n), None) => s.push_str(&format!(" {ticket_ai} is mid-turn and changed {n} file{}, so {who} leaves those alone.", if n == 1 { "" } else { "s" })),
        _ => {}
    }
    if let Some(x) = starts {
        s.push(' ');
        s.push_str(x);
    }
    s
}

// ---- the ticket's records ----

/// A guest waiting or working, in memory (`RunLoop::guest_jobs`).
#[derive(Default)]
pub struct Slot {
    /// The turn running now.
    pub current: Option<String>,
    pub queue: VecDeque<Job>,
}

/// A message to a guest, as it waits for its turn.
#[derive(Clone)]
pub struct Job {
    pub turn: String,
    pub pick: Pick,
    pub text: String,
    pub at_ms: f64,
}

fn new_turn_id(now: f64) -> String {
    let mut b = [0u8; 3];
    let _ = getrandom::fill(&mut b);
    format!("g_{}{}", base36(now.max(0.0) as u64), b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

fn base36(mut n: u64) -> String {
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(digits[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn turns_of(meta: &Map<String, Value>) -> Vec<Value> {
    meta.get("guestTurns").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn desk_of(meta: &Map<String, Value>) -> Map<String, Value> {
    meta.get("guests").and_then(Value::as_object).cloned().unwrap_or_default()
}

/// The ticket's `guestTurns` with `stub` added (or merged into the turn of the same id), the newest `TURNS_KEEP`.
pub fn with_turn(mut turns: Vec<Value>, stub: &Map<String, Value>) -> Vec<Value> {
    let id = stub.get("id").and_then(Value::as_str).unwrap_or("");
    match turns.iter_mut().find(|t| t.get("id").and_then(Value::as_str) == Some(id)) {
        Some(Value::Object(t)) => {
            for (k, v) in stub {
                t.insert(k.clone(), v.clone());
            }
        }
        _ => turns.push(Value::Object(stub.clone())),
    }
    // A held turn stays past the cut: it still has to run (`guest_held`).
    super::guest_held::cut_turns(turns, TURNS_KEEP)
}

/// The desk with `patch` merged into guest `key`'s entry.
pub fn with_desk(mut desk: Map<String, Value>, key: &str, patch: &Map<String, Value>) -> Map<String, Value> {
    let mut e = desk.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
    for (k, v) in patch {
        e.insert(k.clone(), v.clone());
    }
    e.insert("key".into(), Value::from(key));
    desk.insert(key.into(), Value::Object(e));
    desk
}

impl RunLoop {
    /// Writes a turn stub (merged by id), the guest's desk entry (merged by key) and an answer line, in one change
    /// under the board's lock. Blocking.
    fn guest_write(&self, slug: &str, id: &str, stub: Map<String, Value>, desk: Option<(&str, Map<String, Value>)>, answer: Option<String>) -> Result<(), RunError> {
        let file = self.tickets.ticket_dir(slug, id).join(TURNS_FILE);
        let key = desk.as_ref().map(|(k, _)| k.to_string());
        let dpatch = desk.map(|(_, d)| d);
        self.tickets
            .update_with(slug, id, move |meta| {
                let turns = with_turn(turns_of(meta), &stub);
                if let Some(a) = answer {
                    let line = js::stringify(&json!({ "id": stub.get("id").cloned().unwrap_or(Value::Null), "at": crate::tickets::writer::now(), "answer": a }));
                    ckanban_core::jsonl::append_line(&file, &line).map_err(|e| (500, format!("couldn't keep the guest's answer: {e}")))?;
                    compact_answers(&file, &turns);
                }
                let mut p = obj(json!({ "guestTurns": turns }));
                if let (Some(k), Some(d)) = (key, dpatch) {
                    p.insert("guests".into(), Value::Object(with_desk(desk_of(meta), &k, &d)));
                }
                Ok(p)
            })
            .map(|_| ())
            .map_err(RunError::from)
    }

    /// Changes one turn stub (by id) if the ticket still has it. Blocking; a failed write is only logged.
    fn guest_patch(&self, slug: &str, id: &str, turn: &str, mut patch: Map<String, Value>, desk: Option<(&str, Map<String, Value>)>, answer: Option<String>) {
        patch.insert("id".into(), Value::from(turn));
        if let Err(e) = self.guest_write(slug, id, patch, desk, answer) {
            eprintln!("[guest] {slug}/{id} {turn}: {}", e.message);
        }
    }

    /// The desk key of whoever works at `t`'s desk, as a guest of that name would have it (`Pick::key`): the teammate
    /// there while it runs on the ticket's AI, as `desk_row`. Else (deleted, or an AI with no teammate yet, for whom
    /// `at_desk` names the board's default) the AI's own.
    pub(super) fn seat_key(&self, slug: &str, t: &Tk) -> String {
        let ai = self.tickets.provider_of(slug, t, self.profile(slug).as_ref());
        if let Some(n) = t.s("teammate").filter(|n| crate::team::memory::personal_id(n)) {
            return n.into();
        }
        if self.who(slug).is_some_and(|w| w.personal) {
            return self.at_desk(slug, t).map(|d| d.name).unwrap_or_default();
        }
        let row = self.at_desk(slug, t).and_then(|d| d.row).filter(|r| ts_of(r, "provider") == Some(ai.as_str()));
        match row {
            Some(r) if crate::team::presets::ai_of(&r).is_none() => ts_of(&r, "name").map(str::to_string).unwrap_or(ai),
            _ => ai,
        }
    }

    /// Why `key` can't take over this desk now: it is answering here as a visitor, or has a message waiting for that
    /// answer, and nobody sits at one desk twice.
    pub(super) fn visits_now(&self, slug: &str, id: &str, seat: &super::seat::Seat) -> Option<RunError> {
        let key = seat.teammate.as_deref().unwrap_or(seat.ai);
        let visiting = self.guest_jobs.lock().contains_key(&format!("{slug}/{id}/{key}"));
        visiting.then(|| RunError::conflict(format!("{} is still answering here as a visitor: try again once it has answered.", self.mention(slug, &seat.who))))
    }

    /// The guest a message the user typed on `t` asks, if it names one who doesn't sit there (blocking: reads the
    /// board's teammate files).
    pub(super) fn guest_pick(&self, slug: &str, t: &Tk, text: &str, mentions: &[Value]) -> Result<Option<(Pick, Option<u64>)>, RunError> {
        let names = parse_mentions(text);
        if names.is_empty() {
            return Ok(None);
        }
        let who = self.who(slug);
        if let Some(w) = who.as_ref().filter(|w| w.personal) {
            // Resolve every selection against the same snapshot used for routing.
            for item in mentions {
                let handle = item["handle"].as_str().unwrap_or_default();
                let id = item["id"].as_str().unwrap_or_default();
                if !names.iter().any(|n| n == handle)
                    || w.choice(id).and_then(|r| ts_of(r, "handle")) != Some(handle)
                    || w.choice(handle).is_some_and(|r| ts_of(r, "name") != Some(id))
                {
                    return Err(RunError::conflict(format!("Pick {} again or remove the mention.", super::seat::mention(Some(w), handle))));
                }
            }
            let mut ids = Vec::new();
            for n in &names {
                let handle = |r: &Map<String, Value>| ts_of(r, "handle") == Some(n.as_str());
                if let Some(row) = w.choice(n).or_else(|| w.rows.iter().find(|r| handle(r))) {
                    ids.push(row["name"].as_str().unwrap_or_default().to_owned());
                } else if choice::ai_id(n).is_some() || crate::team::memory::personal_id(n)
                    || w.archive.iter().any(|r| handle(r) || ts_of(r, "name") == Some(n.as_str()))
                {
                    // Never send a visitor's message to the desk by accident.
                    return Err(RunError { status: 409, message: format!("Choose an available teammate instead of {}.", super::seat::mention(Some(w), n)) });
                }
            }
            let pick = pick_guest(&ids, &self.seat_key(slug, t), |_| Some(Mate::Own));
            return Ok(pick.map(|mut p| {
                p.handle = super::seat::display_handle(Some(w), &p.key);
                for other in &mut p.others {
                    *other = super::seat::display_handle(Some(w), other);
                }
                (p, (!mentions.is_empty()).then_some(w.core_revision))
            }));
        }
        if !mentions.is_empty() {
            return Err(RunError::conflict("Pick an available teammate again."));
        }
        // The gallery's teammates can be asked too before they are added.
        let needs_team = names.iter().any(|n| choice::ai_id(n).is_none() && n != crate::team::presets::MAIN_PRESET && who.as_ref().is_none_or(|w| w.get(n).is_none()));
        let presets = if needs_team { self.team.get().map(|t| t.presets(slug)) } else { None };
        Ok(pick_guest(&names, &self.seat_key(slug, t), |n| match who.as_ref().and_then(|w| w.get(n)) {
            Some(r) => Some(crate::team::presets::ai_of(r).map(Mate::OfAi).unwrap_or(Mate::Own)),
            None => presets.as_ref().is_some_and(|l| l.iter().any(|p| p.get("name").and_then(Value::as_str) == Some(n))).then_some(Mate::Own),
        }).map(|p| (p, None)))
    }

    /// The teammate `name` with its AI settled, also under the name it has now when it was renamed, or None.
    fn teammate_of(&self, slug: &str, name: &str) -> Option<Map<String, Value>> {
        if let Some(w) = self.who(slug).filter(|w| w.personal) {
            return w.get(name).filter(|r| r.contains_key("botId")).cloned();
        }
        let all = self.team.get()?.resolved_presets(slug);
        let by = |n: &str| all.iter().find(|p| p.get("name").and_then(Value::as_str) == Some(n)).cloned();
        by(name).or_else(|| by(self.who(slug)?.named(name, "")?.get("name")?.as_str()?))
    }

    /// Who sits at `t`'s desk as a visitor's lines name it: "@handle", or the AI's name on a board without teammates.
    fn desk_words(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> String {
        match self.at_desk(slug, t) {
            Some(d) => self.mention(slug, &d.name),
            None if self.who(slug).is_some_and(|w| w.personal) => "the unassigned desk".into(),
            None => provider_name(&self.tickets.provider_of(slug, t, profile)).to_string(),
        }
    }

    /// The guest is a teammate the board doesn't have any more.
    pub(super) fn guest_gone(&self, slug: &str, pick: &Pick) -> bool {
        match &pick.who {
            GuestWho::Ai(_) => self.team.get().is_some_and(|t| t.personal_enabled()),
            GuestWho::Teammate(n) => self.team.get().is_some() && self.teammate_of(slug, n).is_none(),
        }
    }

    /// What `pick` is saved with and runs on now.
    pub(super) fn guest_ai(
        &self,
        slug: &str,
        pick: &Pick,
        ais: &[AiInfo],
        profile: Option<&Map<String, Value>>,
        bound: Option<&Value>,
    ) -> (Saved, RunOn, Option<String>, Option<Map<String, Value>>) {
        let (saved, preset) = match &pick.who {
            GuestWho::Ai(ai) => match self.who(slug).and_then(|w| w.of_ai(ai).cloned()) {
                Some(p) => (saved_for(Some(&p), ais), Some(p)),
                None => (Saved { provider: ai, model: None, effort: None, picked: true, from: "gallery" }, None),
            },
            GuestWho::Teammate(n) => {
                let p = bound.and_then(Value::as_object).cloned().or_else(|| self.teammate_of(slug, n));
                (saved_for(p.as_ref(), ais), p)
            }
        };
        let (on, note) = run_on(saved.provider, &saved, profile, ais, &pick.handle);
        (saved, on, note, preset)
    }

    fn guest_cant(&self, ais: &[AiInfo], ai: &'static str, now: f64) -> Option<String> {
        if self.providers.get(ai).is_none() {
            return Some(format!("{} isn't available on this board", provider_name(ai)));
        }
        if !choice::can_run(ais, ai) {
            return Some(cant_run_words(ais, ai, now));
        }
        None
    }

    /// The user's message to a guest: its turn stub is written first (with the user's line), then the guest runs in
    /// the background, or waits behind its own earlier message. Ok: the turn's id. Nothing reaches the ticket's own
    /// AI. Blocking.
    pub(super) fn ask_guest(&self, slug: &str, id: &str, text: &str, pick: Pick, revision: Option<u64>) -> Result<String, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let profile = self.profile(slug);
        let ais = self.ai_infos();
        let now = self.now();
        if self.guest_gone(slug, &pick) {
            return Err(RunError { status: 409, message: "Choose an available teammate.".into() });
        }
        // An AI asked for the first time, or whose teammate was deleted, has its teammate from now on. Only one that is
        // set up: a mention of another answers why it can't, and leaves nothing behind.
        if let (GuestWho::Ai(ai), Some(team)) = (&pick.who, self.team.get())
            && !team.personal_enabled()
            && ais.iter().any(|a| a.id == *ai && a.ready)
            && let Err(e) = team.ensure_ai(slug, ai)
        {
            eprintln!("[team] {slug}: no teammate for {ai} yet: {}", e.message);
        }
        let (_, on, _, preset) = self.guest_ai(slug, &pick, &ais, profile.as_ref(), t.get("guests").and_then(|g| g.get(&pick.key)?.get("botSeat")));
        let who = who_name(&pick);
        let turn = new_turn_id(now);
        let read_only = read_only_why(&t);
        let mut stub = obj(json!({
            "id": turn,
            "key": pick.key,
            "botSeat":preset.as_ref().filter(|p|p.contains_key("botId")),
            "kind": if matches!(pick.who, GuestWho::Ai(_)) { "ai" } else { "teammate" },
            "ai": on.ai,
            "model": on.model,
            "effort": on.effort,
            "modelLabel": ai_label(&ais, on.ai, on.model.as_deref()),
            "teammate": match &pick.who { GuestWho::Teammate(n) => Value::from(n.clone()), _ => Value::Null },
            "avatar": preset.as_ref().and_then(|p| p.get("avatar")).cloned().unwrap_or(Value::Null),
            "askedBy": "user",
            "at": ckanban_core::time::iso(now),
            "text": clip(text, TEXT_MAX),
            "readOnly": read_only.is_some(),
            "readOnlyWhy": read_only,
            "plan": on.ai != CLAUDE,
            "notice": pick.notice(),
        }));
        let job = Job { turn: turn.clone(), pick: pick.clone(), text: text.to_string(), at_ms: now };
        // Recheck the snapshot and prevent registry changes through publication
        // (held, failed, queued or working). Later dispatch uses the permanent key.
        let _registry = revision.map(|rev| crate::team::bots::Store::new(&self.root).guard_revision(rev))
            .transpose().map_err(|_| RunError::conflict("Teammates changed. Pick the teammate again."))?;
        // At its usage limit: the message waits for it (`guest_held`).
        if let Some(till) = super::guest_held::rests(&ais, on.ai)
            && self.providers.get(on.ai).is_some()
        {
            if let Some(e) = self.guest_hold_full(&t, &pick.key, &who) {
                return Err(e);
            }
            stub.extend(super::guest_held::held_fields(on.ai, &who, till.as_deref().and_then(ckanban_core::time::parse_date), now));
            stub.extend(super::guest_held::full_text(text));
            self.guest_write(slug, id, stub, None, None)?;
            return Ok(turn);
        }
        // Can't run now: the turn fails at once and nothing starts.
        if let Some(words) = self.guest_cant(&ais, on.ai, now) {
            stub.insert("status".into(), "failed".into());
            stub.insert("statusLine".into(), Value::from(format!("{words}, so {who} didn't answer.")));
            stub.insert("endedAt".into(), Value::from(ckanban_core::time::iso(now)));
            self.guest_write(slug, id, stub, None, None)?;
            return Ok(turn);
        }
        let full = format!("{slug}/{id}/{}", pick.key);
        // The stub is written under the jobs lock, so the running turn never looks for a waiting turn not written yet
        // (this lock is taken before the board's, never after).
        let mut jobs = self.guest_jobs.lock();
        let slot = jobs.entry(full.clone()).or_default();
        if slot.current.is_some() {
            if slot.queue.len() >= QUEUE_MAX {
                return Err(RunError { status: 429, message: format!("{who} already has {QUEUE_MAX} messages waiting; ask again once it answers.") });
            }
            stub.insert("status".into(), "queued".into());
            stub.insert("statusLine".into(), Value::from(format!("Waits for {who} to finish its answer, then goes next.")));
            self.guest_write(slug, id, stub, None, None)?;
            slot.queue.push_back(job);
            return Ok(turn);
        }
        stub.insert("status".into(), "working".into());
        stub.insert("statusLine".into(), Value::from(format!("{who} is starting.")));
        if let Err(e) = self.guest_write(slug, id, stub, None, None) {
            if slot.queue.is_empty() {
                jobs.remove(&full);
            }
            return Err(e);
        }
        let activity = self.team.get().and_then(|team| team.activity.start(&job.pick.key));
        slot.current = Some(turn.clone());
        drop(jobs);
        let me = self.arc();
        let (s, i) = (slug.to_string(), id.to_string());
        self.rt.spawn(async move {
            let _activity = activity;
            me.guest_worker(s, i, full, job).await
        });
        Ok(turn)
    }

    /// A held turn goes in its guest's line (`guest_held`): it runs now when the guest is free, else after its turn.
    pub(super) fn guest_enqueue(&self, slug: &str, id: &str, mut job: Job, who: &str) -> Result<(), RunError> {
        let full = format!("{slug}/{id}/{}", job.pick.key);
        let mut jobs = self.guest_jobs.lock();
        let slot = jobs.entry(full.clone()).or_default();
        let busy = slot.current.is_some();
        let (status, line) = if busy { ("queued", format!("Waits for {who} to finish its answer, then goes next.")) } else { ("working", format!("{who} is starting.")) };
        // Only a turn still held: one the user took back or sent meanwhile stays as it is.
        let turn = job.turn.clone();
        let line2 = line.clone();
        // The words as they are at this write: the user may have changed them since the caller read the turn.
        let words = Arc::new(parking_lot::Mutex::new(None));
        let w = words.clone();
        let took = self.tickets.update_with(slug, id, move |meta| {
            let mut turns = turns_of(meta);
            let Some(Value::Object(m)) = turns.iter_mut().find(|x| x.get("id").and_then(Value::as_str) == Some(turn.as_str()) && x.get("status").and_then(Value::as_str) == Some(super::guest_held::HELD)) else {
                return Err((409, "this message isn't waiting any more".into()));
            };
            *w.lock() = Some(super::guest_held::words(m));
            m.insert("status".into(), status.into());
            m.insert("statusLine".into(), Value::from(line2));
            m.shift_remove("restsTill");
            m.shift_remove("fullText");
            m.shift_remove("cutOff");
            Ok(obj(json!({ "guestTurns": turns })))
        });
        if let Err(e) = took.map_err(RunError::from) {
            if !busy && slot.queue.is_empty() {
                jobs.remove(&full);
            }
            return Err(e);
        }
        if let Some(text) = words.lock().take() {
            job.text = text;
        }
        if busy {
            slot.queue.push_back(job);
            return Ok(());
        }
        let activity = self.team.get().and_then(|team| team.activity.start(&job.pick.key));
        slot.current = Some(job.turn.clone());
        drop(jobs);
        let me = self.arc();
        let (s, i) = (slug.to_string(), id.to_string());
        self.rt.spawn(async move {
            let _activity = activity;
            me.guest_worker(s, i, full, job).await
        });
        Ok(())
    }

    /// Runs a guest's turns one after another until none waits.
    async fn guest_worker(self: Arc<Self>, slug: String, id: String, full: String, first: Job) {
        let mut job = first;
        loop {
            self.clone().guest_turn(&slug, &id, &job).await;
            let next = {
                let mut jobs = self.guest_jobs.lock();
                let next = jobs.get_mut(&full).and_then(|s| s.queue.pop_front());
                match &next {
                    Some(j) => {
                        if let Some(s) = jobs.get_mut(&full) {
                            s.current = Some(j.turn.clone());
                        }
                    }
                    None => {
                        jobs.remove(&full);
                    }
                }
                next
            };
            match next {
                Some(j) if !self.shutting_down() => job = j,
                _ => {
                    // A restart waiting for quiet looks again (`busy_boards` lists guests).
                    let me = self.clone();
                    let _ = tokio::task::spawn_blocking(move || me.restart_work_changed()).await;
                    return;
                }
            }
        }
    }

    /// The turns of this ticket's guests working or waiting in this process.
    fn guest_live(&self, slug: &str, id: &str) -> HashSet<String> {
        let pre = format!("{slug}/{id}/");
        self.guest_jobs.lock().iter().filter(|(k, _)| k.starts_with(&pre)).flat_map(|(_, s)| s.current.iter().cloned().chain(s.queue.iter().map(|j| j.turn.clone()))).collect()
    }

    /// One guest turn, from its start to its answer.
    async fn guest_turn(self: Arc<Self>, slug: &str, id: &str, job: &Job) {
        let (sl, i2) = (slug.to_string(), id.to_string());
        let me = self.clone();
        let Ok(Some(t)) = tokio::task::spawn_blocking(move || me.get(&sl, &i2)).await else { return };
        let pick = job.pick.clone();
        let who = who_name(&pick);
        let fail = |me: &Arc<RunLoop>, line: String| {
            let (me, s, i, turn) = (me.clone(), slug.to_string(), id.to_string(), job.turn.clone());
            async move {
                let _ = tokio::task::spawn_blocking(move || {
                    let now = me.now();
                    me.guest_patch(&s, &i, &turn, obj(json!({ "status": "failed", "statusLine": line, "endedAt": ckanban_core::time::iso(now) })), None, None);
                })
                .await;
            }
        };
        let me = self.clone();
        let bound = t.get("guestTurns").and_then(Value::as_array).and_then(|turns| turns.iter().find(|v| v["id"] == job.turn)?.get("botSeat")).cloned();
        let (sl, p2) = (slug.to_string(), pick.clone());
        let Ok((profile, ais, (_, on, model_note, preset), gone, rests, cant)) = tokio::task::spawn_blocking(move || {
            let profile = me.profile(&sl);
            let ais = me.ai_infos();
            let ai = me.guest_ai(&sl, &p2, &ais, profile.as_ref(), bound.as_ref());
            // As `guest_gone`, from this one read of the team.
            let gone = me.guest_gone(&sl, &p2);
            let rests = super::guest_held::rests(&ais, ai.1.ai);
            let cant = me.guest_cant(&ais, ai.1.ai, me.now());
            (profile, ais, ai, gone, rests, cant)
        })
        .await
        else {
            return;
        };
        if gone {
            // Deleted while this waited behind its earlier answer: kept, so an Undo of the deletion still gets it answered.
            let now = self.now();
            let mut stub = obj(json!({ "status": super::guest_held::HELD, "statusLine": super::guest_held::gone_line(&pick.key), "restsTill": null, "heldAt": ckanban_core::time::iso(now), "gone": true }));
            stub.extend(super::guest_held::full_text(&job.text));
            let (me, s, i, turn) = (self.clone(), slug.to_string(), id.to_string(), job.turn.clone());
            let _ = tokio::task::spawn_blocking(move || me.guest_patch(&s, &i, &turn, stub, None, None)).await;
            return;
        }
        if let Some(till) = rests {
            // At its limit by the time its turn came: it waits again.
            let (me, s, i, turn, w) = (self.clone(), slug.to_string(), id.to_string(), job.turn.clone(), who.clone());
            let mut stub = super::guest_held::held_fields(on.ai, &w, till.as_deref().and_then(ckanban_core::time::parse_date), self.now());
            stub.extend(super::guest_held::full_text(&job.text));
            let _ = tokio::task::spawn_blocking(move || me.guest_patch(&s, &i, &turn, stub, None, None)).await;
            return;
        }
        if let Some(words) = cant {
            fail(&self, format!("{words}, so {who} didn't answer.")).await;
            return;
        }
        let Some(provider) = self.providers.get(on.ai) else {
            fail(&self, format!("{} isn't available on this board, so {who} didn't answer.", provider_name(on.ai))).await;
            return;
        };
        let dir = ts(&t, "workdir").or_else(|| ts(&t, "worktree")).map(str::to_string).or_else(|| profile.as_ref().and_then(|p| p.get("path")).and_then(Value::as_str).map(str::to_string)).unwrap_or_default();
        if dir.is_empty() || !Path::new(&dir).exists() {
            fail(&self, format!("The ticket's folder is missing, so {who} can't read it.")).await;
            return;
        }
        let dirp = PathBuf::from(&dir);
        let read_only = read_only_why(&t);
        let ticket_ai = self.desk_words(slug, &t, profile.as_ref());
        // The ticket's AI mid-turn: what it changed in this turn so far.
        let mid = self.run_of(slug, id).map(|r| {
            let st = r.st.lock();
            (st.turn_started_ms, st.head_at_start.clone())
        });
        let avoided: Option<Vec<String>> = match mid.clone() {
            Some((since, head)) if since > 0.0 => {
                let d = dirp.clone();
                Some(tokio::task::spawn_blocking(move || turn_files(&d, since, head.as_deref(), None).into_iter().map(|(p, _)| p).collect()).await.unwrap_or_default())
            }
            Some(_) => Some(Vec::new()),
            None => None,
        };
        // Where this guest's own turn begins.
        let start_ms = self.now();
        let d = dirp.clone();
        let start = tokio::task::spawn_blocking(move || snap(&d, true)).await.unwrap_or_default();
        // Its kept conversation on this ticket.
        let desk = t.get("guests").and_then(|g| g.get(&pick.key)).and_then(Value::as_object).cloned().unwrap_or_default();
        let dstr = |k: &str| desk.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let started = desk.get("sessionStarted") == Some(&Value::Bool(true));
        let conv_ai = dstr("ai");
        let switched = started && conv_ai.as_deref().is_some_and(|c| c != on.ai);
        let session_id = dstr("sessionId").filter(|_| !switched && started).unwrap_or_else(crate::git::landing::random_uuid);
        let resume = if !switched && started {
            let (p, sid, own) = (provider.clone(), session_id.clone(), self.tickets.ticket_dir(slug, id));
            tokio::task::spawn_blocking(move || p.history().guest_kept(&sid, &own)).await.unwrap_or(false)
        } else {
            false
        };
        let fresh_why = if switched {
            Some(format!("{who} now runs on {}, so it starts a new conversation.", provider_name(on.ai)))
        } else if started && !resume {
            Some(format!("{who}'s earlier conversation is gone, so it starts fresh."))
        } else {
            None
        };
        // What it reads: the chat, and on a resume only what changed since its last turn.
        let (me, sid) = (self.clone(), t.s("sessionId").filter(|s| !s.is_empty()).map(str::to_string));
        let entries = match sid {
            Some(s) => tokio::task::spawn_blocking(move || me.sessions.entries(&s)).await.unwrap_or_default(),
            None => Vec::new(),
        };
        let since_files: Vec<String> = match (resume, desk.get("lastTurnEndMs").and_then(Value::as_f64)) {
            (true, Some(end)) => {
                let (d, h) = (dirp.clone(), dstr("headAtEnd"));
                tokio::task::spawn_blocking(move || turn_files(&d, end, h.as_deref(), None).into_iter().map(|(p, _)| p).collect()).await.unwrap_or_default()
            }
            _ => Vec::new(),
        };
        // What this guest remembers: in the first message of its conversation here, never again on a resume.
        let memory = {
            let (me, s, who) = (self.clone(), slug.to_string(), pick.who.clone());
            tokio::task::spawn_blocking(move || {
                let name = match who {
                    GuestWho::Ai(ai) => me.who(&s).map_or_else(|| ai.to_string(), |w| w.name_of_ai(ai)),
                    GuestWho::Teammate(n) => n,
                };
                crate::team::memory::for_run(&ckanban_core::DataDir::new(me.root.clone()), &s, Some(&name), true)
            }).await.unwrap_or_default()
        };
        let ctx = PromptCtx {
            t: &t,
            ticket_ai: &ticket_ai,
            job,
            who: &who,
            now: self.now(),
            entries: &entries,
            desk: &desk,
            since_files: &since_files,
            mid: avoided.as_deref(),
            model_note: model_note.as_deref(),
            fresh_why: fresh_why.as_deref(),
            memory: &memory,
        };
        let fresh_prompt = full_prompt(&ctx);
        let prompt = if resume { delta_prompt(&ctx) } else { fresh_prompt.clone() };
        let newest_chat = chat_digest(&entries, None, &ticket_ai, self.now()).1;
        let mut status = working_line(&who, &ticket_ai, avoided.as_ref().map(Vec::len), read_only.as_deref(), fresh_why.as_deref());
        let (avoid_json, avoid_more) = files_json(&avoided.clone().unwrap_or_default().into_iter().map(|p| (p, "changed")).collect::<Vec<_>>());
        let kind = if matches!(pick.who, GuestWho::Ai(_)) { "ai" } else { "teammate" };
        let desk_patch = obj(json!({
            "botSeat":preset.as_ref().filter(|p|p.contains_key("botId")),
            "kind": kind,
            "ai": on.ai,
            "teammate": match &pick.who { GuestWho::Teammate(n) => Value::from(n.clone()), _ => Value::Null },
            "label": ai_label(&ais, on.ai, on.model.as_deref()),
            "model": on.model,
            "effort": on.effort,
            "sessionId": session_id,
            "sessionStarted": resume,
            "firstAt": dstr("firstAt").unwrap_or_else(|| ckanban_core::time::iso(start_ms)),
            "lastTurnStartMs": start_ms,
        }));
        {
            let me = self.clone();
            let (s, i, turn, key) = (slug.to_string(), id.to_string(), job.turn.clone(), pick.key.clone());
            let p = obj(json!({
                "status": "working", "statusLine": status.clone(), "startedAt": ckanban_core::time::iso(start_ms), "ai": on.ai, "model": on.model, "effort": on.effort,
                "modelLabel": ai_label(&ais, on.ai, on.model.as_deref()), "readOnly": read_only.is_some(), "readOnlyWhy": read_only, "plan": on.ai != CLAUDE,
                "resumed": resume, "midTurn": avoided.is_some(), "avoided": if avoided.is_some() { avoid_json } else { Value::Null }, "avoidedMore": avoid_more,
            }));
            let _ = tokio::task::spawn_blocking(move || me.guest_patch(&s, &i, &turn, p, Some((&key, desk_patch)), None)).await;
        }
        let instructions = guest_instructions(
            &pick.handle,
            (&t.id, &t.title),
            &ticket_ai,
            &dir,
            read_only.as_deref(),
            preset.as_ref().and_then(crate::team::presets::own_prompt),
        );
        let claude = on.ai == CLAUDE;
        let cap = if claude { super::prompt::run_cap_for(&t, profile.as_ref()) } else { None };
        // The run, once more fresh when the AI no longer has the conversation it was asked to resume.
        let mut attempt = (if resume { Conversation::Resume(session_id.clone()) } else { Conversation::New(session_id.clone()) }, prompt);
        let mut retried = false;
        // A run of this ticket as its own AI gets it (`run_setup`): the guest runs the same way on its AI.
        let base = {
            let (me, s, t2, p) = (self.clone(), slug.to_string(), t.clone(), profile.clone().unwrap_or_default());
            let no_browsers = super::prompt::RunBrowsers { no_chrome: true, ..Default::default() };
            let out = self.outputs_dir(slug, id).to_string_lossy().into_owned();
            let refine = super::rules::chat_mode_for(&t.status) == "refine";
            let ultracode = claude && super::prompt::run_options(Some(&t), profile.as_ref(), !refine).1;
            match tokio::task::spawn_blocking(move || me.run_setup(&s, &t2, &p, refine, "", false, None, None, Some(&no_browsers), &out)).await {
                Ok(mut b) => {
                    b.features.ultracode = ultracode;
                    b
                }
                Err(_) => return,
            }
        };
        let (out, timed_out, stopped, conv_id, conv_started) = loop {
            let pass = new_pass(slug, id);
            let setup = guest_setup(
                base.clone(),
                GuestRun {
                    cwd: dirp.clone(),
                    conversation: attempt.0.clone(),
                    prompt: attempt.1.clone(),
                    instructions: instructions.clone(),
                    model: on.model.clone(),
                    effort: on.effort.clone(),
                    pass: pass.clone(),
                    cap,
                },
            );
            let r = self.clone().guest_run(slug, id, job, &who, provider.clone(), setup, &status).await;
            drop_pass(&pass);
            let Some((out, timed_out, stopped, conv_id, conv_started)) = r else { return };
            let resumed = matches!(attempt.0, Conversation::Resume(_));
            // The error as the ticket's own runs read it (`once.rs`): its stderr, else its last words.
            let error = if js::trim(&out.stderr).is_empty() { js::trim(&provider.final_text(&out.events)).to_string() } else { js::trim(&out.stderr).to_string() };
            if resumed && !retried && !timed_out && !stopped && out.code != 0 && provider.conversation_missing(&error, &out.events) {
                retried = true;
                let line = format!("{who}'s earlier conversation is gone, so it starts fresh.");
                let s2 = working_line(&who, &ticket_ai, avoided.as_ref().map(Vec::len), read_only.as_deref(), Some(&line));
                status = s2.clone();
                let fresh_id = crate::git::landing::random_uuid();
                let (me, s, i, turn, key) = (self.clone(), slug.to_string(), id.to_string(), job.turn.clone(), pick.key.clone());
                let d = obj(json!({ "sessionId": fresh_id, "sessionStarted": false }));
                let _ = tokio::task::spawn_blocking(move || me.guest_patch(&s, &i, &turn, obj(json!({ "statusLine": s2, "resumed": false })), Some((&key, d)), None)).await;
                attempt = (Conversation::New(fresh_id), fresh_prompt.clone());
                continue;
            }
            break (out, timed_out, stopped, conv_id, conv_started);
        };
        if self.shutting_down() {
            return;
        }
        let session_now = conv_id.unwrap_or_else(|| match &attempt.0 {
            Conversation::Resume(s) | Conversation::New(s) => s.clone(),
            #[allow(unreachable_patterns)]
            _ => session_id.clone(),
        });
        let hit = if stopped || timed_out { None } else { provider.limit(&out.events, if out.code != 0 { &out.stderr } else { "" }) };
        // The AI's "you've hit your limit" is its last text too, and no answer.
        let last = provider.final_text(&out.events);
        let answer_raw = if hit.as_ref().is_some_and(|h| js::trim(&h.message) == js::trim(&last)) { String::new() } else { js::trim(&super::text::result_body(&last)).to_string() };
        let answer = if answer_raw.is_empty() { String::new() } else { clip(&answer_raw, ANSWER_MAX) };
        let end_ms = self.now();
        // What changed in its turn. A file the ticket's AI had changed too stays in the list, marked: either one may
        // have written over the other.
        // Only the guest's own: what its edit tools named, and of the rest what the ticket's AI didn't change meanwhile
        // (its saves, since a guest can't save, and its own edits).
        let running = self.run_of(slug, id).is_some();
        let (d, st2, me, own_ev, activity) = (dirp.clone(), start.clone(), self.clone(), out.clone(), self.tickets.ticket_dir(slug, id).join("activity.jsonl"));
        let (sl, i2, av) = (slug.to_string(), id.to_string(), avoided.clone().unwrap_or_default());
        let at_start = mid.is_some();
        let (files, end, ticket_busy, at_desk) = tokio::task::spawn_blocking(move || {
            // A ticket run that began and ended inside the guest's turn shows only on the ticket.
            let now_t = me.get(&sl, &i2);
            let runs = now_t.as_ref().map(|t| [t.get("lastRunAt"), t.get("runStartedAt")]).unwrap_or([None, None]);
            let ticket_busy = ticket_worked(at_start, running, &runs, start_ms);
            let folder = turn_files(&d, start_ms, st2.head.as_deref(), Some(&st2.dirty));
            let end = snap(&d, false);
            let own = own_edits(&own_ev.events, &d);
            let edits = if ticket_busy && activity.exists() {
                let real = d.canonicalize().ok();
                crate::git::overlap::relative_files(me.digests.get_now(&activity).current_run_edits(), &d, real.as_deref())
            } else {
                Vec::new()
            };
            let ticket = ticket_changes(&d, st2.head.as_deref(), end.head.as_deref(), ticket_busy, edits);
            // Somebody else may sit there by now: that one reads the answer.
            let at_desk = now_t.map(|t| me.desk_words(&sl, &t, me.profile(&sl).as_ref()));
            (guest_own_files(folder, &own, &ticket, &av), end, ticket_busy, at_desk)
        })
        .await
        .unwrap_or_default();
        let (files, both) = guest_files(files, avoided.as_deref().unwrap_or(&[]), read_only.is_some());
        let moved = start.git && (start.head != end.head || start.refs != end.refs) && read_only.is_none();
        let reader = at_desk.unwrap_or_else(|| ticket_ai.clone());
        let workers = if reader == ticket_ai { reader.clone() } else { format!("{ticket_ai} or {reader}") };
        let saved_line = saved_words(moved, read_only.is_some(), ticket_busy, &who, &workers);
        let (state, mut line) = if timed_out {
            ("failed", format!("{who} didn't answer within {} minutes, so the board stopped it.", GUEST_TIMEOUT_MS / 60_000))
        } else if stopped {
            ("failed", format!("{who} was stopped before it answered."))
        } else if hit.is_some() {
            ("failed", format!("{} hit its usage limit, so {who} didn't answer.", provider_name(on.ai)))
        } else if out.code != 0 && answer.is_empty() {
            let tail: Vec<&str> = out.stderr.trim().lines().collect();
            let tail = tail[tail.len().saturating_sub(2)..].join(" ");
            ("failed", if tail.is_empty() { format!("{who}'s run failed ({}).", provider.exit_words(out.code)) } else { format!("{who}'s run failed: {}", clip(&tail, 300)) })
        } else if answer.is_empty() {
            ("failed", format!("{who} ended without an answer."))
        } else {
            ("done", format!("{reader} gets {who}'s answer with your next message."))
        };
        if let Some(s) = &saved_line {
            line.push(' ');
            line.push_str(s);
        }
        if !both.is_empty() {
            line.push(' ');
            // The one who was at work when the visit began.
            line.push_str(&both_line(&ticket_ai, &both));
        }
        // A Claude guest's dollars go to the ticket's side spend; other AIs run on the user's plan.
        let cost = if claude {
            out.events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result")).and_then(|e| e.get("total_cost_usd")).and_then(Value::as_f64).filter(|c| c.is_finite() && *c > 0.0)
        } else {
            None
        };
        let (fj, more) = files_json_both(&files, &both.iter().cloned().collect());
        let note_pending = state == "done" || !files.is_empty() || moved;
        let mut stub = obj(json!({
            "status": state, "statusLine": line, "endedAt": ckanban_core::time::iso(end_ms), "files": fj, "moreFiles": more,
            "savedToHistory": moved, "bothWorked": ticket_busy, "notePending": note_pending, "hasAnswer": !answer.is_empty(),
        }));
        // Cut off by its limit before it answered or changed anything: the message waits for it again, whole.
        if let Some(h) = hit.as_ref().filter(|_| answer.is_empty() && files.is_empty() && !moved) {
            let till = h.resets_at_ms.or_else(|| Some(super::limit::parse_reset(&h.message, end_ms)).filter(|r| r.is_finite() && *r > end_ms));
            stub = super::guest_held::held_fields(on.ai, &who, till, end_ms);
            stub.insert("cutOff".into(), true.into());
            stub.extend(super::guest_held::full_text(&job.text));
        }
        if let Some(c) = cost {
            stub.insert("costUsd".into(), ckanban_core::jsnum::num(c));
        }
        let mut dp = obj(json!({
            "ai": on.ai, "sessionId": session_now, "sessionStarted": conv_started, "lastTurnStartMs": start_ms, "lastTurnEndMs": end_ms,
            "lastTitle": t.title, "lastStatus": t.status, "headAtEnd": end.head,
            "turns": desk.get("turns").and_then(Value::as_u64).unwrap_or(0) + 1,
        }));
        if let Some(n) = newest_chat {
            dp.insert("lastChatAt".into(), Value::from(n));
        }
        let me = self.clone();
        let (s, i, turn, key) = (slug.to_string(), id.to_string(), job.turn.clone(), pick.key.clone());
        let side = ckanban_core::DataDir::new(self.root.clone()).side_spend_path(slug, id);
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(c) = cost
                && let Err(e) = crate::runs::side_call::add_side_spend(&side, "guest", c, None)
            {
                eprintln!("[guest] {s}/{i}: couldn't record the spend: {e}");
            }
            me.guest_patch(&s, &i, &turn, stub, Some((&key, dp)), (!answer.is_empty()).then_some(answer));
        })
        .await;
    }

    /// Starts one run of a guest and waits for it (at most `GUEST_TIMEOUT_MS`): (its output, timed out, stopped, the
    /// conversation id its AI reported, whether its conversation started). None: the board is shutting down.
    #[allow(clippy::too_many_arguments)]
    /// A guest's handle: the teammate named, or the AI's own teammate.
    fn guest_name(&self, slug: &str, pick: &Pick) -> String {
        match &pick.who {
            GuestWho::Teammate(_) => pick.key.clone(),
            GuestWho::Ai(ai) => self.who(slug).map_or_else(|| pick.key.clone(), |w| w.name_of_ai(ai)),
        }
    }

    async fn guest_run(
        self: Arc<Self>,
        slug: &str,
        id: &str,
        job: &Job,
        who: &str,
        provider: Arc<dyn crate::provider::Provider>,
        setup: RunSetup,
        status: &str,
    ) -> Option<(Arc<crate::provider::RunOutput>, bool, bool, Option<String>, bool)> {
        let resumed = matches!(setup.conversation, Some(Conversation::Resume(_)));
        let asked_id = match &setup.conversation {
            Some(Conversation::Resume(s) | Conversation::New(s)) => Some(s.clone()),
            _ => None,
        };
        let started = Arc::new(parking_lot::Mutex::new((resumed, None::<String>)));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Map<String, Value>>();
        let writer = {
            let (me, s, i, turn, key) = (self.clone(), slug.to_string(), id.to_string(), job.turn.clone(), job.pick.key.clone());
            tokio::spawn(async move {
                while let Some(p) = rx.recv().await {
                    let (me, s, i, turn, key) = (me.clone(), s.clone(), i.clone(), turn.clone(), key.clone());
                    let _ = tokio::task::spawn_blocking(move || {
                        // A desk change (`sessionStarted`) or a stub change (`activity`).
                        if p.contains_key("sessionStarted") {
                            let mut d = p.clone();
                            d.remove("activity");
                            me.guest_patch(&s, &i, &turn, Map::new(), Some((&key, d)), None);
                        } else {
                            me.guest_patch(&s, &i, &turn, p, None, None);
                        }
                    })
                    .await;
                }
            })
        };
        let mut last_write = 0.0;
        let on_event: crate::provider::OnEvent = {
            let (started, tx, pv, status) = (started.clone(), tx.clone(), provider.clone(), status.to_string());
            Box::new(move |ev: &Value| {
                let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
                if ty == "stream_event" {
                    return;
                }
                let init = ty == "system" && ev.get("subtype").and_then(Value::as_str) == Some("init");
                if init {
                    let mut st = started.lock();
                    if !st.0 || st.1.is_none() {
                        st.0 = true;
                        let mut p = obj(json!({ "sessionStarted": true }));
                        if let Some(cid) = pv.conversation_id(std::slice::from_ref(ev)).filter(|c| Some(c) != asked_id.as_ref()) {
                            st.1 = Some(cid.clone());
                            p.insert("sessionId".into(), Value::from(cid));
                        }
                        let _ = tx.send(p);
                    }
                }
                // The live line: what it does now, at most once per throttle interval.
                let now = ckanban_core::time::now_ms();
                if now - last_write >= STATUS_THROTTLE_MS
                    && let Some(l) = crate::runs::activity::summarize_event(ev, false)
                {
                    last_write = now;
                    let _ = tx.send(obj(json!({ "statusLine": status, "activity": clip(&l, 200) })));
                }
            })
        };
        // On the list of work going on now, by its teammate's handle, until its answer is there.
        let work = {
            let (me, s, p) = (self.clone(), slug.to_string(), job.pick.clone());
            let name = tokio::task::spawn_blocking(move || me.guest_name(&s, &p)).await.ok();
            crate::activity::start_by(crate::activity::Kind::Visit, slug, Some(id), None, name.as_deref(), None)
        };
        let handle = Arc::new(provider.start(setup, RunWatch { on_event, on_waiting: None, stall_ms: 0, on_stall: None }));
        let cut: super::board::CutOff = {
            let (me, s, i, key, who) = (self.clone(), slug.to_string(), id.to_string(), job.pick.key.clone(), who.to_string());
            Arc::new(move || me.guest_cut(&s, &i, &key, &who))
        };
        self.asks.lock().push((handle.clone(), cut));
        let out = tokio::select! {
            o = handle.wait() => Some(o),
            _ = tokio::time::sleep(Duration::from_millis(GUEST_TIMEOUT_MS)) => None,
        };
        let timed_out = out.is_none();
        if timed_out {
            handle.stop();
        }
        let out = handle.wait().await;
        self.asks.lock().retain(|(h, _)| !Arc::ptr_eq(h, &handle));
        drop(work);
        drop(tx);
        let _ = writer.await;
        if self.shutting_down() {
            return None;
        }
        let stopped = !timed_out && handle.stopped();
        let (conv_started, conv_id) = started.lock().clone();
        Some((out, timed_out, stopped, conv_id, conv_started))
    }

    /// A restart cut a guest off: its working and waiting turns say so (blocking).
    fn guest_cut(&self, slug: &str, id: &str, key: &str, who: &str) {
        let now = ckanban_core::time::iso(self.now());
        let line = format!("The board restarted before {who} answered. Ask again if you still need it.");
        let (k, l) = (key.to_string(), line);
        let r = self.tickets.update_with(slug, id, move |meta| {
            let turns: Vec<Value> = turns_of(meta)
                .into_iter()
                .map(|mut t| {
                    let mine = t.get("key").and_then(Value::as_str) == Some(k.as_str()) && matches!(t.get("status").and_then(Value::as_str), Some("working" | "queued"));
                    if mine && let Value::Object(m) = &mut t {
                        m.insert("status".into(), "cut".into());
                        m.insert("statusLine".into(), Value::from(l.clone()));
                        m.insert("endedAt".into(), Value::from(now.clone()));
                    }
                    t
                })
                .collect();
            Ok(obj(json!({ "guestTurns": turns })))
        });
        if let Err((_, e)) = r {
            eprintln!("[guest] {slug}/{id}: {e}");
        }
    }

    /// The board starts: a visitor whose answer an earlier run of the daemon left going isn't here any more. Its turn
    /// says so on the ticket, so no card shows a visitor nobody runs. (A daemon that stopped cleanly did it on its way
    /// out, `guest_cut`; one that was killed didn't.)
    pub(super) fn cut_ghosts(&self, slug: &str, t: &Tk) {
        let live = self.guest_live(slug, &t.id);
        let ghost = |x: &Value| matches!(x.get("status").and_then(Value::as_str), Some("working" | "queued")) && !x.get("id").and_then(Value::as_str).is_some_and(|i| live.contains(i));
        if !t.get("guestTurns").and_then(Value::as_array).is_some_and(|a| a.iter().any(ghost)) {
            return;
        }
        let mut keys: Vec<String> = turns_of(&t.json).iter().filter(|x| ghost(x)).filter_map(|x| x.get("key").and_then(Value::as_str).map(str::to_string)).collect();
        keys.sort();
        keys.dedup();
        for k in keys {
            self.guest_cut(slug, &t.id, &k, &self.mention(slug, &k));
        }
    }

    // ---- what the screens read ----

    /// `GET .../guests`: this ticket's desk and its last turns with their answers. A turn left working or waiting by
    /// an earlier run of the daemon shows as cut. Blocking: reads this one ticket's file and answers file.
    pub fn guests_view(&self, slug: &str, id: &str) -> Result<Value, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let live = self.guest_live(slug, id);
        let answers = read_answers(&self.tickets.ticket_dir(slug, id).join(TURNS_FILE));
        let turns: Vec<Value> = turns_of(&t.json)
            .into_iter()
            .map(|mut x| {
                let tid = x.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                if let Value::Object(m) = &mut x {
                    if matches!(m.get("status").and_then(Value::as_str), Some("working" | "queued")) && !live.contains(&tid) {
                        m.insert("status".into(), "cut".into());
                        m.insert("statusLine".into(), Value::from("The board restarted before this answer came. Ask again if you still need it."));
                    }
                    m.insert("answer".into(), answers.get(&tid).cloned().map(Value::from).unwrap_or(Value::Null));
                }
                x
            })
            .collect();
        let desk: Vec<Value> = desk_of(&t.json).into_values().collect();
        let ro = read_only_why(&t);
        Ok(json!({ "guests": desk, "turns": turns, "readOnly": ro.is_some(), "readOnlyWhy": ro }))
    }

    /// `GET .../guest-options`: who the @ picker offers on this ticket: every AI (can it run, why not, the model and
    /// effort it would use) and every teammate (its AI and model, can it run, about) but the one who sits here, and the guests already here.
    /// Blocking: one look at the AIs and the teammate files; no other ticket is read.
    pub fn guest_options(&self, slug: &str, id: &str) -> Result<Value, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let profile = self.profile(slug);
        let ais = self.ai_infos();
        let now = self.now();
        let who = self.who(slug);
        let seat = self.seat_key(slug, &t);
        let ai_list: Vec<Value> = crate::provider::PROVIDER_IDS
            .iter()
            .filter(|ai| **ai != seat && !who.as_ref().is_some_and(|w| w.personal))
            .map(|ai| {
                let mate = who.as_ref().and_then(|w| w.of_ai(ai));
                let saved = match mate {
                    Some(p) => saved_for(Some(p), &ais),
                    None => Saved { provider: ai, model: None, effort: None, picked: true, from: "gallery" },
                };
                let (on, _) = run_on(ai, &saved, profile.as_ref(), &ais, ai);
                let info = ais.iter().find(|a| a.id == *ai);
                let cant = self.guest_cant(&ais, ai, now);
                json!({
                    "id": ai, "handle": ai, "name": provider_name(ai), "canRun": cant.is_none(),
                    "why": cant,
                    "resetAt": info.filter(|i| i.at_limit).and_then(|i| i.reset_at.clone()),
                    "model": on.model, "effort": on.effort, "modelLabel": ai_label(&ais, ai, on.model.as_deref()),
                })
            })
            .collect();
        let teammates: Vec<Value> = self
            .team
            .get()
            .map(|tm| if let Some(w)=who.as_ref().filter(|w|w.personal){w.rows.clone()}else{tm.resolved_presets(slug)})
            .unwrap_or_default()
            .into_iter()
            .filter(|p| {
                let n = p.get("name").and_then(Value::as_str).unwrap_or("");
                // The AIs' own teammates are the list above.
                !n.is_empty() && n != seat && n != crate::team::presets::MAIN_PRESET && crate::team::presets::ai_of(p).is_none()
            })
            .map(|p| {
                let name = p.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let saved = saved_for(Some(&p), &ais);
                let (on, _) = run_on(saved.provider, &saved, profile.as_ref(), &ais, &name);
                let cant = self.guest_cant(&ais, on.ai, now);
                json!({
                    "name": name, "handle": p.get("handle").and_then(Value::as_str).unwrap_or(&name), "ai": on.ai, "aiName": provider_name(on.ai), "model": on.model, "effort": on.effort,
                    "modelLabel": ai_label(&ais, on.ai, on.model.as_deref()), "canRun": cant.is_none(),
                    "why": cant,
                    "about": p.get("about").cloned().unwrap_or(Value::Null), "avatar": p.get("avatar").cloned().unwrap_or(Value::Null),
                    "builtin": p.get("source").and_then(Value::as_str) == Some("builtin"),
                })
            })
            .collect();
        let desk: Vec<Value> = desk_of(&t.json).into_values().collect();
        let ro = read_only_why(&t);
        Ok(json!({ "ais": ai_list, "teammates": teammates, "guests": desk, "readOnly": ro.is_some(), "readOnlyWhy": ro }))
    }

    // ---- the note to the ticket's AI ----

    /// The guests' answers the ticket's AI hasn't had yet, as one hidden block, and the turns it covers (None:
    /// nothing new). `sent`: turns already in a message its AI hasn't read yet. Blocking: reads the ticket and its
    /// answers file. They stay pending until the AI read the message that carries them (`delivered` in `queue.rs` marks
    /// them), so a run that fails to start, a Stop or a restart loses none.
    pub(super) fn guest_notes(&self, slug: &str, id: &str, sent: &HashSet<String>) -> Option<(String, Vec<String>)> {
        let t = self.get(slug, id)?;
        let pending: Vec<Value> = turns_of(&t.json)
            .into_iter()
            .filter(|x| x.get("notePending") == Some(&Value::Bool(true)) && !x.get("id").and_then(Value::as_str).is_some_and(|i| sent.contains(i)))
            .collect();
        if pending.is_empty() {
            return None;
        }
        let answers = read_answers(&self.tickets.ticket_dir(slug, id).join(TURNS_FILE));
        let now = self.now();
        let mut ids = Vec::new();
        let mut parts = Vec::new();
        for x in &pending {
            let tid = x.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            parts.push(note_part(x, answers.get(&tid).map(String::as_str), now));
            ids.push(tid);
        }
        let body = format!(
            "# Visitors in this chat\nWhile you worked or waited, the user asked other teammates in this ticket's chat. They only visit: they don't take over your work. What they said and changed:\n\n{}\n\nTake their answers into account; check a file a visitor changed before you edit it.",
            parts.join("\n\n")
        );
        Some((crate::prompts::rules::context("Visitors", &body, &[]), ids))
    }

    /// The guests' answers in `ids` reached the ticket's AI (blocking).
    pub(super) fn mark_guest_notes(&self, slug: &str, id: &str, ids: &[String]) {
        let ids: HashSet<String> = ids.iter().cloned().collect();
        let at = crate::tickets::writer::now();
        let r = self.tickets.update_with(slug, id, move |meta| {
            let turns: Vec<Value> = turns_of(meta)
                .into_iter()
                .map(|mut t| {
                    if let Value::Object(m) = &mut t
                        && m.get("id").and_then(Value::as_str).is_some_and(|i| ids.contains(i))
                    {
                        m.insert("notePending".into(), Value::Bool(false));
                        m.insert("noteAt".into(), Value::from(at.clone()));
                    }
                    t
                })
                .collect();
            Ok(obj(json!({ "guestTurns": turns })))
        });
        if let Err((_, e)) = r {
            eprintln!("[guest] {slug}/{id}: {e}");
        }
    }
}

/// One guest's part of the note: who, when, its answer (cut to `NOTE_MAX`), its changed files.
fn note_part(x: &Value, answer: Option<&str>, now: f64) -> String {
    let g = |k: &str| x.get(k).and_then(Value::as_str).unwrap_or("");
    let handle = g("key");
    let model = g("modelLabel");
    let at = ckanban_core::time::parse_date(g("at")).map(|t| super::limit::clock_time(t, now)).unwrap_or_default();
    let mut s = format!("@{handle}{} (asked by the user at {at}, about: \"{}\")", if model.is_empty() { String::new() } else { format!(" on {model}") }, clip(g("text"), 300));
    match answer.filter(|a| !js::trim(a).is_empty()) {
        Some(a) => s.push_str(&format!(" answered:\n> {}", clip(a, NOTE_MAX).replace('\n', "\n> "))),
        None => s.push_str(&format!(" gave no answer ({}).", g("statusLine"))),
    }
    let files: Vec<String> = x.get("files").and_then(Value::as_array).map(|l| l.iter().filter_map(|f| Some(format!("{} ({})", f.get("path")?.as_str()?, f.get("how").and_then(Value::as_str).unwrap_or("changed")))).collect()).unwrap_or_default();
    if !files.is_empty() {
        let more = x.get("moreFiles").and_then(Value::as_u64).unwrap_or(0);
        let mine = if x.get("bothWorked") == Some(&Value::Bool(true)) { " (you worked at the same time, so some of these may be your own changes)" } else { "" };
        s.push_str(&format!("\nIt changed{mine}: {}{}.", files.join(", "), if more > 0 { format!(" and {more} more") } else { String::new() }));
    }
    let both: Vec<&str> = x.get("files").and_then(Value::as_array).map(|l| l.iter().filter(|f| f.get("both") == Some(&Value::Bool(true))).filter_map(|f| f.get("path")?.as_str()).collect()).unwrap_or_default();
    if !both.is_empty() {
        s.push_str(&format!("\nBoth of you changed {}: you had changed it in your turn, and it changed again during the visitor's. Read it again before you go on, and check that your change is still there.", both.join(", ")));
    }
    if x.get("savedToHistory") == Some(&Value::Bool(true)) {
        s.push_str("\nVersion history changed during its turn (a visitor should never save to it); the board did not undo it. Check it before you save or land.");
    }
    s
}

/// The answers in the answers file by turn id (its last `TURNS_FILE_TAIL` bytes; blocking).
fn read_answers(file: &Path) -> HashMap<String, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut out = HashMap::new();
    let Ok(mut f) = std::fs::File::open(file) else { return out };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(TURNS_FILE_TAIL);
    if f.seek(SeekFrom::Start(from)).is_err() {
        return out;
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return out;
    }
    let text = String::from_utf8_lossy(&buf);
    // Reading from the middle: the first line may be cut, and doesn't parse.
    for line in text.lines() {
        if let Some(v) = js::parse(line)
            && let (Some(id), Some(a)) = (v.get("id").and_then(Value::as_str), v.get("answer").and_then(Value::as_str))
        {
            out.insert(id.to_string(), a.to_string());
        }
    }
    out
}

/// Past `TURNS_FILE_COMPACT` bytes, the answers file keeps only the answers of the turns still listed (under the
/// board's lock, from `guest_write`).
fn compact_answers(file: &Path, turns: &[Value]) {
    if std::fs::metadata(file).map(|m| m.len()).unwrap_or(0) <= TURNS_FILE_COMPACT {
        return;
    }
    let keep: HashSet<&str> = turns.iter().filter_map(|t| t.get("id").and_then(Value::as_str)).collect();
    let Ok(text) = std::fs::read_to_string(file) else { return };
    let lines: Vec<&str> = text.lines().filter(|l| js::parse(l).and_then(|v| v.get("id").and_then(Value::as_str).map(|i| keep.contains(i))).unwrap_or(false)).collect();
    let mut body = lines.join("\n");
    if !body.is_empty() {
        body.push('\n');
    }
    let _ = ckanban_core::atomic::atomic_write(file, body.as_bytes());
}

/// What a guest's prompt reads besides the question.
struct PromptCtx<'a> {
    t: &'a Tk,
    ticket_ai: &'a str,
    job: &'a Job,
    who: &'a str,
    now: f64,
    entries: &'a [Value],
    desk: &'a Map<String, Value>,
    since_files: &'a [String],
    mid: Option<&'a [String]>,
    model_note: Option<&'a str>,
    fresh_why: Option<&'a str>,
    /// `team::memory::for_run` for this guest, for a new conversation's first message.
    memory: &'a str,
}

fn question(c: &PromptCtx) -> String {
    let at = super::limit::clock_time(c.job.at_ms, c.now);
    format!("The user asked you, {}, in the ticket chat at {at}:\n\n{}", c.who, js::trim(&c.job.text))
}

fn tail_notes(c: &PromptCtx, s: &mut String) {
    if let Some(files) = c.mid {
        s.push_str("\n\n");
        s.push_str(&mid_turn_note(c.ticket_ai, files));
    }
    if let Some(n) = c.model_note {
        s.push_str(&format!("\n\nNote: {n}"));
    }
}

/// A fresh conversation's first message: the ticket, its recent chat and the question.
fn full_prompt(c: &PromptCtx) -> String {
    let t = c.t;
    let mut s = format!("Ticket {} \"{}\", in {}. ", t.id, t.title, column(&t.status));
    let body = js::trim(&t.body);
    if body.is_empty() {
        s.push_str("It has no description.");
    } else {
        s.push_str(&format!("Its description:\n{}\n", clip(body, 2000)));
    }
    if c.fresh_why.is_some() {
        s.push_str("\n(You start a new conversation on this ticket: read the chat with read_chat or search_chat if you need more than the lines below.)");
    }
    let (lines, _) = chat_digest(c.entries, None, c.ticket_ai, c.now);
    if !lines.is_empty() {
        s.push_str(&format!("\n\nThe ticket chat's latest messages:\n{}", lines.join("\n")));
    }
    if !c.memory.is_empty() {
        s.push_str(&format!("\n\n{}", c.memory));
    }
    s.push_str("\n\n");
    s.push_str(&question(c));
    tail_notes(c, &mut s);
    s
}

/// A resumed conversation's message: only what changed since its last turn, then the question.
fn delta_prompt(c: &PromptCtx) -> String {
    let mut since = Vec::new();
    let d = |k: &str| c.desk.get(k).and_then(Value::as_str).unwrap_or("");
    if !d("lastTitle").is_empty() && d("lastTitle") != c.t.title {
        since.push(format!("The ticket's title is now \"{}\" (it was \"{}\").", c.t.title, d("lastTitle")));
    }
    if !d("lastStatus").is_empty() && d("lastStatus") != c.t.status {
        since.push(format!("The ticket moved from {} to {}.", column(d("lastStatus")), column(&c.t.status)));
    }
    let after = c.desk.get("lastChatAt").and_then(Value::as_str);
    let (lines, _) = chat_digest(c.entries, after, c.ticket_ai, c.now);
    if !lines.is_empty() {
        since.push(format!("New in the ticket chat:\n{}", lines.join("\n")));
    }
    if !c.since_files.is_empty() {
        since.push(format!("Files changed in the folder: {}.", names_line(c.since_files)));
    }
    let mut s = String::new();
    if since.is_empty() {
        s.push_str("Since your last answer on this ticket nothing else changed that the board can see.");
    } else {
        s.push_str(&format!("Since your last answer on this ticket:\n{}", since.join("\n")));
    }
    s.push_str("\n\n");
    s.push_str(&question(c));
    tail_notes(c, &mut s);
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(s: &str) -> Vec<String> {
        parse_mentions(s)
    }

    #[test]
    fn mentions_skip_code_emails_and_scopes() {
        assert_eq!(names("@codex can you check?"), ["codex"]);
        assert_eq!(names("hey @Codex, and @reviewer."), ["codex", "reviewer"]);
        assert_eq!(names("mail a@b.com or leo@codex.io"), Vec::<String>::new());
        assert_eq!(names("run `@codex` here"), Vec::<String>::new());
        assert_eq!(names("```\n@codex\n```\nthen @gemini"), ["gemini"]);
        assert_eq!(names("install @types/node and @scope@1"), Vec::<String>::new());
        assert_eq!(names("unclosed `tick @grok"), ["grok"]);
        assert_eq!(names("(@qa-lead) and @qa-lead- again"), ["qa-lead"]);
        assert_eq!(names("@codex @codex"), ["codex"]);
        assert_eq!(names("@ alone and @-dash"), Vec::<String>::new());
        assert_eq!(names("> @codex said so\n  > and @grok\nask @gemini"), ["gemini"]);
    }

    #[test]
    fn the_first_ai_or_teammate_is_the_guest_and_the_rest_get_one_line() {
        let has = |n: &str| (n == "reviewer").then_some(Mate::Own);
        let p = pick_guest(&names("@nobody @main @gemini then @reviewer"), "claude-desk", has).unwrap();
        assert_eq!((p.key.as_str(), p.who.clone()), ("gemini", GuestWho::Ai("gemini")));
        assert_eq!(p.others, ["reviewer"]);
        assert_eq!(p.notice().unwrap(), "Only @gemini was asked; mention @reviewer in its own message.");
        // An AI's name nobody has means that AI's own teammate; one who has it comes first.
        assert_eq!(pick_guest(&names("@codex"), "claude-desk", has).unwrap().who, GuestWho::Ai("codex"));
        let named = |n: &str| (n == "codex").then_some(Mate::Own);
        assert_eq!(pick_guest(&names("@codex"), "claude-desk", named).unwrap().who, GuestWho::Teammate("codex".into()));
        // Renamed: the new handle and the AI's name are the same guest, on the same desk.
        let renamed = |n: &str| (n == "hoot").then_some(Mate::OfAi("codex"));
        for m in ["@hoot", "@codex", "@hoot and @codex"] {
            let p = pick_guest(&names(m), "claude-desk", renamed).unwrap();
            assert_eq!((p.key.as_str(), p.who, p.others.len()), ("codex", GuestWho::Ai("codex"), 0), "{m}");
        }
        assert_eq!(pick_guest(&names("@hoot"), "claude-desk", renamed).unwrap().handle, "hoot");
        assert_eq!(pick_guest(&names("@reviewer"), "claude-desk", has).unwrap().who, GuestWho::Teammate("reviewer".into()));
        assert_eq!(pick_guest(&names("@main and @someone"), "claude-desk", has), None);
        let p = pick_guest(&names("@claude @grok @codex"), "claude-desk", has).unwrap();
        assert_eq!(p.notice().unwrap(), "Only @claude was asked; mention @grok and @codex each in its own message.");
        assert_eq!(pick_guest(&names("@claude"), "claude-desk", has).unwrap().notice(), None);
    }

    #[test]
    fn the_one_at_the_desk_is_never_its_own_guest() {
        let renamed = |n: &str| (n == "hoot").then_some(Mate::OfAi("codex"));
        for m in ["@codex go on", "@hoot go on", "@codex, as @gemini said"] {
            assert_eq!(pick_guest(&names(m), "codex", renamed), None, "{m}");
        }
        let p = pick_guest(&names("@gemini is @hoot right?"), "codex", renamed).unwrap();
        assert_eq!((p.key.as_str(), p.notice()), ("gemini", None));
        // A teammate of the user's own on the same AI is somebody else.
        let dev = |n: &str| (n == "dev").then_some(Mate::Own);
        assert_eq!(pick_guest(&names("@codex look"), "dev", dev).unwrap().key, "codex");
        assert_eq!(pick_guest(&names("@dev look"), "dev", dev), None);
    }

    /// The board's default teammate doesn't sit at the desk of an AI that has none of its own, nor does a deleted one:
    /// the AI there isn't offered as a visitor of itself.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_ai_without_a_teammate_sits_at_its_own_desk() {
        let b = super::super::test_board::board();
        let rows = json!([{ "name": "dev", "prompt": "You build.", "provider": "claude" }, { "name": "hoot", "prompt": "", "provider": "codex", "aiOf": "codex" }]);
        std::fs::write(b.runs.root.join("profiles/b/huddle-presets.json"), rows.to_string()).unwrap();
        std::fs::write(b.runs.root.join("teammates.json"), json!({ "default": "dev" }).to_string()).unwrap();
        std::fs::write(b.runs.root.join("teammates-moved.json"), "{}").unwrap();
        let team = Arc::new(crate::team::Team::new(&b.runs.root));
        b.core.tickets.set_team(team.clone());
        b.runs.set_team(team);
        let at = |f: Value| {
            let id = super::super::test_board::ticket(&b, "Desk", f);
            b.runs.seat_key("b", &b.runs.get("b", &id).unwrap())
        };
        assert_eq!(b.runs.who("b").unwrap().default().map(|r| r["name"].clone()), Some(json!("dev")));
        assert_eq!(at(json!({})), "dev");
        assert_eq!(at(json!({ "teammate": "dev", "provider": "claude" })), "dev");
        assert_eq!(at(json!({ "provider": "codex" })), "codex");
        assert_eq!(at(json!({ "provider": "grok" })), "grok");
        assert_eq!(at(json!({ "teammate": "gone", "provider": "grok" })), "grok");
    }

    #[test]
    fn turns_are_merged_by_id_and_cut_to_the_newest_30() {
        let mut turns = Vec::new();
        for n in 0..32 {
            turns = with_turn(turns, &obj(json!({ "id": format!("g{n}"), "status": "working" })));
        }
        assert_eq!(turns.len(), TURNS_KEEP);
        assert_eq!(turns[0]["id"], "g2");
        let turns = with_turn(turns, &obj(json!({ "id": "g5", "status": "done" })));
        assert_eq!(turns.len(), TURNS_KEEP);
        assert_eq!(turns.iter().find(|t| t["id"] == "g5").unwrap()["status"], "done");
        let desk = with_desk(Map::new(), "codex", &obj(json!({ "sessionId": "a" })));
        let desk = with_desk(desk, "codex", &obj(json!({ "turns": 1 })));
        let desk = with_desk(desk, "reviewer", &obj(json!({ "sessionId": "b" })));
        assert_eq!(desk["codex"], json!({ "sessionId": "a", "turns": 1, "key": "codex" }));
        assert_eq!(desk["reviewer"]["sessionId"], "b");
    }

    #[test]
    fn lines_say_who_answers_and_what_the_ticket_ai_changed() {
        assert_eq!(working_line("Codex", "Claude", Some(2), None, None), "Codex is answering. Claude is mid-turn and changed 2 files, so Codex leaves those alone.");
        assert_eq!(working_line("Codex", "Claude", None, None, None), "Codex is answering.");
        assert_eq!(working_line("@reviewer", "Claude", Some(1), Some("read only in Planning"), None), "@reviewer is answering (read only in Planning).");
        let many: Vec<String> = (0..33).map(|i| format!("f{i}.ts")).collect();
        let line = names_line(&many);
        assert!(line.ends_with("f29.ts and 3 more"), "{line}");
        assert!(mid_turn_note("Claude", &["a.ts".into()]).contains("changed these files in this turn: a.ts. Leave those files alone"));
    }

    #[test]
    fn cant_run_says_why_in_plain_words() {
        let mut ais = choice::offline_ais();
        let c = ais.iter_mut().find(|a| a.id == crate::provider::CODEX).unwrap();
        c.ready = false;
        c.why = None;
        assert_eq!(cant_run_words(&ais, "codex", 0.0), "Codex is not signed in");
        let c = ais.iter_mut().find(|a| a.id == crate::provider::CODEX).unwrap();
        c.ready = true;
        c.at_limit = true;
        c.reset_at = None;
        assert_eq!(cant_run_words(&ais, "codex", 0.0), "Codex is at its usage limit");
    }

    #[test]
    fn instructions_forbid_saving_and_read_only_forbids_edits() {
        let s = guest_instructions("codex", ("t_1", "Paging"), "Claude", "/tmp/x", None, None);
        assert!(s.contains("You are @codex, a teammate visiting"));
        assert!(s.contains("Never save to version history"));
        assert!(s.contains("get_ticket (id: \"t_1\")"));
        let r = guest_instructions("reviewer", ("t_1", "Paging"), "Claude", "/tmp/x", Some("read only in Planning"), Some("Review the work."));
        assert!(r.contains("You only read here (read only in Planning): read and answer"));
        assert!(!r.contains("You may change files"));
        assert!(r.contains("Never save to version history"), "a guest that only reads never saves either");
        assert!(!s.contains("can't be changed") && !s.contains("closed to you"), "no fence: {s}");
        assert!(r.ends_with("# Your role (@reviewer)\nReview the work.\n"));
    }

    /// Leo, 2026-12-16: a guest runs as the ticket's own AI would (its column's limits, tool servers, saved keys and
    /// board settings), with its own conversation, AI and pass.
    #[test]
    fn a_guest_runs_like_a_run_of_its_ticket() {
        let base = RunSetup {
            conversation: Some(Conversation::Resume("ticket-session".into())),
            instructions: Some("The ticket's own rules".into()),
            model: Some("claude-opus-5-5".into()),
            planning: true,
            no_edit: true,
            tools: Some(crate::provider::BoardTools { servers: Map::from_iter([("mine".to_string(), json!({ "command": "m" }))]), ckanban: vec!["/ck".into(), "mcp".into()] }),
            identity: Identity { ticket: Some("b/t_1".into()), output_dir: Some("/o".into()), ..Default::default() },
            env: std::collections::BTreeMap::from([("OPENAI_API_KEY".to_string(), "k".to_string())]),
            board: Map::from_iter([("claudeAiConnectors".to_string(), json!({}))]),
            features: Features { chrome: true, ultracode: true, ..Default::default() },
            ..Default::default()
        };
        let g = guest_setup(
            base.clone(),
            GuestRun {
                cwd: "/w".into(),
                conversation: Conversation::New("g1".into()),
                prompt: "Hi".into(),
                instructions: "Guest rules".into(),
                model: Some("gpt-6.2-sol".into()),
                effort: Some("high".into()),
                pass: "b/t_1/secret".into(),
                cap: Some(2.0),
            },
        );
        assert!(g.guest);
        assert_eq!((g.planning, g.no_edit, g.no_commands), (base.planning, base.no_edit, false));
        assert_eq!(g.tools, base.tools, "the board's tool servers, the user's own with them");
        assert!(g.narrow.is_none(), "no narrower rights than the ticket's own AI");
        assert_eq!((&g.env, &g.board), (&base.env, &base.board));
        assert_eq!(g.identity, Identity { ask: Some("b/t_1/secret".into()), output_dir: Some("/o".into()), ..Default::default() });
        assert_eq!((g.conversation, g.prompt.as_deref(), g.instructions.as_deref()), (Some(Conversation::New("g1".into())), Some("Hi"), Some("Guest rules")));
        assert_eq!((g.model.as_deref(), g.effort.as_deref(), g.cap_usd), (Some("gpt-6.2-sol"), Some("high"), Some(2.0)));
        assert!(!g.features.chrome && g.features.ultracode);
    }

    #[test]
    fn the_digest_hides_board_blocks_and_keeps_the_last_20() {
        let mut entries: Vec<Value> = (0..25).map(|i| json!({ "kind": "text", "role": if i % 2 == 0 { "user" } else { "assistant" }, "text": format!("m{i}"), "at": format!("2026-12-16T10:{:02}:00Z", i) })).collect();
        entries.push(json!({ "kind": "tool", "role": "assistant", "text": "Bash ls", "at": "2026-12-16T10:30:00Z" }));
        entries.push(json!({ "kind": "text", "role": "user", "text": "hi<ckanban-context note=\"x\">secret</ckanban-context> there", "at": "2026-12-16T10:31:00Z" }));
        let (lines, newest) = chat_digest(&entries, None, "Claude", 0.0);
        assert_eq!(lines.len(), DIGEST_MAX);
        assert!(lines.last().unwrap().ends_with(": hi there"), "{:?}", lines.last());
        assert!(!lines.iter().any(|l| l.contains("secret") || l.contains("Bash ls")));
        assert_eq!(newest.as_deref(), Some("2026-12-16T10:31:00Z"));
        let (lines, _) = chat_digest(&entries, Some("2026-12-16T10:23:00Z"), "Claude", 0.0);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("- The user (") && lines[0].ends_with(": m24"), "{lines:?}");
        assert!(entry_line(&entries[23], "Codex", 0.0).unwrap().starts_with("- Codex ("));
    }

    fn git_ok(dir: &Path, args: &[&str]) {
        let s = std::process::Command::new("git").arg("-C").arg(dir).args(args).env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t").output().unwrap();
        assert!(s.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&s.stderr));
    }

    #[test]
    fn turn_files_in_version_history_take_saved_and_newer_changes() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git_ok(p, &["init", "-q"]);
        std::fs::write(p.join("old.txt"), "1").unwrap();
        std::fs::write(p.join("gone.txt"), "1").unwrap();
        std::fs::write(p.join("dirty-before.txt"), "1").unwrap();
        git_ok(p, &["add", "."]);
        git_ok(p, &["commit", "-qm", "one"]);
        // Changed before the turn: not in its list.
        std::fs::write(p.join("dirty-before.txt"), "2").unwrap();
        let before = snap(p, true);
        assert!(before.git && before.head.is_some());
        std::thread::sleep(Duration::from_millis(20));
        let since = ckanban_core::time::now_ms();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(p.join("old.txt"), "2").unwrap();
        std::fs::write(p.join("new.txt"), "x").unwrap();
        std::fs::remove_file(p.join("gone.txt")).unwrap();
        // Back-date the file changed before the turn, as a file system with coarse times might not.
        let list = turn_files(p, since, before.head.as_deref(), Some(&before.dirty));
        assert_eq!(list, vec![("gone.txt".to_string(), "deleted"), ("new.txt".to_string(), "added"), ("old.txt".to_string(), "changed")]);
        // A save during the turn moves HEAD, and the saved file is listed too.
        git_ok(p, &["add", "new.txt"]);
        git_ok(p, &["commit", "-qm", "two"]);
        let after = snap(p, false);
        assert_ne!(after.head, before.head);
        let list = turn_files(p, since, before.head.as_deref(), Some(&before.dirty));
        assert!(list.contains(&("new.txt".to_string(), "added")), "{list:?}");
    }

    /// git runs programs the folder's settings name: the board's own look at the folder must not.
    #[test]
    fn a_look_at_the_folder_runs_nothing_its_settings_name() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git_ok(p, &["init", "-q"]);
        let (script, ran) = (p.join("watch.sh"), p.join("ran"));
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\n", ran.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        git_ok(p, &["config", "core.fsmonitor", &script.to_string_lossy()]);
        assert!(snap(p, true).dirty.contains_key("watch.sh"));
        assert!(!ran.exists(), "git ran the folder's program");
    }

    /// The ticket's AI changed files in its turn and a guest then writes over, throws away or deletes them: every one is
    /// in the guest's list, marked as changed by both, and the ticket's AI is told.
    #[test]
    fn a_file_both_changed_is_listed_and_marked() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git_ok(p, &["init", "-q"]);
        for f in ["shared.txt", "reverted.txt", "deleted.txt", "own.txt"] {
            std::fs::write(p.join(f), "1").unwrap();
        }
        git_ok(p, &["add", "."]);
        git_ok(p, &["commit", "-qm", "one"]);
        let wait = || std::thread::sleep(Duration::from_millis(20));
        wait();
        let turn = ckanban_core::time::now_ms();
        wait();
        for f in ["shared.txt", "reverted.txt", "deleted.txt", "new.txt", "kept.txt"] {
            std::fs::write(p.join(f), "the ticket's AI").unwrap();
        }
        let avoided: Vec<String> = turn_files(p, turn, None, None).into_iter().map(|(p, _)| p).collect();
        assert_eq!(avoided, ["deleted.txt", "kept.txt", "new.txt", "reverted.txt", "shared.txt"]);
        let before = snap(p, true);
        wait();
        let since = ckanban_core::time::now_ms();
        wait();
        // The guest.
        std::fs::write(p.join("shared.txt"), "guest").unwrap();
        std::fs::write(p.join("own.txt"), "guest").unwrap();
        std::fs::remove_file(p.join("deleted.txt")).unwrap();
        std::fs::remove_file(p.join("new.txt")).unwrap();
        git_ok(p, &["checkout", "--", "reverted.txt"]);
        let found = turn_files(p, since, before.head.as_deref(), Some(&before.dirty));
        let (files, both) = guest_files(found.clone(), &avoided, false);
        let want = vec![("deleted.txt".to_string(), "deleted"), ("new.txt".into(), "deleted"), ("own.txt".into(), "changed"), ("reverted.txt".into(), "changed"), ("shared.txt".into(), "changed")];
        assert_eq!(files, want, "kept.txt was left alone");
        assert_eq!(both, ["deleted.txt", "new.txt", "reverted.txt", "shared.txt"]);
        assert_eq!(guest_files(found, &avoided, true), (vec![], vec![]), "a guest that only reads changed nothing");
        // What the user and the ticket's AI are told; the marked ones are never cut for another file.
        assert_eq!(both_line("Claude", &both[..2]), "Claude had also changed deleted.txt, new.txt in its turn: check that no change was lost.");
        let (j, more) = files_json_both(&files, &both.iter().cloned().collect());
        assert_eq!((j[0].clone(), j[4].clone(), more), (json!({ "path": "deleted.txt", "how": "deleted", "both": true }), json!({ "path": "own.txt", "how": "changed" }), 0));
        let note = note_part(&json!({ "key": "codex", "at": "2026-12-16T14:14:00Z", "text": "x", "files": j, "bothWorked": true }), Some("Done."), 0.0);
        assert!(note.contains("you worked at the same time"), "{note}");
        assert!(note.contains("Both of you changed deleted.txt, new.txt, reverted.txt, shared.txt:"), "{note}");
    }

    /// Live check case A: the ticket's AI saved and wrote files of its own while Codex changed only paging.ts; Codex's
    /// card must list paging.ts, and a file only Codex's commands made, never the ticket's AI's.
    #[test]
    fn a_guests_files_are_its_own_not_the_ticket_ais() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git_ok(p, &["init", "-q"]);
        for f in ["paging.ts", "strings.ts"] {
            std::fs::write(p.join(f), "1").unwrap();
        }
        git_ok(p, &["add", "."]);
        git_ok(p, &["commit", "-qm", "one"]);
        let before = snap(p, true);
        std::thread::sleep(Duration::from_millis(20));
        let since = ckanban_core::time::now_ms();
        std::thread::sleep(Duration::from_millis(20));
        // The ticket's AI, meanwhile: saves two files, writes a third.
        std::fs::write(p.join("strings.ts"), "2").unwrap();
        std::fs::write(p.join("strings.test.ts"), "2").unwrap();
        git_ok(p, &["add", "."]);
        git_ok(p, &["commit", "-qm", "the ticket's AI"]);
        std::fs::write(p.join("dates.test.ts"), "2").unwrap();
        // The guest: paging.ts through its edit tool, notes.md through a command.
        std::fs::write(p.join("paging.ts"), "fixed").unwrap();
        std::fs::write(p.join("notes.md"), "x").unwrap();
        let after = snap(p, false);
        let events = vec![
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Edit", "input": { "file_path": p.join("paging.ts").to_string_lossy(), "files": 1 } }] } }),
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Read", "input": { "file_path": p.join("strings.ts").to_string_lossy() } }] } }),
        ];
        let own = own_edits(&events, p);
        let mut ticket = saved_between(p, before.head.as_deref(), after.head.as_deref());
        ticket.insert("dates.test.ts".into());
        let folder = turn_files(p, since, before.head.as_deref(), Some(&before.dirty));
        let list = guest_own_files(folder, &own, &ticket, &[]);
        assert_eq!(list, vec![("notes.md".to_string(), "added"), ("paging.ts".to_string(), "changed")]);
        assert_eq!(own, HashSet::from(["paging.ts".to_string()]));
    }

    /// Review: a guest working alone that changes a file by a command and saves it keeps the file on its card (only a
    /// working ticket AI can have saved it instead).
    #[test]
    fn a_save_counts_as_the_ticket_ais_only_while_it_works() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git_ok(p, &["init", "-q"]);
        std::fs::write(p.join("a.txt"), "1").unwrap();
        git_ok(p, &["add", "."]);
        git_ok(p, &["commit", "-qm", "one"]);
        let before = snap(p, true);
        std::thread::sleep(Duration::from_millis(20));
        let since = ckanban_core::time::now_ms();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(p.join("a.txt"), "2").unwrap();
        git_ok(p, &["commit", "-qam", "by a command"]);
        let after = snap(p, false);
        let folder = turn_files(p, since, before.head.as_deref(), Some(&before.dirty));
        let idle = ticket_changes(p, before.head.as_deref(), after.head.as_deref(), false, Vec::new());
        assert_eq!(guest_own_files(folder.clone(), &HashSet::new(), &idle, &[]), vec![("a.txt".to_string(), "changed")], "the ticket's AI was idle");
        let busy = ticket_changes(p, before.head.as_deref(), after.head.as_deref(), true, vec!["b.txt".into()]);
        assert_eq!(busy, HashSet::from(["a.txt".to_string(), "b.txt".to_string()]));
        assert!(guest_own_files(folder, &HashSet::new(), &busy, &[]).is_empty());
    }

    /// Review: a file the ticket's AI changed before the guest began (`avoided`, so also in its run's edits) and the
    /// guest then changed by a command stays the guest's, so its "both changed" warning shows.
    #[test]
    fn a_file_the_ticket_ai_changed_before_stays_the_guests() {
        let folder = vec![("shared.txt".to_string(), "changed"), ("theirs.txt".to_string(), "changed")];
        let ticket = HashSet::from(["shared.txt".to_string(), "theirs.txt".to_string()]);
        let avoided = vec!["shared.txt".to_string()];
        let list = guest_own_files(folder, &HashSet::new(), &ticket, &avoided);
        assert_eq!(list, vec![("shared.txt".to_string(), "changed")]);
        let (files, both) = guest_files(list, &avoided, false);
        assert_eq!((files.len(), both), (1, vec!["shared.txt".to_string()]));
    }

    /// Review: a ticket run that starts and ends inside the guest's turn is the ticket's AI working.
    #[test]
    fn a_short_ticket_run_inside_the_guests_turn_counts_as_working() {
        let start = ckanban_core::time::parse_date("2026-12-16T10:00:00.000Z").unwrap();
        let later = json!("2026-12-16T10:01:00.000Z");
        let earlier = json!("2026-12-16T09:59:00.000Z");
        assert!(ticket_worked(true, false, &[], start));
        assert!(ticket_worked(false, true, &[], start));
        assert!(ticket_worked(false, false, &[Some(&later), None], start), "a run started after the guest began");
        assert!(ticket_worked(false, false, &[Some(&earlier), Some(&later)], start));
        assert!(!ticket_worked(false, false, &[Some(&earlier), Some(&Value::Null), None], start), "only runs before the guest began");
    }

    /// Live check case C: a branch or tag moving elsewhere in the repository is not this folder saving, nor the stash
    /// (every copy of the repository shares it, and the guest's git guard refuses one).
    #[test]
    fn only_head_and_its_branch_count_as_saving() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git_ok(p, &["init", "-q"]);
        std::fs::write(p.join("a.txt"), "1").unwrap();
        git_ok(p, &["add", "."]);
        git_ok(p, &["commit", "-qm", "one"]);
        git_ok(p, &["branch", "other"]);
        let before = snap(p, false);
        // Another copy's branch moves, a tag is made.
        git_ok(p, &["commit", "-q", "--allow-empty", "-m", "two"]);
        let two = git(p, &["rev-parse", "HEAD"]).unwrap();
        git_ok(p, &["reset", "-q", "--hard", "HEAD~1"]);
        git_ok(p, &["update-ref", "refs/heads/other", two.trim()]);
        git_ok(p, &["tag", "t1"]);
        let same = snap(p, false);
        assert_eq!((same.head.clone(), same.refs), (before.head.clone(), before.refs), "nothing this folder could move moved");
        // Another copy's stash.
        std::fs::write(p.join("a.txt"), "2").unwrap();
        git_ok(p, &["stash", "push", "-q"]);
        assert_eq!(snap(p, false).refs, before.refs, "a stash doesn't count");
        // This folder's branch moves.
        git_ok(p, &["commit", "-q", "--allow-empty", "-m", "three"]);
        assert_ne!(snap(p, false).refs, before.refs, "its branch counts");
    }

    /// Live check cases A and C: say who saved only when it could have been the guest.
    #[test]
    fn the_saved_line_names_only_who_could_have_saved() {
        assert_eq!(saved_words(true, false, false, "Codex", "Claude").as_deref(), Some("Codex saved to version history; the board did not undo it."));
        assert_eq!(saved_words(true, false, true, "Codex", "Claude").as_deref(), Some("Version history changed while Codex worked (Codex or Claude saved to it); the board did not undo it."));
        assert_eq!(saved_words(true, true, true, "@reviewer", "Claude"), None, "a guest that only reads can't save");
        assert_eq!(saved_words(true, true, false, "@reviewer", "Claude"), None);
        assert_eq!(saved_words(false, false, true, "Codex", "Claude"), None);
    }

    #[test]
    fn turn_files_in_a_plain_folder_use_the_bounded_walk() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        std::fs::write(p.join("before.txt"), "1").unwrap();
        std::fs::create_dir_all(p.join("node_modules/x")).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let since = ckanban_core::time::now_ms();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::create_dir_all(p.join("src")).unwrap();
        std::fs::write(p.join("src/a.ts"), "x").unwrap();
        std::fs::write(p.join("node_modules/x/skip.js"), "x").unwrap();
        let list = turn_files(p, since, None, None);
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0].0, "src/a.ts");
        assert!(!snap(p, true).git);
    }

    #[test]
    fn the_note_quotes_the_answer_and_lists_the_files() {
        let x = json!({ "id": "g1", "key": "codex", "modelLabel": "Codex GPT", "at": "2026-12-16T14:14:00Z", "text": "fix paging", "files": [{ "path": "paging.ts", "how": "changed" }], "moreFiles": 2, "savedToHistory": true });
        let long = "word ".repeat(600);
        let s = note_part(&x, Some(&long), 0.0);
        assert!(s.starts_with("@codex on Codex GPT (asked by the user at "), "{s}");
        assert!(s.contains(" answered:\n> word"));
        assert!(s.contains("…"));
        assert!(s.contains("It changed: paging.ts (changed) and 2 more."));
        assert!(s.contains("the board did not undo it"));
        assert!(note_part(&x, None, 0.0).contains("gave no answer"));
    }

    #[test]
    fn answers_are_read_from_the_file_tail() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join(TURNS_FILE);
        ckanban_core::jsonl::append_line(&f, &js::stringify(&json!({ "id": "g1", "answer": "one" }))).unwrap();
        ckanban_core::jsonl::append_line(&f, "not json").unwrap();
        ckanban_core::jsonl::append_line(&f, &js::stringify(&json!({ "id": "g2", "answer": "two" }))).unwrap();
        let a = read_answers(&f);
        assert_eq!((a["g1"].as_str(), a["g2"].as_str()), ("one", "two"));
    }
}

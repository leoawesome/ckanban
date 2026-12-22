//! Facts: what is true about a project. A run gets only their titles, grouped by topic, and opens the ones it needs
//! (`memory::open`). `memory-facts.json` in the board's folder, and one in the data folder for all boards.
//! Also here: how often each fact was opened, and Claude's own memory of a project, which the board only ever reads.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use ckanban_core::DataDir;
use ckanban_core::datafile::{Layout, Replace, write_text};
use ckanban_core::layout::Level as FileLevel;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::notes::{Note, Scope, no_marks, note_key, note_text};
use crate::prompts::js::{len16, trim};

/// A fact's title: the only part that is in a prompt.
pub const TITLE_MAX: usize = 120;
/// A topic's name.
pub const TOPIC_MAX: usize = 40;
/// A fact's text.
pub const FACT_MAX: usize = 4_000;
/// The topic of a fact nobody gave one.
pub const NO_TOPIC: &str = "Other";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Fact {
    pub id: String,
    pub topic: String,
    pub title: String,
    pub text: String,
    /// As a rule's (`Note::by`): "you", "board", "chat" or a teammate's name.
    pub by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub huddle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub older: bool,
    /// Fields of a newer version, kept as they are.
    #[serde(flatten)]
    pub more: Map<String, Value>,
}

impl Fact {
    /// A fact that keeps where a rule came from.
    pub fn from_note(n: &Note, topic: &str, title: &str, text: &str) -> Fact {
        Fact {
            id: new_id(),
            topic: clean_topic(topic),
            title: clean_title(title, text),
            text: clean_text(text),
            by: n.by.clone(),
            date: n.date.clone(),
            huddle: n.huddle.clone(),
            ticket: n.ticket.clone(),
            older: n.older,
            more: Map::new(),
        }
    }

    /// Its source as a note's, for the words the screens show.
    pub fn source(&self) -> Note {
        Note { text: self.text.clone(), by: self.by.clone(), date: self.date.clone(), huddle: self.huddle.clone(), ticket: self.ticket.clone(), replies: None, older: self.older }
    }
}

pub fn new_id() -> String {
    format!("f_{}", ckanban_core::atomic::new_id())
}

/// A fact's text: comment marks out, spaces at line ends and long gaps out, its lines kept.
pub fn clean_text(s: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for l in s.lines() {
        let l = no_marks(l);
        let l = l.trim_end();
        if l.is_empty() && out.last().is_none_or(String::is_empty) {
            continue;
        }
        out.push(l.to_string());
    }
    trim(&out.join("\n")).to_string()
}

/// A topic starts with a capital, so "prices" and "Prices" are one group. It stands at the start of a line in every
/// prompt, so it can't look like a heading or a list.
pub fn clean_topic(s: &str) -> String {
    let t = note_text(s);
    let t = t.trim_start_matches(['#', '-', '*', '>', '+', ' ']);
    let mut c = t.chars();
    match c.next() {
        None => NO_TOPIC.into(),
        Some(first) => short(&format!("{}{}", first.to_uppercase(), c.as_str()), TOPIC_MAX),
    }
}

/// The title as given, else the text's first sentence. Only a title is ever shortened: the text has the whole words.
pub fn clean_title(title: &str, text: &str) -> String {
    let t = note_text(title);
    if !t.is_empty() {
        return short(t.trim_end_matches('.'), TITLE_MAX);
    }
    static END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[.!?。！？](\s|$)").expect("sentence end"));
    let line = note_text(text.lines().find(|l| !l.trim().is_empty()).unwrap_or(""));
    let line = line.trim_start_matches(['-', '*', '#', ' ']);
    let first = END.find(line).map_or(line, |m| &line[..m.start()]);
    short(first, TITLE_MAX)
}

/// At most `max` characters, cut between two words with "…".
pub fn short(s: &str, max: usize) -> String {
    if len16(s) <= max {
        return s.to_string();
    }
    let mut out = String::new();
    for w in s.split_whitespace() {
        if len16(&out) + len16(w) + 2 > max {
            break;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(w);
    }
    if out.is_empty() {
        out = s.chars().take(max / 2).collect();
    }
    format!("{}…", out.trim_end_matches([',', ';', ':', '.']))
}

// ---- the file ----

pub fn file(dir: &DataDir, slug: &str, scope: Scope) -> PathBuf {
    dir.memory_facts(if scope == Scope::General { FileLevel::Global } else { FileLevel::Board(slug) })
}

/// No file: none. A file that can't be read or isn't a facts file is an error, so nobody writes over it.
pub fn read(path: &Path) -> io::Result<Vec<Fact>> {
    let Some(text) = super::memory::read(path)? else { return Ok(Vec::new()) };
    let v: Value = serde_json::from_str(&text).map_err(io::Error::other)?;
    let list = v.get("facts").cloned().ok_or_else(|| io::Error::other("not a facts file"))?;
    serde_json::from_value(list).map_err(io::Error::other)
}

/// Newest first. Facts are few hundred at most (the clean-up merges them), so a file is read and written whole.
pub fn write(path: &Path, facts: &[Fact]) -> io::Result<()> {
    let text = ckanban_core::datafile::to_text(&json!({ "version": 1, "facts": facts }), Layout::Indent(2));
    write_text(path, format!("{text}\n").as_bytes(), Replace::Atomic, false)
}

/// Puts a fact in its place by date: before the first older one.
pub fn add_by_date(list: &mut Vec<Fact>, f: Fact) {
    let day = f.date.clone().unwrap_or_default();
    let at = list.iter().position(|x| x.date.as_deref().unwrap_or("") <= day.as_str()).unwrap_or(list.len());
    list.insert(at, f);
}

/// Whether two facts say the same: their text, or both titles and one text inside the other.
pub fn same(a: &Fact, b: &Fact) -> bool {
    note_key(&a.text) == note_key(&b.text)
}

/// What a change did to a facts file: only the facts it took away or changed, and as they are after it.
pub fn diff(before: &[Fact], after: &[Fact]) -> Option<(Vec<Fact>, Vec<Fact>)> {
    let find = |l: &[Fact], id: &str| l.iter().find(|x| x.id == id).cloned();
    let was: Vec<Fact> = before.iter().filter(|b| find(after, &b.id).as_ref() != Some(*b)).cloned().collect();
    let is: Vec<Fact> = after.iter().filter(|a| find(before, &a.id).as_ref() != Some(*a)).cloned().collect();
    (!was.is_empty() || !is.is_empty()).then_some((was, is))
}

/// `current` with a change from `from` to `to` (as `diff` gives them) made in it: undo is this with the two swapped.
/// What was changed since stays: a fact edited later only gets back the fields this change touched, and one whose text
/// is another by now (others were merged into it) isn't taken away.
pub fn shift(current: &[Fact], from: &[Fact], to: &[Fact]) -> Vec<Fact> {
    let gone = |c: &Fact| from.iter().any(|f| f.id == c.id && f.text == c.text) && !to.iter().any(|t| t.id == c.id);
    let mut out: Vec<Fact> = current.iter().filter(|c| !gone(c)).cloned().collect();
    for t in to {
        match out.iter_mut().find(|c| c.id == t.id) {
            None => add_by_date(&mut out, t.clone()),
            Some(c) => match from.iter().find(|f| f.id == t.id) {
                Some(f) => {
                    if f.topic != t.topic {
                        c.topic = t.topic.clone();
                    }
                    if f.title != t.title {
                        c.title = t.title.clone();
                    }
                    if f.text != t.text {
                        c.text = t.text.clone();
                    }
                }
                None => *c = t.clone(),
            },
        }
    }
    out
}

// ---- how often each was opened ----

fn opened_file(dir: &DataDir) -> PathBuf {
    dir.root.join("learned").join("opened.json")
}

/// Times opened by id. In a file of its own, so counting never writes the facts themselves.
pub fn opened(dir: &DataDir) -> Map<String, Value> {
    std::fs::read_to_string(opened_file(dir)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

pub fn times(opened: &Map<String, Value>, key: &str) -> u64 {
    opened.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// One more time. A count that can't be saved is only logged: the text was still opened.
pub fn count(dir: &DataDir, key: &str) {
    let _l = super::memory::lock();
    let mut all = opened(dir);
    let n = times(&all, key) + 1;
    all.insert(key.into(), n.into());
    let text = ckanban_core::datafile::to_text(&Value::Object(all), Layout::Indent(2));
    if let Err(e) = write_text(&opened_file(dir), format!("{text}\n").as_bytes(), Replace::Atomic, false) {
        eprintln!("[memory] couldn't count an opened fact: {e}");
    }
}

// ---- Claude's own memory of a project (read only) ----

/// A file of Claude's own memory. The board never writes, moves or removes one.
#[derive(Clone, Debug, PartialEq)]
pub struct Own {
    pub id: String,
    pub title: String,
    /// What the file says it is about, one line.
    pub about: String,
    path: PathBuf,
}

/// A memory file longer than this isn't shown whole.
const OWN_MAX: usize = 60_000;
/// Files listed at most, by name: one folder, listed on every run's start.
const OWN_FILES: usize = 400;

/// Claude's settings folder. Tests set their own.
pub fn claude_projects() -> PathBuf {
    crate::provider::claude::history::files::projects_dir(None)
}

/// The folder Claude keeps its memory of `project` in: named after the project's folder, or after the folder with
/// the version history when the project is inside one. None when there is none, or when it leads out of `projects`.
pub fn own_folder(projects: &Path, project: &Path) -> Option<PathBuf> {
    let named = |p: &Path| projects.join(crate::provider::claude::install::encode_project_dir(&p.to_string_lossy())).join("memory");
    let mut tries = vec![named(project)];
    tries.extend(project.ancestors().skip(1).find(|p| p.join(".git").exists()).map(named));
    let folder = tries.into_iter().find(|f| f.is_dir())?;
    let (real, root) = (folder.canonicalize().ok()?, projects.canonicalize().ok()?);
    // Only the project's own folder: a link that leads elsewhere is not followed.
    (real == root.join(folder.parent()?.file_name()?).join("memory")).then_some(real)
}

/// The first part of a file.
fn head(path: &Path, max: u64) -> Option<String> {
    use std::io::Read;
    let mut buf = Vec::new();
    std::fs::File::open(path).ok()?.take(max).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// A front matter field's value, its quotes off.
fn field(text: &str, key: &str) -> String {
    let Some(rest) = text.strip_prefix("---") else { return String::new() };
    let front = rest.split("\n---").next().unwrap_or("");
    let line = front.lines().find_map(|l| l.strip_prefix(key).and_then(|l| l.strip_prefix(':'))).unwrap_or("");
    note_text(line.trim().trim_matches(['"', '\''])).replace("\\\"", "\"")
}

/// Every file of Claude's memory of a project, by its title. Blocking: reads the start of each file.
pub fn own_list(folder: &Path) -> Vec<Own> {
    static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*[-*] \[([^\]]+)\]\(([^)]+)\)").expect("index line"));
    let index = head(&folder.join("MEMORY.md"), 200_000).unwrap_or_default();
    let titles: std::collections::HashMap<&str, &str> = LINK.captures_iter(&index).map(|c| (c.get(2).map_or("", |m| m.as_str()), c.get(1).map_or("", |m| m.as_str()))).collect();
    let Ok(rd) = std::fs::read_dir(folder) else { return Vec::new() };
    let mut names: Vec<String> = rd
        .flatten()
        // `file_type` of the entry itself: a link is not a file.
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(".md") && n != "MEMORY.md")
        .collect();
    names.sort();
    names.truncate(OWN_FILES);
    let mut out: Vec<Own> = names
        .into_iter()
        .filter_map(|n| {
            let path = folder.join(&n);
            let text = head(&path, 4_096)?;
            let plain = n.trim_end_matches(".md").replace(['_', '-'], " ");
            let title = titles.get(n.as_str()).map(|t| note_text(t)).filter(|t| !t.is_empty()).unwrap_or_else(|| {
                let mut c = plain.chars();
                c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
            });
            Some(Own { id: format!("c_{}", &crate::chat::sha256::hex(n.as_bytes())[..10]), title: short(&title, TITLE_MAX), about: field(&text, "description"), path })
        })
        .collect();
    out.sort_by_key(|o| o.title.to_lowercase());
    out
}

/// The file's text without its front matter. It is found by id in the folder's own list, never by a name or path the
/// caller gives.
pub fn own_text(o: &Own) -> io::Result<String> {
    let text = head(&o.path, OWN_MAX as u64 + 1).ok_or_else(|| io::Error::other("can't read it"))?;
    let long = text.len() > OWN_MAX;
    let body = match text.strip_prefix("---") {
        Some(rest) => rest.split_once("\n---").map_or(text.as_str(), |(_, b)| b.split_once('\n').map_or("", |(_, b)| b)),
        None => &text,
    };
    Ok(format!("{}{}", body.trim(), if long { "\n\n(The rest is left out: the file is very long.)" } else { "" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Undo of the change that made a fact doesn't take away what was merged into it since.
    #[test]
    fn a_fact_that_took_others_in_stays_when_its_first_change_is_undone() {
        let first = [f("a", "Quartz", "Quartz is 300.")];
        let merged = [f("a", "Table tops", "Quartz is 300, sintered 450.")];
        assert_eq!(shift(&merged, &first, &[]), merged);
        assert!(shift(&first, &first, &[]).is_empty());
    }

    fn f(id: &str, title: &str, text: &str) -> Fact {
        Fact { id: id.into(), topic: "Prices".into(), title: title.into(), text: text.into(), by: "you".into(), date: Some("2026-12-01".into()), ..Default::default() }
    }

    #[test]
    fn a_title_is_the_first_sentence_and_the_text_stays_whole() {
        assert_eq!(clean_title("", "Site visits are free. The customer measures first."), "Site visits are free");
        assert_eq!(clean_title("Table tops.", "x"), "Table tops");
        let long = "word ".repeat(60);
        let t = clean_title("", &long);
        assert!(len16(&t) <= TITLE_MAX && t.ends_with("word…"), "{t}");
        assert_eq!(clean_text("a  \n\n\n\nb <!-- x -->\n"), "a\n\nb  x");
    }

    #[test]
    fn a_change_is_undone_without_taking_later_ones_with_it() {
        let was = vec![f("a", "A", "one"), f("b", "B", "two")];
        let now = vec![f("a", "A", "one, sharper"), f("c", "C", "three")];
        let (from, to) = diff(&was, &now).unwrap();
        assert_eq!((from.len(), to.len()), (2, 2));
        let mut later = now.clone();
        later[0].title = "A, renamed since".into();
        later.push(f("d", "D", "new since"));
        let back = shift(&later, &to, &from);
        let get = |id: &str| back.iter().find(|x| x.id == id);
        assert_eq!(get("a").map(|x| (x.title.as_str(), x.text.as_str())), Some(("A, renamed since", "one")));
        assert!(get("b").is_some() && get("c").is_none() && get("d").is_some());
        assert_eq!(diff(&was, &was), None);
    }

    #[test]
    fn a_broken_file_is_an_error_and_fields_of_a_newer_version_stay() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("memory-facts.json");
        assert!(read(&p).unwrap().is_empty());
        std::fs::write(&p, "{").unwrap();
        assert!(read(&p).is_err());
        std::fs::write(&p, r#"{"version":1,"facts":[{"id":"f_1","title":"T","text":"x","by":"you","mood":"new"}]}"#).unwrap();
        let l = read(&p).unwrap();
        write(&p, &l).unwrap();
        assert!(std::fs::read_to_string(&p).unwrap().contains("\"mood\": \"new\""));
        assert_eq!(read(&p).unwrap(), l);
    }

    #[test]
    fn claudes_own_memory_is_read_only_inside_the_projects_folder() {
        let t = tempfile::tempdir().unwrap();
        let (projects, project) = (t.path().join("projects"), t.path().join("work/my_app"));
        std::fs::create_dir_all(&project).unwrap();
        let mem = projects.join(crate::provider::claude::install::encode_project_dir(&project.to_string_lossy())).join("memory");
        assert_eq!(own_folder(&projects, &project), None);
        std::fs::create_dir_all(&mem).unwrap();
        std::fs::write(mem.join("MEMORY.md"), "- [Kitchen rates](reference_rates.md) — per foot\n").unwrap();
        std::fs::write(mem.join("reference_rates.md"), "---\nname: rates\ndescription: \"What a foot costs\"\n---\n\nRM330.\n").unwrap();
        std::fs::write(mem.join("no_index.md"), "Just text.\n").unwrap();
        std::fs::write(t.path().join("secret.md"), "secret").unwrap();
        std::os::unix::fs::symlink(t.path().join("secret.md"), mem.join("link.md")).unwrap();
        let dir = own_folder(&projects, &project).unwrap();
        let l = own_list(&dir);
        assert_eq!(l.iter().map(|o| (o.title.as_str(), o.about.as_str())).collect::<Vec<_>>(), [("Kitchen rates", "What a foot costs"), ("No index", "")]);
        assert_eq!(own_text(&l[0]).unwrap(), "RM330.");
        assert_eq!(own_text(&l[1]).unwrap(), "Just text.");
        // A project inside a folder with a version history, and a memory folder that is a link out.
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::create_dir_all(project.join("web")).unwrap();
        assert_eq!(own_folder(&projects, &project.join("web")), Some(dir));
        let other = t.path().join("work/other");
        std::fs::create_dir_all(&other).unwrap();
        let link = projects.join(crate::provider::claude::install::encode_project_dir(&other.to_string_lossy()));
        std::fs::create_dir_all(&link).unwrap();
        std::os::unix::fs::symlink(t.path(), link.join("memory")).unwrap();
        assert_eq!(own_folder(&projects, &other), None);
    }
}

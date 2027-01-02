//! The two entry points are a saved chat request and a move on a card.
//! Both go through Tickets::update. Check the parent again at dispatch,
//! since tasks can outlive the plan that originally created them.
use super::writer::Tickets;
use crate::index::ticket::Tk;
use serde_json::{Map, Value};
use std::sync::Arc;
use std::path::{Component, Path, PathBuf};

pub const NEED_START: &str = "Still in Planning. Ask the user to say “start building” or press Start work. Wait until the main ticket is In Progress before creating implementation tasks.";
/// The status the page showed when the user pressed (`PATCH`, never saved); AIs, the CLI and older pages send none.
pub const SAW: &str = "sawStatus";
/// What a repeated start leaves out of its request.
pub const START_FIELDS: [&str; 3] = ["status", "freshChat", "oneSession"];

/// A start, or a move to Planning, from a page that still showed Backlog or Planning, for a ticket that has moved on (sent
/// twice on a slow line, or an old page): doing it would stop the run or send finished work back.
pub fn repeated(saw: Option<&Value>, wanted: Option<&Value>, now: &str) -> bool {
    let shaping = |s: &str| matches!(s, "backlog" | "planning");
    saw.and_then(Value::as_str).is_some_and(shaping) && matches!(wanted.and_then(Value::as_str), Some("planning" | "ready" | "in_progress")) && !shaping(now)
}

/// Done from a page that showed Need me with nobody at work. A run that goes now started after that, and the user
/// doesn't know of it: `Tickets::update` refuses instead of cutting it off.
pub fn done_when_idle(patch: &Map<String, Value>) -> bool {
    let is = |k: &str, v: &str| patch.get(k).and_then(Value::as_str) == Some(v);
    is(SAW, "review") && is("status", "done")
}

/// The way out of every design refusal.
const SAVE_DESIGN: &str = "Save the chosen mockup's full path under ## Target design, or “User skipped mockups” and “Agreed design: …” if the user skipped them";

const SENTENCE_END: [char; 4] = ['.', '\n', '!', '?'];

// Older tickets have no scope line. Look for requested changes, not examples
// buried in requirements. A row alone could just as easily be a database row.
fn screen_change(text: &str) -> Option<&str> {
    text.split(SENTENCE_END).find(|sentence| {
        let sentence = sentence.to_ascii_lowercase();
        let mut words = sentence.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty());
        let verb = words.next().unwrap_or_default();
        if verb == "redesign" {
            return true;
        }
        if !matches!(verb, "add" | "new" | "fix" | "remove" | "change" | "edit" | "update" | "move"
            | "hide" | "show" | "replace" | "rename" | "resize" | "restyle" | "improve" | "make") {
            return false;
        }
        let mut row = false;
        let mut surface = false;
        for word in words {
            match word {
                "button" | "buttons" | "dialog" | "modal" | "screen" | "menu" | "layout"
                | "sidebar" | "toolbar" | "dropdown" | "tabs" | "banner" => return true,
                "row" | "rows" => row = true,
                "chat" | "panel" | "page" | "view" | "board" | "list" => surface = true,
                _ => {}
            }
        }
        row && surface
    })
}

/// Why the ticket's words call for a design decision; None when they don't.
fn needs_design(title: &str, body: &str) -> Option<String> {
    let mut no = false;
    for line in body.lines().map(str::trim) {
        if line.eq_ignore_ascii_case("Screen changes: yes") {
            return Some(says_yes());
        }
        no |= line.eq_ignore_ascii_case("Screen changes: no");
    }
    // A stale negative scope cannot waive an explicit change to a control.
    if let Some(sentence) = screen_change(title).or_else(|| screen_change(body)) {
        let write = if no { "" } else { " and write “Screen changes: no” on its own line" };
        return Some(format!("{} reads as a screen change. {SAVE_DESIGN}; if no screen changes, reword that sentence{write}.", quote(sentence)));
    }
    if no {
        return None;
    }
    let (title, body) = (without_files(title), without_files(body));
    let sentence = legacy(&title).or_else(|| legacy(&body))?;
    Some(format!("{} reads as a screen change. {SAVE_DESIGN}; if no screen changes, write “Screen changes: no” on its own line.", quote(sentence)))
}

/// The text without the file names in it: "chat-page-redesign.html" asks for no redesign.
fn without_files(text: &str) -> String {
    const KINDS: [&str; 14] = ["html", "htm", "md", "txt", "json", "png", "jpg", "jpeg", "svg", "pdf", "css", "ts", "tsx", "rs"];
    let edge = |c: char| !c.is_alphanumeric();
    text.split_inclusive(char::is_whitespace)
        .filter(|w| !w.trim_matches(edge).rsplit_once('.').is_some_and(|(name, kind)| !name.is_empty() && KINDS.contains(&kind.to_ascii_lowercase().as_str())))
        .collect()
}

/// The sentence of an older ticket that speaks of a screen.
fn legacy(text: &str) -> Option<&str> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("no ui change") || lower.contains("no user interface change") {
        return None;
    }
    text.split(SENTENCE_END).find(|s| {
        let s = s.to_ascii_lowercase();
        s.split(|c: char| !c.is_alphanumeric()).any(|w| matches!(w, "ui" | "ux"))
            || ["user interface", "redesign", "screen layout", "page layout", "visual design",
                "new button", "new screen", "new dialog", "new modal"].iter().any(|phrase| s.contains(phrase))
    })
}

fn says_yes() -> String {
    format!("the ticket says “Screen changes: yes”, but it has no ## Target design. {SAVE_DESIGN}.")
}

fn none_named() -> String {
    format!("this ticket has mockups, but none is named under ## Target design. {SAVE_DESIGN}.")
}

/// The ticket's own words in a refusal, cut when long.
fn quote(text: &str) -> String {
    const MAX: usize = 160;
    let text = text.trim_matches(|c: char| c.is_whitespace() || matches!(c, '#' | '*' | '-'));
    match text.char_indices().nth(MAX) {
        Some((end, _)) => format!("“{}…”", text[..end].trim_end()),
        None => format!("“{text}”"),
    }
}

#[derive(PartialEq)]
pub(super) enum Source {
    Ordinary,
    Link,
    Schedule,
    Round,
}

/// Preview the server's incoming starter without saving it. A user start clears the
/// old permission. A deferred self-move has no replacement and keeps its mark.
pub(super) fn preview_starter(plan: &mut Arc<Tk>, starter: Option<&Option<Value>>) {
    if let Some(by) = starter {
        Arc::make_mut(plan).json.insert("startedBy".into(), by.clone().unwrap_or(Value::Null));
    }
}

/// Only the round itself has this object, even after it ends. Work it starts has startedBy.look.
pub(super) fn source(fields: Option<&Map<String, Value>>, schedule: Option<&str>) -> Source {
    if fields.and_then(|m| m.get(crate::team::look::ROUND)).is_some_and(Value::is_object) {
        Source::Round
    } else if schedule.is_some_and(|id| !id.is_empty()) {
        Source::Schedule
    } else if fields.is_some_and(super::from_link::on) {
        Source::Link
    } else {
        Source::Ordinary
    }
}

pub(super) fn design_for(source: Source, title: &str, body: &str, dir: &Path) -> Result<(), String> {
    decided(source, title, body, dir, &dir.display().to_string()).map_err(|why| format!("Still in Planning: {why}"))
}

/// The same check on a ticket about to be made. A refusal saves nothing, so it says that and names no folder of it.
pub(super) fn design_for_new(source: Source, title: &str, body: &str, dir: &Path) -> Result<(), String> {
    decided(source, title, body, dir, "the outputs/mockups folder of a ticket on this board")
        .map_err(|why| format!("No ticket was created: {why} A ticket in Backlog or Planning needs no design yet."))
}

/// Err: the bare reason. `folder`: where a refusal says to copy a mockup.
fn decided(source: Source, title: &str, body: &str, dir: &Path, folder: &str) -> Result<(), String> {
    if source == Source::Round {
        return Ok(());
    }
    // Links quote other people and schedules carry standing instructions.
    if matches!(source, Source::Link | Source::Schedule) && !body.lines().any(is_target) {
        return if super::from_link::screen_changes(body) == Some(true) {
            Err(says_yes())
        } else if dir.is_dir() {
            Err(none_named())
        } else {
            Ok(())
        };
    }
    // Only a link may quote a Target design section without adopting it.
    if source == Source::Link && !dir.is_dir() && super::from_link::screen_changes(body) != Some(true) {
        return Ok(());
    }
    design(title, body, dir, folder)
}

fn is_target(line: &str) -> bool {
    line.trim_start_matches('#').trim().eq_ignore_ascii_case("target design")
}

/// How many `#` a line starts with.
fn level(line: &str) -> usize {
    line.len() - line.trim_start_matches('#').len()
}

/// “Agreed design:” in a line that `plain` made ready.
const AGREED: &str = "agreed design:";
/// What is written where a design is still to come.
const PLACEHOLDERS: [&str; 3] = ["tbd", "pending", "none"];

/// A line in lower case, without bold or code marks.
fn plain(line: &str) -> String {
    line.replace(['*', '`'], "").to_ascii_lowercase()
}

/// The text up to the first sentence end (a full stop inside a word, as in "v2.1", ends nothing), and that end.
fn first_sentence(text: &str) -> (&str, Option<char>) {
    let end = text.char_indices().find(|(i, c)| {
        matches!(c, '.' | '!' | '?' | '…' | ';') && !text[i + c.len_utf8()..].starts_with(char::is_alphanumeric)
    });
    end.map_or((text, None), |(i, c)| (&text[..i], Some(c)))
}

/// Whether a sentence of its own says “User skipped mockups”. A question, or a sentence with more in it, doesn't.
fn says_skipped(line: &str) -> bool {
    line.split(AGREED).any(|part| {
        let mut rest = part;
        loop {
            let (sentence, end) = first_sentence(rest);
            let words = sentence.trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '–' | '—' | ',' | '"' | '“' | '”' | '(' | ')'));
            if words.strip_prefix("the ").unwrap_or(words) == "user skipped mockups" && end != Some('?') {
                return true;
            }
            let Some(end) = end else { return false };
            rest = &rest[sentence.len() + end.len_utf8()..];
        }
    })
}

/// Whether text after “Agreed design:” is a design: its first sentence says something other than a placeholder.
fn is_design(text: &str) -> bool {
    let sentence = first_sentence(text).0.trim_matches(|c: char| !c.is_alphanumeric());
    !sentence.is_empty() && !PLACEHOLDERS.contains(&sentence) && !says_skipped(sentence)
}

/// Whether the words right before “Agreed design:” deny it ("there is no agreed design: yet").
fn denied(before: &str) -> bool {
    let clause = before.rsplit(['.', '!', '?', '…', ';', ',', ':', '(', ')', '–', '—']).next().unwrap_or_default();
    before.ends_with(|c: char| c.is_alphanumeric() || c == '-')
        || clause.split_whitespace().any(|w| {
            let w = w.trim_matches(|c: char| !c.is_alphanumeric());
            matches!(w, "no" | "not" | "never" | "without" | "cannot") || w.ends_with("n't") || w.ends_with("n’t")
        })
}

/// Whether a line gives the agreed design, anywhere in it. After a bare “Agreed design:” at its end, the line right
/// below counts (`next`), unless that is a heading or a scope line.
fn says_agreed(line: &str, next: Option<&str>) -> bool {
    line.match_indices(AGREED).any(|(at, _)| {
        let rest = &line[at + AGREED.len()..];
        if denied(&line[..at]) {
            return false;
        }
        match next.filter(|_| rest.trim().is_empty()) {
            Some(below) => level(below) == 0 && !below.trim().starts_with("screen changes:") && !below.contains(AGREED) && is_design(below),
            None => is_design(rest.split(AGREED).next().unwrap_or_default()),
        }
    })
}

/// `dir`: the ticket's own `outputs/mockups`. Err: the bare reason (`decided`).
fn design(title: &str, body: &str, dir: &Path, folder: &str) -> Result<(), String> {
    let mut lines = body.lines();
    let Some(heading) = lines.find(|line| is_target(line)) else {
        let why = needs_design(title, body).or_else(|| dir.is_dir().then(none_named));
        return why.map_or(Ok(()), Err);
    };
    let mut skipped = false;
    let mut agreed = false;
    // A named mockup that is gone or empty says more than some other page the section mentions.
    let mut unusable = None;
    let mut elsewhere = None;
    let mut near: Vec<PathBuf> = vec![];
    let tickets = dir.ancestors().nth(3).unwrap_or(dir);
    // A smaller heading ("### Phone") is still part of the section; after a plain "Target design" line any heading ends it.
    let inside = match level(heading) { 0 => usize::MAX, n => n.max(2) };
    let mut lines = lines.take_while(|l| level(l) == 0 || level(l) > inside).peekable();
    while let Some(line) = lines.next() {
        let words = plain(line);
        skipped |= says_skipped(&words);
        agreed |= says_agreed(&words, lines.peek().map(|l| plain(l)).as_deref());
        for name in named_pages(line, &tickets.to_string_lossy()) {
            match mockup(tickets, dir, name) {
                Mockup::Chosen => return Ok(()),
                Mockup::Near(page) => {
                    if !near.contains(&page) {
                        near.push(page);
                    }
                }
                Mockup::Missing => { unusable.get_or_insert_with(|| format!("“{name}” doesn't exist")); }
                Mockup::Empty => { unusable.get_or_insert_with(|| format!("“{name}” is empty")); }
                Mockup::Elsewhere => { elsewhere.get_or_insert(name); }
            }
        }
    }
    // One page is the choice; several short names ("a.html or b.html, the user picks later") may still be the options.
    if (skipped && agreed) || near.len() == 1 {
        return Ok(());
    }
    Err(if near.len() > 1 {
        format!("## Target design names {} pages without their full paths, so the chosen one isn't clear. {SAVE_DESIGN}.", near.len())
    } else if let Some(file) = unusable {
        format!("the mockup {file}. {SAVE_DESIGN}.")
    } else if let Some(name) = elsewhere {
        format!("“{name}” isn't a mockup saved on a ticket of this board. Copy the chosen file into {folder} and save its full path there under ## Target design.")
    } else if skipped {
        "the user skipped mockups, but “Agreed design: …” is missing. Add it with the design under ## Target design.".into()
    } else {
        format!("## Target design has no mockup path. {SAVE_DESIGN}.")
    })
}

/// The `.html` files a line names: each path into the board's tickets folder (which may hold spaces) up to its first
/// `.html`, so a note after it ("a.html (steps)") is fine, then every other word ending there.
fn named_pages<'a>(line: &'a str, tickets: &str) -> Vec<&'a str> {
    const END: &str = ".html";
    let edge = |c: char| c.is_whitespace() || matches!(c, '`' | '(' | ')' | '<' | '>' | '[' | ']' | '"' | '\'' | '“' | '”');
    let mut found: Vec<(usize, usize)> = vec![];
    for (at, _) in line.match_indices(tickets) {
        let from = at + tickets.len();
        if let Some(n) = line[from..].find(END) && !line[from..from + n].contains(['`', ')', '>']) {
            found.push((at, from + n + END.len()));
        }
    }
    for (n, _) in line.match_indices(END) {
        let end = n + END.len();
        if !found.iter().any(|f| f.1 == end) {
            let at = line[..n].char_indices().rev().find(|(_, c)| edge(*c)).map_or(0, |(i, c)| i + c.len_utf8());
            found.push((at, end));
        }
    }
    found.into_iter().map(|(a, b)| &line[a..b]).collect()
}

enum Mockup {
    Chosen,
    /// A page of this ticket (`own_page`), as the real file.
    Near(PathBuf),
    Missing,
    Empty,
    Elsewhere,
}

/// Looks at this one path only. Both the written path and the file it really leads to (links followed) must be
/// `<ticket>/outputs/mockups/<name>.html` in the board's tickets folder. A page straight in this ticket's own outputs
/// counts too, where a teammate often saves it (`own_page`).
fn mockup(tickets: &Path, dir: &Path, name: &str) -> Mockup {
    let path = Path::new(name);
    if !in_mockups(path, tickets) {
        return own_page(tickets, dir, path).unwrap_or(Mockup::Elsewhere);
    }
    let Ok(real) = path.canonicalize() else { return Mockup::Missing };
    if !tickets.canonicalize().is_ok_and(|t| in_mockups(&real, &t)) {
        return Mockup::Elsewhere;
    }
    match real.metadata() {
        Ok(m) if m.is_file() && m.len() > 0 => Mockup::Chosen,
        Ok(m) if m.is_file() => Mockup::Empty,
        Ok(_) => Mockup::Elsewhere,
        Err(_) => Mockup::Missing,
    }
}

/// A page in this ticket's own `outputs` or `outputs/mockups` (`dir`), named by its full path, by its place in the
/// ticket's folder or by its file name alone. None: no such file, or it really is somewhere else.
fn own_page(tickets: &Path, dir: &Path, path: &Path) -> Option<Mockup> {
    if path.extension().is_none_or(|e| e != "html") || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    let outputs = dir.parent()?;
    let real_outputs = outputs.canonicalize().ok()?;
    if !real_outputs.starts_with(tickets.canonicalize().ok()?) {
        return None;
    }
    // An absolute path stays as it is in each of them.
    let real = [dir.join(path), outputs.join(path), outputs.parent()?.join(path)].iter().find_map(|p| p.canonicalize().ok())?;
    let folder = real.parent()?;
    if real.extension().is_none_or(|e| e != "html") || (folder != real_outputs && folder != real_outputs.join("mockups")) {
        return None;
    }
    let m = real.metadata().ok().filter(|m| m.is_file())?;
    Some(if m.len() > 0 { Mockup::Near(real) } else { Mockup::Empty })
}

fn in_mockups(path: &Path, tickets: &Path) -> bool {
    let Ok(rest) = path.strip_prefix(tickets) else { return false };
    let parts: Vec<_> = rest.components().collect();
    // `..` is not a normal part.
    parts.len() == 4
        && parts.iter().all(|c| matches!(c, Component::Normal(_)))
        && parts[1].as_os_str() == "outputs"
        && parts[2].as_os_str() == "mockups"
        && path.extension().is_some_and(|e| e == "html")
}

impl Tickets {
    /// The ordinary design check, before considering Look around permission.
    pub fn design_required(&self, slug: &str, t: &Tk) -> Result<(), String> {
        design_for(source(Some(&t.json), t.s("scheduleId")), &t.title, &t.body, &self.ticket_dir(slug, &t.id).join("outputs/mockups"))
    }

    pub fn check_design(&self, slug: &str, t: &Tk) -> Result<(), String> {
        self.design_required(slug, t).or_else(|why| self.look_permit(slug, t).map(|_| ()).ok_or(why))
    }

    pub fn check_task(&self, slug: &str, parent: Option<&str>, kind: Option<&str>) -> Result<(), String> {
        if matches!(kind, Some("explore" | "design" | "review")) {
            return Ok(());
        }
        let mut next = parent.map(str::to_owned);
        for _ in 0..50 {
            let Some(id) = next else { return Ok(()) };
            let Some(t) = self.get(slug, &id) else { return Err("The task's main ticket is missing.".into()) };
            if t.main {
                if matches!(t.status.as_str(), "planning" | "ready" | "backlog") {
                    return Err(NEED_START.into());
                }
                return Ok(());
            }
            next = t.parent_link().map(|(p, _)| p.to_owned());
        }
        Err("Check the task's parent links before starting work.".into())
    }

    /// `check_start` for a move that is asked for now. A ticket in Need me or Done takes up new work too: it is checked as
    /// it will be in Ready, so who asks hears it at once and the run doesn't fail afterwards.
    pub fn check_start_asked(&self, slug: &str, t: &Tk) -> Result<(), String> {
        self.check_start(slug, t)?;
        if !t.tool && matches!(t.status.as_str(), "review" | "done") { self.check_design(slug, t) } else { Ok(()) }
    }

    pub fn check_start(&self, slug: &str, t: &Tk) -> Result<(), String> {
        self.check_start_task(slug, t)?;
        if !t.tool && matches!(t.status.as_str(), "planning" | "backlog" | "ready") {
            self.check_design(slug, t)
        } else {
            Ok(())
        }
    }

    pub fn check_start_task(&self, slug: &str, t: &Tk) -> Result<(), String> {
        if t.tool || (t.part_of.is_some() && !t.main && t.kind.is_some()) {
            self.check_task(slug, t.parent_link().map(|(p, _)| p), t.s("kind"))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn design(title: &str, body: &str, dir: &Path) -> Result<(), String> {
        design_for(Source::Ordinary, title, body, dir)
    }

    fn mockups(root: &Path, board: &str, id: &str) -> PathBuf {
        root.join("profiles").join(board).join("tickets").join(id).join("outputs/mockups")
    }

    fn saved(dir: &Path, name: &str, text: &str) -> String {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(name), text).unwrap();
        dir.join(name).to_string_lossy().into_owned()
    }

    #[test]
    fn start_scope_references_are_not_screen_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("mockups");
        let title = "Distinguish actual screen changes and immediate build requests";
        let body = "Check mockups. A ticket titled ‘Change the button color’ could start. Keep UI decisions mandatory. No UI changes.";
        assert!(design(title, "Check references to mockups in requirements", &dir).is_ok());
        assert!(design(title, body, &dir).is_ok());
        assert!(design("Check UI decisions", "Screen changes: no", &dir).is_ok());
        assert!(design("Update quick chat", "Screen changes: yes", &dir).is_err());
        assert!(design("Change the button color", "Screen changes: no", &dir).is_err());
        assert!(design("Remove a database row", "", &dir).is_ok());
        assert!(design("Chat", "## Goal\nRemove the folder row from chat", &dir).is_err());
        std::fs::create_dir(&dir).unwrap();
        assert!(design("Chat", "Screen changes: no", &dir).is_err());
    }

    #[test]
    fn a_link_ticket_needs_a_design_only_when_its_scope_says_so() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("mockups");
        let quoted = "Mei Ling wrote:\nChange the button color.\n\n## Scope\nScreen changes: no";
        assert!(design_for(Source::Ordinary, "Reply to Mei Ling", quoted, &dir).is_err());
        assert!(design_for(Source::Link, "Reply to Mei Ling", quoted, &dir).is_ok());
        assert!(design_for(Source::Link, "Reply", "## Target design\nmissing.html", &dir).is_ok());
        assert!(design_for(Source::Link, "Change the button color", "## Scope\nScreen changes: yes", &dir).is_err());
        std::fs::create_dir(&dir).unwrap();
        assert!(design_for(Source::Link, "Reply to Mei Ling", quoted, &dir).is_err());
    }

    #[test]
    fn start_scope_removing_a_row_needs_design() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(design("Remove the board folder row from quick chat", "", &tmp.path().join("mockups")).is_err());
    }

    #[test]
    fn start_scope_button_color_needs_design() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(design("Change the button color", "", &tmp.path().join("mockups")).is_err());
    }

    #[test]
    fn require_the_chosen_file_here_or_an_explicit_skip_and_decision() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        assert!(design("API", "No UI changes", &dir).is_ok());
        assert!(design("New screen", "", &dir).is_err());
        assert!(check("User skipped mockups").is_err());
        assert!(check("Agreed design: blue tabs").is_err());
        assert!(check("User skipped mockups\nAgreed design: blue tabs").is_ok());
        let file = dir.join("a.html");
        assert!(check(file.to_str().unwrap()).is_err());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&file, "<html>tabs</html>").unwrap();
        assert!(check(file.to_str().unwrap()).is_ok());
        assert!(check("/another/ticket/mockups/a.html").is_err());
    }

    #[test]
    fn a_note_after_the_mockup_path_is_allowed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        let file = dir.join("a-steps.html");
        let line = format!("- {} (steps in place)", file.display());
        assert!(check(&line).is_err(), "missing file still fails");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&file, "<html>steps</html>").unwrap();
        assert!(check(&line).is_ok());
        assert!(check(&format!("- {} shows the bar", file.display())).is_ok());
        assert!(check(&format!("- {}x.html (gone)", dir.display())).is_err());
        assert!(check(&format!("- {}/../b.html (outside)", dir.display())).is_err());
    }

    #[test]
    fn a_chosen_mockup_counts_whatever_the_other_lines_name() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let a = saved(&dir, "a.html", "<p>");
        let d = dir.display();
        for note in [
            format!("The reasons are in {d}/design-report.md."),
            format!("`{d}/design-report.md` says why."),
            format!("{d}/gone.html was the first try"),
            "It replaces old.html".into(),
            "/somewhere/else/b.html".into(),
        ] {
            for text in [format!("{a}\n{note}"), format!("{note}\n\n- `{a}`"), format!("{note} Chosen: {a}.")] {
                let r = design("Improve UI", &format!("## Target design\n{text}\n\n## Scope\nScreen changes: yes"), &dir);
                assert_eq!(r, Ok(()), "{text}");
            }
        }
        // Only the section counts, with its smaller headings.
        assert!(design("Improve UI", &format!("## Target design\n### Phone\n{a}"), &dir).is_ok());
        for heading in ["## Target design", "Target design", "# Target design"] {
            assert!(design("Improve UI", &format!("{heading}\nTo do\n## Notes\n{a}"), &dir).is_err(), "{heading}");
        }
        let skip = "## Target design\nUser skipped mockups\nAgreed design: like old.html";
        assert!(design("Improve UI", skip, &dir).is_ok());
    }

    #[test]
    fn a_mockup_saved_on_another_ticket_of_the_board_counts() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        let other = saved(&mockups(tmp.path(), "b", "t_2"), "a.html", "<p>");
        assert_eq!(check(&other), Ok(()));
        assert_eq!(check(&format!("- `{other}` (chosen there)")), Ok(()));
    }

    #[test]
    fn a_path_that_leads_outside_the_mockup_folders_is_refused() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = mockups(root, "b", "t_1");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        let good = saved(&dir, "a.html", "<p>");
        assert!(check(&good).is_ok());
        let d = dir.display().to_string();
        let tickets = root.join("profiles/b/tickets");
        let away = saved(&root.join("away"), "x.html", "<p>");
        // Real files with the right shape, reached through a link at each level.
        saved(&root.join("away/outputs/mockups"), "x.html", "<p>");
        symlink(&away, dir.join("link.html")).unwrap();
        symlink(root.join("away"), tickets.join("t_linked")).unwrap();
        std::fs::create_dir_all(tickets.join("t_3/outputs")).unwrap();
        symlink(root.join("away"), tickets.join("t_3/outputs/mockups")).unwrap();
        std::fs::create_dir_all(tickets.join("t_4")).unwrap();
        symlink(root.join("away/outputs"), tickets.join("t_4/outputs")).unwrap();
        saved(&dir.join("deep"), "x.html", "<p>");
        saved(&tickets.join("t_1/outputs"), "x.html", "<p>");
        saved(&tickets.join("t_1/files/mockups"), "x.html", "<p>");
        let foreign = saved(&mockups(root, "other", "t_9"), "a.html", "<p>");
        let sibling = saved(&root.join("profiles/b/tickets-old/t_1/outputs/mockups"), "a.html", "<p>");
        for bad in [
            away,
            foreign,
            sibling,
            format!("{d}/link.html"),
            format!("{}/t_linked/outputs/mockups/x.html", tickets.display()),
            format!("{}/t_3/outputs/mockups/x.html", tickets.display()),
            format!("{}/t_4/outputs/mockups/x.html", tickets.display()),
            format!("{d}/deep/x.html"),
            format!("{d}/../x.html"),
            format!("{d}/../mockups/a.html"),
            format!("{}/t_1/outputs/../files/mockups/x.html", tickets.display()),
            format!("{}/../../other/tickets/t_9/outputs/mockups/a.html", tickets.display()),
            format!("{}/../../../away/x.html", tickets.display()),
            format!("{}/t_1/files/mockups/x.html", tickets.display()),
            "x-files.html".into(),
        ] {
            let e = check(&bad).unwrap_err();
            assert!(e.contains(&format!("“{bad}”")) && e.contains("isn't a mockup saved on a ticket of this board"), "{bad}: {e}");
        }
        // A link to a mockup that is on this board leads nowhere else.
        symlink(&good, dir.join("same.html")).unwrap();
        assert!(check(&format!("{d}/same.html")).is_ok());
    }

    #[test]
    fn a_refusal_says_the_real_reason() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let d = dir.display().to_string();
        let no = |title: &str, body: &str, words: &[&str]| {
            let e = design(title, body, &dir).unwrap_err();
            for w in words.iter().chain(&["Still in Planning", "## Target design"]) {
                assert!(e.contains(w), "{w} is not in: {e}");
            }
        };
        let gone = format!("“{d}/gone.html” doesn't exist");
        no("Improve UI", &format!("## Target design\nold.html\n{d}/gone.html"), &[&gone]);
        no("Improve UI", "## Target design\nOption A", &["no mockup path"]);
        no("Improve UI", "## Target design\nUser skipped mockups", &["“Agreed design: …” is missing"]);
        // A sentence that asks for a change stays a change, so “no” alone must not be offered as the way out.
        no("Sync", "It is slow. Show the count in a dialog. Then stop", &["“Show the count in a dialog”", "reword that sentence and write “Screen changes: no”"]);
        let e = design("Change the button color", "Screen changes: no", &dir).unwrap_err();
        assert!(e.contains("“Change the button color”") && e.contains("reword that sentence") && !e.contains("write “Screen changes: no”"), "{e}");
        // Following each way out works.
        no("Sync", "Check the UI strings", &["“Check the UI strings”", "write “Screen changes: no” on its own line"]);
        assert!(design("Sync", "Check the UI strings\nScreen changes: no", &dir).is_ok());
        no("Sync", "Screen changes: yes", &["says “Screen changes: yes”"]);
        no(&format!("Add a button {}", "é".repeat(400)), "", &["…”"]);
        saved(&dir, "empty.html", "");
        no("Improve UI", &format!("## Target design\n{d}/empty.html"), &[&format!("“{d}/empty.html” is empty")]);
        no("Sync", "Screen changes: no", &["has mockups, but none is named"]);
        let e = design_for(Source::Link, "Reply", "Mei Ling wrote:\nChange the button color.", &dir).unwrap_err();
        assert!(e.contains("has mockups") && !e.contains("Mei Ling"), "{e}");
    }

    #[test]
    fn the_agreed_design_counts_wherever_it_stands() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}\n\n## Scope\nScreen changes: yes"), &dir);
        for good in [
            // The text that was refused on 24 Dec 2026.
            "User skipped mockups\nLeo chose this himself. Agreed design: the list keeps its look.",
            "User skipped mockups. Agreed design: the list keeps its look.",
            "USER SKIPPED MOCKUPS. AGREED DESIGN: THE LIST KEEPS ITS LOOK",
            "The user skipped mockups, agreed design: the list keeps its look",
            "Agreed design: the list keeps its look. User skipped mockups.",
            "Small change. User skipped mockups.\nNo new colours, agreed design: blue tabs",
            "- **User skipped mockups**\n- **Agreed design:** blue tabs",
            "- **User skipped mockups.**\n- **Agreed design**: blue tabs",
            "User skipped mockups\nAgreed design: pending rows turn grey",
            "User skipped mockups\nAgreed design: none of the tabs move",
            "User skipped mockups\nAgreed design: tbd\nAgreed design: blue tabs",
            "User skipped mockups\nAgreed design:\n- blue tabs",
            "### Phone\nUser skipped mockups. Agreed design: liste à puces",
        ] {
            assert_eq!(check(good), Ok(()), "{good}");
        }
        assert!(design("Improve UI", "User skipped mockups. Agreed design: blue tabs\n## Target design\nTo do\n## Notes\nAgreed design: blue", &dir).is_err(), "only the section counts");
    }

    #[test]
    fn a_placeholder_or_the_opposite_is_no_agreed_design() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        for empty in ["", "…", "...", "tbd", "TBD", "pending", "none", "**tbd**", "“…”"] {
            for text in [
                format!("User skipped mockups\nAgreed design: {empty}"),
                format!("User skipped mockups\nAgreed design: {empty}."),
                format!("User skipped mockups. Agreed design: {empty}. The phone comes later."),
                format!("Agreed design: {empty}. User skipped mockups."),
                format!("User skipped mockups. Agreed design: {empty}. Agreed design: {empty}"),
            ] {
                let e = check(&text).expect_err(&text);
                assert!(e.contains("“Agreed design: …” is missing"), "{text}: {e}");
            }
        }
        for opposite in [
            "The user hasn't skipped mockups. Agreed design: blue tabs",
            "The user hasn’t skipped mockups. Agreed design: blue tabs",
            "User skipped mockups? Agreed design: blue tabs",
            "User skipped mockups: no. Agreed design: blue tabs",
            "If the user skipped mockups, write it here. Agreed design: blue tabs",
            "User skipped mockups. There is no agreed design: yet",
            "User skipped mockups. We don't have an agreed design: Leo picks",
            "User skipped mockups. This isn’t the agreed design: blue tabs",
            "User skipped mockups. Disagreed design: blue tabs",
            // The refusal's own words, pasted.
            "User skipped mockups. Write “User skipped mockups” and “Agreed design: …” if the user skipped them",
            // Only text right under a bare “Agreed design:” is the design.
            "User skipped mockups\nAgreed design:",
            "User skipped mockups\nAgreed design:\n- tbd",
            "User skipped mockups\nAgreed design:\n### Phone",
            "User skipped mockups\nAgreed design:\n\nLeo looks later",
            "Agreed design:\nUser skipped mockups",
            "User skipped mockups\nAgreed design:\nScreen changes: yes",
        ] {
            assert!(check(opposite).is_err(), "{opposite}");
        }
    }

    #[test]
    fn a_page_in_the_tickets_own_outputs_counts_and_nothing_further_out() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        let out = dir.parent().unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        std::fs::write(out.join("look.html"), "<main>").unwrap();
        std::fs::write(dir.join("a.html"), "<main>").unwrap();
        let full = out.join("look.html").display().to_string();
        for good in ["`look.html` in the outputs folder", "a.html", "outputs/look.html", "mockups/a.html", "outputs/mockups/a.html", &full] {
            assert_eq!(check(good), Ok(()), "{good}");
        }
        assert_eq!(check("look.html, and again outputs/look.html"), Ok(()));
        assert!(check("look.html or a.html, Leo picks later").unwrap_err().contains("names 2 pages"));
        let other = mockups(tmp.path(), "b", "t_2");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.parent().unwrap().join("theirs.html"), "<main>").unwrap();
        std::fs::write(tmp.path().join("away.html"), "<main>").unwrap();
        std::fs::write(out.join("empty.html"), "").unwrap();
        std::fs::create_dir_all(out.join("logs")).unwrap();
        std::fs::write(out.join("logs/report.html"), "<main>").unwrap();
        std::fs::write(out.parent().unwrap().join("ticket.html"), "<main>").unwrap();
        symlink(tmp.path().join("away.html"), out.join("link.html")).unwrap();
        let theirs = other.parent().unwrap().join("theirs.html").display().to_string();
        let away = tmp.path().join("away.html").display().to_string();
        let up = format!("{}/../../t_2/outputs/theirs.html", out.display());
        for bad in ["gone.html", "theirs.html", "empty.html", "link.html", "logs/report.html", "ticket.html", "../../t_2/outputs/theirs.html", &theirs, &away, &up] {
            assert!(check(bad).is_err(), "{bad}");
        }
        // The ticket's whole outputs folder leads out of the board.
        let far = tmp.path().join("far");
        std::fs::create_dir_all(&far).unwrap();
        std::fs::write(far.join("look.html"), "<main>").unwrap();
        let t3 = dir.ancestors().nth(3).unwrap().join("t_3");
        std::fs::create_dir_all(&t3).unwrap();
        symlink(&far, t3.join("outputs")).unwrap();
        assert!(design("Improve UI", "## Target design\nlook.html", &t3.join("outputs/mockups")).is_err());
    }

    #[test]
    fn a_file_name_is_no_screen_change() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("t_1/outputs/mockups");
        for ok in ["The error named “chat-page-redesign.html” and stopped", "See /a/outputs/ui.png.", "It is in (redesign.md)"] {
            assert_eq!(design("Fix the start check", ok, &dir), Ok(()), "{ok}");
        }
        for change in ["The redesign in chat-page.html goes live", "Look at a.html. New button for the list", "Check the UI/UX"] {
            assert!(design("Fix the start check", change, &dir).is_err(), "{change}");
        }
    }

    #[test]
    fn a_refused_new_ticket_is_not_called_still_in_planning() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = mockups(tmp.path(), "b", "t_1");
        for (body, why) in [("", "## Target design"), ("## Target design\n/away/x.html", "“/away/x.html” isn't a mockup saved")] {
            let new = design_for_new(Source::Ordinary, "New screen", body, &dir).unwrap_err();
            assert!(new.starts_with("No ticket was created: ") && new.contains(why) && !new.contains("Still in Planning"), "{new}");
            assert!(!new.contains("t_1"), "names a folder of a ticket that isn't there: {new}");
            let moved = design_for(Source::Ordinary, "New screen", body, &dir).unwrap_err();
            assert!(moved.starts_with("Still in Planning: ") && moved.contains(why), "{moved}");
        }
    }
}

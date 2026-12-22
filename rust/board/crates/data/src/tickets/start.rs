//! The two entry points are a saved chat request and a move on a card.
//! Both go through Tickets::update. Check the parent again at dispatch,
//! since tasks can outlive the plan that originally created them.
use super::writer::Tickets;
use crate::index::ticket::Tk;
use std::path::Path;

pub const NEED_START: &str = "Still in Planning. Ask the user to say “start building” or press Start work. Wait until the main ticket is In Progress before creating implementation tasks.";
const NEED_DESIGN: &str = "Still in Planning. Save the chosen mockup's full path under ## Target design on this ticket. If the user explicitly skipped mockups, save “User skipped mockups” and “Agreed design: …” there. Then start work separately.";

// Older tickets have no scope line. Look for requested changes, not examples
// buried in requirements. A row alone could just as easily be a database row.
fn screen_change(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.split(['.', '\n', '!', '?']).any(|sentence| {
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

fn needs_design(title: &str, body: &str) -> bool {
    let mut no = false;
    for line in body.lines().map(str::trim) {
        if line.eq_ignore_ascii_case("Screen changes: yes") {
            return true;
        }
        no |= line.eq_ignore_ascii_case("Screen changes: no");
    }
    // A stale negative scope cannot waive an explicit change to a control.
    if screen_change(title) || screen_change(body) {
        return true;
    }
    if no {
        return false;
    }
    let legacy = |s: &str| {
        let s = s.to_ascii_lowercase();
        if s.contains("no ui change") || s.contains("no user interface change") {
            return false;
        }
        s.split(|c: char| !c.is_alphanumeric()).any(|w| matches!(w, "ui" | "ux"))
            || ["user interface", "redesign", "screen layout", "page layout", "visual design",
                "new button", "new screen", "new dialog", "new modal"].iter().any(|phrase| s.contains(phrase))
    };
    legacy(title) || legacy(body)
}

/// A ticket made from a link (`from_link`) holds other people's words, so only its scope line says it changes a screen.
pub(super) fn design_for(link: bool, title: &str, body: &str, dir: &Path) -> Result<(), String> {
    if link && !dir.is_dir() && super::from_link::screen_changes(body) != Some(true) {
        return Ok(());
    }
    if link && !body.lines().any(|l| l.trim_start_matches('#').trim().eq_ignore_ascii_case("target design")) {
        return Err(NEED_DESIGN.into());
    }
    design(title, body, dir)
}

fn design(title: &str, body: &str, dir: &Path) -> Result<(), String> {
    let mut lines = body.lines();
    let target = lines.any(|line| line.trim_start_matches('#').trim().eq_ignore_ascii_case("target design"));
    if !target {
        if needs_design(title, body) || dir.is_dir() {
            return Err(NEED_DESIGN.into());
        }
        return Ok(());
    }
    let prefix = dir.to_string_lossy();
    let mut skipped = false;
    let mut agreed = false;
    let mut chosen = false;
    for line in lines.take_while(|l| !l.starts_with('#')) {
        let line = line.trim_start_matches([' ', '-', '*']).trim();
        let lower = line.to_ascii_lowercase();
        skipped |= lower.trim_end_matches('.') == "user skipped mockups";
        agreed |= lower.strip_prefix("agreed design:").is_some_and(|d| !matches!(d.trim(), "" | "…" | "..." | "tbd" | "pending" | "none"));
        if let Some(at) = line.find(prefix.as_ref()) {
            // The name ends at the first `.html`, so a note after it ("a.html (steps)") is fine.
            let rest = &line[at..];
            let rest = rest.find(".html").map_or(rest, |end| &rest[..end + 5]);
            let name = rest.split(['`', ')', '>', '\n']).next().unwrap().trim();
            let path = Path::new(name);
            if path.parent() != Some(dir) || path.extension().is_none_or(|e| e != "html")
                || !path.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
                return Err(NEED_DESIGN.into());
            }
            chosen = true;
        } else if lower.contains(".html") {
            return Err(NEED_DESIGN.into());
        }
    }
    if chosen || (skipped && agreed) { Ok(()) } else { Err(NEED_DESIGN.into()) }
}

impl Tickets {
    pub fn check_design(&self, slug: &str, t: &Tk) -> Result<(), String> {
        design_for(super::from_link::on(&t.json), &t.title, &t.body, &self.ticket_dir(slug, &t.id).join("outputs/mockups"))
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

    pub fn check_start(&self, slug: &str, t: &Tk) -> Result<(), String> {
        if t.tool || (t.part_of.is_some() && !t.main && t.kind.is_some()) {
            self.check_task(slug, t.parent_link().map(|(p, _)| p), t.s("kind"))?;
        }
        if !t.tool && matches!(t.status.as_str(), "planning" | "backlog" | "ready") {
            self.check_design(slug, t)
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let quoted = "Kinza wrote:\nChange the button color.\n\n## Scope\nScreen changes: no";
        assert!(design_for(false, "Reply to Kinza", quoted, &dir).is_err());
        assert!(design_for(true, "Reply to Kinza", quoted, &dir).is_ok());
        assert!(design_for(true, "Change the button color", "## Scope\nScreen changes: yes", &dir).is_err());
        std::fs::create_dir(&dir).unwrap();
        assert!(design_for(true, "Reply to Kinza", quoted, &dir).is_err());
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
        let dir = tmp.path().join("mockups");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        assert!(design("API", "No UI changes", &dir).is_ok());
        assert!(design("New screen", "", &dir).is_err());
        assert!(check("User skipped mockups").is_err());
        assert!(check("Agreed design: blue tabs").is_err());
        assert!(check("User skipped mockups\nAgreed design: blue tabs").is_ok());
        let file = dir.join("a.html");
        assert!(check(file.to_str().unwrap()).is_err());
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&file, "<html>tabs</html>").unwrap();
        assert!(check(file.to_str().unwrap()).is_ok());
        assert!(check("/another/ticket/mockups/a.html").is_err());
    }

    #[test]
    fn a_note_after_the_mockup_path_is_allowed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("mockups");
        let check = |s: &str| design("Improve UI", &format!("## Target design\n{s}"), &dir);
        let file = dir.join("a-steps.html");
        let line = format!("- {} (steps in place)", file.display());
        assert!(check(&line).is_err(), "missing file still fails");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&file, "<html>steps</html>").unwrap();
        assert!(check(&line).is_ok());
        assert!(check(&format!("- {} shows the bar", file.display())).is_ok());
        assert!(check(&format!("- {}x.html (gone)", dir.display())).is_err());
        assert!(check(&format!("- {}/../b.html (outside)", dir.display())).is_err());
    }
}

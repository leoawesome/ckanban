//! `POST .../chats/:bot/send-file` `{path}`: the teammate gives the user a file in its reply. The file is copied into the
//! attachments; the teammate puts the link in its reply, and the page shows it as a card or a picture. Who may ask is
//! decided before this (`from_reply` in `routes.rs`), and the checks of the file are the ticket's own
//! (`runloop/send_file.rs`). Here only: from which folders.

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use super::{ChatPage, Fail, Place};
use crate::runloop::send_file::Folders;

/// The board and the ticket whose outputs folder `real` lies in. `real`, `root`: with every link resolved, so neither a
/// link nor a ".." can lead from there to anything else.
fn ticket_of(real: &Path, root: &Path) -> Option<(String, String)> {
    let parts: Vec<&str> = real.strip_prefix(root).ok()?.components().map(|c| if let Component::Normal(s) = c { s.to_str() } else { None }).collect::<Option<_>>()?;
    match parts[..] {
        ["profiles", board, "tickets", id, "outputs", _, ..] => Some((board.into(), id.into())),
        _ => None,
    }
}

/// The same for a trip's chat (`trips.rs`).
fn trip_of(real: &Path, root: &Path) -> Option<(String, String)> {
    let parts: Vec<&str> = real.strip_prefix(root).ok()?.components().map(|c| if let Component::Normal(s) = c { s.to_str() } else { None }).collect::<Option<_>>()?;
    match parts[..] {
        ["profiles", board, "chats", id, "outputs", _, ..] => Some((board.into(), id.into())),
        _ => None,
    }
}

impl ChatPage {
    /// Blocking (file reads).
    pub fn send_file(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let path = body["path"].as_str().unwrap_or("").trim();
        let outputs = self.d.chats.page_folder(&at.home, &at.bot);
        let mut roots = vec![outputs.clone()];
        // The teammate works in this folder, as a run does in its ticket's.
        roots.extend(self.d.chats.profile(&at.home).and_then(|p| p.get("path")?.as_str().filter(|p| !p.is_empty()).map(PathBuf::from)));
        roots.extend(self.outputs_of(path));
        roots.extend(self.trip_outputs(at, path));
        self.d.runs.send_from(path, &Folders { roots, outputs, chat: true })
    }

    /// The folder of one of this teammate's own trips, when the file lies in it.
    fn trip_outputs(&self, at: &Place, path: &str) -> Option<PathBuf> {
        let root = std::fs::canonicalize(&self.d.core.root).ok()?;
        let (board, id) = trip_of(&std::fs::canonicalize(path).ok()?, &root)?;
        let own = self.d.chats.trip_of(&board, &id)? == (at.home.clone(), at.bot.clone());
        own.then(|| root.join("profiles").join(board).join("chats").join(id).join("outputs"))
    }

    /// The outputs folder of a ticket this board knows, when the file lies in one: those hold results. A ticket's other
    /// files (its chat, its log, its copy of the project) stay out.
    fn outputs_of(&self, path: &str) -> Option<PathBuf> {
        let root = std::fs::canonicalize(&self.d.core.root).ok()?;
        let (board, id) = ticket_of(&std::fs::canonicalize(path).ok()?, &root)?;
        let known = self.boards().iter().any(|b| b.0 == board) && self.d.core.index.list(&board).get(&id).is_some();
        known.then(|| root.join("profiles").join(board).join("tickets").join(id).join("outputs"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_file_inside_a_tickets_outputs_names_its_ticket() {
        let of = |p: &str| ticket_of(Path::new(p), Path::new("/data"));
        assert_eq!(of("/data/profiles/one/tickets/t_1/outputs/a/poster.pdf"), Some(("one".into(), "t_1".into())));
        for p in [
            "/data/profiles/one/tickets/t_1/outputs",
            "/data/profiles/one/tickets/t_1/ticket.md",
            "/data/profiles/one/tickets/t_1/activity.jsonl",
            "/data/profiles/one/tickets/t_1/old/outputs/a.pdf",
            "/data/profiles/one/tickets/t_1/outputs/../ticket.md",
            "/data/profiles/one/chats/homepip/outputs/a.pdf",
            "/data/attachments/a.pdf",
            "/other/profiles/one/tickets/t_1/outputs/a.pdf",
            "/data-2/profiles/one/tickets/t_1/outputs/a.pdf",
        ] {
            assert_eq!(of(p), None, "{p}");
        }
    }
}

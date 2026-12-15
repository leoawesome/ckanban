//! Who may install a look (contracts/looks.md "Asking Claude for a look"), for the MCP tool `install_look` and for
//! `ckanban look install`, so the command is no way around the tool's rules:
//! - a board run only through its own look ticket: the ticket has the `look` tag and one "Look folder: `<id>`" line,
//!   the id asked for is that id, the look comes from the run's own `outputs/look/` folder, and it may replace a look
//!   only when the ticket changes or updates that look ("Change the look …" / "The look …", as
//!   web/src/features/looks/lookTicket.ts writes them), or when it is the ticket that made the look and the look is
//!   still exactly what it installed (`MARK`), so a later message on the same ticket can improve its own look;
//! - the user's own Claude session or terminal (no board variable at all): any folder, as before;
//! - anything else the board started (quick chats, the Telegram front desk, ask_ticket answers, huddle helpers): no
//!   install at all.
//!
//! This guards against a run or chat being talked into writing someone else's look; it is no sandbox (a run can write
//! files), which is why the frame a look runs in is locked down on its own.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// A board run's claude process ("<board>/<ticket id>"); same name as `crate::mcp::client::RUN_ENV`.
pub const RUN_ENV: &str = "CKANBAN_TICKET";
/// Variables a session the board started carries (`crate::mcp::Ctx::outside_source` checks the same list).
pub const BOARD_ENVS: [&str; 6] = [RUN_ENV, "CKANBAN_QUICK_CHAT", "CKANBAN_FRONTDESK", "CKANBAN_HUDDLE_AGENT", "CKANBAN_OUTPUT_DIR", ckanban_board::runloop::ask::ASK_ENV];
const HUDDLE_AGENT_ENV: &str = "CKANBAN_HUDDLE_AGENT";

/// The tag every look ticket carries (`LOOK_TAG` in lookTicket.ts).
pub const LOOK_TAG: &str = "look";

/// Where an install call comes from.
#[derive(Debug, PartialEq)]
pub enum Caller {
    /// A board run (no huddle helper): its board and ticket, as the variable names them.
    Run { board: String, ticket: String },
    /// The user's own session or terminal.
    Outside,
    /// A chat, front desk, ask_ticket answer or huddle helper the board started.
    Board,
}

/// Who runs this process, from its variables.
pub fn caller(get: impl Fn(&str) -> Option<String>) -> Caller {
    if get(HUDDLE_AGENT_ENV).is_some() {
        return Caller::Board;
    }
    if let Some(v) = get(RUN_ENV) {
        let (board, ticket) = v.split_once('/').unwrap_or((&v, ""));
        return Caller::Run { board: board.to_string(), ticket: ticket.to_string() };
    }
    if BOARD_ENVS.iter().any(|k| get(k).is_some()) { Caller::Board } else { Caller::Outside }
}

/// The refusal for `Caller::Board`.
pub const BOARD_REFUSAL: &str = "a look can be installed only by a look ticket's run (the Looks list's New look or Ask Claude to change it starts one) or in your own Claude session or terminal, not from a board chat or helper";

/// A board or ticket name from the run's variable: plain characters only, so the path stays in the data folder.
fn plain(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// The note a look ticket's run leaves in its ticket folder after it installs its look: the fingerprint of the files
/// it put in place. The ticket that made a look may replace it only while the installed look still matches this note,
/// so it never writes over a change someone else made since (a change ticket, the user by hand, an older version put
/// back from `.old/`).
pub const MARK: &str = "look-installed";

/// One fingerprint for a look's two files (each length first, so the split between them counts).
fn fingerprint(manifest: &[u8], page: &[u8]) -> String {
    let mut h = Sha256::new();
    for part in [manifest, page] {
        h.update((part.len() as u64).to_le_bytes());
        h.update(part);
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The fingerprint of the look installed as `id` now, if it is there as a real folder of real files.
fn installed(root: &Path, id: &str) -> Option<String> {
    let dir = super::folder(root).join(id);
    let real = |p: &Path| std::fs::symlink_metadata(p).ok().is_some_and(|m| !m.file_type().is_symlink());
    let (m, pg) = (dir.join(super::MANIFEST), dir.join(super::PAGE));
    if !real(&dir) || !real(&m) || !real(&pg) {
        return None;
    }
    Some(fingerprint(&std::fs::read(m).ok()?, &std::fs::read(pg).ok()?))
}

/// A run's ticket folder, when the names are plain.
fn ticket_dir(root: &Path, board: &str, ticket: &str) -> Option<PathBuf> {
    (plain(board) && plain(ticket)).then(|| root.join("profiles").join(board).join("tickets").join(ticket))
}

/// After a run installed its look `id`: notes what it put in place (`MARK`). Best effort: without the note the ticket
/// simply can't replace the look later.
pub fn remember(root: &Path, board: &str, ticket: &str, id: &str) {
    let (Some(dir), Some(fp)) = (ticket_dir(root, board, ticket), installed(root, id)) else { return };
    let _ = std::fs::write(dir.join(MARK), format!("{id} {fp}\n"));
}

/// Whether this ticket installed look `id` and the look is still exactly what it installed.
fn made_here(root: &Path, dir: &Path, id: &str) -> bool {
    let Ok(note) = std::fs::read_to_string(dir.join(MARK)) else { return false };
    let Some((what, fp)) = note.trim().split_once(' ') else { return false };
    what == id && installed(root, id).is_some_and(|now| now == fp)
}

/// A run's own look folder, after checking that its ticket may install look `id` (with `replace` or not).
pub fn run_look(root: &Path, board: &str, ticket: &str, id: &str, replace: bool) -> Result<PathBuf, String> {
    let Some(dir) = ticket_dir(root, board, ticket) else {
        return Err("this run's ticket can't be found".into());
    };
    let raw = std::fs::read_to_string(dir.join("ticket.md")).map_err(|_| "this run's ticket can't be found".to_string())?;
    let t = ckanban_core::ticket::parse(&raw).map_err(|_| "this run's ticket can't be read".to_string())?;
    let tagged = t.meta.get("tags").and_then(|v| v.as_array()).is_some_and(|a| a.iter().any(|v| v.as_str() == Some(LOOK_TAG)));
    let own: Vec<&str> = t.body.lines().filter_map(|l| l.trim_end_matches('\r').strip_prefix("Look folder: `")?.strip_suffix('`')).collect();
    let [own] = own[..] else {
        return Err("only a look ticket's run may install a look: this ticket isn't one (it needs the `look` tag and one \"Look folder\" line)".into());
    };
    if !tagged {
        return Err("only a look ticket's run may install a look: this ticket isn't one (it needs the `look` tag and one \"Look folder\" line)".into());
    }
    if id != own {
        return Err(format!("this run may install only its own look, `{own}` (its ticket's \"Look folder\"), not `{id}`"));
    }
    let start = t.body.trim_start();
    let changes = start.starts_with("Change the look ") || start.starts_with("The look ");
    if replace && !changes && !made_here(root, &dir, own) {
        return Err(format!("a run that makes a new look can replace only the look it installed itself, unchanged since: install `{own}` without replace (if someone changed it meanwhile, ask the user to press Ask Claude to change it in Looks)"));
    }
    Ok(dir.join("outputs").join("look"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let v: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| v.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
    }

    #[test]
    fn caller_from_variables() {
        assert_eq!(caller(env(&[])), Caller::Outside);
        assert_eq!(caller(env(&[(RUN_ENV, "kanban/t_1"), ("CKANBAN_OUTPUT_DIR", "/x")])), Caller::Run { board: "kanban".into(), ticket: "t_1".into() });
        assert_eq!(caller(env(&[(RUN_ENV, "kanban/t_1"), (HUDDLE_AGENT_ENV, "h/a")])), Caller::Board);
        for k in &BOARD_ENVS[1..] {
            assert_eq!(caller(env(&[(k, "kanban/c")])), Caller::Board, "{k}");
        }
    }

    fn ticket(root: &Path, id: &str, tags: &str, body: &str) {
        let dir = root.join("profiles/b/tickets").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ticket.md"), format!("---\nid: {id}\ntitle: x\n{tags}---\n{body}")).unwrap();
    }

    #[test]
    fn a_run_installs_only_its_own_look() {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let tmp = std::env::temp_dir().join(format!("ck-who-{}-{n}", std::process::id()));
        let r = tmp.as_path();
        let tag = "tags:\n  - look\n";
        ticket(r, "make", tag, "Make a new look for this board:\n\n> x\n\nLook folder: `mine`\n");
        ticket(r, "change", tag, "Change the look `mine` as the user asks:\n\n> x\n\nLook folder: `mine`\n");
        ticket(r, "update", tag, "The look `mine` was written for look kit 1.\n\nLook folder: `mine`\n");
        ticket(r, "untagged", "", "Make a new look\n\nLook folder: `mine`\n");
        ticket(r, "two", tag, "Make a new look\n\nLook folder: `mine`\nLook folder: `sample`\n");
        ticket(r, "quoted", tag, "Make a new look\n\n> Look folder: `sample`\n\nLook folder: `mine`\n");
        assert_eq!(run_look(r, "b", "make", "mine", false).unwrap(), r.join("profiles/b/tickets/make/outputs/look"));
        assert!(run_look(r, "b", "make", "mine", true).unwrap_err().contains("only the look it installed itself"));
        assert!(run_look(r, "b", "make", "sample", false).unwrap_err().contains("only its own look, `mine`"));
        assert!(run_look(r, "b", "change", "mine", true).is_ok());
        assert!(run_look(r, "b", "update", "mine", true).is_ok());
        assert!(run_look(r, "b", "change", "sample", true).is_err());
        assert!(run_look(r, "b", "untagged", "mine", false).unwrap_err().contains("only a look ticket's run"));
        assert!(run_look(r, "b", "two", "mine", false).is_err());
        assert!(run_look(r, "b", "quoted", "mine", false).is_ok());
        assert!(run_look(r, "b", "missing", "mine", false).is_err());
        assert!(run_look(r, "../b", "make", "mine", false).is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn put_look(root: &Path, id: &str, page: &str) {
        let dir = super::super::folder(root).join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(super::super::MANIFEST), "{\"kit\":1}").unwrap();
        std::fs::write(dir.join(super::super::PAGE), page).unwrap();
    }

    #[test]
    fn the_ticket_that_made_a_look_may_replace_it_while_unchanged() {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let tmp = std::env::temp_dir().join(format!("ck-who-own-{}-{n}", std::process::id()));
        let r = tmp.as_path();
        let tag = "tags:\n  - look\n";
        ticket(r, "make", tag, "Make a new look for this board:\n\n> x\n\nLook folder: `mine`\n");
        ticket(r, "other", tag, "Make a new look for this board:\n\n> y\n\nLook folder: `mine`\n");
        // Not installed by this ticket yet: no replace.
        put_look(r, "mine", "<p>someone else's</p>");
        assert!(run_look(r, "b", "make", "mine", true).is_err());
        // This ticket installed it: it may replace it, and only that ticket may.
        put_look(r, "mine", "<p>v1</p>");
        remember(r, "b", "make", "mine");
        assert!(run_look(r, "b", "make", "mine", true).is_ok());
        assert!(run_look(r, "b", "other", "mine", true).is_err());
        // Changed since (by hand, a change ticket, an old copy put back): no longer.
        put_look(r, "mine", "<p>changed by the user</p>");
        assert!(run_look(r, "b", "make", "mine", true).unwrap_err().contains("only the look it installed itself"));
        // A note for another id doesn't count.
        std::fs::write(r.join("profiles/b/tickets/make").join(MARK), format!("other {}\n", installed(r, "mine").unwrap())).unwrap();
        assert!(run_look(r, "b", "make", "mine", true).is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

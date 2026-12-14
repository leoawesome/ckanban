//! Who may install a look (contracts/looks.md "Asking Claude for a look"), for the MCP tool `install_look` and for
//! `ckanban look install`, so the command is no way around the tool's rules:
//! - a board run only through its own look ticket: the ticket has the `look` tag and one "Look folder: `<id>`" line,
//!   the id asked for is that id, the look comes from the run's own `outputs/look/` folder, and it may replace a look
//!   only when the ticket changes or updates that look ("Change the look …" / "The look …", as
//!   web/src/features/looks/lookTicket.ts writes them);
//! - the user's own Claude session or terminal (no board variable at all): any folder, as before;
//! - anything else the board started (quick chats, the Telegram front desk, ask_ticket answers, huddle helpers): no
//!   install at all.
//!
//! This guards against a run or chat being talked into writing someone else's look; it is no sandbox (a run can write
//! files), which is why the frame a look runs in is locked down on its own.

use std::path::{Path, PathBuf};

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

/// A run's own look folder, after checking that its ticket may install look `id` (with `replace` or not).
pub fn run_look(root: &Path, board: &str, ticket: &str, id: &str, replace: bool) -> Result<PathBuf, String> {
    if !plain(board) || !plain(ticket) {
        return Err("this run's ticket can't be found".into());
    }
    let dir = root.join("profiles").join(board).join("tickets").join(ticket);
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
    if replace && !changes {
        return Err(format!("a run that makes a new look can't replace one: install `{own}` without replace (if it's already there, the look is installed)"));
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
        assert!(run_look(r, "b", "make", "mine", true).unwrap_err().contains("can't replace"));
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
}

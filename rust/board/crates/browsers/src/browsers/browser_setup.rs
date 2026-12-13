//! The look the one-time board browser setup makes (`BoardBrowsers::setup`): does any board, schedule or ticket
//! already pick one of the user's own Chromes (a `chrome` or `ask` pick, or the old single `chrome` setting)? Then the
//! own-Chrome opt-in starts on, so those picks stay valid.
//!
//! It reads every board's files, so it runs once (the setup marks itself done) and on the blocking pool. It stops at
//! the first pick it finds, and looks at the few board and schedule files before the many ticket files; a ticket file
//! is only parsed when its text mentions "chrome" (every such pick keeps the old `chrome` field in step).

use std::path::Path;

use ckanban_core::DataDir;
use ckanban_core::datafile::read_json;
use serde_json::Value;

use super::chromes::{BrowserPick, own_picks};

fn picks_chrome(picks: Option<Vec<BrowserPick>>) -> bool {
    picks.unwrap_or_default().iter().any(|p| p.kind == "chrome" || p.kind == "ask")
}

/// The folders directly inside `dir`, or files ending in `ext`, sorted; empty when it can't be read.
fn entries(dir: &Path, ext: Option<&str>) -> Vec<std::path::PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<_> = rd
        .flatten()
        .filter(|e| match ext {
            None => e.file_type().is_ok_and(|t| t.is_dir()),
            Some(x) => e.file_name().to_string_lossy().ends_with(x),
        })
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

/// True when some board, schedule or ticket in the data folder picks the user's own Chrome.
pub fn chrome_picked(root: &Path) -> bool {
    let dd = DataDir::new(root.to_path_buf());
    let boards = entries(&dd.profiles_dir(), None);
    for b in &boards {
        if let Ok(Some(p)) = read_json(&b.join("profile.json"))
            && picks_chrome(own_picks(Some(&p)))
        {
            return true;
        }
    }
    for b in &boards {
        for f in entries(&b.join("schedules"), Some(".json")) {
            let Ok(Some(s)) = read_json(&f) else { continue };
            let picks = s.get("browsers").and_then(Value::as_array).map(|l| l.iter().filter_map(BrowserPick::from_json).collect());
            if picks_chrome(picks) {
                return true;
            }
        }
    }
    // Every ticket of every board, once (thousands on a big board): a text look first, a parse only on a hit.
    for b in &boards {
        for t in entries(&b.join("tickets"), None) {
            let Ok(raw) = std::fs::read_to_string(t.join("ticket.md")) else { continue };
            if !raw.contains("chrome") {
                continue;
            }
            let Ok(tk) = ckanban_core::ticket::parse(&raw) else { continue };
            if picks_chrome(own_picks(Some(&tk.to_json()))) {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, text: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn finds_chrome_picks_on_boards_schedules_and_tickets() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        assert!(!chrome_picked(root));
        let board = root.join("profiles").join("b");
        write(&board.join("profile.json"), r#"{"slug":"b","browsers":[{"kind":"board","id":"wa"}]}"#);
        write(&board.join("schedules").join("aaaaaaaa.json"), r#"{"id":"aaaaaaaa","browsers":[{"kind":"board","id":"wa"}]}"#);
        write(&board.join("schedules").join("aaaaaaaa.history.jsonl"), "{\"kind\":\"chrome\"}\n");
        write(&board.join("tickets").join("t_1").join("ticket.md"), "---\nid: t_1\ntitle: \"uses chrome a lot\"\nstatus: todo\n---\nbody\n");
        assert!(!chrome_picked(root), "board picks, history lines and words in a title don't count");
        write(&board.join("tickets").join("t_2").join("ticket.md"), "---\nid: t_2\ntitle: x\nstatus: todo\nchrome: ask\n---\n");
        assert!(chrome_picked(root), "a ticket's old chrome setting");
        std::fs::remove_dir_all(board.join("tickets").join("t_2")).unwrap();
        write(&board.join("schedules").join("bbbbbbbb.json"), r#"{"id":"bbbbbbbb","browsers":[{"kind":"chrome","id":"dev-1"}]}"#);
        assert!(chrome_picked(root), "a schedule's chrome pick");
        std::fs::remove_file(board.join("schedules").join("bbbbbbbb.json")).unwrap();
        write(&board.join("profile.json"), r#"{"slug":"b","chrome":"dev-1"}"#);
        assert!(chrome_picked(root), "a board's old chrome setting");
    }
}

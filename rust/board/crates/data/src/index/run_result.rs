//! What a schedule's or automation's run did, for its row in the list of runs (`scope=routine`): the last thing the AI
//! wrote on the ticket, past the board's own lines ("Moved it to done…", "Follow-up set for…"), which are saved the same way.
//! Reads `comments.jsonl` from its end, and only for the rows of the page asked for.
//! Also a ticket's newest result among its comments (`newest_result`, `result_or_reason`), past the same lines.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use parking_lot::Mutex;
use serde_json::Value;

/// The row shows two lines.
const MAX: usize = 300;
/// The first look at the end of the file, and the most that is read when only board lines are found there.
const TAIL: u64 = 16 * 1024;
const TAIL_MAX: u64 = 1024 * 1024;
/// Most files kept (100 pages of 20 rows).
const KEPT: usize = 2000;

type Kept = ((Option<SystemTime>, u64), Option<String>);

#[derive(Default)]
pub struct RunResults {
    cache: Mutex<HashMap<PathBuf, Kept>>,
}

impl RunResults {
    /// The result to show; None when the run wrote none. Read again only when the file changed.
    pub fn of(&self, ticket_dir: &Path) -> Option<String> {
        let file = ticket_dir.join("comments.jsonl");
        let m = std::fs::metadata(&file).ok()?;
        let st = (m.modified().ok(), m.len());
        if let Some((s, v)) = self.cache.lock().get(&file)
            && *s == st
        {
            return v.clone();
        }
        let v = read(&file, m.len()).ok()?;
        let mut cache = self.cache.lock();
        if cache.len() >= KEPT {
            cache.clear();
        }
        cache.insert(file, (st, v.clone()));
        v
    }

    #[cfg(test)]
    pub fn files_read(&self) -> usize {
        self.cache.lock().len()
    }
}

fn read(file: &Path, len: u64) -> std::io::Result<Option<String>> {
    let mut f = std::fs::File::open(file)?;
    let mut size = TAIL;
    loop {
        let start = len.saturating_sub(size);
        f.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::new();
        f.by_ref().take(size).read_to_end(&mut buf)?;
        let text = String::from_utf8_lossy(&buf);
        // The first line is cut unless this is the whole file.
        let lines = if start == 0 { &*text } else { text.split_once('\n').map_or("", |(_, rest)| rest) };
        let found = lines.rsplit('\n').find_map(|l| {
            let c: Value = serde_json::from_str(l).ok()?;
            // `from`: another ticket's run left it here.
            if c.get("author")?.as_str()? != "ai" || c.get("from").is_some_and(|x| !x.is_null()) {
                return None;
            }
            shown(c.get("text")?.as_str()?)
        });
        if found.is_some() || start == 0 || size >= TAIL_MAX {
            return Ok(found);
        }
        size *= 8;
    }
}

/// Starts of lines only the board writes. "Could not start" and "Run failed" say why there is no result, so they stay.
const BOARD_LINES: [&str; 49] = [
    "(no output)", "Took its question back: ", "Task of t_", "Tool ticket of t_", "Linked as part of t_", "Now a task of t_", "Became a main ticket", "Made its own work",
    "Made from a quick chat", "Made from an idea a run of ", "Created as a main ticket",
    "Moved it to ", "Moved back from ", "Moved here from ", "Back to Review: ", "Back to Done: ", "Marked done anyway: ", "Couldn't move it to ",
    "Planner moved ", "Planner changed ", "Planner marked ", "Planner released ", "Planner stopped ", "Planner interrupted ",
    "Follow-up set for ", "Follow-up cancelled: ", "Follow-up stopped ", "Follow-up interrupted ", "Stopped following up: ", "Missed follow-up: ",
    "Interrupted by daemon restart", "Reply interrupted by daemon restart", "Restarted the stalled run", "Kept waiting on the stalled run",
    "Run stopped ", "Run hit a temporary API error", "Usage limit hit: ", "The usage limit has reset: ",
    "Handed off from ", "Undone: ", "Started a fresh ", "Took over the session", "The done check ",
    "Passed to the helper: ", "Sent you a notification: ", "Urgent alert held until ", "You opened the urgent alert: ",
    "PR merged.", "PR closed without merge.",
];

/// First words of lines that name who did it ("Gathered into the feature … by the run of t_…"). An AI's result can
/// start with them too, so they count as the board's only with that name.
const DID: [&str; 9] = ["Changed ", "Created ", "Gathered ", "Message sent ", "Plan ", "Status updated ", "Huddle ", "Made ", "Deleted "];
const WHO: [&str; 6] = [" by the run of t_", " by the chat of t_", " by the Planning chat of t_", " by its own run", " by its own chat", " by the quick chat "];

/// A line only the board writes, not an AI's result.
pub fn board_line(text: &str) -> bool {
    BOARD_LINES.iter().any(|n| text.starts_with(n))
        || (DID.iter().any(|n| text.starts_with(n)) && WHO.iter().any(|w| text.contains(w)))
        || (text.starts_with("Message sent by ") && text.ends_with(" on the Chat page."))
        || (text.starts_with("Waits for ") && text.contains(" at the latest: "))
        || (text.starts_with("Merged ") && text.contains(" into this ticket's copy"))
        || text.contains(" ran out of usage at ")
}

/// `Store.lastAiSummary`: the newest Claude comment that isn't a board note, whole (its words are matched too).
/// `ai`: (text, at), oldest first.
pub fn newest_result(ai: &[(String, String)]) -> Option<String> {
    newest(ai, &[])
}

/// What a finished or stopped task tells its main ticket: `newest_result`, but for a task that stopped the board's line
/// saying why counts too, by its first paragraph.
pub fn result_or_reason(ai: &[(String, String)], outcome: Option<&str>) -> Option<String> {
    newest(ai, match outcome {
        Some("failed" | "blocked") => &["Could not start", "Run failed", "The done check failed "],
        Some("limit") => &["Usage limit hit: "],
        _ => &[],
    })
}

/// Whether an AI's comment is a result, not one of the board's own notes.
pub fn is_result(text: &str) -> bool {
    // Beside the board's own lines (`board_line`): what a row of runs shows, but isn't a result here.
    const NOTES: [&str; 11] = [
        "Run failed", "Could not start", "Run stopped", "Planner stopped", "Started a fresh session", "Started a fresh chat",
        "Took over the session", "This ticket's chat is still open", "This ticket's Claude session is still open",
        "Plan done: ", "Stuck: ",
    ];
    let t = text.trim();
    !NOTES.iter().any(|n| t.starts_with(n)) && !board_line(t)
}

fn newest(ai: &[(String, String)], reasons: &[&str]) -> Option<String> {
    ai.iter().rev().find_map(|(text, _)| {
        let t = text.trim();
        if reasons.iter().any(|r| t.starts_with(r)) {
            return Some(t.split("\n\n").next().unwrap_or(t).to_string());
        }
        is_result(t).then(|| text.clone())
    })
}

/// A comment as the row shows it: plain words on one line, without quotes and code blocks. None: nothing to show.
fn shown(text: &str) -> Option<String> {
    let text = text.trim();
    if board_line(text) {
        return None;
    }
    // The row says "Failed" itself.
    let text = text.strip_prefix("Run failed (exit ").and_then(|r| r.split_once("): ")).map_or(text, |(_, why)| why);
    let line = super::ask::plain_line(text);
    if line.is_empty() {
        return None;
    }
    let mut c = line.chars();
    let mut cut: String = c.by_ref().take(MAX).collect();
    if c.next().is_some() {
        cut.push('…');
    }
    Some(cut)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write(dir: &Path, rows: &[Value]) {
        let text: String = rows.iter().map(|r| format!("{r}\n")).collect();
        std::fs::write(dir.join("comments.jsonl"), text).unwrap();
    }

    fn ai(text: &str) -> Value {
        json!({ "id": "c", "author": "ai", "text": text, "at": "2026-12-20T09:00:00.000Z" })
    }

    #[test]
    fn the_result_behind_board_lines() {
        let d = tempfile::tempdir().unwrap();
        let of = |rows: &[Value]| {
            write(d.path(), rows);
            read(&d.path().join("comments.jsonl"), std::fs::metadata(d.path().join("comments.jsonl")).unwrap().len()).unwrap()
        };
        let result = ai("Posted **2** replies, see [the thread](https://x.test/1).");
        let words = Some("Posted 2 replies, see the thread.".to_string());
        assert_eq!(of(std::slice::from_ref(&result)), words);
        for line in [
            "Task of t_1 (\"Rednote\"), made by the schedule \"Rednote\".",
            "Follow-up set for Sat 19 Dec 09:00: look again",
            "Waits for t_9, Sat 19 Dec 09:00 at the latest: look again",
            "Moved it to done by its own run (the run ended done).",
            "Planner moved it to done.",
            "Gathered into the feature \"Rednote\" (t_2) by the chat of t_3 (\"Rednote\") (user request).",
            "Changed tags by the run of t_3 (\"Rednote\").",
            "Message sent by @pip on the Chat page.",
            "Message sent by a teammate on the Chat page.",
            "Run stopped by user.",
            "Usage limit hit: 5pm\nIt continues then.",
            "(no output)",
            "> ✏️ **English check**\n> **You wrote:** ok",
        ] {
            assert_eq!(of(&[result.clone(), ai(line)]), words, "{line}");
            assert_eq!(of(&[ai(line)]), None, "{line}");
        }
        assert_eq!(of(&[result.clone(), json!({ "author": "user", "text": "Planner: closed" }), json!({ "author": "ai", "from": "t_4", "text": "Note" })]), words);
        // An AI's own words that start like a board line.
        for own in ["Created 3 mockups.", "Changed the price on the site.", "Message sent to Mei Ling.", "Message sent by @mei on Slack.", "Changed the button on the Chat page.", "Plan for the week is ready."] {
            assert_eq!(of(&[ai(own)]).as_deref(), Some(own));
        }
        assert_eq!(of(&[ai("Run failed (exit 1): The model is not supported.")]).as_deref(), Some("The model is not supported."));
        assert_eq!(of(&[ai("Could not start: offline")]).as_deref(), Some("Could not start: offline"));
        assert_eq!(of(&[ai("## Done\n- one\n- two <b>x</b>")]).as_deref(), Some("Done one two <b>x</b>"));
        assert_eq!(of(&[ai(&"é".repeat(400))]).unwrap().chars().count(), MAX + 1);
        assert_eq!(of(&[]), None);
    }

    #[test]
    fn reads_the_end_first_and_more_only_when_needed() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("comments.jsonl");
        // The old part isn't text at all: a result near the end is found without it mattering.
        let end = format!("\n{}\n", ai("Posted 1 reply."));
        std::fs::write(&file, [vec![0xff; 3 * TAIL as usize], end.clone().into_bytes()].concat()).unwrap();
        assert_eq!(RunResults::default().of(d.path()).as_deref(), Some("Posted 1 reply."));
        // More board lines than the first look holds.
        let lines = format!("{}\n", ai("Follow-up set for Sat: again")).repeat(400);
        assert!(lines.len() as u64 > TAIL);
        std::fs::write(&file, format!("{end}{lines}")).unwrap();
        let r = RunResults::default();
        assert_eq!(r.of(d.path()).as_deref(), Some("Posted 1 reply."));
        // A new comment is seen.
        std::fs::write(&file, format!("{end}{lines}{}\n", ai("Posted 9 replies."))).unwrap();
        assert_eq!(r.of(d.path()).as_deref(), Some("Posted 9 replies."));
        assert_eq!(r.of(&d.path().join("none")), None);
    }

    #[test]
    fn an_earlier_ticket_shows_its_result_not_the_boards_lines() {
        let of = |rows: &[&str]| newest_result(&rows.iter().map(|t| (t.to_string(), String::new())).collect::<Vec<_>>());
        // Whole, not cut as a row of runs is: the words after the first 300 characters count for the matching.
        let long = format!("Posted 2 replies. {}", "The price stays. ".repeat(40));
        for line in [
            "Moved it to done by its own run (the run ended done).",
            "PR merged.",
            "PR merged. https://github.com/a/b/pull/7",
            "Moved it to done: its pull requests are merged and its AI said the whole job is finished with that.",
            "Moved it to done by you, with Merge & done.",
            "PR closed without merge.",
            "Changed tags by the run of t_20261220_abcd (\"Prices\").",
            "Follow-up set for Sat 19 Dec 09:00: look again",
            "Plan done: All three tasks are finished.",
            "Stuck: \"Review\" waits for an answer.",
            "Run failed (exit 1): offline",
            "Could not start: offline",
        ] {
            assert_eq!(of(&[&long, line]).as_deref(), Some(long.as_str()), "{line}");
            assert_eq!(of(&[line, line]), None, "{line}");
        }
        for own in ["Created 3 mockups.", "Changed the price on the site.", "Plan for the week is ready.", "Stuck pages load again."] {
            assert_eq!(of(&["An older result.", own]).as_deref(), Some(own));
        }
        assert_eq!(of(&[]), None);
    }
}

//! One line of the teammates' memory and the Markdown files it is kept in (`memory.rs` says which file holds what and
//! which lines a run gets). Each file is a Markdown list, newest first, one line per note, with where it came from, its
//! date and its mark in a trailing HTML comment. The board's lessons, the lines for all boards and each teammate's own
//! lines all use this one format. Plain helpers on text.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::jsv;
use super::presets::preset_name;
use crate::prompts::js;

/// The notes of every role.
pub const ALL_ROLES: &str = "_all";
/// Lines per file that go into an agent's instructions (newest first); older ones stay stored.
pub const NOTES_CAP: usize = 30;
/// A proposed lesson's text.
pub const LESSON_MAX: usize = 200;
/// A line's text, whoever writes it: room for two or three full sentences. A longer one is refused with this number,
/// never cut (a cut line ends mid-sentence, and every run reads it like that).
pub const NOTE_MAX: usize = 600;
/// Lessons one done can propose.
pub const MAX_LESSONS: usize = 3;

/// `NoteScope`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    General,
    Repo,
}

impl Scope {
    pub fn of(s: &str) -> Option<Scope> {
        match s {
            "general" => Some(Scope::General),
            "repo" => Some(Scope::Repo),
            _ => None,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Scope::General => "general",
            Scope::Repo => "repo",
        }
    }
}

/// A board lesson's tag (in its line's comment) when it is only for runs the user talks to: how Claude replies, asks
/// and reports, or a last step only such a run takes (putting the work live). Runs nobody talks to (unattended tool
/// tickets, which report to their main ticket) skip it.
pub const REPLIES_TAG: &str = "for runs with you";
/// A board lesson's tag when it is about doing the work: every run gets it.
pub const WORK_TAG: &str = "for all runs";
/// In the comment of a line whose source isn't known (written by hand without a comment, or kept from before sources
/// were).
pub const OLDER_TAG: &str = "older line";

/// `HuddleNote`, fields in Bun's order.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Note {
    pub text: String,
    /// "you" (written by the user) or the handle of the agent that proposed it.
    pub by: String,
    /// YYYY-MM-DD.
    pub date: Option<String>,
    /// The huddle it came from.
    pub huddle: Option<String>,
    /// The ticket it came from (a correction the user made on it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// The mark "only when the user is there": Some(true) when it is only for runs the user talks to, Some(false) when
    /// every run gets it, None when not sorted yet (every run gets those too).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replies: Option<bool>,
    /// Its source isn't known (`by` is then "you", so the clean-ups leave it alone as they always did). Not in the
    /// JSON the old routes answer.
    #[serde(skip)]
    pub older: bool,
}

impl Note {
    /// Whether a run nobody talks to should get this lesson.
    pub fn for_unattended(&self) -> bool {
        self.replies != Some(true)
    }
}

/// `LessonInput`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Lesson {
    pub text: String,
    pub evidence: String,
    pub scope: &'static str,
}

/// JS `.`: anything but a line terminator.
const DOT: &str = r"[^\n\r\x{2028}\x{2029}]";

static LINE: LazyLock<Regex> = LazyLock::new(|| {
    let s = format!("[{}]", js::JS_SPACE_CLASS);
    Regex::new(&format!(r"^- ({DOT}*?)(?:{s}*<!--{s}*({DOT}*?){s}*-->)?{s}*$")).expect("note line pattern")
});
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("[{}]+", js::JS_SPACE_CLASS)).expect("space pattern"));
static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new("<!--|-->").expect("comment pattern"));
static FROM: LazyLock<Regex> = LazyLock::new(|| Regex::new("^from @([a-zA-Z0-9_-]+)$").expect("from pattern"));
static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("date pattern"));
static HUDDLE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[hH][uU][dD][dD][lL][eE] [hH]_[a-zA-Z0-9]+$").expect("huddle pattern"));
static TICKET: LazyLock<Regex> = LazyLock::new(|| Regex::new("^ticket t_[a-zA-Z0-9_]+$").expect("ticket pattern"));
static TICKET_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^t_[a-zA-Z0-9_]+$").expect("ticket id pattern"));
static BY: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-zA-Z0-9_-]+$").expect("by pattern"));
static HUDDLE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[hH]_[a-zA-Z0-9]+$").expect("huddle id pattern"));

/// `noteRole`: a role key for a notes file ("_all", or a preset name); None when it can't be one.
pub fn note_role(s: Option<&Value>) -> Option<String> {
    let s = jsv::str_of(s)?;
    if s == ALL_ROLES {
        return Some(ALL_ROLES.into());
    }
    let n = preset_name(s);
    (!n.is_empty() && n == s).then_some(n)
}

/// Comment marks out, also those that only form once others are gone ("<!-<!---"): what is saved behind a line's text
/// says who wrote it, so no text may bring its own.
pub fn no_marks(s: &str) -> String {
    let mut s = s.to_string();
    while COMMENT.is_match(&s) {
        s = COMMENT.replace_all(&s, "").into_owned();
    }
    s
}

/// `noteText`: one line of text: comment markers out, white space runs as one space, trimmed.
pub fn note_text(s: &str) -> String {
    let no_comments = no_marks(s);
    let one_line = SPACES.replace_all(&no_comments, " ");
    js::trim(&one_line).to_string()
}

/// `parseNotes`.
pub fn parse_notes(md: &str) -> Vec<Note> {
    let mut out = Vec::new();
    for line in md.split('\n') {
        let Some(m) = LINE.captures(js::trim_end(line)) else { continue };
        let text = js::trim(m.get(1).map_or("", |x| x.as_str()));
        if text.is_empty() {
            continue;
        }
        let src: Vec<&str> = m.get(2).map_or("", |x| x.as_str()).split(',').map(js::trim).collect();
        let from = FROM.captures(src[0]).map(|c| c[1].to_string());
        out.push(Note {
            text: text.to_string(),
            older: from.is_none() && src[0] != "by you",
            by: from.unwrap_or_else(|| "you".into()),
            date: src.iter().find(|s| DATE.is_match(s)).map(|s| s.to_string()),
            huddle: src.iter().find(|s| HUDDLE.is_match(s)).map(|s| s[7..].to_string()),
            ticket: src.iter().find(|s| TICKET.is_match(s)).map(|s| s[7..].to_string()),
            replies: if src.contains(&REPLIES_TAG) {
                Some(true)
            } else if src.contains(&WORK_TAG) {
                Some(false)
            } else {
                None
            },
        });
    }
    out
}

/// The tag a note's comment ends with, if it has one.
pub fn replies_tag(n: &Note) -> Option<&'static str> {
    n.replies.map(|r| if r { REPLIES_TAG } else { WORK_TAG })
}

/// Where a line came from, as its comment says it: "from @qa-1, 2026-10-10, huddle h_x", "from @board, 2026-12-01,
/// ticket t_x, for all runs", "by you, 2026-10-10" or "older line".
pub fn note_source(n: &Note) -> String {
    let who = if n.older {
        OLDER_TAG.to_string()
    } else if n.by == "you" {
        "by you".to_string()
    } else {
        format!("from @{}", n.by)
    };
    let mut parts = vec![who];
    parts.extend(n.date.clone().filter(|d| !d.is_empty()));
    parts.extend(n.huddle.clone().filter(|h| !h.is_empty()).map(|h| format!("huddle {h}")));
    parts.extend(n.ticket.clone().filter(|t| !t.is_empty()).map(|t| format!("ticket {t}")));
    parts.extend(replies_tag(n).map(String::from));
    parts.join(", ")
}

/// `serializeNotes`: the file's text.
pub fn serialize_notes(role: &str, scope: Scope, notes: &[Note]) -> String {
    let who = if role == ALL_ROLES { "all roles".to_string() } else { format!("role {role}") };
    let place = if scope == Scope::General { "all repos" } else { "this repo" };
    let mut s = format!("# Huddle notes: {who}, {place}\n<!-- Newest first. The first {NOTES_CAP} lines go into new agents' instructions. -->\n\n");
    for n in notes {
        s.push_str(&format!("- {} <!-- {} -->\n", note_text(&n.text), note_source(n)));
    }
    s
}

/// The board's own file (`learned-rules.md`), the same lines under its own heading.
pub fn serialize_rules(notes: &[Note]) -> String {
    let mut out = String::from(RULES_HEAD);
    for n in notes {
        out.push_str(&format!("- {} <!-- {} -->\n", note_text(&n.text), note_source(n)));
    }
    out
}

/// The heading of `learned-rules.md`.
pub const RULES_HEAD: &str =
    "# Lessons learned on this board\n<!-- Newest first. Every run on this board gets these. Change or undo them on the Memory page. -->\n\n";

/// What makes two lines the same one: the text, spaces, capitals and the last full stop aside.
pub fn note_key(text: &str) -> String {
    note_text(text).to_lowercase().trim_end_matches('.').to_string()
}

/// `cleanNotes`: notes from a request body, checked (text required, one line, NOTE_MAX), source kept when well formed.
pub fn clean_notes(v: Option<&Value>) -> Result<Vec<Note>, String> {
    let Some(Value::Array(items)) = v else { return Err("notes must be a list".into()) };
    items
        .iter()
        .enumerate()
        .map(|(i, x)| {
            let f = |k: &str| jsv::str_of(jsv::field(Some(x), k));
            let text = note_text(f("text").unwrap_or(""));
            if text.is_empty() {
                return Err(format!("note {} is empty", i + 1));
            }
            let len = js::len16(&text);
            if len > NOTE_MAX {
                return Err(format!("note {} is {len} characters, over the limit of {NOTE_MAX}", i + 1));
            }
            Ok(Note {
                text,
                by: f("by").filter(|b| BY.is_match(b)).unwrap_or("you").to_string(),
                date: f("date").filter(|d| DATE.is_match(d)).map(String::from),
                huddle: f("huddle").filter(|h| HUDDLE_ID.is_match(h)).map(String::from),
                ticket: f("ticket").filter(|t| TICKET_ID.is_match(t)).map(String::from),
                older: false,
                replies: jsv::field(Some(x), "replies").and_then(Value::as_bool),
            })
        })
        .collect()
}

/// A role's notes in both scopes (`RoleNotes`).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct RoleNotes {
    pub general: Vec<Note>,
    pub repo: Vec<Note>,
}

/// `cleanLessons`: lessons from a huddle_status / huddle_post call, checked.
pub fn clean_lessons(v: Option<&Value>) -> Result<Vec<Lesson>, String> {
    let items = match v {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(a)) => a,
        Some(_) => return Err("lessons must be a list of {text, evidence, scope}".into()),
    };
    if items.len() > MAX_LESSONS {
        return Err(format!("at most {MAX_LESSONS} lessons; keep only the ones most worth reusing"));
    }
    items
        .iter()
        .enumerate()
        .map(|(i, x)| {
            let f = |k: &str| jsv::field(Some(x), k);
            let text = note_text(jsv::str_of(f("text")).unwrap_or(""));
            if text.is_empty() {
                return Err(format!("lesson {}: text is required, written as a rule", i + 1));
            }
            let len = js::len16(&text);
            if len > LESSON_MAX {
                return Err(format!("lesson {} is {len} characters, over the limit of {LESSON_MAX}; write it as one short rule", i + 1));
            }
            let scope = match jsv::or(f("scope"), None) {
                None => "general",
                Some(v) if v == "general" => "general",
                Some(v) if v == "repo" => "repo",
                Some(_) => return Err(format!("lesson {}: scope must be general or repo", i + 1)),
            };
            let evidence = js::slice16(&note_text(jsv::str_of(f("evidence")).unwrap_or("")), LESSON_MAX).to_string();
            Ok(Lesson { text, evidence, scope })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lessons_tag_reads_and_writes_back_and_untagged_lines_stay_untagged() {
        let md = "- Say it plainly <!-- from @board, 2026-11-09, for runs with you -->\n- Run the tests <!-- from @board, 2026-11-18, for all runs -->\n- Old one <!-- from @board, 2026-11-01 -->\n";
        let ns = parse_notes(md);
        assert_eq!(ns.iter().map(|n| n.replies).collect::<Vec<_>>(), vec![Some(true), Some(false), None]);
        assert_eq!(ns[0].date.as_deref(), Some("2026-11-09"));
        assert_eq!(note_source(&ns[0]), "from @board, 2026-11-09, for runs with you");
        assert_eq!(note_source(&ns[1]), "from @board, 2026-11-18, for all runs");
        assert_eq!(note_source(&ns[2]), "from @board, 2026-11-01");
        assert_eq!(ns.iter().map(Note::for_unattended).collect::<Vec<_>>(), vec![false, true, true]);
        // An untagged note's JSON has no replies field, as before.
        assert!(serde_json::to_value(&ns[2]).unwrap().get("replies").is_none());
        assert_eq!(serde_json::to_value(&ns[0]).unwrap()["replies"], Value::Bool(true));
    }

    #[test]
    fn a_line_keeps_where_it_came_from_and_one_without_a_source_says_so() {
        let md = "- A <!-- from @board, 2026-12-01, ticket t_20261201_ab1c, for runs with you -->\n- B <!-- from @qa, 2026-11-10, huddle h_abc -->\n- C <!-- by you, 2026-12-02, for all runs -->\n- D\n- E <!-- note to self, 2026-10-01 -->\n";
        let ns = parse_notes(md);
        assert_eq!(ns[0].ticket.as_deref(), Some("t_20261201_ab1c"));
        assert_eq!((ns[1].by.as_str(), ns[1].huddle.as_deref(), ns[1].ticket.as_deref()), ("qa", Some("h_abc"), None));
        assert_eq!(ns.iter().map(|n| n.older).collect::<Vec<_>>(), vec![false, false, false, true, true]);
        let out = serialize_rules(&ns);
        assert!(out.starts_with(RULES_HEAD));
        for l in [
            "- A <!-- from @board, 2026-12-01, ticket t_20261201_ab1c, for runs with you -->",
            "- B <!-- from @qa, 2026-11-10, huddle h_abc -->",
            "- C <!-- by you, 2026-12-02, for all runs -->",
            "- D <!-- older line -->",
            "- E <!-- older line, 2026-10-01 -->",
        ] {
            assert!(out.lines().any(|x| x == l), "{l} in {out}");
        }
        assert_eq!(parse_notes(&out), ns, "it reads back as it was");
        assert_eq!(serialize_notes("qa", Scope::Repo, &ns).lines().filter(|l| l.starts_with("- ")).collect::<Vec<_>>(), out.lines().filter(|l| l.starts_with("- ")).collect::<Vec<_>>(), "one format for every file");
    }
}

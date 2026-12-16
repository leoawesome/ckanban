//! Small text rules of the run's end (`board.ts`, `session-markers.ts`, `main-ticket.ts`, `usage/spend.ts`).

use std::sync::LazyLock;

use regex::Regex;


static RESULT_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^[^\n\r\u{2028}\u{2029}]*CKANBAN_RESULT:[^\n\r\u{2028}\u{2029}]*$").unwrap());
/// `MOVE_TO_PLANNING_RE`.
static MOVE_TO_PLANNING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"<ckanban-move\s+to="planning"\s*/?>(?:\s*</ckanban-move>)?"#).unwrap());
/// `STAY_RE`.
static STAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<ckanban-stay\s*/?>(?:\s*</ckanban-stay>)?").unwrap());
static BULLET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[#>*\-\s]+").unwrap());

/// `finalText.replace(/^.*CKANBAN_RESULT:.*$/gm, "").replace(MOVE_TO_PLANNING_RE, "")` (not trimmed), without the
/// quick reply buttons' block.
pub fn result_body(text: &str) -> String {
    let (text, _) = crate::sessions::text::strip_replies(text);
    let no_result = RESULT_LINE.replace_all(&text, "");
    MOVE_TO_PLANNING.replacen(&no_result, 1, "").into_owned()
}

/// `MOVE_TO_PLANNING_RE.test(text)`.
pub fn moves_to_planning(text: &str) -> bool {
    MOVE_TO_PLANNING.is_match(text)
}

/// `STAY_RE.test(text)`.
pub fn stays(text: &str) -> bool {
    STAY.is_match(text)
}

/// `l.replace(/^[#>*\-\s]+/, "").trim()`.
pub fn strip_bullet(l: &str) -> String {
    crate::runs::js::trim(&BULLET.replace(l, "")).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn result_body_drops_result_lines_and_the_planning_marker() {
        let text = "Done.\nCKANBAN_RESULT: {\"status\":\"done\"}\n<ckanban-move to=\"planning\"/>\nBye";
        assert_eq!(crate::runs::js::trim(&result_body(text)), "Done.\n\n\nBye");
        assert!(moves_to_planning(text));
        assert!(!stays(text));
        assert!(stays("ok <ckanban-stay/>"));
    }

    #[test]
    fn bullets_and_marks_are_stripped() {
        assert_eq!(strip_bullet("## > - Which colour? "), "Which colour?");
        assert_eq!(strip_bullet("plain"), "plain");
    }
}

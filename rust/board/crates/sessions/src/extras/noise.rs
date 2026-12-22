//! Which of the user's messages can't be a correction, told without an AI: a status question ("Done?"), a command
//! ("Restart now"), a button's own text, a ready reply they tapped or a form's answers. Until Dec 2026 each of these
//! was shown to the learning call as "the user's correction", and most of what it saved came from them.
//! When in doubt a message stays in: the learning call then decides.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::learn::s;
use crate::prompts::js::trim;

/// Words of status questions and plain commands. A message made only of these says nothing about how to work. Words
/// that can turn one into a correction ("not", "don't", "always", "never", "first", "stop") are left out.
static PLAIN: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    "a about again ahead all already alright and any anyway are back can check checked complete completed continue cool do does doing done eh everything \
     finish finished fix fixed for force from fully go going good got great haven have hello hey hi how hows i idea ideas if implement in is \
     issue it its just keep land landed let lets like live lol long mark marked me merge merged my nice now of off ok okay on one or \
     perfect please proceed progress push pushed ready restart restarted resume retry right run running send ship slow so start started \
     status still sure take taking task thank thanks that the them then there think this ticket to too try u up update updates wait \
     waiting way we what whats when where will with work working yeah yep yes yet you your"
        .split_whitespace()
        .collect()
});

/// A longer message is read, whatever its words are.
const PLAIN_WORDS_MAX: usize = 16;

/// Only words of `PLAIN`: "Status?", "is it done?", "Restart now anyway", "why so slow?".
fn plain_command(text: &str) -> bool {
    static NOT_YET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bnot yet\b").expect("not yet"));
    static WHY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bwhy\b[^.?!]*\b(slow|long)\b|\b(slow|long)\b[^.?!]*\bwhy\b").expect("why so slow"));
    let t = text.to_lowercase().replace(['\'', '’'], "");
    let t = NOT_YET.replace_all(&t, "yet");
    let t = WHY.replace_all(&t, "slow");
    let words: Vec<&str> = t.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
    match words.as_slice() {
        [] => true,
        // One word alone is an answer.
        ["no" | "stop" | "later" | "nothing" | "skip"] => true,
        w => w.len() <= PLAIN_WORDS_MAX && w.iter().all(|x| PLAIN.contains(x)),
    }
}

/// The board's own buttons send these (`web/src/features/ideas/ideasText.ts`, `board/bigChange.ts`,
/// `chat/ChatParts.tsx`, `chat/Chat.tsx`, `ticket/questionForms.ts`, `git/pr.rs`), and `/` starts a chat command.
fn button_text(text: &str) -> bool {
    static BUTTONS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^(?:/[a-z]|My answers:|Look again at (?:this idea:|these \d+ ideas)|This change is already [\d,.]+ lines, past my review limit",
            r"|That run stopped with an error\. Please try again|Read the link and suggest what to do next|Help me refine this ticket\. Interview me",
            r"|CI failed on PR #)",
        ))
        .expect("button texts")
    });
    static PICK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\(not your pick: [^\n]*\)$").expect("a pick"));
    BUTTONS.is_match(text) || PICK.is_match(text)
}

/// Whether the user's message `e` could be a correction. `offered`: the ready replies shown before it, lower case.
pub fn may_correct(e: &Value, offered: &HashSet<String>) -> bool {
    let t = trim(s(e, "text"));
    !(plain_command(t) || button_text(t) || offered.contains(&t.to_lowercase()))
}

/// The ready replies an answer offered, added to `to` as `may_correct` compares them.
pub fn note_offered(e: &Value, to: &mut HashSet<String>) {
    for r in e.get("replies").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        to.insert(trim(r).to_lowercase());
    }
}

/// `words` (a quote) really is in what the user typed: the same letters in the same order, whatever the spaces, quote
/// marks and case. A quote with "…" in it is checked piece by piece.
pub fn said(words: &str, typed: &str) -> bool {
    let plain = |t: &str| t.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
    let typed = plain(typed);
    let parts: Vec<String> = words.replace("...", "…").split(['…', '\n']).map(plain).filter(|p| !p.is_empty()).collect();
    !parts.is_empty() && parts.iter().map(|p| p.chars().count()).sum::<usize>() > 2 && parts.iter().all(|p| typed.contains(p.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quote_must_be_the_users_words() {
        let typed = "He said laminate isn’t strong.\nIn future, do not suggest the laminate option.";
        for ok in ["do not suggest the laminate option", "Laminate isn't strong … do not suggest", "\"in future,  do not suggest\""] {
            assert!(said(ok, typed), "{ok}");
        }
        for no in ["never suggest laminate", "", "…", "do not suggest … marble"] {
            assert!(!said(no, typed), "{no}");
        }
    }
}

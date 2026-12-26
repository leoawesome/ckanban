//! Looking for older messages in one chat, for the page and for the teammate (`search_chat` from its reply). Reads back
//! from the newest, a page at a time, and stops when it has enough or has read `READ_MAX` entries: `next` goes on there.

use std::collections::VecDeque;

use serde_json::{Value, json};

use super::{ChatPage, Fail, Place, chats::Spot};

const HITS: usize = 20;
const PAGE: usize = 60;
/// Entries one request reads at most (each a file of a few KB, or a line of a month's file).
const READ_MAX: usize = 1200;
/// How much of a long message a hit shows, around the first word.
const SHOWN: usize = 300;
/// How many newer entries the page of a hit has below it: a question's answer and what followed. The page has 30
/// (`PAGE` in `chats.rs`), so some older ones stay above the hit.
const NEWER: usize = 20;

/// The part of `text` around the first of the words.
fn around(text: &str, words: &[String]) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= SHOWN {
        return text.to_string();
    }
    let low = text.to_lowercase();
    // Lowercase can be longer than the text in some scripts, so this is a near place, not an exact one.
    let at = words.iter().filter_map(|w| low.find(w.as_str())).min().map_or(0, |b| low[..b].chars().count());
    let from = at.saturating_sub(SHOWN / 3).min(chars.len() - SHOWN);
    let end = from + SHOWN;
    format!("{}{}{}", if from > 0 { "…" } else { "" }, chars[from..end].iter().collect::<String>().trim(), if end < chars.len() { "…" } else { "" })
}

/// The place right after an entry: a page read from there ends with it.
fn after(s: &Spot, top: u64) -> String {
    format!("{}~{top}~{}~", s.0, s.1)
}

impl ChatPage {
    /// `GET .../chats/:bot/search?q=&from=`: `{hits: [{uuid, at, kind, text, before}], more, next}`, newest first. A hit
    /// has all the words, in any order and case. Messages that still wait their turn are on the page anyway.
    pub fn search(&self, at: &Place, q: &str, from: Option<&str>) -> Result<Value, Fail> {
        let words: Vec<String> = q.to_lowercase().split_whitespace().map(str::to_string).collect();
        if words.is_empty() {
            return Ok(json!({ "hits": [], "more": false, "next": null }));
        }
        let lines = self.lines.reading(at);
        let mut hits: Vec<Value> = Vec::new();
        let mut next = from.map(str::to_string);
        let mut read = 0;
        // The places after the last entries passed, the newest first. Known limit: a search that goes on from `from`
        // starts without them, so its first hits have fewer entries below.
        // Each with whether it is a question.
        let mut passed: VecDeque<(String, bool)> = VecDeque::new();
        loop {
            let found = self.back(&lines, at, next.as_deref(), PAGE, false)?;
            read += found.entries.len();
            for (i, (spot, _, e)) in found.entries.iter().enumerate() {
                passed.push_back((after(spot, found.top), e["kind"] == "user"));
                if passed.len() > NEWER + 1 {
                    passed.pop_front();
                }
                let text = [&e["title"], &e["text"]].iter().filter_map(|t| t.as_str()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(": ");
                let low = text.to_lowercase();
                if !words.iter().all(|w| low.contains(w.as_str())) {
                    continue;
                }
                // A page that ended on a question would look as if nobody had replied: it ends one entry earlier then.
                let end = usize::from(passed.len() > 1 && passed[0].1);
                hits.push(json!({ "uuid": e["uuid"], "at": e["at"], "kind": e["kind"], "text": around(&text, &words), "before": passed[end].0 }));
                if hits.len() == HITS {
                    // Go on right below this hit.
                    let last = i + 1 == found.entries.len() && found.older.is_none();
                    let next = (!last).then(|| format!("{}~{}~{}", spot.0, found.top, spot.1));
                    return Ok(json!({ "hits": hits, "more": next.is_some(), "next": next }));
                }
            }
            next = found.older;
            if next.is_none() || read >= READ_MAX {
                return Ok(json!({ "hits": hits, "more": next.is_some(), "next": next }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_message_shows_the_part_with_the_word() {
        let words = vec!["roses".to_string()];
        assert_eq!(around("Two roses", &words), "Two roses");
        let long = format!("{} ROSES {}", "a ".repeat(400), "b ".repeat(400));
        let got = around(&long, &words);
        assert!(got.contains("ROSES") && got.starts_with('…') && got.ends_with('…') && got.chars().count() <= SHOWN + 2, "{got}");
        assert!(around(&"字".repeat(900), &words).ends_with('…'));
    }
}

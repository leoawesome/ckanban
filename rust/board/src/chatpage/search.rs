//! Looking for older messages in one chat, for the page and for the teammate (`search_chat` from its reply). Reads back
//! from the newest, a page at a time, and stops when it has enough or has read `READ_MAX` entries: `next` goes on there.
//! A hit's `ref` opens the whole message (`message`).

use std::collections::VecDeque;

use ckanban_core::time;
use serde_json::{Value, json};

use super::{ChatPage, Fail, Place, chats::{Spot, spots}};

const HITS: usize = 20;
const PAGE: usize = 60;
/// Entries one request reads at most (each a file of a few KB, or a line of a month's file).
const READ_MAX: usize = 1200;
/// How much of a long message a hit shows, around the first word.
const SHOWN: usize = 300;
/// How many newer entries the page of a hit has below it: a question's answer and what followed. The page has 30
/// (`PAGE` in `chats.rs`), so some older ones stay above the hit.
const NEWER: usize = 20;
/// The most `message` gives: messages, and characters of all their texts together.
pub const MESSAGES: usize = 40;
pub const MESSAGE_CHARS: usize = 32_000;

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

/// What a message is named by outside the page: `chat:<row>:user` or `chat:<row>:reply`.
fn ref_of(row: u64, kind: &str) -> String {
    format!("chat:{row}:{kind}")
}

/// The row of a ref, and whether it is the reply. Only the exact form `ref_of` gives.
fn parse_ref(r: &str) -> Option<(u64, bool)> {
    let (row, kind) = r.strip_prefix("chat:")?.split_once(':')?;
    let row: u64 = row.parse().ok()?;
    (matches!(kind, "user" | "reply") && ref_of(row, kind) == r).then_some((row, kind == "reply"))
}

/// `ChatPage::message` on `rows` rows, each read by `row_at`. Reads outwards from the named message, one before and one
/// after in turn, and stops at the first that no longer fits.
fn message(rows: u64, row_at: impl Fn(u64) -> Result<Value, Fail>, r: &str, before: usize, after: usize) -> Result<Value, Fail> {
    let (row, reply) = parse_ref(r).ok_or((400, "ref must look like chat:<number>:user or chat:<number>:reply, as search_chat gives it".to_string()))?;
    let none = || (404, format!("There is no message {r} in this chat."));
    // Every row has two places, the question's and the reply's.
    let at = |i: u64| -> Result<Option<Value>, Fail> {
        let (row, reply) = (i / 2 + 1, i % 2 == 1);
        let v = row_at(row)?;
        let (text, kind) = if reply { (&v["assistant"], "reply") } else { (&v["user"], "user") };
        let Some(text) = text.as_str().filter(|t| !t.trim().is_empty()) else { return Ok(None) };
        let done = time::value_ms(v.get("at")).unwrap_or(0.0);
        let when = if reply { done } else { v["sourceMs"].as_f64().filter(|m| *m > 0.0).unwrap_or(done) };
        Ok(Some(json!({ "ref": ref_of(row, kind), "at": time::iso(when), "kind": kind, "text": text, "cut": null })))
    };
    if row == 0 || row > rows {
        return Err(none());
    }
    let (named, end) = ((row - 1) * 2 + u64::from(reply), rows * 2);
    let mut m = at(named)?.ok_or_else(none)?;
    let size = |m: &Value| m["text"].as_str().map_or(0, |t| t.chars().count());
    let mut chars = size(&m);
    if chars > MESSAGE_CHARS {
        m["cut"] = chars.into();
        m["text"] = m["text"].as_str().unwrap_or("").chars().take(MESSAGE_CHARS).collect::<String>().into();
        chars = MESSAGE_CHARS;
    }
    let mut out = VecDeque::from([m]);
    let (mut lo, mut hi, mut before, mut after) = (named, named + 1, before, after);
    while (before > 0 && lo > 0) || (after > 0 && hi < end) {
        for back in [true, false] {
            let i = match back {
                true if before > 0 && lo > 0 => {
                    lo -= 1;
                    lo
                }
                false if after > 0 && hi < end => {
                    hi += 1;
                    hi - 1
                }
                _ => continue,
            };
            let Some(m) = at(i)? else { continue };
            chars += size(&m);
            if out.len() == MESSAGES || chars > MESSAGE_CHARS {
                return Ok(json!({ "messages": out, "more": true }));
            }
            if back {
                out.push_front(m);
                before -= 1;
            } else {
                out.push_back(m);
                after -= 1;
            }
        }
    }
    Ok(json!({ "messages": out, "more": false }))
}

impl ChatPage {
    /// The cursor of the page with the reply of `row` and up to `NEWER` newer entries, as a hit's `before`.
    pub(super) fn page_with_reply(&self, at: &Place, row: u64) -> Result<String, Fail> {
        let r = self.d.chats.page_row(&at.home, &at.bot, row).map_err(|e| (500, e.to_string()))?;
        let [reply, _] = spots(row, &r);
        let from = format!("{}~{}~{}", reply.0, self.d.chats.page_rows(&at.home, &at.bot), reply.1);
        let (found, top) = self.newer(&self.lines.reading(at), at, &from, NEWER + 1)?;
        // Not ending on a question, as a hit's page.
        let end = found.iter().rposition(|f| !f.1).and_then(|i| found.get(i)).map_or(reply, |f| f.0.clone());
        Ok(after(&end, top))
    }

    /// `GET .../chats/:bot/message?ref=&before=&after=`: `{messages: [{ref, at, kind, text, cut}], more}`, oldest first: the
    /// whole message `r` names, with up to `before` earlier and `after` later ones (the board's lines aren't among them).
    /// `cut`: the length of a text too long to give whole. `more`: neighbours asked for were left out.
    pub fn message(&self, at: &Place, r: &str, before: usize, after: usize) -> Result<Value, Fail> {
        let row_at = |n: u64| self.d.chats.page_row(&at.home, &at.bot, n).map_err(|e| (500, e.to_string()));
        message(self.d.chats.page_rows(&at.home, &at.bot), row_at, r, before, after)
    }

    /// `GET .../chats/:bot/search?q=&from=`: `{hits: [{uuid, at, kind, text, before, ref, cut}], more, next}`, newest first. A hit
    /// has all the words, in any order and case. `ref` is null for the board's lines; `cut` is the length of a text that
    /// isn't shown whole. Messages that still wait their turn are on the page anyway.
    pub fn search(&self, at: &Place, q: &str, from: Option<&str>) -> Result<Value, Fail> {
        let words: Vec<String> = q.to_lowercase().split_whitespace().map(str::to_string).collect();
        if words.is_empty() {
            return Ok(json!({ "hits": [], "more": false, "next": null }));
        }
        let lines = self.lines.reading(at);
        let mut hits: Vec<Value> = Vec::new();
        let mut next = from.map(str::to_string);
        let mut read = 0;
        // The places after the last entries passed, the newest first, each with whether it is a question. A search that
        // goes on from `from` starts with those an earlier request passed.
        let mut passed: VecDeque<(String, bool)> = VecDeque::new();
        if let Some(from) = from.filter(|f| !f.is_empty()) {
            let (above, top) = self.newer(&lines, at, from, NEWER)?;
            passed.extend(above.iter().rev().map(|(spot, asked)| (after(spot, top), *asked)));
        }
        loop {
            let found = self.back(&lines, at, next.as_deref(), PAGE, false)?;
            read += found.entries.len();
            for (i, (spot, row, e)) in found.entries.iter().enumerate() {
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
                let r = (*row > 0).then(|| ref_of(*row, e["kind"].as_str().unwrap_or("")));
                let cut = Some(text.chars().count()).filter(|n| *n > SHOWN);
                hits.push(json!({ "uuid": e["uuid"], "at": e["at"], "kind": e["kind"], "text": around(&text, &words), "before": passed[end].0, "ref": r, "cut": cut }));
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

    /// 60 rows; row 2 has no question, row 3 no reply.
    fn row_at(n: u64) -> Result<Value, Fail> {
        let mut r = json!({ "at": format!("2026-12-01T08:{:02}:09.000Z", n - 1), "sourceMs": 1, "user": format!("Q{n}"), "assistant": format!("A{n}") });
        match n {
            2 => r["user"] = Value::Null,
            3 => r["assistant"] = Value::Null,
            _ => {}
        }
        Ok(r)
    }

    fn texts(v: &Value) -> Vec<&str> {
        v["messages"].as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect()
    }

    #[test]
    fn a_message_comes_alone_or_with_as_many_neighbours_as_asked() {
        let got = |r: &str, before, after| message(60, row_at, r, before, after).unwrap();
        assert_eq!(got("chat:4:reply", 0, 0), json!({ "messages": [{ "ref": "chat:4:reply", "at": "2026-12-01T08:03:09.000Z", "kind": "reply", "text": "A4", "cut": null }], "more": false }));
        // What isn't there takes no neighbour's place.
        assert_eq!(texts(&got("chat:4:user", 3, 1)), ["A1", "A2", "Q3", "Q4", "A4"]);
        assert_eq!(texts(&got("chat:1:user", 5, 0)), ["Q1"]);
        assert_eq!(texts(&got("chat:60:reply", 1, 5)), ["Q60", "A60"]);
        let many = got("chat:30:user", 39, 39);
        assert_eq!((texts(&many).len(), &many["more"]), (MESSAGES, &json!(true)));
        assert_eq!(texts(&got("chat:30:user", 20, 19)).len(), MESSAGES);
        assert_eq!(got("chat:30:user", 20, 19)["more"], false);
    }

    #[test]
    fn what_is_not_there_is_an_error() {
        let status = |r: &str| message(60, row_at, r, 9, 9).unwrap_err().0;
        for r in ["chat:0:user", "chat:61:user", "chat:2:user", "chat:3:reply"] {
            assert_eq!(status(r), 404, "{r}");
        }
        for r in ["", "chat:", "chat:1", "chat:01:user", "chat:+1:user", "chat:1:User", "chat:1:user ", "chat:1:user:2", "x:1:user", "chat:1:news"] {
            assert_eq!(status(r), 400, "{r}");
        }
    }

    #[test]
    fn too_long_is_cut_by_characters_and_leaves_no_room() {
        let long = "字".repeat(MESSAGE_CHARS + 5);
        let row = |n: u64| Ok(json!({ "at": "2026-12-01T08:00:00.000Z", "user": if n == 2 { long.as_str() } else { "Hi" }, "assistant": "Ok" }));
        let v = message(3, row, "chat:2:user", 1, 1).unwrap();
        assert_eq!((texts(&v)[0].chars().count(), &v["messages"][0]["cut"], &v["more"], texts(&v).len()), (MESSAGE_CHARS, &json!(MESSAGE_CHARS + 5), &json!(true), 1));
        assert_eq!(texts(&message(3, row, "chat:1:user", 0, 5).unwrap()), ["Hi", "Ok"]);
    }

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

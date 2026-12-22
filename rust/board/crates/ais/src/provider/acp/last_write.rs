//! The time of an ACP conversation's last answer. Grok's transcript stamps only the user's message, to the minute, and
//! agy's stamps a step when it starts, so an answer that ends the transcript reads as written earlier than it was (a
//! card showed 02:59:00 for an answer written at 03:00:10). Transcripts are only ever appended to, so the file's last
//! change is when its last line was written: a reader that knows its file gives the last entry that time when it is
//! an answer (an assistant text or card) and its own time is earlier. Entries before it keep their own times.
//!
//! Every time is written with milliseconds, as the board writes its own (`board_time`): the chat and the server compare
//! times as text, where "10:00:10Z" comes after "10:00:10.869Z", so a finished run's cards showed above the answer
//! they belong to when both fell in the same second.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use crate::provider::claude::history::parser::last_message;
use crate::provider::history::{HistoryReader, Parsed};

/// `inner` for one transcript `file`, its last answer timed by the file's last change (one stat per `result`).
pub struct LastWrite {
    inner: Box<dyn HistoryReader>,
    file: PathBuf,
    /// The last result: the inner one it came from, the file time used, and what it gave.
    last: Option<(Arc<Parsed>, Option<f64>, Arc<Parsed>)>,
}

impl LastWrite {
    pub fn new(inner: Box<dyn HistoryReader>, file: PathBuf) -> Self {
        LastWrite { inner, file, last: None }
    }
}

impl HistoryReader for LastWrite {
    fn feed(&mut self, bytes: &[u8]) {
        self.inner.feed(bytes);
    }

    fn result(&mut self) -> Arc<Parsed> {
        let p = self.inner.result();
        let written = std::fs::metadata(&self.file).ok().map(|m| crate::sessions::cache::mtime_ms(&m));
        if let Some((from, at, out)) = &self.last
            && Arc::ptr_eq(from, &p)
            && *at == written
        {
            return out.clone();
        }
        let out = settle(&p, written);
        self.last = Some((p, written, out.clone()));
        out
    }
}

/// `p` with its last entry timed `written_ms` (epoch ms) when that entry is an answer written earlier by its own time;
/// else `p` itself.
pub fn settle(p: &Arc<Parsed>, written_ms: Option<f64>) -> Arc<Parsed> {
    let Some(written) = written_ms.filter(|w| w.is_finite() && *w > 0.0) else { return p.clone() };
    let Some(last) = p.entries.last() else { return p.clone() };
    let answer = last.get("role").and_then(Value::as_str) == Some("assistant") && last.get("kind").and_then(Value::as_str) == Some("text");
    let own = last.get("at").and_then(Value::as_str).and_then(ckanban_core::time::parse_date);
    // The start of that second, as the transcripts write their times: never after the run's own end.
    let written = (written / 1000.0).floor() * 1000.0;
    if !answer || own.is_some_and(|o| o >= written) {
        return p.clone();
    }
    let mut entries = (*p.entries).clone();
    if let Some(Value::Object(e)) = entries.last_mut() {
        e.insert("at".into(), Value::String(ckanban_core::time::iso(written)));
    }
    let mut out = (**p).clone();
    out.last_message = last_message(&entries);
    out.entries = Arc::new(entries);
    Arc::new(out)
}

/// A transcript's time ("2026-12-11T03:00:10Z") as the board writes times ("2026-12-11T03:00:10.000Z"); one that isn't
/// a time stays as it is.
pub fn board_time(at: &str) -> String {
    ckanban_core::time::parse_date(at).map(ckanban_core::time::iso).filter(|t| !t.is_empty()).unwrap_or_else(|| at.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parsed(entries: Vec<Value>) -> Arc<Parsed> {
        let last = last_message(&entries);
        Arc::new(Parsed { entries: Arc::new(entries), last_message: last, ..Default::default() })
    }

    fn ms(iso: &str) -> f64 {
        ckanban_core::time::parse_date(iso).unwrap()
    }

    #[test]
    fn an_answer_that_ends_the_transcript_takes_the_files_last_change() {
        let p = parsed(vec![
            json!({ "uuid": "u", "role": "user", "kind": "text", "text": "hi", "at": "2026-12-11T02:59:00Z" }),
            json!({ "uuid": "a", "role": "assistant", "kind": "text", "text": "done", "at": "2026-12-11T02:59:00Z" }),
        ]);
        let out = settle(&p, Some(ms("2026-12-11T03:00:10.700Z")));
        assert_eq!(out.last_message["at"], json!("2026-12-11T03:00:10.000Z"));
        assert_eq!(out.last_message["text"], json!("done"));
        assert_eq!(out.entries[1]["at"], json!("2026-12-11T03:00:10.000Z"));
        assert_eq!(out.entries[0]["at"], json!("2026-12-11T02:59:00Z"), "earlier entries keep their times");
    }

    #[test]
    fn a_tool_step_or_user_message_last_or_a_later_own_time_stays() {
        let tool = parsed(vec![
            json!({ "uuid": "a", "role": "assistant", "kind": "text", "text": "working", "at": "2026-12-11T02:59:00Z" }),
            json!({ "uuid": "t", "role": "assistant", "kind": "tool", "text": "", "at": "2026-12-11T02:59:00Z" }),
        ]);
        assert!(Arc::ptr_eq(&settle(&tool, Some(ms("2026-12-11T03:05:00Z"))), &tool));
        let user = parsed(vec![json!({ "uuid": "u", "role": "user", "kind": "text", "text": "hi", "at": "2026-12-11T02:59:00Z" })]);
        assert!(Arc::ptr_eq(&settle(&user, Some(ms("2026-12-11T03:05:00Z"))), &user));
        let later = parsed(vec![json!({ "uuid": "a", "role": "assistant", "kind": "text", "text": "x", "at": "2026-12-11T03:10:00Z" })]);
        assert!(Arc::ptr_eq(&settle(&later, Some(ms("2026-12-11T03:05:00Z"))), &later));
        assert!(Arc::ptr_eq(&settle(&later, None), &later));
    }
}

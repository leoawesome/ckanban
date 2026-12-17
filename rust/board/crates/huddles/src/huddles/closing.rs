//! A finished huddle closes itself: when @main or a lead asks to close a user huddle (`request_close`), its
//! `closeRequest` gets a `closeAt` (the grace, `HUDDLE_CLOSE_GRACE_MS`). The idle watchdog's 30 s sweep closes it
//! once that time has passed and nothing waits for the user (`close_waits_for`); otherwise it stays open and the
//! next sweep looks again. The time is in the huddle's file, so a restart keeps it. Keep open drops it.
//!
//! A close by the user or by the timer leaves one line in the host ticket's chat (a board note with the summary's
//! file) and wakes the ticket's Claude only when it is idle in Planning or Review.

use serde_json::{Value, json};

use super::model::*;
use super::service::{Huddles, R};

/// The grace before a requested close (`CKANBAN_HUDDLE_CLOSE_GRACE_MS` for live checks).
pub fn close_grace_ms() -> f64 {
    std::env::var("CKANBAN_HUDDLE_CLOSE_GRACE_MS").ok().and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(HUDDLE_CLOSE_GRACE_MS)
}

/// When the huddle closes by itself (ms), if a timed close is set.
pub fn close_at(h: &Obj) -> Option<f64> {
    let at = h.get("closeRequest")?.as_object()?.get("closeAt")?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|d| d.timestamp_millis() as f64)
}

/// What a requested close asks of the user, for the "needs you" alert (`hostStates.closeAsk`, read by
/// `index::attention::huddle_ask`). None while the timed close is still counting down, after the user's Keep open,
/// and when only a working helper holds it (that clears by itself). After the close time, the guard that keeps the
/// huddle open, in plain words. An ask with no timer (an auto huddle's lead) still asks to close.
pub fn close_ask(hs: &Huddles, slug: &str, h: &Obj, msgs: &[Value], now_ms: f64) -> Option<String> {
    let c = h.get("closeRequest").and_then(Value::as_object)?;
    match close_at(h) {
        Some(at) if at > now_ms => None,
        Some(_) => match hs.close_waits_for(slug, h, msgs)? {
            "a teammate is still working" => None,
            "the huddle is paused" => Some("Huddle stays open: it is paused".into()),
            why => Some(format!("Huddle stays open: {why}")),
        },
        None if c.get("keptOpenAt").is_some_and(|v| !v.is_null()) => None,
        None => Some("Huddle asks to close".into()),
    }
}

/// Board notes kept on a ticket (the main ticket's task notes use the same list).
const NOTES_KEPT: usize = 30;

impl Huddles {
    /// What still keeps a requested close from happening, in plain words (None: it may close).
    pub fn close_waits_for(&self, slug: &str, h: &Obj, msgs: &[Value]) -> Option<&'static str> {
        self.close_guard(slug, h, msgs, true)
    }

    /// `close_waits_for`, with or without a waiting hand-in (the start check counts that one on its own).
    pub fn close_guard(&self, slug: &str, h: &Obj, msgs: &[Value], hand_ins: bool) -> Option<&'static str> {
        if s(h, "status") == "stopped" {
            return Some("the huddle is paused");
        }
        if s(h, "status") != "live" {
            return None;
        }
        if hand_ins && list(h, "handIns").iter().any(|x| s(x, "status") == "waiting") {
            return Some("a hand-in waits for your decision");
        }
        if list(h, "findings").iter().any(|x| s(x, "status") == "open") {
            return Some("a finding is still open");
        }
        if !pending_learnings(h).is_empty() {
            return Some("a learning waits for your review");
        }
        // A participant's message to the user (the board's own lines, like the close ask itself, don't count).
        let seen = user_seen_seq(h, msgs);
        if msgs.iter().filter_map(Value::as_object).any(|m| s(m, "kind") != "system" && is_for_you(m, seen)) {
            return Some("a message for you is unread");
        }
        if !self.quiet(slug, h, msgs).0 {
            return Some("a teammate is still working");
        }
        None
    }

    /// The live huddles of a board whose close time has passed (the open list is kept in memory), each checked.
    pub fn close_due(&self, slug: &str, now_ms: f64) {
        let due: Vec<String> = self
            .files
            .open(slug)
            .iter()
            .filter(|h| s(h, "status") == "live" && close_at(h).is_some_and(|at| at <= now_ms))
            .map(|h| s(h, "id").to_string())
            .collect();
        for hid in due {
            if let Err(e) = self.op(|me| me.close_check(slug, &hid, now_ms)) {
                eprintln!("huddle timed close {slug}/{hid}: {}", e.message);
            }
        }
    }

    /// Closes the huddle if its close time has passed and nothing waits for the user. True: it closed.
    pub fn close_check(&self, slug: &str, hid: &str, now_ms: f64) -> R<bool> {
        let Some(h) = self.load(slug, hid) else { return Ok(false) };
        if s(&h, "status") != "live" || close_at(&h).is_none_or(|at| at > now_ms) {
            return Ok(false);
        }
        if self.close_waits_for(slug, &h, &self.files.messages(slug, hid)).is_some() {
            // The first sweep that finds it held marks it once, so the change is seen (the helper looks again and
            // raises "Huddle stays open: ..." when the guard is the user's, see `close_ask`).
            if h.get("closeRequest").and_then(|c| c.get("heldAt")).is_none_or(Value::is_null) {
                self.update(slug, hid, |x| {
                    if let Some(c) = x.get_mut("closeRequest").and_then(Value::as_object_mut) {
                        c.insert("heldAt".into(), ckanban_core::time::iso(now_ms).into());
                    }
                })?;
            }
            return Ok(false);
        }
        let c = h.get("closeRequest").and_then(Value::as_object).cloned().unwrap_or_default();
        let reason = s(&c, "reason");
        let why = format!("@{} asked to close it ({reason}) and nothing was waiting for you", s(&c, "by"));
        self.close(slug, hid, Some(&why), true)?;
        self.close_note(slug, hid, &format!("The huddle closed by itself: {why}."), true);
        Ok(true)
    }

    /// Keep open: the timed close is dropped (the ask to close stays, so Close is still one tap).
    pub fn keep_open(&self, slug: &str, hid: &str) -> R<Obj> {
        let h = self.get(slug, hid)?;
        Self::assert_open(&h)?;
        if close_at(&h).is_none() {
            return Ok(h);
        }
        self.update(slug, hid, |x| {
            if let Some(c) = x.get_mut("closeRequest").and_then(Value::as_object_mut) {
                c.shift_remove("closeAt");
                c.insert("keptOpenAt".into(), ckanban_core::time::iso(ckanban_core::time::now_ms()).into());
            }
        })?;
        self.system(slug, hid, "@you kept the huddle open. It stays open until you close it.", &[])?;
        self.get(slug, hid)
    }

    /// The user's Close: closed, then the line in the ticket's chat (and the wake when the ticket waits idle).
    pub fn close_by_user(&self, slug: &str, hid: &str) -> R<Obj> {
        let was_open = s(&self.get(slug, hid)?, "status") != "closed";
        let out = self.close(slug, hid, None, true)?;
        if was_open {
            self.close_note(slug, hid, "You closed the huddle.", true);
        }
        Ok(out)
    }

    /// One line in the host ticket's chat with the summary's file. `wake`: tell the ticket's Claude too, only when it is
    /// idle in Planning or Review (each wake is a paid run) and isn't already asked to write the summary.
    pub fn close_note(&self, slug: &str, hid: &str, line: &str, wake: bool) {
        let Some(h) = self.load(slug, hid) else { return };
        let host = s(&h, "hostTicket").to_string();
        let Some(t) = self.ticket(slug, &host) else { return };
        let file = summary_file(hid);
        let note = json!({ "at": ckanban_core::time::iso(ckanban_core::time::now_ms()), "ticketId": host, "text": line, "huddleId": hid, "file": file });
        let tickets = self.tickets.read().clone();
        if let Some(tk) = tickets {
            let r = tk.update_with(slug, &host, |meta| {
                let mut notes = meta.get("boardNotes").and_then(Value::as_array).cloned().unwrap_or_default();
                notes.push(note);
                let keep = notes.len().saturating_sub(NOTES_KEPT);
                let mut m = serde_json::Map::new();
                m.insert("boardNotes".into(), Value::Array(notes[keep..].to_vec()));
                Ok(m)
            });
            if let Err((_, e)) = r {
                eprintln!("huddle {hid}: couldn't write the close line on {slug}/{host}: {e}");
            }
        }
        let summary_owed = self.summary_owed.lock().contains(&format!("{slug}/{hid}"));
        if !wake || summary_owed || !matches!(t.status.as_str(), "planning" | "review") || self.is_ticket_running(slug, &host) {
            return;
        }
        if !crate::team::jsv::truthy(t.json.get("sessionStarted")) {
            return;
        }
        // The board's own message (`wake`): the chat shows it as one grey line, never as the user's words.
        let words = format!(
            "{line} Its summary is in your outputs folder: {file}. If it changes what this ticket should do next, tell the user in one or two lines; otherwise just end your turn. The huddle is closed, so don't post there."
        );
        let ask = crate::prompts::js::context("The board says the meeting is over", &words, &[("wake", "the meeting is over".to_string())]);
        if let Some(fut) = self.runner().chat_ticket(slug, &host, ask) {
            super::service::spawn(async move {
                if let Err(e) = fut.await {
                    eprintln!("huddle close: couldn't tell the ticket: {e}");
                }
            });
        }
    }
}

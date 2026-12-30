//! Alerts about a shared ticket: somebody wants to come in (once), and a message that waits: at once, after 5 and 15
//! minutes, then every hour until the user sends or skips it. In the user's night hours they wait for the morning, and
//! the message says so (`alertsAt`), so the colleague knows too.

use std::sync::{Arc, LazyLock};

use ckanban_board::helper::core::OutBody;
use ckanban_board::helper::messages::NewMessage;
use ckanban_board::helper::settings::{Night, in_night, night_end};
use ckanban_core::time::{iso, now_ms, parse_date};
use regex::Regex;
use serde_json::{Value, json};

use super::Shares;
use super::messages::{Check, Message};
use super::store::{self, Share};

const MIN: f64 = 60_000.0;
/// The longest text a phone shows whole in an alert, as for a message waiting to be sent (`helper::send_alerts`).
const WHOLE: usize = 280;
const LINES: usize = 8;
const LINE: usize = 38;

/// When a waiting message is told next.
fn next_alert(at: f64, alerted: Option<f64>) -> f64 {
    match alerted {
        None => at,
        Some(a) if a < at + 5.0 * MIN => at + 5.0 * MIN,
        Some(a) if a < at + 15.0 * MIN => at + 15.0 * MIN,
        Some(a) => a + 60.0 * MIN,
    }
}

static PICTURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"!\[[^\]\n]*\]\(/api/attachments/[0-9a-f]{32}\.(?:png|jpe?g|gif|webp)\)").expect("valid regex"));

/// The text of an alert and whether that is all of it.
fn body_of(m: &Message) -> (String, bool) {
    let (text, whole) = body_with(&m.text, m.files.len());
    let Some(why) = m.check.as_ref().and_then(|c| waits_for(&m.name, c)) else { return (text, whole) };
    // Why it waits comes first: a phone cuts the end off.
    let full = format!("{why}\n\n{text}");
    let fits = whole && fits(&full);
    (full, fits)
}

/// Why a checked message waits, as the card and the chat say it (`whyWaits`, `ChangePrompt` in `web/src/features/share`).
fn waits_for(name: &str, c: &Check) -> Option<String> {
    Some(match (&c.decided, &c.wants, &c.why) {
        (Some(decided), Some(wants), _) => format!("You decided: {decided}\n{name} wants: {wants}"),
        (_, _, Some(why)) => format!("Waits for you: {why}"),
        _ => return None,
    })
}

fn fits(full: &str) -> bool {
    let lines: usize = full.split('\n').map(|l| l.chars().count().div_ceil(LINE).max(1)).sum();
    full.chars().count() <= WHOLE && lines <= LINES
}

fn body_with(text: &str, files: usize) -> (String, bool) {
    let files = match files {
        0 => String::new(),
        1 => "With 1 file".into(),
        n => format!("With {n} files"),
    };
    // A form's answers can have pictures in them (`photosInWords` in `web/src/lib/attachText.ts`): an alert only names them.
    let text = PICTURE.replace_all(text.trim(), "(picture)");
    let full = [&*text, &files].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n");
    if fits(&full) { (full, true) } else { (ckanban_board::index::text::clip(&full, 700), false) }
}

fn t(s: Option<&str>) -> Option<f64> {
    s.and_then(parse_date)
}

impl Shares {
    fn night(&self) -> Night {
        self.board().map(|b| b.helper.runner.settings.get().night).unwrap_or_default()
    }

    pub(super) fn alerts_tick(self: &Arc<Self>) {
        let now = now_ms();
        let night = self.night();
        let dark = in_night(now, &night);
        if !dark {
            for (s, a) in self.store.take_key_alerts() {
                self.tell_keys(&s, &a);
            }
        }
        let shares = self.store.open_shares();
        for s in shares {
            self.joins_told(&s, dark);
            let due = self.due_messages(&s, now, dark, &night);
            if !due.is_empty() {
                self.tell_waiting(&s, due);
            }
        }
    }

    /// Who asks to come in and wasn't told about yet.
    fn joins_told(self: &Arc<Self>, s: &Share, dark: bool) {
        if dark {
            return;
        }
        let new: Vec<(String, String)> = s.people.iter().filter(|p| p.state == store::State::Waiting && !p.told).map(|p| (p.id.clone(), p.name.clone())).collect();
        if new.is_empty() {
            return;
        }
        // Saved first: a restart never tells twice.
        let saved = self.store.edit(&s.id, |x| {
            x.people.iter_mut().filter(|p| new.iter().any(|(id, _)| *id == p.id)).for_each(|p| p.told = true);
            Ok(())
        });
        if saved.is_err() {
            return;
        }
        let who = match new.as_slice() {
            [(_, one)] => format!("{one} wants to come in"),
            more => format!("{} people want to come in", more.len()),
        };
        self.push(s, &who, "Open the ticket to let them in.", format!("share/{}/{}/joins", s.profile, s.ticket_id), None);
    }

    /// The messages to tell about now, marked as told. At night each one that would be due says when instead.
    fn due_messages(self: &Arc<Self>, s: &Share, now: f64, dark: bool, night: &Night) -> Vec<Message> {
        let Ok(log) = self.log(&s.profile, &s.ticket_id) else { return vec![] };
        let mut l = log.lock();
        let due: Vec<Message> = l.pending().iter().filter(|m| m.needs_user() && now >= next_alert(t(Some(&m.at)).unwrap_or(0.0), t(m.alerted_at.as_deref()))).cloned().collect();
        let changed: Vec<Message> = if dark {
            let morning = iso(night_end(now, night));
            due.into_iter().filter(|m| m.alerts_at.as_deref() != Some(&morning)).map(|mut m| {
                m.alerts_at = Some(morning.clone());
                m
            }).collect()
        } else {
            due.into_iter().map(|mut m| {
                (m.alerts_at, m.alerted_at) = (None, Some(iso(now)));
                m
            }).collect()
        };
        if changed.is_empty() || l.write(&changed).is_err() {
            return vec![];
        }
        drop(l);
        self.tell_messages(&s.profile, &s.ticket_id, &changed);
        if dark { vec![] } else { changed }
    }

    /// The colleague asked: told now, or in the morning.
    pub(super) fn alert_now(self: &Arc<Self>, s: &Share, mut m: Message) -> Message {
        let (now, night) = (now_ms(), self.night());
        let dark = in_night(now, &night);
        if dark {
            m.alerts_at = Some(iso(night_end(now, &night)));
        } else {
            (m.alerts_at, m.alerted_at) = (None, Some(iso(now)));
        }
        let saved = self.log(&s.profile, &s.ticket_id).is_ok_and(|l| {
            let mut l = l.lock();
            // Sent or skipped in between: that state stays.
            l.get(&m.id).is_some_and(|x| x.version == m.version && x.needs_user()) && l.write(std::slice::from_ref(&m)).is_ok()
        });
        if saved && !dark {
            self.tell_waiting(s, vec![m.clone()]);
        }
        m
    }

    fn tell_waiting(self: &Arc<Self>, s: &Share, list: Vec<Message>) {
        match list.as_slice() {
            [m] => {
                let (body, whole) = body_of(m);
                let buttons = whole && self.board().is_some_and(|b| ckanban_board::helper::notify_settings::send_from_alerts(&b.helper.core.settings()));
                let mut share = json!({ "board": s.profile, "ticketId": s.ticket_id, "id": m.id, "version": m.version, "buttons": buttons });
                let changes = m.check.as_ref().is_some_and(|c| c.decided.is_some());
                if changes {
                    share["send"] = json!("Yes, change it");
                }
                self.push(s, &if changes { "Change what you decided?".to_string() } else { format!("{} wrote", m.name) }, &body, format!("share/{}/{}/{}", s.profile, s.ticket_id, m.id), Some(share));
            }
            more => {
                let mut names: Vec<&str> = vec![];
                for m in more {
                    if !names.contains(&m.name.as_str()) {
                        names.push(&m.name);
                    }
                }
                self.push(s, &format!("{} messages wait for you", more.len()), &format!("From {}.", names.join(", ")), format!("share/{}/{}", s.profile, s.ticket_id), None);
            }
        }
    }

    /// Somebody saved keys for the board: who and the names, never a value.
    pub(super) fn tell_keys(self: &Arc<Self>, s: &Share, a: &store::KeyAlert) {
        let title = format!("{} added {}", a.name, if a.keys.len() == 1 { "a key" } else { "keys" });
        let told = if a.told { "" } else { " The AI couldn't be told yet: send it a message to carry on." };
        let body = format!("{}, saved for the whole board. Didn't expect that? Remove it in the ticket's chat.{told}", a.keys.join(", "));
        self.push(s, &title, &body, format!("share/{}/{}/keys/{}", s.profile, s.ticket_id, a.at), None);
    }

    /// Ending or removing couldn't be saved. `lost`: the board started again before it could be.
    pub(super) fn tell_unsaved(self: &Arc<Self>, lost: bool) {
        let Some(s) = self.store.with(|f| f.shares.last().cloned()) else { return };
        let (title, body) = if lost {
            ("All sharing ended", "The last change to sharing couldn't be saved before the board started again, so it closed every shared ticket. Share them again if you still need to.")
        } else {
            ("A change to sharing couldn't be saved", "It counts already and the board keeps trying. Free some space on this computer. If the board starts again before that, all sharing ends.")
        };
        self.push(&s, title, body, "share/unsaved".into(), None);
    }

    fn push(self: &Arc<Self>, s: &Share, title: &str, body: &str, tag: String, share: Option<Value>) {
        let Some(b) = self.board() else { return };
        let ticket = b.core.tickets.get(&s.profile, &s.ticket_id).map(|t| t.title.clone()).unwrap_or_default();
        let board = self.board_name(&s.profile);
        let core = b.helper.core.clone();
        let url = core.link(&s.profile, Some(&s.ticket_id));
        let text = format!("{title}\n\n{body}\n\n{ticket} ({board})");
        let mut m = NewMessage::new("direct", ckanban_board::index::text::clip(&format!("{title}: {body}"), 240), text.clone());
        m.items = vec![json!({ "key": tag, "board": s.profile, "boardName": board, "ticketId": s.ticket_id, "title": ticket, "question": title })];
        let mut out = OutBody::new("direct", title, &format!("{body}\n\n{ticket}"), &text, Some(url)).with("tag", tag);
        if let Some(v) = share {
            out = out.with("share", v);
        }
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move { core.send(m, out, None).await });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_in_the_answers_is_named_not_linked() {
        let text = format!("My answers:\n- Which cake? → like this\n  ![image](/api/attachments/{}.png)", "a".repeat(32));
        assert_eq!(body_with(&text, 0), ("My answers:\n- Which cake? → like this\n  (picture)".to_string(), true));
        assert_eq!(waits_for("Maya", &Check::change("x", "No prices", "All prices")).as_deref(), Some("You decided: No prices\nMaya wants: All prices"));
        assert_eq!(waits_for("Maya", &Check::ask("it asks to delete orders")).as_deref(), Some("Waits for you: it asks to delete orders"));
        assert_eq!(body_with("Look", 2), ("Look\n\nWith 2 files".to_string(), true));
    }

    #[test]
    fn told_at_once_after_5_and_15_minutes_then_hourly() {
        let at = 1000.0 * MIN;
        let (mut told, mut when) = (None, vec![]);
        for _ in 0..5 {
            let n = next_alert(at, told);
            when.push((n - at) / MIN);
            told = Some(n);
        }
        assert_eq!(when, [0.0, 5.0, 15.0, 75.0, 135.0]);
        // First told in the morning: the next one an hour later.
        assert_eq!(next_alert(at, Some(at + 500.0 * MIN)), at + 560.0 * MIN);
    }
}

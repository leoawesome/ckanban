//! Messages to someone else that a teammate has ready in its chat on the Chat page (`offer_message`). The card, its states and
//! its checks are a ticket's (`tickets/send_cards.rs`); here the list stands in the chat's own file (`sendCards`), and the
//! user's yes reaches the teammate as a reply the board starts.
//!
//! A yes is marked as given before that reply starts: a stop of the board in between shows "did it go out?" and never sends
//! twice. A reply that had it and ended without a word about it does the same.
use super::*;
use crate::tickets::send_cards::{self, Keeper};
use crate::tickets::writer::Refusal;

type Card = Map<String, Value>;

/// A yes that can't reach a teammate who has nothing else to do (it rests at a limit, it is signed out): after this the card
/// says that nothing was sent.
const GIVE_UP_MS: f64 = 120_000.0;

struct OnChat<'a> {
    chats: &'a QuickChats,
    slug: &'a str,
    bot: &'a str,
    id: String,
}

impl Keeper for OnChat<'_> {
    fn id(&self) -> &str {
        &self.id
    }
    fn board(&self) -> &str {
        self.slug
    }
    fn update(&self, f: &mut dyn FnMut(&Card) -> Result<Card, Refusal>) -> Result<(), Refusal> {
        let _w = self.chats.writes.lock();
        let c = self.chats.get(self.slug, &self.id).ok_or((404, "This chat isn't there any more.".to_string()))?;
        let mut next = (*c).clone();
        next.extend(f(&c)?);
        if next == *c {
            return Ok(());
        }
        let next = Arc::new(next);
        self.chats.write_chat(self.slug, &next, next.clone()).map_err(|e| (e.status, e.message))?;
        self.chats.emit(self.slug, &next);
        Ok(())
    }
    fn source(&self, _: &Card) -> Card {
        let name = crate::team::bots::Store::new(&self.chats.dir.root).labels().ok().and_then(|mut l| l.remove(self.bot)).unwrap_or_else(|| "A teammate".into());
        obj(json!({ "ticketId": null, "title": format!("{name}'s chat"), "bot": self.bot }))
    }
    fn changed(&self) {
        self.chats.bus.emit_json(json!({ "type": "sent-messages.updated" }));
    }
}

fn id_of(c: &Card) -> String {
    c.get("id").and_then(Value::as_str).unwrap_or("").to_string()
}

impl QuickChats {
    fn on_chat<'a>(&'a self, slug: &'a str, bot: &'a str) -> OnChat<'a> {
        OnChat { chats: self, slug, bot, id: page::home_id(bot) }
    }

    /// The chat's messages to others, oldest first.
    pub fn page_sends(&self, slug: &str, bot: &str) -> Vec<Card> {
        self.get(slug, &page::home_id(bot)).map(|c| send_cards::cards(&c).into_iter().cloned().collect()).unwrap_or_default()
    }

    /// `offer_message` from the teammate's own reply. Blocking.
    pub fn page_offer(&self, slug: &str, bot: &str, b: &Card) -> Result<Card, Refusal> {
        send_cards::offer_in(&self.on_chat(slug, bot), &self.dir.root, &page::home_id(bot), b)
    }

    /// `update_message` from the teammate's own reply. Blocking.
    pub fn page_report(&self, slug: &str, bot: &str, id: &str, b: &Card) -> Result<Card, Refusal> {
        send_cards::report_in(&self.on_chat(slug, bot), &self.dir.root, &page::home_id(bot), id, b)
    }

    /// The Slack check right before the teammate's own reply sends something. Blocking.
    pub fn page_check(&self, slug: &str, bot: &str, b: &Card) -> Result<Option<Card>, Refusal> {
        let all = self.page_sends(slug, bot);
        let k = self.on_chat(slug, bot);
        send_cards::check_in(&k, &all.iter().collect::<Vec<_>>(), &k.id, b)
    }

    /// The user's press on a card: `send`, `undo`, `dismiss` or `restore`. Blocking.
    pub fn page_send_press(&self, slug: &str, bot: &str, id: &str, what: &str, b: &Card) -> Result<Card, Refusal> {
        let k = self.on_chat(slug, bot);
        match what {
            "send" => {
                let working = self.is_running(slug, &k.id);
                if working && self.page_sends(slug, bot).iter().any(|c| id_of(c) == id && send_cards::unsure(c)) {
                    return Err((409, "The teammate is at work again. Wait until it is done before you send this once more.".into()));
                }
                let c = send_cards::send_in(&k, id, b)?;
                let (me, slug, bot) = (self.arc(), slug.to_string(), bot.to_string());
                // The 30 second look finds it when the board stops in these seconds.
                self.rt.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(send_cards::UNDO_MS as u64 + 50)).await;
                    let _ = tokio::task::spawn_blocking(move || me.sends_tick(&slug, &bot)).await;
                });
                Ok(c)
            }
            "undo" => send_cards::undo_in(&k, id),
            _ => send_cards::put_away_in(&k, id, what == "dismiss"),
        }
    }

    /// Gives the yeses whose seconds are over to the teammate, when nothing else is going on in its chat. The caller holds no
    /// lock.
    pub(super) fn sends_tick(&self, slug: &str, bot: &str) {
        let _one = self.sending.lock();
        self.give_yes(slug, bot);
    }

    /// The caller holds `sending`, so a yes is given once.
    fn give_yes(&self, slug: &str, bot: &str) {
        let k = self.on_chat(slug, bot);
        if self.shutting_down.load(Ordering::SeqCst) || !self.get(slug, &k.id).is_some_and(|c| send_cards::next_due(&c).is_some_and(|t| t <= now_ms())) {
            return;
        }
        let due = match send_cards::approve_due_in(&k, &self.dir.root, now_ms()) {
            Ok(l) if !l.is_empty() => l,
            Ok(_) => return,
            Err((_, e)) => return eprintln!("[board] {slug}/{}: a message's yes can't be saved: {e}", k.id),
        };
        if self.is_running(slug, &k.id) {
            return;
        }
        let ids: Vec<String> = due.iter().map(id_of).collect();
        let text = crate::prompts::js::context("Board: the user approved a message; send it", &send_cards::yes_text(&due), &[(crate::sessions::markers::HIDDEN_ATTR, crate::sessions::markers::HIDDEN_RESUME.to_string())]);
        if let Err((_, e)) = send_cards::handed_over_in(&k, &ids, None) {
            return eprintln!("[board] {slug}/{}: {e}", k.id);
        }
        if self.wake_for(slug, bot, &text, None, None, 0, true) {
            return;
        }
        let waited = due.iter().filter_map(|c| ckanban_core::time::value_ms(c.get("approvedAt"))).fold(f64::INFINITY, f64::min);
        let back = if !self.is_running(slug, &k.id) && now_ms() - waited > GIVE_UP_MS {
            send_cards::handed_over_in(&k, &ids, Some("The teammate couldn't be told to send it. Write to it, or try again later."))
        } else {
            send_cards::not_handed_in(&k, &ids)
        };
        if let Err((_, e)) = back {
            eprintln!("[board] {slug}/{}: {e}", k.id);
        }
    }

    /// No reply works in the chat: messages it had the yes for and said nothing about are unclear, and a yes that had to wait
    /// goes out. The caller holds no lock.
    pub(super) fn sends_after(&self, slug: &str, bot: &str) {
        let _one = self.sending.lock();
        let k = self.on_chat(slug, bot);
        // Under the lock every reply starts in, so a yes given in this moment isn't taken for one nobody answered.
        let quiet: Vec<String> = {
            let _w = self.writes.lock();
            if self.is_running(slug, &k.id) {
                return;
            }
            self.page_sends(slug, bot).iter().filter(|c| send_cards::unreported(c)).map(id_of).collect()
        };
        if !quiet.is_empty()
            && let Err((_, e)) = send_cards::mark_unsure_in(&k, &quiet)
        {
            eprintln!("[board] {slug}/{}: {e}", k.id);
        }
        self.give_yes(slug, bot);
    }
}

//! A reply on the Chat page that the board starts by itself: because tickets of the chat finished or got stuck
//! (`rust/board/src/chatpage/wake.rs` decides when and says what), or because the trips of one question are over
//! (`trip.rs`; those keep their own account and leave `homeWoke` alone). It is never the user's turn: its writer is the board
//! and it has no `homePending`, so `page_turn` is None in it and no answer goes out in the user's name.
//!
//! - A reply with nothing to say (`NO_MESSAGE`) leaves no row in the chat.
//! - The user comes first: their message ends a wake that works, and goes out at once.
//! - `homeWoke` in the chat's file is up to when (ms) the board's news were woken for. It is written before the reply
//!   starts, so the same news never wake twice, also after a crash. A wake that a message, a limit or a stop of the
//!   board cut off puts it back: the news are looked at afresh and may wake again. The user's Stop, an error and a
//!   finished reply don't.
use super::*;
use crate::team::bots::Store;

/// What the reply says when the user needn't know anything.
pub const NO_MESSAGE: &str = "NO_MESSAGE";

/// No wake for this long after one that found its AI signed out or not installed: the news stay, and aren't tried every
/// few seconds.
pub(super) const SIGNED_OUT_REST_MS: f64 = 15.0 * 60_000.0;

/// The wake a reply belongs to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Wake {
    /// When it began: its own number.
    pub ms: u64,
    /// How many wakes in a row led here without the user.
    pub depth: u64,
    /// `homeWoke` before it.
    pub(super) before: f64,
    /// It answers the question whose trips are over (`Trip::asked`); None: the tickets' news.
    pub trips: Option<u64>,
    /// It brings the user's Send for a message: their next words wait for it, as for any reply (`yield_wake`).
    pub yes: bool,
}

/// `homeWoke`, 0 when the chat was never woken.
fn woke(c: &Map<String, Value>) -> f64 {
    c.get("homeWoke").and_then(Value::as_f64).unwrap_or(0.0)
}

/// Whether the reply is for the user. One with `NO_MESSAGE` isn't, whatever stands around it.
pub(super) fn to_say(reply: &str) -> bool {
    !reply.trim().is_empty() && !reply.contains(NO_MESSAGE)
}

impl QuickChats {
    /// The wake whose reply works in this teammate's chat now.
    pub fn page_waking(&self, slug: &str, bot: &str) -> Option<Wake> {
        self.runs.lock().get(&key(slug, &page::home_id(bot)))?.wake
    }

    /// Up to when (ms) this chat was woken for the board's news.
    pub fn page_woke(&self, slug: &str, bot: &str) -> f64 {
        self.get(slug, &page::home_id(bot)).map_or(0.0, |c| woke(&c))
    }

    /// Starts a wake with `text`, for the news up to `upto`. False: not now (a reply works, a message of the user waits
    /// or was stopped by a limit, the AI rests, the board is about to restart, no chat yet); ask again later. Blocking.
    pub fn page_wake(&self, slug: &str, bot: &str, text: &str, upto: f64, depth: u64) -> bool {
        self.wake_for(slug, bot, text, Some(upto), None, depth, false)
    }

    /// `upto`: the news' time, None for a wake that has none. `trips`: the question it answers, which must still wait.
    pub(super) fn wake_for(&self, slug: &str, bot: &str, text: &str, upto: Option<f64>, trips: Option<u64>, depth: u64, yes: bool) -> bool {
        let cid = page::home_id(bot);
        let _w = self.writes.lock();
        if self.shutting_down.load(Ordering::SeqCst) || self.is_running(slug, &cid) || (self.gate.lock().pending)() || !self.on_page(slug) {
            return false;
        }
        let Some(c) = self.get(slug, &cid) else { return false };
        let rests = c.get("homeWakeAfter").and_then(Value::as_f64).is_some_and(|t| t > now_ms());
        if rests || !page::queue(&c).is_empty() || needs_recovery(&c) || js::truthy(c.get("ticketId")) || js::truthy(c.get("accountBlock")) || js::truthy(c.get("homeRetryNext")) || upto.is_some_and(|u| woke(&c) >= u) || trips.is_some_and(|a| !trip::ready(&trip::trips(&c), a)) {
            return false;
        }
        let Ok(roster) = Store::new(&self.dir.root).list(Some(&self.works_at(slug, &cid).slug)) else { return false };
        let (Ok(b), Some(profile)) = (roster.select(bot), self.profile(slug)) else { return false };
        if self.ready(&home::talk(b)).is_err() {
            return false;
        }
        let mut next = (*c).clone();
        // A question of the user that was cut off keeps its place and its Retry. The session has read it, though, and
        // would answer it now: this reply gets a new one.
        if next.get("homePending").is_some_and(Value::is_object) {
            next.shift_remove("homeStamp");
        }
        next.insert("homeBot".into(), json!(b));
        next.insert("ai".into(), json!(b.profile.agent.provider));
        if let Some(upto) = upto {
            next.insert("homeWoke".into(), json!(upto));
        }
        next.shift_remove("homeWakeAfter");
        // Whatever Try again brought before now is in this answer.
        if let Some(asked) = trips {
            trip::none_again(&mut next, asked);
        }
        let recipient = self.who(slug).filter(|w| w.personal).map(|w| {
            let t = ai::talk(&next, Some(&w));
            (t.face, t.ai)
        });
        let next = Arc::new(next);
        if let Err(e) = self.write_chat(slug, &next, next.clone()) {
            eprintln!("[board] waking {slug}/{cid}: {}", e.message);
            return false;
        }
        let wake = Wake { ms: now_ms() as u64, depth, before: woke(&c), trips, yes };
        self.start_run(slug, profile, next.clone(), text.to_string(), recipient, By::Board.into(), Some(wake), None);
        self.emit(slug, &next);
        true
    }

    /// The user wrote while a wake works: it ends now, and their message goes next (`finished`). One that sends what the
    /// user approved ends by itself first: cut off, the message may be half sent and nobody would know. The caller holds
    /// `writes`, so the reply that stops here is the wake and never the one after it.
    pub(super) fn yield_wake(&self, run: &ActiveChat) {
        if run.wake.is_none_or(|w| w.yes) {
            return;
        }
        {
            let mut st = run.state.lock();
            st.made_way = true;
            if st.stop_requested {
                return;
            }
            st.wake_again = !st.wake_done;
        }
        // Now, not only when it has ended: the board may stop before that.
        self.wake_back(run);
        self.stop(&run.slug, &run.id);
    }

    /// The user presses Retry on their cut-off question while a wake works: the wake ends and the question goes next
    /// (`page_next_locked`). False: no wake, or another question. The caller holds `writes`.
    pub(super) fn retry_after_wake(&self, slug: &str, cid: &str, run: &ActiveChat, token: &str) -> Result<bool, ChatError> {
        let Some(c) = self.get(slug, cid).filter(|c| run.wake.is_some() && c.get("homePending").is_some_and(|p| p["token"] == token)) else { return Ok(false) };
        let mut c = (*c).clone();
        c.insert("homeRetryNext".into(), true.into());
        let c = Arc::new(c);
        self.write_chat(slug, &c, c.clone())?;
        self.yield_wake(run);
        Ok(true)
    }

    /// A wake that was cut off: its news count as not woken for. The caller holds `writes`.
    pub(super) fn wake_back(&self, run: &ActiveChat) {
        let Some(w) = run.wake.filter(|w| w.trips.is_none() && run.state.lock().wake_again) else { return };
        if let Some(c) = self.get(&run.slug, &run.id) {
            let mut c = (*c).clone();
            c.insert("homeWoke".into(), json!(w.before));
            self.save(&run.slug, c);
        }
    }

    /// The row of a wake that has something to say: a reply without a question before it. What it changes in the chat.
    pub(super) fn record_wake(&self, slug: &str, cid: &str, w: Wake, reply: &str, beside: Value) -> std::io::Result<Map<String, Value>> {
        let _w = self.writes.lock();
        let mut c = (*self.get(slug, cid).ok_or_else(|| std::io::Error::other("no chat"))?).clone();
        let goes_on = self.trips_go_on(&c, w, reply);
        if goes_on && !beside["cards"].is_array() {
            return Ok(Map::new());
        }
        // Cards get their row now; the answer they came with is still to come.
        let trips = w.trips.filter(|_| !goes_on);
        // A cut-off question becomes a row of its own before this one, as before the user's next message.
        let stamp = c.get("homeStamp").cloned();
        let cut_off = c.get("homePending").is_some_and(Value::is_object);
        self.archive_question(slug, cid, &mut c)?;
        c.insert("homeSourceMs".into(), json!(w.ms));
        let mut patch = Map::new();
        c.insert("homeRowBeside".into(), beside);
        // Nothing to say, but a card to show.
        let mut reply = if to_say(reply) || trips.is_some() { reply.to_string() } else { String::new() };
        if let Some(asked) = trips {
            let (visited, words) = self.trips_answered(&c, asked, &reply);
            reply = words;
            // For the row only: this copy of the chat isn't saved.
            c.insert("homeRowTrips".into(), Value::Array(visited));
            patch.insert("homeTripsDone".into(), json!(asked));
        }
        // Why it was cut off belongs to its own row, and would stand under this reply.
        if cut_off {
            patch.insert("error".into(), Value::Null);
        }
        for k in ["homeIndexedFrom", "homeRows", "homeSourceMs"] {
            if let Some(v) = c.get(k) {
                patch.insert(k.into(), v.clone());
            }
        }
        // `archive_question` ends the session that read the question; this reply had its own already.
        if let Some(s) = stamp {
            patch.insert("homeStamp".into(), s);
        }
        patch.insert("homePageTurns".into(), json!(home::page_turns(&c) + 1));
        self.record_turn(slug, cid, &Arc::new(c), &reply, &mut patch)?;
        Ok(patch)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{SLUG, chats, test_bot};
    use super::*;

    fn page(on: bool) -> page::PageHooks {
        page::PageHooks {
            on: Arc::new(move |s| on && s == SLUG),
            home: Arc::new(move || on.then(|| SLUG.to_string())),
            since: Arc::new(|_, _| String::new()),
            rules: Arc::new(|_, _| String::new()),
            open: Arc::new(|_, _| String::new()),
            asked: Arc::new(|_, _| String::new()),
            questions: Arc::new(|_, _, _| String::new()),
            shown: Arc::new(|_, _, _| {}),
        }
    }

    fn with(on: bool, more: Value) -> (tempfile::TempDir, Arc<QuickChats>, String) {
        let d = tempfile::tempdir().unwrap();
        let c = chats(d.path());
        let id = test_bot(&Store::new(d.path())).unwrap();
        c.set_page(page(on));
        let mut chat = obj(json!({ "id": page::home_id(&id), "botId": id, "homeStamp": ["s"] }));
        chat.extend(obj(more));
        c.save(SLUG, chat);
        (d, c, id)
    }

    #[test]
    fn a_reply_with_the_word_for_nothing_is_not_for_the_user() {
        assert!(to_say("The oven key is missing: where is it?"));
        for r in ["NO_MESSAGE", " `NO_MESSAGE`\n", "I marked it Done.\n\nNO_MESSAGE", "", "  "] {
            assert!(!to_say(r), "{r}");
        }
    }

    // This current-thread test never yields to the spawned reply.
    #[tokio::test]
    async fn a_wake_is_never_the_users_turn_and_the_same_news_wake_once() {
        let (_d, c, id) = with(true, json!({ "homePending": { "user": "Yes, delete them", "sourceMs": 5, "by": "user", "token": "t" } }));
        assert!(c.page_wake(SLUG, &id, "Yes, delete them", 100.0, 2));
        assert_eq!(c.page_waking(SLUG, &id).map(|w| w.depth), Some(2));
        // Not even while the user's own stopped question still stands there, in the very same words.
        assert_eq!(c.page_turn(SLUG, &id), None);
        let saved = c.get(SLUG, &page::home_id(&id)).unwrap();
        assert!(saved["homePending"]["token"] == "t" && !saved.contains_key("homeStamp"));
        assert!(!c.page_wake(SLUG, &id, "again", 200.0, 1), "one reply at a time");
        c.runs.lock().clear();
        assert!(!c.page_wake(SLUG, &id, "again", 100.0, 1), "the same news");
        assert_eq!(c.page_woke(SLUG, &id), 100.0);
    }

    #[tokio::test]
    async fn no_wake_while_the_page_is_off_or_a_message_waits() {
        for (on, more) in [
            (false, json!({})),
            (true, json!({ "homeQueue": [{ "id": "q", "text": "Hi" }] })),
            (true, json!({ "accountBlock": { "error": "limit" }, "homePending": { "user": "Hi" } })),
            (true, json!({ "interrupted": { "prompt": "Hi" } })),
            (true, json!({ "homeWakeAfter": now_ms() + 60_000.0 })),
        ] {
            let (_d, c, id) = with(on, more.clone());
            assert!(!c.page_wake(SLUG, &id, "x", 100.0, 1), "{on} {more}");
            assert!(!c.is_running(SLUG, &page::home_id(&id)) && c.page_woke(SLUG, &id) == 0.0);
        }
    }

    #[tokio::test]
    async fn the_users_message_ends_a_wake_whose_news_then_count_as_new() {
        let (_d, c, id) = with(true, json!({}));
        let cid = page::home_id(&id);
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        let run = c.runs.lock()[&key(SLUG, &cid)].clone();
        c.page_send(SLUG, &id, json!({ "text": "Bake a cake", "typed": true })).unwrap();
        assert!(run.state.lock().stop_requested);
        c.finished(&run);
        assert_eq!(c.page_woke(SLUG, &id), 0.0);
        assert_eq!(c.page_turn(SLUG, &id).map(|t| t.text), Some("Bake a cake".into()));
        // The board stops before the wake has ended: they count as new all the same.
        let (_d, c, id) = with(true, json!({}));
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        c.page_send(SLUG, &id, json!({ "text": "Bake a cake", "typed": true })).unwrap();
        c.shutdown();
        assert_eq!((c.page_woke(SLUG, &id), c.page_queue(SLUG, &id).len()), (0.0, 1));
        // The user's Stop is another matter: that wake is over.
        let (_d, c, id) = with(true, json!({}));
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        let run = c.runs.lock()[&key(SLUG, &page::home_id(&id))].clone();
        c.stop(SLUG, &page::home_id(&id));
        c.finished(&run);
        assert_eq!(c.page_woke(SLUG, &id), 100.0);
    }

    #[tokio::test]
    async fn the_users_message_waits_for_a_wake_that_sends_what_they_approved() {
        let (_d, c, id) = with(true, json!({}));
        let cid = page::home_id(&id);
        assert!(c.wake_for(SLUG, &id, "send it", None, None, 0, true));
        let run = c.runs.lock()[&key(SLUG, &cid)].clone();
        c.page_send(SLUG, &id, json!({ "text": "Bake a cake", "typed": true })).unwrap();
        assert!(!run.state.lock().stop_requested);
        assert_eq!(c.page_queue(SLUG, &id).len(), 1);
        c.finished(&run);
        assert_eq!(c.page_turn(SLUG, &id).map(|t| t.text), Some("Bake a cake".into()));
    }

    #[tokio::test]
    async fn retry_ends_a_wake_and_the_users_question_goes_next() {
        let (_d, c, id) = with(true, json!({ "homePending": { "user": "Why?", "sourceMs": 5, "by": "user", "token": "t" } }));
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        let run = c.runs.lock()[&key(SLUG, &page::home_id(&id))].clone();
        assert!(c.page_send(SLUG, &id, json!({ "retry": "other" })).is_err());
        c.page_send(SLUG, &id, json!({ "retry": "t" })).unwrap();
        c.finished(&run);
        assert_eq!(c.page_turn(SLUG, &id).map(|t| t.text), Some("Why?".into()));
        let saved = c.get(SLUG, &page::home_id(&id)).unwrap();
        assert!(!saved.contains_key("homeRetryNext") && c.page_rows(SLUG, &id) == 1);
    }

    #[tokio::test]
    async fn stop_takes_a_retry_back_that_waits_for_the_wake_to_end() {
        for lined in [false, true] {
            let (_d, c, id) = with(true, json!({ "homePending": { "user": "Why?", "sourceMs": 5, "by": "user", "token": "t", "acted": lined } }));
            assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
            let run = c.runs.lock()[&key(SLUG, &page::home_id(&id))].clone();
            c.page_send(SLUG, &id, json!({ "retry": "t" })).unwrap();
            if lined {
                c.page_send(SLUG, &id, json!({ "text": "Bake a cake", "typed": true })).unwrap();
            }
            c.page_stop(SLUG, &id, None);
            // A second press means the same reply.
            c.page_stop(SLUG, &id, None);
            c.finished(&run);
            assert!(!lined || !c.runs.lock()[&key(SLUG, &page::home_id(&id))].state.lock().stop_requested);
            // Only a message in line goes out, as after any Stop.
            assert_eq!(c.page_turn(SLUG, &id).map(|t| t.text), lined.then(|| "Bake a cake".into()));
            let saved = c.get(SLUG, &page::home_id(&id)).unwrap();
            assert!(!saved.contains_key("homeRetryNext"));
            assert!(lined || saved["homePending"]["token"] == "t", "its Try again stays");
        }
    }

    #[tokio::test]
    async fn stop_while_a_wake_still_ends_for_his_message_stops_that_message_too() {
        let (_d, c, id) = with(true, json!({}));
        let cid = page::home_id(&id);
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        let run = c.runs.lock()[&key(SLUG, &cid)].clone();
        for text in ["Bake a cake", "And a pie"] {
            c.page_send(SLUG, &id, json!({ "text": text, "typed": true })).unwrap();
        }
        assert!(c.page_stop(SLUG, &id, Some(&run.reply)));
        c.finished(&run);
        let next = c.runs.lock()[&key(SLUG, &cid)].clone();
        assert_eq!(c.page_turn(SLUG, &id).map(|t| t.text), Some("Bake a cake".into()));
        assert!(next.state.lock().stop_requested);
        // The one behind it goes out, as after any Stop.
        c.finished(&next);
        assert!(!c.runs.lock()[&key(SLUG, &cid)].state.lock().stop_requested);
    }

    #[tokio::test]
    async fn stop_for_a_reply_that_has_ended_changes_nothing_and_a_wake_is_named_like_any_reply() {
        let (_d, c, id) = with(true, json!({ "homePending": { "user": "Why?", "sourceMs": 5, "by": "user", "token": "t" } }));
        let cid = page::home_id(&id);
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        let run = c.runs.lock()[&key(SLUG, &cid)].clone();
        c.page_send(SLUG, &id, json!({ "retry": "t" })).unwrap();
        let waits = || c.get(SLUG, &cid).unwrap().contains_key("homeRetryNext");
        assert!(!c.page_stop(SLUG, &id, Some("the one before")) && waits());
        // The wake made way: its own id stops the question that comes after it, another one doesn't.
        c.finished(&run);
        let next = c.runs.lock()[&key(SLUG, &cid)].clone();
        assert!(!c.page_stop(SLUG, &id, Some("the one before")) && !next.state.lock().stop_requested);
        assert!(c.page_stop(SLUG, &id, Some(&run.reply)) && next.state.lock().stop_requested);
        assert_eq!(c.page_view(SLUG, &id).unwrap()["reply"], json!(next.reply));
    }

    #[tokio::test]
    async fn a_restart_leaves_no_words_of_a_wake_behind() {
        let (_d, c, id) = with(true, json!({}));
        assert!(c.page_wake(SLUG, &id, "x", 100.0, 1));
        c.shutdown();
        let saved = c.get(SLUG, &page::home_id(&id)).unwrap();
        assert!(!saved.contains_key("interrupted") && !saved.contains_key("pending"), "{saved:?}");
        assert_eq!(c.page_woke(SLUG, &id), 0.0);
    }

    #[tokio::test]
    async fn what_a_wake_says_is_a_reply_without_a_question_and_the_cut_off_question_stays_before_it() {
        let (_d, c, id) = with(true, json!({ "error": "boom", "homePending": { "user": "Why?", "sourceMs": 5, "at": "x", "token": "t" } }));
        let cid = page::home_id(&id);
        let patch = c.record_wake(SLUG, &cid, Wake { ms: 9, depth: 1, before: 0.0, trips: None, yes: false }, "The key is missing.", Value::Null).unwrap();
        c.patch(SLUG, &cid, patch).unwrap();
        assert_eq!(c.page_rows(SLUG, &id), 2);
        assert!(c.get(SLUG, &cid).unwrap()["error"].is_null());
        assert_eq!(c.page_row(SLUG, &id, 1).unwrap()["user"], "Why?");
        let row = c.page_row(SLUG, &id, 2).unwrap();
        assert!(row["user"].is_null() && row["assistant"] == "The key is missing." && row["sourceMs"] == 9, "{row}");
    }
}

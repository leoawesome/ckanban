//! A run with several Claude accounts signed in (`ckanban_core::claude_accounts`): it starts on the account in use, and
//! when that one reaches its limit (or turns out to be signed out) it goes on in the same conversation with the next.
//!
//! Every Claude run goes through here (tickets, visitors, meetings, quick chats, schedules), so none of them needs to
//! know about accounts: the run stays one `RunHandle`, messages sent in between wait for the next process, and the limit
//! is told only when nobody can take over. What a caller does get is one event, `ACCOUNT_EVENT`, whose `text` is the
//! line for its chat.
//!
//! A person's own Chrome is paired with the main account (Claude Code can't be asked which one it is), so a run on
//! another account goes without Claude in Chrome and is told so.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use ckanban_core::claude_accounts::{self, Pool, Seat, Why};
use ckanban_core::time::now_ms;
use serde_json::{Value, json};

use super::runner::{self, Cut, Hop, RunOptions};
use crate::provider::run::{Cmd, Ctl, RunOutput};
use crate::provider::{Conversation, RunSetup, RunWatch};

/// `subtype` of the event (type "system") that says the run went on with another account.
pub const ACCOUNT_EVENT: &str = "ckanban_account";
/// Its board block in the conversation, which the chat never shows (`hidden`): the limit message before it is hidden too.
pub const MOVED: &str = "account";

/// No run goes round in circles, whatever the accounts say.
const MAX_MOVES: usize = 12;

const NO_CHROME: &str = "# Claude in Chrome\nClaude in Chrome (the user's own Chrome) isn't available in this run, whatever is said elsewhere: it works only with another of the user's Claude accounts. If a step needs a browser, use a board browser listed for this task if one fits; otherwise say what you need and wait for the user.";

/// The daemon's accounts, when a run with these saved keys may use more than one.
pub fn for_run(env: &BTreeMap<String, String>) -> Option<Arc<Pool>> {
    claude_accounts::pool().filter(|p| p.manages(env)).cloned()
}

/// The setup as it runs on this account.
fn on_seat(setup: &RunSetup, seat: &Seat) -> RunSetup {
    let mut s = setup.clone();
    if let Some(dir) = &seat.dir {
        s.env.insert("CLAUDE_CONFIG_DIR".into(), dir.to_string_lossy().into_owned());
        if std::mem::take(&mut s.features.chrome) {
            s.instructions = Some(match s.instructions.filter(|i| !i.is_empty()) {
                Some(i) => format!("{i}\n\n{NO_CHROME}"),
                None => NO_CHROME.into(),
            });
        }
    }
    s
}

/// What Claude is told when it goes on with another account.
fn go_on(why: Why, lost_chrome: bool) -> String {
    let what = if why == Why::Limit { "The Claude account this conversation ran on reached its usage limit" } else { "The Claude account this conversation ran on was signed out" };
    let chrome = if lost_chrome { " Claude in Chrome isn't available from here on: if a step needs a browser, use a board browser if one fits, otherwise tell the user and wait." } else { "" };
    let text = format!("{what}, so the board moved it to another account of the user's. Files and the conversation are as they were; commands you had running in the background were stopped.{chrome} Slack, mail and calendar come with the account, so they may now belong to someone else: before the next message you send or the next look-up of the user's own things there, check again whose account it is. Carry on where you stopped: finish what you were doing or answer the last message. The user already sees that the account changed, so don't mention it unless a message would carry someone else's name or you can't look something up.");
    crate::prompts::js::context("Board: the Claude account changed; carry on", &text, &[(crate::sessions::markers::HIDDEN_ATTR, MOVED.into())])
}

/// Why the run's last turn ended, when that was its account's doing and nobody took over.
fn ended_by(events: &[Value]) -> Option<(Why, Option<f64>, String)> {
    let last = events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result"))?;
    let (why, text) = runner::cut_by(last)?;
    let reset = events.iter().rev().take(20).find_map(runner::reset_of);
    Some((why, reset, text))
}

/// Tells what was kept back: the run ends the way it would with one account.
fn tell_all(cut: Cut, opts: &mut RunOptions, events: &mut Vec<Value>) {
    for e in cut.held {
        events.push(e.clone());
        (opts.on_event)(&e);
    }
}

pub async fn run(bin: String, setup: RunSetup, watch: RunWatch, pool: Arc<Pool>, ctl: Arc<Ctl>) -> RunOutput {
    let mut temp = None;
    let out = moves(bin, setup, watch, &pool, &ctl, &mut temp).await;
    ctl.shared.lock().open = false;
    if let Some(t) = temp {
        t.finish().await;
    }
    out
}

async fn moves(bin: String, setup: RunSetup, watch: RunWatch, pool: &Arc<Pool>, ctl: &Arc<Ctl>, temp: &mut Option<crate::runs::run_temp::RunTemp>) -> RunOutput {
    let mut seat = pool.seat().await;
    let mut setup = setup;
    let mut opts = super::options(&bin, &on_seat(&setup, &seat), watch);
    let mut events: Vec<Value> = Vec::new();
    let mut spent = 0.0;
    let mut own_first = false;
    // The limit that made the run move, while nobody has done any work since.
    let mut limit: Option<Cut> = None;
    for n in 0.. {
        let may_move = n < MAX_MOVES && !setup.stay_on_account && !setup.prompt_is_command;
        let (p, id) = (pool.clone(), seat.id.clone());
        // Kept back also when this account turns out to be signed out right after a move for a limit (below).
        let rests = limit.is_some();
        opts.hop = Some(Hop { can: Box::new(move |why| may_move && (p.has_next(&id, why, now_ms()) || rests && why == Why::SignedOut)), own_first, spent });
        let leg = runner::leg(opts, ctl, temp).await;
        opts = leg.opts;
        spent += leg.cost;
        let mut out = leg.out;
        if out.events.iter().any(|e| e.get("type").and_then(Value::as_str) == Some("assistant")) {
            limit = None;
        }
        events.append(&mut out.events);
        let end = |events: Vec<Value>| RunOutput { code: out.code, stderr: out.stderr.clone(), events };

        let hit = match &leg.cut {
            Some(c) => Some((c.why, c.reset, c.message.clone())),
            None => ended_by(&events),
        };
        let at = now_ms();
        if let Some((why, reset, message)) = hit {
            let (p, id) = (pool.clone(), seat.id.clone());
            let _ = tokio::task::spawn_blocking(move || p.ran_out(&id, why, reset, &message, at)).await;
        }
        let Some(cut) = leg.cut else { return end(events) };
        let stopped = || ctl.stopped.load(Ordering::SeqCst);
        let next = if stopped() { None } else { pool.seat_after(&seat.id, cut.why).await };
        let Some(next) = next.filter(|_| !stopped()) else {
            // Moved for a limit, and the account it moved to turned out to be signed out: the run rests for the limit,
            // it didn't fail.
            let cut = if cut.why == Why::SignedOut { limit.take().unwrap_or(cut) } else { cut };
            tell_all(cut, &mut opts, &mut events);
            return end(events);
        };

        let line = pool.moved_line(cut.why, at, &next.id);
        let ev = json!({ "type": "system", "subtype": ACCOUNT_EVENT, "text": line, "at": ckanban_core::time::iso(at) });
        events.push(ev.clone());
        (opts.on_event)(&ev);

        // The same conversation goes on; one Claude Code hadn't saved yet starts over with its first message.
        let saved = match setup.conversation.clone() {
            Some(Conversation::New(id) | Conversation::Resume(id)) => tokio::task::spawn_blocking(move || super::saved_conversation(&id).then_some(id)).await.ok().flatten(),
            None => None,
        };
        let why = cut.why;
        let mut unread = cut.unread.clone();
        limit = if why == Why::Limit { Some(cut) } else { limit.take() };
        let first = match saved {
            Some(id) => {
                setup.conversation = Some(Conversation::Resume(id));
                own_first = true;
                Some(go_on(why, setup.features.chrome && seat.is_main() && !next.is_main()))
            }
            None => {
                own_first = false;
                if unread.first() == setup.prompt.as_ref() {
                    unread.remove(0);
                }
                setup.prompt.clone()
            }
        };
        {
            let mut g = ctl.shared.lock();
            g.open = true;
            for text in unread.into_iter().rev() {
                g.queue.push_front(Cmd::Write { text, local: false });
            }
        }
        // The old account is free again only now, so it couldn't be removed under the run.
        seat = next;
        let (args, env) = super::command_line(&on_seat(&setup, &seat));
        (opts.args, opts.env, opts.input) = (args, env, first);
    }
    unreachable!("a run without a move left ends above")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Slack, mail and calendar come with the account: an AI that already looked whose name its messages carry must
    /// look again, also before it looks up the user's own things, and may say so although the change itself needs no word.
    #[test]
    fn a_moved_run_hears_that_its_messages_and_look_ups_may_be_someone_elses() {
        for why in [Why::Limit, Why::SignedOut] {
            for lost_chrome in [false, true] {
                let text = go_on(why, lost_chrome);
                for words in ["Slack, mail and calendar", "may now belong to someone else", "before the next message you send or the next look-up of the user's own things", "check again whose account it is", "unless a message would carry someone else's name or you can't look something up"] {
                    assert_eq!(text.matches(words).count(), 1, "{words}: {text}");
                }
            }
        }
    }
}

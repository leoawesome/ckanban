//! A run with several Claude accounts signed in (`ckanban_core::claude_accounts`): it starts on the account in use, and
//! when that one reaches its limit (or turns out to be signed out) it goes on in the same conversation with the next.
//!
//! Every Claude run goes through here (tickets, visitors, meetings, quick chats, schedules), so none of them needs to
//! know about accounts: the run stays one `RunHandle`, messages sent in between wait for the next process, and the limit
//! is told only when nobody can take over. What a caller does get is one event, `ACCOUNT_EVENT`, whose `text` is the
//! line for its chat.
//!
//! While "Use extra credit" is off, a run that goes on with paid credit past the plan's limit is stopped here, also with
//! one account, and ends with Claude Code's own kind of limit message (`limit_result`): another account goes on, or the
//! work rests until the reset like at any limit. Nor does a run start on an account known to be full.
//!
//! A person's own Chrome is paired with the main account (Claude Code can't be asked which one it is), so a run on
//! another account goes without Claude in Chrome and is told so.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use ckanban_core::claude_accounts::{self, Pool, Seat, Why};
use ckanban_core::time::now_ms;
use serde_json::{Value, json};

use super::runner::{self, Credit, Cut, Hop, RunOptions};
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

/// Claude Code's own words at a limit. `name`: "session", "weekly", "Opus" or "usage".
pub(super) fn limit_words(pool: &Pool, name: &str, reset: Option<f64>, now: f64) -> String {
    let when = reset.map(|r| format!(" · resets {}", pool.clock(r, now))).unwrap_or_default();
    format!("You've hit your {name} limit{when}")
}

/// The end of a run that extra credit may not carry on, in the shape and words Claude Code itself uses at a limit.
/// `reset` (epoch ms) goes along in `ckanban_limit`, so nobody has to read it out of the text. A run that never started
/// has only this event: no conversation began, and messages wait unread.
fn limit_result(pool: &Pool, name: &str, reset: Option<f64>, now: f64) -> Value {
    json!({
        "type": "result", "subtype": "success", "is_error": true, "api_error_status": 429, "result": limit_words(pool, name, reset, now),
        "ckanban_limit": { "resetsAt": reset },
    })
}

/// The reset of a limit the board itself ended the run for: Some(None) when it isn't known.
pub fn own_limit(events: &[Value]) -> Option<Option<f64>> {
    let last = events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result"))?;
    last.get("ckanban_limit").map(|l| l.get("resetsAt").and_then(Value::as_f64))
}

/// The run never reached Claude: its account was known to be full, so what it was given wasn't read.
pub fn never_started(events: &[Value]) -> bool {
    events.len() == 1 && own_limit(events).is_some()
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

/// Keeps what ended work on account `id`, as Claude Code's own `message` says it. While extra credit is off, a limit of
/// one model ("You've hit your Opus limit") is kept as that model's. Blocking, short.
pub(super) fn note_limit(pool: &Pool, id: &str, why: Why, reset: Option<f64>, message: &str, now: f64) {
    match claude_accounts::model_in(message).filter(|_| why == Why::Limit && !pool.credit()) {
        Some(m) => pool.model_ran_out(id, m, reset.or_else(|| Some(pool.reset_in(message, now))), now),
        None => pool.ran_out(id, why, reset, message, now),
    }
}

/// The model work runs on: the one it names, else Claude Code's default, from its settings or as the last run without
/// one said it. "": nobody knows yet. Blocking.
fn model_of(named: Option<&str>) -> String {
    let known = |m: &String| claude_accounts::model_in(m).is_some();
    let named = named.map(str::to_string).filter(known);
    named.or_else(|| super::install::claude_default_model(&super::install::Dirs::default()).filter(known)).or_else(|| claude_accounts::pool()?.default_model()).unwrap_or_default()
}

/// The model a run says it started with.
fn started_on(events: &[Value]) -> Option<&str> {
    let init = events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("system") && e.get("subtype").and_then(Value::as_str) == Some("init"))?;
    init.get("model").and_then(Value::as_str).filter(|m| claude_accounts::model_in(m).is_some())
}

/// Until when work on `model` (None: Claude Code's default) waits for that model's own limit, while Claude's other work
/// goes on. Blocking.
pub fn model_wait(model: Option<&str>) -> Option<f64> {
    claude_accounts::model_full_until(Some(&model_of(model)), now_ms())
}

/// Keeps what a run found out about its account's limit, a limit of one model as that model's. One that can't be told
/// apart counts for the whole account: better to wait than to pay.
pub(super) async fn keep_credit(pool: &Arc<Pool>, id: &str, credit: &Credit, model: Option<&str>, now: f64) {
    let (p, id, c) = (pool.clone(), id.to_string(), credit.clone());
    let own = c.model.clone().map(|m| if m.is_empty() { model.unwrap_or("").to_string() } else { m });
    let _ = tokio::task::spawn_blocking(move || match own {
        Some(m) if claude_accounts::model_in(&m).is_some() => p.model_ran_out(&id, &m, c.reset, now),
        _ => p.ran_out(&id, Why::Limit, c.reset, "", now),
    })
    .await;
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
    // A key, a token or its own folder may decide who the run is: then it isn't moved, and its limits aren't the pool's.
    let ours = pool.on_plan(&setup.env);
    let several = ours && pool.several();
    let named = setup.model.clone();
    let mut model = tokio::task::spawn_blocking(move || model_of(named.as_deref())).await.unwrap_or_default();
    let mut seat = if several { pool.seat(Some(&model)).await } else { pool.main_seat() };
    let mut setup = setup;
    let mut opts = super::options(&bin, &on_seat(&setup, &seat), watch);
    if ours {
        let (p, id, m) = (pool.clone(), seat.id.clone(), model.clone());
        let held = tokio::task::spawn_blocking(move || {
            let now = now_ms();
            p.held_until(&id, Some(&m), now).map(|mine| p.full_until_for(Some(&m), now).unwrap_or(mine))
        });
        if let Some(until) = held.await.ok().flatten() {
            let ev = limit_result(pool, "usage", Some(until), now_ms());
            (opts.on_event)(&ev);
            return RunOutput { code: 1, stderr: String::new(), events: vec![ev] };
        }
    }
    let mut events: Vec<Value> = Vec::new();
    let mut spent = 0.0;
    let mut own_first = false;
    // The limit that made the run move, while nobody has done any work since.
    let mut limit: Option<Cut> = None;
    // Accounts this run was stopped on for credit, until when: also for a model that isn't its own (a helper's), which
    // the accounts' marks don't hold against it.
    let mut spent_out: Vec<(String, f64)> = Vec::new();
    let out_now = |l: &[(String, f64)]| l.iter().filter(|(_, u)| *u > now_ms()).map(|(i, _)| i.clone()).collect::<Vec<_>>();
    for n in 0.. {
        let may_move = several && n < MAX_MOVES && !setup.stay_on_account && !setup.prompt_is_command;
        let (p, id) = (pool.clone(), seat.id.clone());
        // Kept back also when this account turns out to be signed out right after a move for a limit (below).
        let rests = limit.is_some();
        let (m, not) = (model.clone(), out_now(&spent_out));
        opts.hop = several.then(|| Hop { can: Box::new(move |why| may_move && (p.has_next(&id, why, Some(&m), &not, now_ms()) || rests && why == Why::SignedOut)), own_first, spent });
        let p = pool.clone();
        opts.no_credit = Some(Box::new(move || !p.credit()));
        let leg = runner::leg(opts, ctl, temp).await;
        opts = leg.opts;
        spent += leg.cost;
        let mut out = leg.out;
        if out.events.iter().any(|e| e.get("type").and_then(Value::as_str) == Some("assistant")) {
            limit = None;
        }
        // A run that names no model says which one it got.
        if let Some(m) = started_on(&out.events).filter(|_| setup.model.as_deref().and_then(claude_accounts::model_in).is_none()) {
            model = m.to_string();
            pool.set_default_model(m);
        }
        events.append(&mut out.events);
        let end = |events: Vec<Value>| RunOutput { code: out.code, stderr: out.stderr.clone(), events };

        let at = now_ms();
        // Credit is noted also when the run was done by then; with the switch on nobody counts it.
        let on_credit = leg.credit.filter(|_| !pool.credit() || leg.cut.as_ref().is_some_and(|c| c.credit.is_some()));
        if let Some(c) = on_credit.as_ref().filter(|_| ours) {
            keep_credit(pool, &seat.id, c, Some(&model), at).await;
        }
        let hit = match &leg.cut {
            _ if on_credit.is_some() => None,
            Some(c) => Some((c.why, c.reset, c.message.clone())),
            None => ended_by(&events),
        };
        // With one account the marks count only while extra credit is off.
        if let Some((why, reset, message)) = hit.filter(|_| several || ours && !pool.credit()) {
            let (p, id) = (pool.clone(), seat.id.clone());
            let _ = tokio::task::spawn_blocking(move || note_limit(&p, &id, why, reset, &message, at)).await;
        }
        let Some(mut cut) = leg.cut else { return end(events) };
        // Its last word, unless another account goes on: the limit message Claude Code would have ended with.
        if let Some(c) = &cut.credit {
            spent_out.push((seat.id.clone(), c.reset.filter(|r| *r > at).unwrap_or_else(|| pool.reset_in("", at))));
            let (p, m) = (pool.clone(), model.clone());
            let until = if ours { tokio::task::spawn_blocking(move || p.full_until_for(Some(&m), at)).await.ok().flatten() } else { None };
            let ev = limit_result(pool, &c.name, until.or(c.reset), at);
            cut.message = ev["result"].as_str().unwrap_or_default().to_string();
            cut.held = vec![ev];
            out.code = 1;
        }
        let end = |events: Vec<Value>| RunOutput { code: out.code, stderr: out.stderr.clone(), events };
        let stopped = || ctl.stopped.load(Ordering::SeqCst);
        let next = if stopped() || !may_move { None } else { pool.seat_after(&seat.id, cut.why, Some(&model), &out_now(&spent_out)).await };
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

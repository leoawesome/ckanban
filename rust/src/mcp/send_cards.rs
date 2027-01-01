//! offer_message, update_message and always_ok (`tickets::send_cards`), and the check of a Slack message right before
//! a Claude run sends it (`ckanban-rs --check-send`, a PreToolUse hook set in `provider/claude/mod.rs`).

use std::process::ExitCode;
use std::time::Duration;

use serde_json::{Value, json};

use super::client::{Client, HUDDLE_AGENT_ENV, QUICK_CHAT_ENV, R, RUN_ENV, err};
use super::js::{arr, get, s, sh};
use super::{Ctx, Env, opt_str, req_str};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "offer_message" => offer(a, cx).await,
        "update_message" => update(a, cx).await,
        "always_ok" => always_ok(a, cx).await,
        _ => return None,
    })
}

/// The ticket whose own run or chat this is.
fn place<'a>(cx: &'a Ctx, tool: &str) -> R<(&'a str, &'a str)> {
    if cx.env.get(HUDDLE_AGENT_ENV).is_some() {
        return err(format!("{tool} works only for the ticket's own teammate: give @main the text and who it is for"));
    }
    match (cx.run_profile(), cx.run_ticket()) {
        (Some(slug), Some(id)) => Ok((slug, id)),
        _ => err(format!("{tool} works in a ticket's run and a ticket's chat, where the user sees the card. This session is none of those: show the user the text in your reply and ask there.")),
    }
}

/// The teammate whose chat on the Chat page this is: its cards are kept there. None: a ticket's, if any.
async fn here(cx: &Ctx) -> R<Option<&str>> {
    if cx.on_visit() {
        return err("Not shown: the user isn't in this visit or exchange. Say in your last message who it is for and the exact text: the chat where the user writes can offer it.");
    }
    Ok(if cx.on_chat_page().await { cx.home_chat() } else { None })
}

fn to_where(c: &Value) -> String {
    match sh(c, "where") {
        w if w.is_empty() => sh(c, "to"),
        w => format!("{} on {w}", sh(c, "to")),
    }
}

async fn offer(a: &Value, cx: &Ctx) -> R<String> {
    let chat = here(cx).await?;
    let c = match chat {
        Some(bot) => cx.client.chat_send_card(bot, "", a).await?,
        None => {
            let (slug, id) = place(cx, "offer_message")?;
            let r = cx.client.offer_message(slug, id, a, cx.run_env()).await?;
            get(&r, "card").cloned().unwrap_or(Value::Null)
        }
    };
    let card = sh(&c, "id");
    if s(&c, "via") == Some("always") && s(&c, "state") == Some("approved") {
        return Ok(format!(
            "Approved: the user marked status replies in this thread Always OK. Send exactly this text now, read it back and call update_message with id {card} and state sent. In your reply say in a few words that it went out."
        ));
    }
    if s(&c, "state") != Some("waiting") {
        return Ok(format!("Nothing changed on message {card}."));
    }
    Ok(format!(
        "Message {card} to {} is shown to the user with Send, Edit and Not now. Don't send it yourself: their yes comes as a message with the exact text. If nothing else is left to do, end your {}.",
        to_where(&c),
        if chat.is_some() { "reply now" } else { "turn (status questions)" }
    ))
}

async fn update(a: &Value, cx: &Ctx) -> R<String> {
    let c = match here(cx).await? {
        Some(bot) => cx.client.chat_send_card(bot, &format!("/{}/report", super::js::enc(req_str(a, "id")?)), a).await?,
        None => {
            let (slug, id) = place(cx, "update_message")?;
            let r = cx.client.update_message(slug, id, req_str(a, "id")?, a, cx.run_env()).await?;
            get(&r, "card").cloned().unwrap_or(Value::Null)
        }
    };
    let card = sh(&c, "id");
    Ok(match s(&c, "state") {
        Some("sent") if get(&c, "sentText").is_some() => {
            "Saved as sent, but the text you read back is not what the user approved; the card shows them both. If you copied it wrong, that is all; if other words went out, tell the user in one line what differs and why.".into()
        }
        Some("sent") => "Saved: the card shows the user that it went out. No need to repeat the message in your reply.".into(),
        Some("failed") => "Saved: the card shows the user that it was not sent, and why. They can press Send again.".into(),
        _ => format!("Message {card} is withdrawn; its card is closed."),
    })
}

async fn always_ok(a: &Value, cx: &Ctx) -> R<String> {
    if let Some(rule) = opt_str(a, "remove") {
        let r = cx.client.remove_always_ok(rule, cx.run_env()).await?;
        return Ok(format!("Removed: status replies to {} ask the user again.", line(&r)));
    }
    let list = cx.client.always_ok().await?;
    let rows: Vec<String> = arr(&json!({ "l": list }), "l").iter().map(|r| format!("- {} (id {})", line(r), sh(r, "id"))).collect();
    if rows.is_empty() {
        return Ok("Nothing goes out without asking the user.".into());
    }
    Ok(format!("Status replies that go out without asking the user:\n{}", rows.join("\n")))
}

fn line(r: &Value) -> String {
    match sh(r, "place") {
        p if p.is_empty() => to_where(r),
        p => format!("{}, {p}", to_where(r)),
    }
}

/// How long the check may take; after that the message goes out.
const CHECK_LIMIT: Duration = Duration::from_secs(4);

/// The hook: 2 stops the message with the words on stderr, anything else lets it go. It never prints the message.
pub fn check_main() -> ExitCode {
    let event: Value = serde_json::from_reader(std::io::stdin().lock()).unwrap_or(Value::Null);
    let env = Env::from_process();
    let Some(body) = slack_call(&event) else { return ExitCode::SUCCESS };
    let run = env.get(RUN_ENV).map(str::to_string);
    // A teammate's own chat on the Chat page keeps its cards itself.
    let chat = env.get(QUICK_CHAT_ENV).filter(|_| run.is_none()).and_then(|c| c.split_once("/home")).map(|c| c.1.to_string());
    let Some((slug, id)) = run.as_deref().and_then(|r| r.split_once('/')).or(chat.as_deref().map(|b| ("", b))) else { return ExitCode::SUCCESS };
    // A teammate visiting or in a huddle: the card is the ticket's own.
    if env.get(HUDDLE_AGENT_ENV).is_some() {
        return ExitCode::SUCCESS;
    }
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return ExitCode::SUCCESS };
    let config = std::fs::read_to_string(crate::settings::data_root().join("config.json")).ok();
    let port = crate::settings::board_port(env.get("CKANBAN_PORT"), config.as_deref());
    let client = Client::new(port, &env);
    let r = rt.block_on(async {
        tokio::time::timeout(CHECK_LIMIT, async {
            if run.is_some() { client.check_message(slug, id, &body, run.as_deref()).await } else { client.chat_send_card(id, "/check", &body).await }
        })
        .await
    });
    // Board down, too slow, or an answer that isn't clear: the board compares afterwards (`update_message`).
    let Ok(Ok(r)) = r else { return ExitCode::SUCCESS };
    if get(&r, "stopped") != Some(&Value::Bool(true)) {
        return ExitCode::SUCCESS;
    }
    let card = get(&r, "card").map(|c| sh(c, "id")).unwrap_or_default();
    eprintln!(
        "Not sent: the user approved another text for this place (message {card}). The card now asks them about your new text; their yes comes as a message. If you only meant to send the approved text, send exactly that. If this one isn't needed, call update_message with state withdrawn, and later messages here go out again."
    );
    ExitCode::from(2)
}

/// Where and what a Slack send tool is about to post, as the board's check reads it.
fn slack_call(event: &Value) -> Option<Value> {
    let input = get(event, "tool_input")?;
    let first = |keys: &[&str]| keys.iter().find_map(|k| s(input, k).filter(|v| !v.trim().is_empty())).map(str::to_string);
    let channel = first(&["channel_id", "channel"])?;
    let text = first(&["message", "text"])?;
    let mut slack = json!({ "channel": channel });
    if let Some(t) = first(&["thread_ts", "thread"]) {
        slack["thread"] = t.into();
    }
    Some(json!({ "slack": slack, "text": text }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slack_call_is_read_and_anything_else_is_let_go() {
        let e = json!({ "tool_name": "mcp__claude_ai_Slack__slack_send_message", "tool_input": { "channel_id": "C0123456789", "message": "Hi", "thread_ts": "1766480000.123456" } });
        assert_eq!(slack_call(&e), Some(json!({ "slack": { "channel": "C0123456789", "thread": "1766480000.123456" }, "text": "Hi" })));
        assert_eq!(slack_call(&json!({ "tool_input": { "message": "Hi" } })), None);
        assert_eq!(slack_call(&Value::Null), None);
    }
}

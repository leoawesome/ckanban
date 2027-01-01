//! Tickets talking to tickets (src/mcp/family-tools.ts): chat, ask, merge into main, land, send files, stop,
//! comment, delete, report a bug.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::client::{R, err};
use super::js::{self, arr, get, sh, t, trim};
use super::text::bug_report_text;
use super::{Ctx, opt_str, req_str};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "chat_ticket" => chat_ticket(a, cx).await,
        "answer_ticket" => answer_ticket(a, cx).await,
        "decide_ticket" => decide_ticket(a, cx).await,
        "go_to_board" => go_to_board(a, cx).await,
        "ask_teammate" => ask_teammate(a, cx).await,
        "ask_ticket" => ask_ticket(a, cx).await,
        "merge_into_main" => merge_into_main(a, cx).await,
        "land_milestone" => land_milestone(a, cx).await,
        "send_file" => send_file(a, cx).await,
        "stop_ticket" => stop_ticket(a, cx).await,
        "comment_ticket" => comment_ticket(a, cx).await,
        "delete_ticket" => delete_ticket(a, cx).await,
        "report_bug" => report_bug(a, cx).await,
        _ => return None,
    })
}

async fn chat_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let tk = cx.client.chat(&slug, req_str(a, "id")?, req_str(a, "message")?, cx.run_env(), cx.outside_source()).await?;
    let state = if t(&tk, "running") { format!("{} is working on it", ckanban_board::provider::ticket_ai_name(&tk)) } else { format!("Ticket is in {}", sh(&tk, "status")) };
    Ok(format!("Sent to {}. {state}; read the reply later with get_ticket or on the board.", sh(&tk, "id")))
}

/// The user's own message of this turn, passed on by the Chat page's teammate. Only the ticket goes to the board.
async fn answer_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let id = req_str(a, "id")?;
    let Some(bot) = cx.home_chat() else { return err("answer_ticket works in a teammate's chat on the Chat page, where the user types the answer") };
    let slug = cx.slug(a).await?;
    let r = cx.client.answer_ticket(bot, &slug, id).await?;
    Ok(format!("Passed the user's message on to {} (\"{}\") as their answer: {}", sh(&r, "ticketId"), sh(&r, "title"), Value::from(sh(&r, "text"))))
}

/// The teammate's own answer to a ticket's question, when the user told it to decide (`chatpage/decide.rs`).
async fn decide_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let (id, answer) = (req_str(a, "id")?, req_str(a, "answer")?);
    let slug = cx.slug(a).await?;
    // A Look around round of a teammate the user lets decide and do (`runloop/look.rs`); the board refuses any other run.
    if cx.run_ticket().is_some() {
        let r = cx.client.look_decide(&slug, id, answer).await?;
        return Ok(format!("Answered {} (\"{}\") for the user; its question is closed and it works on.", sh(&r, "ticketId"), sh(&r, "title")));
    }
    let Some(bot) = cx.home_chat() else { return err("decide_ticket works in a teammate's chat on the Chat page, or in a Look around round") };
    let r = cx.client.decide_ticket(bot, &slug, id, answer).await?;
    Ok(format!("Told {} (\"{}\") your decision; its question is closed. The ticket's history says that you decided, not the user.", sh(&r, "ticketId"), sh(&r, "title")))
}

/// A visit to another board from the Chat page (`quickchat/service/trip.rs`). The user's words go along by themselves.
async fn go_to_board(a: &Value, cx: &Ctx) -> R<String> {
    if cx.on_visit() {
        return err("You are on a visit already, or in an exchange with a teammate. Do here what this board can do, and say in your last message which other board is needed.");
    }
    let Some(bot) = cx.home_chat() else { return err("go_to_board works in a teammate's chat on the Chat page. Here, pass the other board as profile to the tools, or make a ticket there") };
    let (board, visit) = (req_str(a, "board")?, opt_str(a, "visit"));
    if t(a, "stop") {
        let r = cx.client.go_to_board(bot, &json!({ "board": board, "visit": visit, "stop": true })).await?;
        return Ok(if t(&r, "stopped") { "Stopped. No answer comes from it.".into() } else { "That visit was over already.".into() });
    }
    let r = cx.client.go_to_board(bot, &json!({ "board": board, "ask": req_str(a, "ask")?, "visit": visit })).await?;
    Ok(format!("You are on your way to \"{}\" (board {}, visit {}). When every visit of this question is over the board starts a turn for you here with what you found, and you write the answer then. Now tell the user in one short line where you are looking, and end your reply.", sh(&r, "name"), sh(&r, "board"), sh(&r, "visit")))
}

/// A message to another teammate from the Chat page, or from a visit or exchange that began there
/// (`quickchat/service/talk.rs`). Who writes is known from the pass; the user's words go along by themselves.
async fn ask_teammate(a: &Value, cx: &Ctx) -> R<String> {
    if cx.home_chat().is_none() && !cx.on_visit() {
        return err("ask_teammate works in a teammate's chat on the Chat page. Here, tag the teammate in the ticket, start a huddle, or make a ticket for it");
    }
    let exchange = opt_str(a, "exchange");
    if t(a, "stop") {
        let r = cx.client.ask_teammate(&json!({ "exchange": exchange, "stop": true })).await?;
        return Ok(if t(&r, "stopped") { "Stopped. No answer comes from it.".into() } else { "That exchange was over already.".into() });
    }
    let r = cx.client.ask_teammate(&json!({ "teammate": opt_str(a, "teammate"), "message": req_str(a, "message")?, "board": opt_str(a, "board"), "exchange": exchange })).await?;
    let sent = format!("Sent to @{} (exchange {}, on board \"{}\"). They answer beside their other work. When everybody you wrote to in this turn has answered, the board starts a turn for you here with what they said.", sh(&r, "handle"), sh(&r, "exchange"), sh(&r, "name"));
    Ok(if cx.on_visit() {
        format!("{sent} Your own answer goes out after that. Now end your reply: don't wait.")
    } else {
        format!("{sent} You write the user the answer then. Now tell the user in one short line whom you are asking, and end your reply. When you wrote on in a turn the board started and have nothing new for the user, your whole reply is NO_MESSAGE.")
    })
}

async fn ask_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let Some(me) = cx.run_ticket() else { return err("ask_ticket works inside a board run (the answer comes back to that run's ticket)") };
    let r = cx.client.ask_ticket(&slug, me, req_str(a, "id")?, req_str(a, "question")?, cx.run_env()).await?;
    Ok(sh(&r, "message"))
}

async fn merge_into_main(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let Some(me) = cx.run_ticket() else { return err("merge_into_main works inside a tool ticket's board run") };
    Ok(sh(&cx.client.merge_into_main(&slug, me, cx.run_env()).await?, "message"))
}

async fn land_milestone(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let Some(me) = cx.run_ticket() else { return err("land_milestone works inside the main ticket's board run") };
    Ok(sh(&cx.client.land_milestone(&slug, me, req_str(a, "summary")?, cx.run_env()).await?, "message"))
}

/// send_file: a ticket's own run or chat posts into that ticket's chat (the ticket is the run's own, never an
/// argument); a teammate's reply on the Chat page gets the link to put in its words; elsewhere it says why and what to
/// do instead.
async fn send_file(a: &Value, cx: &Ctx) -> R<String> {
    let path = req_str(a, "path")?;
    if let (Some(slug), Some(id)) = (cx.run_profile(), cx.run_ticket()) {
        let r = cx.client.send_ticket_file(slug, id, path, cx.run_env()).await?;
        // The link line is what the chat shows (`sessions::markers::sent_file_text`): a photo inline, other files as a card.
        return Ok(format!("Posted {} ({} KB) in this ticket's chat, where the user can open it.\n{}", sh(&r, "name"), kilobytes(&r), link_line(&r)));
    }
    if let Some(bot) = cx.home_chat().filter(|_| cx.run_ticket().is_none())
        && cx.on_chat_page().await
    {
        let r = cx.client.send_chat_file(bot, path).await?;
        return Ok(format!(
            "Ready: {} ({} KB). Put this line in your reply, unchanged and on a line of its own; without it the user sees nothing:\n{}",
            sh(&r, "name"),
            kilobytes(&r),
            link_line(&r)
        ));
    }
    err(format!(
        "send_file works in a ticket's run and a ticket's chat, where the user reads what you send. This session is none of those: tell the user where the file is instead ({path})."
    ))
}

fn kilobytes(r: &Value) -> String {
    let bytes = get(r, "bytes").and_then(Value::as_f64).unwrap_or(f64::NAN);
    js::num_str((bytes / 1024.0 + 0.5).floor().max(1.0))
}

/// The board link of a file that was sent, a photo with its "!".
fn link_line(r: &Value) -> String {
    format!("{}[{}]({})", if t(r, "image") { "!" } else { "" }, sh(r, "name"), sh(r, "url"))
}

async fn stop_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    let r = cx.client.stop(&slug, id, cx.run_env()).await?;
    Ok(if t(&r, "stopped") { format!("Stopped the run on {id}.") } else { format!("{id} had no run to stop.") })
}

async fn comment_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    cx.client.comment(&slug, id, req_str(a, "text")?, cx.run_env()).await?;
    Ok(format!("Commented on {id}."))
}

async fn delete_ticket(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let id = req_str(a, "id")?;
    let cancel = match super::schedules::cancel_jobs_arg(get(a, "cancelJobs")) {
        Ok(c) => c,
        Err(m) => return err(format!("{m}. Fix it and call delete_ticket again.")),
    };
    // Looked up first: once the ticket is gone, its jobs are still there, but the answer should say which stay.
    let waiting = cx.client.waiting_jobs(&slug, &[id.to_string()]).await.unwrap_or(Value::Null);
    let r = cx.client.delete_ticket(&slug, id, cancel.as_deref(), super::js::is_true(a, "force"), cx.run_env()).await?;
    let cancelled: Vec<&Value> = arr(&r, "cancelledJobs").iter().collect();
    let gone: HashSet<String> = cancelled.iter().map(|j| sh(j, "id")).collect();
    let kept: Vec<&Value> = waiting.as_array().into_iter().flatten().filter(|j| !gone.contains(&sh(j, "id"))).collect();
    let mut out = format!("Deleted {id}.");
    let copies: Vec<&str> = arr(&r, "keptCopies").iter().filter_map(Value::as_str).collect();
    if !copies.is_empty() {
        out.push_str(&format!(" Kept, because it has changes that aren't saved: {}.", copies.join(", ")));
    }
    if !cancelled.is_empty() {
        out.push_str(&format!(" Cancelled {} as asked: {}.", super::schedules::jobs_count(cancelled.len()), super::schedules::jobs_names(&cancelled)));
    }
    if !kept.is_empty() {
        out.push_str(&format!(
            " {} it scheduled {}: {}. To stop one, call cancel_job.",
            super::schedules::jobs_count(kept.len()),
            if kept.len() == 1 { "stays scheduled and runs at its time" } else { "stay scheduled and run at their time" },
            super::schedules::jobs_names(&kept)
        ));
    }
    Ok(out)
}

async fn report_bug(a: &Value, cx: &Ctx) -> R<String> {
    let ticket_id = opt_str(a, "ticketId");
    let slug = match ticket_id {
        Some(_) => Some(cx.slug(a).await?),
        None => None,
    };
    // The report is public: the ticket's text and log go along only when named.
    let attach = super::js::arr(a, "attach");
    if let Some(bad) = attach.iter().find(|x| !matches!(x.as_str(), Some("ticket" | "log"))) {
        return err(format!("attach takes \"ticket\" and \"log\", not {bad}"));
    }
    let named = |k: &str| attach.iter().any(|x| x.as_str() == Some(k));
    let with_ticket = named("ticket");
    let with_log = named("log") || super::js::is_true(a, "includeLogs");
    if (with_ticket || with_log) && ticket_id.is_none() {
        return err("attach and includeLogs need ticketId: the ticket whose details or log to add");
    }
    let parts: Vec<&str> = [("ticket", with_ticket), ("log", with_log)].into_iter().filter(|p| p.1).map(|p| p.0).collect();
    let mut input = Map::new();
    input.insert("title".into(), json!(trim(req_str(a, "title")?)));
    input.insert("description".into(), json!(req_str(a, "description")?));
    if let Some(s) = slug {
        input.insert("profile".into(), json!(s));
    }
    if let Some(t) = ticket_id {
        input.insert("ticketId".into(), json!(t));
    }
    // `include` for a board from before `attach`: without it that one sends everything.
    input.insert("include".into(), json!([&["env"], parts.as_slice()].concat()));
    if !parts.is_empty() {
        input.insert("attach".into(), json!(parts));
    }
    input.insert("source".into(), json!("ai"));
    // Published can't be taken back: anything but a clear no is a preview.
    let preview = !matches!(a.get("preview"), None | Some(Value::Null | Value::Bool(false)));
    let left_out = ticket_id.is_some() && !with_ticket && !with_log;
    let text = bug_report_text(&cx.client.report_bug(&Value::Object(input), preview).await?);
    Ok(if left_out { format!("{text}\nThe ticket's details and run log were left out (attach adds them).") } else { text })
}

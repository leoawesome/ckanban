//! What the user's own buttons do: a board's settings (`update_board`), a restart (`restart_board`) and a ticket's run
//! controls (`run_control`). The board decides who may (`crate::identify`) and logs who did it.

use serde_json::{Map, Value, json};

use super::client::{R, err};
use super::js::{arr, enc, get, is_true, s, sh, t, trim};
use super::{Ctx, opt_str, req_str};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "update_board" => update_board(a, cx).await,
        "restart_board" => restart_board(a, cx).await,
        "run_control" => run_control(a, cx).await,
        _ => return None,
    })
}

/// One setting a line, `null` for one that has its default.
fn settings_text(profile: &Value, only: Option<&Map<String, Value>>) -> String {
    let rows = profile.as_object().into_iter().flatten();
    rows.filter(|(k, _)| only.is_none_or(|o| o.contains_key(*k))).map(|(k, v)| format!("- {k}: {v}")).collect::<Vec<_>>().join("\n")
}

async fn update_board(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let settings = match get(a, "settings") {
        None | Some(Value::Null) => None,
        Some(Value::Object(m)) => Some(m).filter(|m| !m.is_empty()),
        Some(_) => return err("settings must be an object, e.g. { \"doneCheck\": \"npm test\" }"),
    };
    let Some(settings) = settings else {
        let all = cx.client.list_profiles().await?;
        let now = all.as_array().and_then(|l| l.iter().find(|p| s(p, "slug") == Some(slug.as_str()))).cloned().unwrap_or(Value::Null);
        return Ok(format!("Nothing changed. The settings of board {slug} now:\n{}", settings_text(&now, None)));
    };
    let known = ckanban_board::tickets::profiles::setting_names();
    let odd: Vec<&str> = settings.keys().map(String::as_str).filter(|k| !known.contains(k)).collect();
    if !odd.is_empty() {
        return err(format!("Nothing changed: a board has no setting called {}. The settings are: {}", odd.join(", "), known.join(", ")));
    }
    let r = cx.client.update_board(&slug, &Value::Object(settings.clone()), cx.run_env()).await?;
    let now = settings_text(&r, Some(settings));
    Ok(format!("Changed the settings of board {slug}, for every later run there:\n{}", if now.is_empty() { "- as asked" } else { &now }))
}

async fn restart_board(a: &Value, cx: &Ctx) -> R<String> {
    if !is_true(a, "now") {
        let r = cx.client.restart(false, false, cx.run_env()).await?;
        let n = get(&r, "running").and_then(Value::as_u64).unwrap_or(0);
        return Ok(if n == 0 {
            "The board restarts now: nothing runs.".into()
        } else {
            format!("The board restarts by itself once nothing runs ({n} {} now, this one included). New work keeps starting meanwhile.", if n == 1 { "run is active" } else { "runs are active" })
        });
    }
    let r = cx.client.restart(true, is_true(a, "again"), cx.run_env()).await?;
    Ok(cut_off_text(&r))
}

/// What an immediate restart cut off, by name, and what won't go on by itself.
fn cut_off_text(r: &Value) -> String {
    use ckanban_board::runloop::restart_asked::cut_line;
    let cut = arr(r, "cutOff");
    if cut.is_empty() {
        return "Restarting the board now. It cut off nothing.".into();
    }
    let lines = |on: bool| cut.iter().filter(|c| (c["carriesOn"] != false) == on).map(|c| format!("- {}", cut_line(c))).collect::<Vec<_>>();
    let (on, over) = (lines(true), lines(false));
    let mut out = "Restarting the board now.".to_string();
    if !on.is_empty() {
        out.push_str(&format!(" Cut off, and carrying on after the restart (this one too, if it is listed):\n{}", on.join("\n")));
    }
    if !over.is_empty() {
        out.push_str(&format!("{}Cut off for good; ask again after the restart if it is still needed:\n{}", if on.is_empty() { " " } else { "\n" }, over.join("\n")));
    }
    out
}

/// The actions of `run_control`, in the order its refusal lists them.
const ACTIONS: [&str; 19] = [
    "done_anyway", "retry_check", "merge_pr", "fix_pr_conflicts", "fix_pr_checks", "undo_run", "redo_run", "stall_stop", "stall_wait", "stall_restart",
    "continue_after_limit", "hand_over", "undo_hand_over", "fresh_chat", "list_messages", "edit_message", "send_message", "drop_message", "auto_continue",
];

async fn run_control(a: &Value, cx: &Ctx) -> R<String> {
    let action = req_str(a, "action")?;
    if !ACTIONS.contains(&action) {
        return err(format!("action must be one of: {}", ACTIONS.join(", ")));
    }
    let slug = cx.slug(a).await?;
    let id = match opt_str(a, "id").map(trim).or(cx.run_ticket()) {
        Some(id) => id.to_string(),
        None => return err("id is required outside a board run"),
    };
    let id = id.as_str();
    let run = cx.run_env();
    let post = async |path: &str, body: Value| cx.client.on_ticket("POST", &slug, id, path, &body, run).await;
    let message = || req_str(a, "message").map(|m| format!("queued/{}", enc(trim(m))));
    Ok(match action {
        "done_anyway" => {
            post("done-check", json!({ "action": "override" })).await?;
            format!("Marked {id} done without its done check.")
        }
        "retry_check" => {
            post("done-check", json!({ "action": "retry" })).await?;
            format!("The done check of {id} runs again.")
        }
        "merge_pr" => {
            post("pr/merge", json!({})).await?;
            format!("Merged the pull request of {id}.")
        }
        "fix_pr_conflicts" => {
            post("pr/resolve-conflicts", json!({})).await?;
            format!("Sent the pull request's conflicts to {id} to solve.")
        }
        "fix_pr_checks" => {
            post("pr/send-failures", json!({})).await?;
            format!("Sent the pull request's failed checks to {id} to fix.")
        }
        "undo_run" | "redo_run" => {
            let redo = action == "redo_run";
            let list = cx.client.on_ticket("GET", &slug, id, "run-undo", &Value::Null, run).await?;
            let undo = match opt_str(a, "run").map(trim) {
                Some(r) => r.to_string(),
                // Oldest first: the last one in that state.
                None => match arr(&list, "runs").iter().rev().find(|r| s(r, "state") == Some(if redo { "undone" } else { "ready" })) {
                    Some(r) => sh(r, "id"),
                    None => return err(format!("{id} has no run to {} (the board keeps a folder without version history for this).", if redo { "put back" } else { "undo" })),
                },
            };
            post(&format!("run-undo/{}/{}", enc(&undo), if redo { "redo" } else { "undo" }), json!({})).await?;
            let task = arr(&list, "runs").iter().find(|r| s(r, "id") == Some(undo.as_str())).and_then(|r| r.get("task")).map(|t| sh(t, "title"));
            match task {
                Some(t) => format!("{} the task \"{t}\" in {id}.", if redo { "Put back the work of" } else { "Undid the file changes of" }),
                None => format!("{} run {undo} of {id}.", if redo { "Put back" } else { "Undid the file changes of" }),
            }
        }
        "stall_stop" | "stall_wait" | "stall_restart" => {
            let what = &action["stall_".len()..];
            post("stall", json!({ "action": what })).await?;
            format!("{} the quiet run of {id}.", match what {
                "stop" => "Stopped",
                "wait" => "Left alone",
                _ => "Restarted",
            })
        }
        "continue_after_limit" => {
            post("limit", json!({ "action": "continue" })).await?;
            format!("{id} carries on after its usage limit.")
        }
        "auto_continue" => {
            let on = super::js::bool_of(a, "on").unwrap_or(true);
            post("limit", json!({ "auto": on })).await?;
            format!("{id} {} by itself when its usage limit resets.", if on { "carries on" } else { "no longer carries on" })
        }
        "hand_over" => {
            let who = req_str(a, "teammate")?;
            post("desk/carry", json!({ "who": trim(who).trim_start_matches('@') })).await?;
            format!("Handed {id} over to {who}, who starts with a summary of the chat so far.")
        }
        "undo_hand_over" => {
            post("desk/undo", json!({})).await?;
            format!("The one before is back on {id}, with its own chat.")
        }
        "fresh_chat" => {
            post("fresh-chat", json!({})).await?;
            format!("The next run of {id} starts a fresh chat; the old one stays readable.")
        }
        "list_messages" => {
            let tk = cx.client.get_ticket(&slug, id).await?;
            let q = arr(&tk, "queued");
            if q.is_empty() {
                return Ok(format!("No message waits on {id}."));
            }
            let line = |m: &Value| format!("- {}{}: {}", sh(m, "id"), if t(m, "state") { format!(" [{}]", sh(m, "state")) } else { String::new() }, sh(m, "text"));
            format!("Messages waiting on {id}:\n{}", q.iter().map(line).collect::<Vec<_>>().join("\n"))
        }
        "edit_message" => {
            let text = req_str(a, "text")?;
            cx.client.on_ticket("PATCH", &slug, id, &message()?, &json!({ "text": text }), run).await?;
            format!("Changed the waiting message on {id}.")
        }
        "send_message" => {
            post(&message()?, json!({})).await?;
            format!("Sent the waiting message to {id} now.")
        }
        _ => {
            cx.client.on_ticket("DELETE", &slug, id, &message()?, &json!({}), run).await?;
            format!("Took the waiting message on {id} back.")
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restart_at_once_names_what_it_cut_off() {
        assert!(cut_off_text(&json!({ "running": 0, "cutOff": [] })).contains("cut off nothing"));
        let two = cut_off_text(&json!({ "cutOff": [{ "board": "b", "id": "t_1", "title": "One" }, { "board": "c", "id": "t_2", "title": "Two" }] }));
        assert!(two.contains("carrying on after the restart") && two.contains("- t_1 (\"One\") on board b") && two.contains("- t_2 (\"Two\") on board c"), "{two}");
    }

    #[test]
    fn settings_show_only_what_was_asked() {
        let p = json!({ "slug": "b", "doneCheck": "npm test", "stallMinutes": 10 });
        let only = json!({ "doneCheck": "x" });
        assert_eq!(settings_text(&p, only.as_object()), "- doneCheck: \"npm test\"");
        assert_eq!(settings_text(&p, None).lines().count(), 3);
    }
}

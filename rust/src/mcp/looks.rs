//! install_look: puts a look a run wrote into the looks folder (contracts/looks.md "Asking Claude for a look"), with
//! every check of `crate::looks::install`. Inside a board run the look comes only from the run's own
//! `outputs/look/` folder, and only for its own look ticket (`crate::looks::who`); in the user's own Claude session
//! `from` names the folder; chats and helpers the board started can't install.

use serde_json::Value;

use super::client::{HUDDLE_AGENT_ENV, R, err};
use super::{Ctx, opt_str, req_str};
use crate::looks::who;

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "install_look" => install_look(a, cx).await,
        _ => return None,
    })
}

async fn install_look(a: &Value, cx: &Ctx) -> R<String> {
    if cx.env.get(HUDDLE_AGENT_ENV).is_some() {
        return err("install_look is for the ticket's own run, not huddle helpers");
    }
    let id = req_str(a, "id")?.trim().to_string();
    let replace = matches!(a.get("replace"), Some(Value::Bool(true)));
    let root = crate::settings::data_root();
    let run = cx.run_profile().zip(cx.run_ticket()).map(|(b, t)| (b.to_string(), t.to_string()));
    let from = if let Some((board, ticket)) = &run {
        if opt_str(a, "from").is_some() {
            return err("inside a board run the look comes only from your own outputs folder: write look.json and index.html into <your outputs folder>/look/ and call install_look without from");
        }
        match who::run_look(&root, board, ticket, &id, replace) {
            Ok(dir) => dir,
            Err(e) => return err(format!("Nothing was installed: {e}")),
        }
    } else if cx.outside_source().is_none() {
        // Quick chats, the front desk, ask_ticket answers and remote agents: not the user's own session.
        return err(format!("Nothing was installed: {}", who::BOARD_REFUSAL));
    } else {
        match opt_str(a, "from") {
            Some(f) if std::path::Path::new(f).is_absolute() => std::path::PathBuf::from(f),
            Some(_) => return err("from must be the look folder's full path"),
            None => return err("from is required outside a board run: the full path of the folder holding look.json and index.html"),
        }
    };
    let done = tokio::task::spawn_blocking(move || {
        let files = crate::looks::install::read_source(&from)?;
        let done = crate::looks::install::put(&root, &id, &files, replace)?;
        // The run's ticket notes what it put in place, so it may improve its own look later (who::MARK).
        if let Some((board, ticket)) = &run {
            who::remember(&root, board, ticket, &done.id);
        }
        Ok::<_, crate::looks::Problem>(done)
    })
    .await
    .map_err(|_| super::client::Fail::Msg("the install stopped unexpectedly".into()))?;
    match done {
        Ok(i) => Ok(format!(
            "{} the look \"{}\" (kit {}) as {}/looks/{}/. It shows under Yours in the board's Looks list; press Use to see it.",
            if i.replaced { "Replaced" } else { "Installed" },
            i.name,
            i.kit,
            crate::settings::data_root().display(),
            i.id
        )),
        Err(p) => err(format!("Nothing was installed: {}", p.text)),
    }
}

#[cfg(test)]
mod tests {
    use super::super::client;

    /// `who` keeps its own copy of the board's variable names (the client module is private to mcp).
    #[test]
    fn who_knows_every_board_variable() {
        let want = [client::RUN_ENV, client::QUICK_CHAT_ENV, client::FRONT_DESK_ENV, client::HUDDLE_AGENT_ENV, super::super::OUTPUT_DIR_ENV, client::ASK_ENV];
        assert_eq!(crate::looks::who::BOARD_ENVS, want);
        assert_eq!(crate::looks::who::RUN_ENV, client::RUN_ENV);
    }
}

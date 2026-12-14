//! install_look: puts a look a run wrote into the looks folder (contracts/looks.md "Asking Claude for a look"), with
//! every check of `crate::looks::install`. Inside a board run the look comes only from the run's own
//! `outputs/look/` folder; outside the board (the user's own Claude session) `from` names the folder.

use serde_json::Value;

use super::client::{HUDDLE_AGENT_ENV, R, err};
use super::{Ctx, opt_str, req_str};

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "install_look" => install_look(a, cx).await,
        _ => return None,
    })
}

/// A board or ticket name from the run's variable: plain characters only, so the path stays in the data folder.
fn plain(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

async fn install_look(a: &Value, cx: &Ctx) -> R<String> {
    if cx.env.get(HUDDLE_AGENT_ENV).is_some() {
        return err("install_look is for the ticket's own run, not huddle helpers");
    }
    let id = req_str(a, "id")?.trim().to_string();
    let replace = matches!(a.get("replace"), Some(Value::Bool(true)));
    let root = crate::settings::data_root();
    let from = match (cx.run_profile(), cx.run_ticket()) {
        (Some(board), Some(ticket)) => {
            if opt_str(a, "from").is_some() {
                return err("inside a board run the look comes only from your own outputs folder: write look.json and index.html into <your outputs folder>/look/ and call install_look without from");
            }
            if !plain(board) || !plain(ticket) {
                return err("this run's ticket can't be found");
            }
            root.join("profiles").join(board).join("tickets").join(ticket).join("outputs").join("look")
        }
        _ => match opt_str(a, "from") {
            Some(f) if std::path::Path::new(f).is_absolute() => std::path::PathBuf::from(f),
            Some(_) => return err("from must be the look folder's full path"),
            None => return err("from is required outside a board run: the full path of the folder holding look.json and index.html"),
        },
    };
    let done = tokio::task::spawn_blocking(move || {
        let files = crate::looks::install::read_source(&from)?;
        crate::looks::install::put(&root, &id, &files, replace)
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

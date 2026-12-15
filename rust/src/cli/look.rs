//! `ckanban look install <folder> --id <id> [--replace]` (contracts/cli.md): puts a look the user (or their own
//! Claude) wrote into the looks folder, with every check of `crate::looks::install`. No HTTP and no daemon: the Looks
//! list reads the folder each time it opens. Inside a board run it follows the same rules as the MCP tool
//! `install_look` (`crate::looks::who`): only the run's own look, from its own `outputs/look/` folder; chats and
//! helpers the board started can't install. The user's own terminal installs any folder.

const USAGE: &str = "usage: ckanban look install <folder> --id <id> [--replace]";

pub fn run(rest: &[String]) -> u8 {
    if rest.first().map(String::as_str) != Some("install") {
        eprintln!("{USAGE}");
        return 1;
    }
    let mut folder: Option<&str> = None;
    let mut id: Option<&str> = None;
    let mut replace = false;
    let mut i = 1;
    while i < rest.len() {
        match rest[i].as_str() {
            "--id" => {
                id = rest.get(i + 1).map(String::as_str);
                i += 1;
            }
            "--replace" => replace = true,
            a if folder.is_none() && !a.starts_with("--") => folder = Some(a),
            _ => {
                eprintln!("{USAGE}");
                return 1;
            }
        }
        i += 1;
    }
    let (Some(folder), Some(id)) = (folder, id) else {
        eprintln!("{USAGE}");
        return 1;
    };
    let from = std::path::absolute(folder).unwrap_or_else(|_| folder.into());
    let root = crate::settings::data_root();
    let from = match where_from(&root, from, id, replace) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("Nothing was installed: {e}");
            return 1;
        }
    };
    let done = crate::looks::install::read_source(&from).and_then(|files| crate::looks::install::put(&root, id, &files, replace));
    // A board run's ticket notes what it put in place, so it may improve its own look later (who::MARK).
    if let (Ok(i), crate::looks::who::Caller::Run { board, ticket }) = (&done, crate::looks::who::caller(|k| std::env::var(k).ok())) {
        crate::looks::who::remember(&root, &board, &ticket, &i.id);
    }
    match done {
        Ok(i) => {
            super::out(&format!(
                "{} the look \"{}\" (kit {}) in {}. Open the board's Looks list and press Use.",
                if i.replaced { "Replaced" } else { "Installed" },
                i.name,
                i.kit,
                crate::looks::folder(&root).join(&i.id).display()
            ));
            0
        }
        Err(p) => {
            eprintln!("Nothing was installed: {}", p.text);
            1
        }
    }
}

/// The folder to install from, after `who`'s rules for whoever runs this command.
fn where_from(root: &std::path::Path, from: std::path::PathBuf, id: &str, replace: bool) -> Result<std::path::PathBuf, String> {
    use crate::looks::who::{self, Caller};
    match who::caller(|k| std::env::var(k).ok()) {
        Caller::Outside => Ok(from),
        Caller::Board => Err(who::BOARD_REFUSAL.into()),
        Caller::Run { board, ticket } => {
            let own = who::run_look(root, &board, &ticket, id, replace)?;
            // The same folder, however it is spelled (a linked home folder, say); the install then reads `own`.
            let same = from == own || matches!((std::fs::canonicalize(&from), std::fs::canonicalize(&own)), (Ok(a), Ok(b)) if a == b);
            if !same {
                return Err(format!("inside a board run the look comes only from your own outputs folder: write look.json and index.html into {} and install from there", own.display()));
            }
            Ok(own)
        }
    }
}

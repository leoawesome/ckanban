//! `ckanban look install <folder> --id <id> [--replace]` (contracts/cli.md): puts a look the user (or their own
//! Claude) wrote into the looks folder, with every check of `crate::looks::install`. No HTTP and no daemon: the Looks
//! list reads the folder each time it opens.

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
    let done = crate::looks::install::read_source(&from).and_then(|files| crate::looks::install::put(&root, id, &files, replace));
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

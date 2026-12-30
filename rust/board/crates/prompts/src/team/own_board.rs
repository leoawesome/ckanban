//! A teammate's own board: where work goes that fits no board of the user ("CTO's board"). A board like any other, with
//! `ofTeammate` (the teammate's permanent id) in its `profile.json`. Only the board is hidden (`DataDir::user_boards`):
//! its tickets are in the Chat page, the Inbox and search as everybody's.
//!
//! Its slug is made from the id, so there is at most one, an AI can name it before it is there, and a request that names
//! it can make it (`rust/src/board_mode.rs`). Its folder is a plain one, `<data>/teammate-boards/<slug>`: apart from
//! `bots-v1/`, which holds the teammate's instructions and goes with it. Nobody deletes, renames or moves it (`refusal`).

use std::io;
use std::path::{Path, PathBuf};

use ckanban_core::DataDir;
use ckanban_core::home::Profile;
use ckanban_core::record::JsonRecord;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::ai_rows::{PROFILE_WRITES, save_profile_changes};
use super::bots::Store;

const PREFIX: &str = "teammate-";

/// One is made at a time, so two requests at once don't make it twice.
static MAKING: Mutex<()> = Mutex::new(());

pub fn slug_of(bot: &str) -> String {
    format!("{PREFIX}{bot}")
}

/// The teammate whose own board has this slug, there or not. Longer than any slug the user's own boards get
/// (`tickets/profiles.rs` cuts a name at 40 characters), so none of those is ever taken for one.
pub fn bot_of(slug: &str) -> Option<&str> {
    slug.strip_prefix(PREFIX).filter(|b| b.len() == 32 && b.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
}

pub fn name_for(label: &str) -> String {
    format!("{label}'s board")
}

fn folder(root: &Path, slug: &str) -> PathBuf {
    root.join("teammate-boards").join(slug)
}

fn file(data: &DataDir, slug: &str) -> PathBuf {
    data.profile_dir(slug).join("profile.json")
}

/// The teammate's own board with its folder, made now when it isn't there; and whether it was (then the caller tells
/// the pages, `profile.updated`). None: there is no such teammate, and no tickets of one that was deleted either. Blocking.
pub fn ensure(root: &Path, bot: &str) -> io::Result<Option<(Map<String, Value>, bool)>> {
    let data = DataDir::new(root.to_path_buf());
    let slug = slug_of(bot);
    let _l = MAKING.lock();
    if let Some(p) = data.profile(&slug) {
        std::fs::create_dir_all(p.record.str("path").map_or_else(|| folder(root, &slug), PathBuf::from))?;
        return Ok(Some((p.record.0, false)));
    }
    // There but not readable: never written over.
    if file(&data, &slug).try_exists()? {
        return Err(io::Error::other(format!("{} can't be read", file(&data, &slug).display())));
    }
    let name = match Store::new(root).labels()?.remove(bot) {
        Some(label) => name_for(&label),
        // A deleted teammate's, whose record was lost: its tickets stay in reach.
        None if data.profile_dir(&slug).join("tickets").is_dir() => name_for("A former teammate"),
        None => return Ok(None),
    };
    let path = folder(root, &slug);
    std::fs::create_dir_all(&path)?;
    std::fs::create_dir_all(data.profile_dir(&slug))?;
    let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
    let Value::Object(p) = json!({
        "name": name, "slug": slug, "path": path, "baseBranch": "", "model": null, "ofTeammate": bot, "workspace": "folder", "createdAt": now,
    }) else {
        unreachable!("an object")
    };
    let _p = PROFILE_WRITES.lock();
    Profile { record: JsonRecord(p.clone()) }.save(&data)?;
    Ok(Some((p, true)))
}

/// At the start and when the teammates changed: each own board has its folder, its record (when only its tickets are left)
/// and its teammate's name of now. A deleted teammate's keeps its last name. The boards that changed. One that can't be
/// read or saved is logged and doesn't hold up the others. Blocking: a small file per teammate that has one.
pub fn keep_up(root: &Path) -> io::Result<Vec<(String, Map<String, Value>)>> {
    let labels = Store::new(root).labels()?;
    let dirs = match std::fs::read_dir(root.join("profiles")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r?,
    };
    let slugs = dirs.flatten().filter_map(|d| d.file_name().into_string().ok());
    let mut out = Vec::new();
    for slug in slugs {
        let Some(bot) = bot_of(&slug) else { continue };
        match keep_one(root, &slug, bot, labels.get(bot).map(String::as_str)) {
            Ok(changed) => out.extend(changed.map(|p| (slug, p))),
            Err(e) => eprintln!("[board] {slug}: {e}"),
        }
    }
    Ok(out)
}

/// The board when it changed.
fn keep_one(root: &Path, slug: &str, bot: &str, label: Option<&str>) -> io::Result<Option<Map<String, Value>>> {
    let Some((was, made)) = ensure(root, bot)? else { return Ok(None) };
    let name = label.map(|l| json!(name_for(l)));
    if name.is_none() || was.get("name") == name.as_ref() {
        return Ok(made.then_some(was));
    }
    let mut next = was.clone();
    next.insert("name".into(), name.into());
    save_profile_changes(root, slug, &was, &next).map(Some).map_err(|e| io::Error::other(e.message))
}

/// Why this change of a teammate's own board is refused; None: it is another board. `what`: "deleted", "renamed"...
pub fn refusal(profile: &Map<String, Value>, what: &str) -> Option<String> {
    profile.get("ofTeammate").and_then(Value::as_str).filter(|b| !b.is_empty())?;
    let name = profile.get("name").and_then(Value::as_str).unwrap_or("This board");
    Some(format!("{name} can't be {what}: work that fits no other board always has its place there."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slug_names_its_teammate_and_nothing_else_does() {
        let id = "0123456789abcdef0123456789abcdef";
        assert_eq!(bot_of(&slug_of(id)), Some(id));
        for other in ["teammate-", "teammate-ideas", id, "teammate-0123456789ABCDEF0123456789ABCDEF", "teammate-0123456789abcdef0123456789abcdef0", "teammate-../3456789abcdef0123456789abcdef"] {
            assert_eq!(bot_of(other), None, "{other}");
        }
    }

    #[test]
    fn a_damaged_board_holds_up_no_other_and_a_deleted_teammates_tickets_stay_in_reach() {
        let dir = std::env::temp_dir().join(format!("ckanban-own-board-{}", std::process::id()));
        let of = |c: &str| dir.join("profiles").join(slug_of(&c.repeat(32)));
        std::fs::create_dir_all(of("a")).unwrap();
        std::fs::write(of("a").join("profile.json"), "{ damaged").unwrap();
        std::fs::create_dir_all(of("b").join("tickets")).unwrap();
        std::fs::create_dir_all(of("c")).unwrap();
        std::fs::create_dir_all(dir.join("bots-v1/active")).unwrap();
        std::fs::write(dir.join("bots-v1/active/index.json"), r#"{"version":1,"revision":1,"enabled":true,"upgraded":true,"bots":[]}"#).unwrap();
        let changed = keep_up(&dir).unwrap();
        assert_eq!(changed.iter().map(|(s, p)| (s.clone(), p["name"].clone())).collect::<Vec<_>>(), [(slug_of(&"b".repeat(32)), json!("A former teammate's board"))]);
        assert_eq!(std::fs::read_to_string(of("a").join("profile.json")).unwrap(), "{ damaged");
        assert!(!of("c").join("profile.json").exists(), "nobody's, and nothing in it");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

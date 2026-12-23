//! An immediate restart a run or chat asked for (`POST /api/restart/now`): kept over the restart in
//! `<data>/restart-now.json`, so the one that asked is told once that it is done and doesn't ask again, and a second
//! request soon after first hears when the last one was and what it cut off.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use ckanban_core::datafile::{Layout, to_text};
use serde_json::{Value, json};

use super::live_pass::{Live, Seat};

/// A second request within this time answers first and restarts only with `again`.
pub const AGAIN_MS: f64 = 10.0 * 60_000.0;
/// The latest requests kept, so the file stays small.
const KEEP: usize = 20;

static FILE: LazyLock<parking_lot::Mutex<()>> = LazyLock::new(Default::default);

fn path(root: &Path) -> PathBuf {
    root.join("restart-now.json")
}

/// Which seat of a ticket asked: only that one is told. A quick chat or the ticket's own run is one seat.
fn seat(s: &Seat) -> String {
    match s {
        Seat::Run => "run".into(),
        Seat::Quick => "quick".into(),
        Seat::Visitor(h) => format!("visitor {h}"),
        Seat::Huddle(h) => huddle_seat(h.split('/').next().unwrap_or(""), h.split('/').nth(1).unwrap_or("")),
    }
}

/// The seat of a teammate in a huddle.
pub fn huddle_seat(hid: &str, handle: &str) -> String {
    format!("huddle {hid}/{}", handle.trim_start_matches('@'))
}

fn load(root: &Path) -> Vec<Value> {
    std::fs::read_to_string(path(root)).ok().and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok()).unwrap_or_default()
}

fn save(root: &Path, list: &[Value]) {
    let file = path(root);
    let tmp = root.join("restart-now.json.tmp");
    let wrote = std::fs::write(&tmp, to_text(&json!(list), Layout::Compact)).and_then(|()| std::fs::rename(&tmp, &file));
    if let Err(e) = wrote {
        eprintln!("[board] can't write {}: {e}", file.display());
    }
}

/// Writes down that `live` asked for the restart that comes now, and what it cuts off.
pub fn record(root: &Path, live: &Live, cut_off: &[Value]) {
    let _g = FILE.lock();
    let mut list = load(root);
    list.push(json!({
        "at": ckanban_core::time::now_ms(), "pid": std::process::id(), "owner": live.owner(), "seat": seat(&live.seat), "cutOff": cut_off,
    }));
    let from = list.len().saturating_sub(KEEP);
    save(root, &list[from..]);
}

/// The answer to a second request of the same ticket or chat within `AGAIN_MS`; None: it may restart.
pub fn recent(root: &Path, live: &Live) -> Option<String> {
    let list = load(root);
    let last = list.iter().rev().find(|e| e["owner"] == live.owner().as_str())?;
    let ago = ckanban_core::time::now_ms() - last["at"].as_f64()?;
    (0.0..AGAIN_MS).contains(&ago).then(|| {
        format!(
            "Nothing was restarted: this ticket or chat already restarted the board at once {}, and that restart is done. It cut off {}. Check first whether you still need another one. If you do, ask again with again: true, or leave out now to restart once nothing runs",
            when(ago),
            cut_words(last["cutOff"].as_array().map(Vec::as_slice).unwrap_or_default()),
        )
    })
}

/// What the asker is told when it works again after its restart, once; None: nothing to tell.
pub fn told(root: &Path, owner: &str, seat: &str) -> Option<String> {
    // Every run start comes by here: nearly always there is no file.
    if !path(root).exists() {
        return None;
    }
    let _g = FILE.lock();
    let mut list = load(root);
    let last = list.iter_mut().rev().find(|e| e["owner"] == owner && e["seat"] == seat)?;
    if last["told"] == true || last["pid"] == std::process::id() {
        return None;
    }
    last["told"] = true.into();
    let ago = ckanban_core::time::now_ms() - last["at"].as_f64().unwrap_or_default();
    let cut = cut_words(last["cutOff"].as_array().map(Vec::as_slice).unwrap_or_default());
    save(root, &list);
    Some(format!("The restart you asked for is done: the board restarted {} and runs again. Don't ask for it again; go on with what comes after it. It cut off {cut}.", when(ago)))
}

fn when(ago_ms: f64) -> String {
    match (ago_ms / 60_000.0).round() as i64 {
        ..=0 => "less than a minute ago".into(),
        1 => "1 minute ago".into(),
        n => format!("{n} minutes ago"),
    }
}

/// One piece of work a restart cut off, as a list shows it.
pub fn cut_line(c: &Value) -> String {
    let t = |k: &str| c[k].as_str().unwrap_or("");
    let what = match t("kind") {
        "visitor" => format!("{}, visiting ", t("who")),
        "question" => "an answer to ask_ticket about ".into(),
        "quickChat" => "the quick chat ".into(),
        "huddle" => format!("@{} in a huddle of ", t("who")),
        _ => String::new(),
    };
    let after = if c["carriesOn"] == false { " (doesn't carry on by itself)" } else { "" };
    format!("{what}{} (\"{}\") on board {}{after}", t("id"), t("title"), t("board"))
}

fn cut_words(cut: &[Value]) -> String {
    if cut.is_empty() { "nothing".into() } else { cut.iter().map(cut_line).collect::<Vec<_>>().join("; ") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_one_that_asked_hears_of_it_and_once() {
        let root = std::env::temp_dir().join(format!("ck-restart-asked-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let live = Live { board: "b".into(), id: "t_1".into(), seat: Seat::Run, named: false };
        assert_eq!(recent(&root, &live), None);
        record(&root, &live, &[json!({ "kind": "visitor", "who": "Codex", "board": "b", "id": "t_2", "title": "Two", "carriesOn": false })]);
        assert_eq!(told(&root, "b/t_1", "run"), None, "the restart is still to come");
        let again = recent(&root, &live).unwrap();
        assert!(again.contains("again: true") && again.contains("Codex, visiting t_2 (\"Two\") on board b (doesn't carry on by itself)"), "{again}");
        let mut list = load(&root);
        list[0]["pid"] = json!(1);
        save(&root, &list);
        assert_eq!(told(&root, "b/t_1", "visitor maya"), None);
        assert_eq!(told(&root, "b/t_2", "run"), None);
        assert!(told(&root, "b/t_1", "run").unwrap().contains("restart you asked for is done"));
        assert_eq!(told(&root, "b/t_1", "run"), None);
        list[0]["at"] = json!(ckanban_core::time::now_ms() - AGAIN_MS - 1.0);
        save(&root, &list);
        assert_eq!(recent(&root, &live), None, "long ago");
        let _ = std::fs::remove_dir_all(&root);
    }
}

//! Look around: a teammate's own rounds over the board. Its settings (`routines.json`, written by
//! `quickchat::service::routines`), the user's standing permission for "Decide and do", the work its rounds started, and
//! every round's row (`look.activity.jsonl`, kept as long as the teammate). Everything lies in the teammate's own
//! folder. The permission is never stored with the work: a ticket carries a mark (`MARK`, `ROUND`), and `permits` holds
//! it against the settings as they are now, so switching off ends it everywhere at once.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

use chrono::{Datelike, Duration, NaiveDateTime, Timelike};
use serde_json::{Value, json};

use super::bots::Store;
use ckanban_core::atomic::atomic_write;

/// Settings without this version are older than "every teammate starts Off" (January 2027): they read as Off, once.
pub const VERSION: u64 = 2;
/// On a round's own ticket: `{bot, since}`. Server-only.
pub const ROUND: &str = "lookRound";
/// In `startedBy` of a ticket a round started or continued: `{bot, since, how, round}`. Server-only.
pub const MARK: &str = "look";
/// In a mark: its permission has ended for good (the round is over, another ticket wrote there, the place was narrowed).
pub const OVER: &str = "over";
/// On a task that was put under another ticket after it was made: it has no permission through that one. Server-only.
pub const OUT: &str = "lookOut";
/// On the schedule a round runs by: the teammate's id. Server-only.
pub const SCHEDULE: &str = "lookAround";
const ACTIVITY: &str = "look.activity.jsonl";
/// How much started work a round looks back on: weeks, also for a busy teammate.
const STARTED_KEEP: usize = 300;
pub const PAGE: usize = 20;
/// The longest instructions the box takes.
pub const INSTRUCTIONS_MAX: usize = 4000;

pub fn schedule_id(bot: &str) -> String {
    format!("look{bot}")
}

pub fn dir(root: &Path, bot: &str) -> PathBuf {
    root.join("bots-v1/active").join(bot)
}

/// Brings saved settings up to `VERSION`: Look around goes Off once, and the old names read on.
pub fn upgrade(v: &mut Value) {
    if v["v"].as_u64().unwrap_or(0) >= VERSION {
        return;
    }
    v["v"] = json!(VERSION);
    if !v["look"].is_object() {
        v["look"] = json!({});
    }
    v["look"]["enabled"] = json!(false);
    if v["look"]["cadence"] == "morning" {
        v["look"]["cadence"] = json!("day");
    }
}

/// One teammate's Look around as it is now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Look {
    pub on: bool,
    /// Decide and do; else Only suggest.
    pub act: bool,
    pub cadence: String,
    /// Day and night, every day; else weekdays from 8:00 to 20:00.
    pub all_week: bool,
    pub all_boards: bool,
    pub home: Option<String>,
    pub instructions: String,
    /// When Decide and do was switched on: work from before it was last off has no permission any more.
    pub since: String,
}

impl Look {
    pub fn from(j: &Value, home: Option<String>) -> Look {
        let s = |k: &str| j[k].as_str().unwrap_or("").to_string();
        Look {
            on: j["enabled"] == true,
            act: j["mode"] == "act",
            cadence: s("cadence"),
            all_week: j["when"] == "all",
            all_boards: match j["where"].as_str() {
                Some(w) => w == "all",
                None => home.is_none(),
            },
            home,
            instructions: s("instructions").trim().to_string(),
            since: s("since"),
        }
    }

    /// Board `slug` is in the chosen place.
    pub fn covers(&self, slug: &str) -> bool {
        self.all_boards || self.home.as_deref() == Some(slug)
    }

    /// Why it can't run although it is on.
    pub fn stuck(&self) -> Option<&'static str> {
        (!self.all_boards && self.home.is_none()).then_some("It has no home board any more. Choose where it looks.")
    }

    /// The clock times of one day, as (hour, minute).
    fn times(&self) -> Vec<(u32, u32)> {
        let every = match self.cadence.as_str() {
            "day" | "morning" => return vec![(8, 0)],
            "30m" => 30,
            "1h" => 60,
            "2h" => 120,
            _ => 240,
        };
        let (from, to) = if self.all_week { (0, 24 * 60 - 1) } else { (8 * 60, if every == 30 { 20 * 60 - 1 } else { 20 * 60 }) };
        (from..=to).step_by(every).map(|m| (m / 60, m % 60)).collect()
    }

    /// The last clock time up to `now` and the next one after it.
    pub fn slots(&self, now: NaiveDateTime) -> (Option<NaiveDateTime>, Option<NaiveDateTime>) {
        let (mut last, times) = (None, self.times());
        for d in -7..=8 {
            let date = now.date() + Duration::days(d);
            if !self.all_week && date.weekday().number_from_monday() > 5 {
                continue;
            }
            for &(h, m) in &times {
                let at = date.and_hms_opt(h, m, 0).unwrap_or(now);
                if at > now {
                    return (last, Some(at));
                }
                last = Some(at);
            }
        }
        (last, None)
    }

    /// The same times as a schedule's cron.
    pub fn cron(&self) -> String {
        let t = self.times();
        let days = if self.all_week { "*" } else { "1-5" };
        let list = |f: fn(&(u32, u32)) -> u32| {
            let mut v: Vec<u32> = t.iter().map(f).collect();
            v.sort_unstable();
            v.dedup();
            v.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
        };
        format!("{} {} * * {days}", list(|x| x.1), list(|x| x.0))
    }
}

/// The teammate's settings; None for one that is hidden, deleted or has none saved.
pub fn of(root: &Path, bot: &str) -> Option<Look> {
    if !ckanban_core::layout::is_short_id(bot) {
        return None;
    }
    let mut v: Value = serde_json::from_slice(&fs::read(dir(root, bot).join("routines.json")).ok()?).ok()?;
    upgrade(&mut v);
    let store = Store::new(root);
    store.list(None).ok()?.bots.iter().any(|b| b.id == bot).then_some(())?;
    Some(Look::from(&v["look"], store.homes().unwrap_or_default().remove(bot)))
}

/// The teammate as people read it, "@pip".
pub fn handle(root: &Path, bot: &str) -> String {
    let name = Store::new(root).list(None).ok().and_then(|r| r.bots.into_iter().find(|b| b.id == bot)).map(|b| b.profile.name);
    name.map_or_else(|| "a teammate".into(), |n| format!("@{n}"))
}

/// The teammate's settings when `mark` (`ROUND` or `MARK`) still has the user's permission to act on board `slug`
/// without asking: Decide and do is on, was on all the time since, and looks at that board.
pub fn permits(root: &Path, slug: &str, mark: &Value) -> Option<Look> {
    let l = of(root, mark["bot"].as_str()?)?;
    (l.on && l.act && !l.since.is_empty() && mark[OVER] != true && mark["since"] == l.since.as_str() && l.covers(slug)).then_some(l)
}

fn locked(root: &Path, bot: &str) -> io::Result<File> {
    let f = File::options().create(true).append(true).open(dir(root, bot).join("look.lock"))?;
    f.lock()?;
    Ok(f)
}

fn notes(root: &Path, bot: &str) -> Value {
    fs::read(dir(root, bot).join("look.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

fn change(root: &Path, bot: &str, f: impl FnOnce(&mut Value)) -> io::Result<()> {
    let _g = locked(root, bot)?;
    let mut v = notes(root, bot);
    f(&mut v);
    atomic_write(&dir(root, bot).join("look.json"), serde_json::to_vec(&v)?)
}

/// What the rounds started, newest first: `{at, board, id, title, how, round}`, each ticket once.
pub fn started(root: &Path, bot: &str) -> Vec<Value> {
    notes(root, bot)["started"].as_array().cloned().unwrap_or_default()
}

pub fn add_started(root: &Path, bot: &str, row: Value) -> io::Result<()> {
    change(root, bot, |v| {
        let mut rows = v["started"].as_array().cloned().unwrap_or_default();
        rows.retain(|r| r["board"] != row["board"] || r["id"] != row["id"]);
        rows.insert(0, row);
        rows.truncate(STARTED_KEEP);
        v["started"] = json!(rows);
    })
}

/// What the last round saw (`print`), so the next one can tell that nothing changed.
pub fn seen(root: &Path, bot: &str) -> String {
    notes(root, bot)["seen"].as_str().unwrap_or("").to_string()
}

pub fn set_seen(root: &Path, bot: &str, print: &str) -> io::Result<()> {
    change(root, bot, |v| v["seen"] = json!(print))
}

/// Two titles that name the same work: letters and digits alike, whatever the case and marks.
pub fn same_title(a: &str, b: &str) -> bool {
    let plain = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
    let (a, b) = (plain(a), plain(b));
    !a.is_empty() && a == b
}

/// A round of Only suggest is asking its AI right now.
pub fn suggesting(root: &Path, bot: &str) -> bool {
    File::options().create(true).append(true).open(dir(root, bot).join("routine.lease")).is_ok_and(|f| f.try_lock().is_err())
}

pub const CHANGES: &str = "look.changes.jsonl";

/// One round's row, added for good: `{at, kind, mode, title, text?, costUsd?, board?, ticket?, acted?}`. `kind`: did,
/// finished, nothing, skipped, stuck, error or suggested. The caller has masked saved keys in its texts.
pub fn log(root: &Path, bot: &str, row: &Value) {
    log_in(&dir(root, bot), row);
}

/// `log` for a caller that has the teammate's folder.
pub fn log_in(dir: &Path, row: &Value) {
    // A deleted teammate's folder isn't made again.
    if !dir.is_dir() {
        return;
    }
    if let Err(e) = ckanban_core::jsonl::append(&dir.join(ACTIVITY), row) {
        eprintln!("[look around] can't write {}: {e}", dir.join(ACTIVITY).display());
    }
}

pub use super::activity::Page;

/// One row per ticket plus standalone rounds. Pass the first page's top with before to keep its snapshot.
pub fn activity(root: &Path, bot: &str, before: Option<u64>, top: Option<u64>, count: usize) -> io::Result<Page> {
    super::activity::read(dir(root, bot).join(ACTIVITY), before, top, count)
}

pub fn changes(root: &Path, bot: &str, before: Option<u64>) -> io::Result<(Vec<Value>, Option<u64>)> {
    page(dir(root, bot).join(CHANGES), before, PAGE)
}

fn page(file: PathBuf, before: Option<u64>, count: usize) -> io::Result<(Vec<Value>, Option<u64>)> {
    let (mut rows, mut end) = (Vec::new(), before);
    // Rows are short, so one small read nearly always has enough; the cursor moves by whole lines.
    while rows.len() < count {
        let page = ckanban_core::jsonl::read_file_page(&file, end, Some(16 * 1024))?;
        let from = page.before.unwrap_or(0);
        let to = end.unwrap_or_else(|| fs::metadata(&file).map_or(0, |m| m.len()));
        let mut lines = lines_at(&file, from, to)?;
        while let Some((at, row)) = lines.pop() {
            rows.push(row);
            end = Some(at);
            if rows.len() == count {
                break;
            }
        }
        if lines.is_empty() {
            end = page.before;
            if end.is_none() {
                break;
            }
        }
    }
    Ok((rows, end.filter(|e| *e > 0)))
}

/// The rows between two line starts of the file, each with where its line starts.
fn lines_at(file: &Path, from: u64, to: u64) -> io::Result<Vec<(u64, Value)>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = match File::open(file) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    f.seek(SeekFrom::Start(from))?;
    let mut bytes = Vec::new();
    f.take(to.saturating_sub(from)).read_to_end(&mut bytes)?;
    let (mut out, mut at) = (Vec::new(), from);
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        if let Ok(v) = serde_json::from_slice::<Value>(line) {
            out.push((at, v));
        }
        at += line.len() as u64;
    }
    Ok(out)
}

/// The start of a text, at most `max` characters.
pub fn short(text: &str, max: usize) -> String {
    let t = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() <= max { t } else { format!("{}…", t.chars().take(max - 1).collect::<String>().trim_end()) }
}

/// The minute a slot is saved as; the same text as older files.
pub fn slot_text(at: NaiveDateTime) -> String {
    at.with_second(0).unwrap_or(at).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(x: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(x, "%Y-%m-%d %H:%M").unwrap()
    }
    fn look(cadence: &str, all_week: bool) -> Look {
        Look { cadence: cadence.into(), all_week, ..Default::default() }
    }

    #[test]
    fn old_settings_load_and_go_off_once() {
        let mut v = json!({"revision":4,"look":{"enabled":true,"cadence":"morning"}});
        upgrade(&mut v);
        assert_eq!(v["look"], json!({"enabled":false,"cadence":"day"}));
        v["look"]["enabled"] = json!(true);
        upgrade(&mut v);
        assert_eq!(v["look"]["enabled"], true, "never again after the user switched it on");
        let l = Look::from(&v["look"], None);
        assert!(l.all_boards && !l.act && !l.all_week, "no home board: all boards; the mode is the careful one");
        assert!(!Look::from(&v["look"], Some("red".into())).all_boards);
        let gone = Look::from(&json!({"where":"home"}), None);
        assert!(gone.stuck().is_some() && !gone.covers("red"), "a lost home board never widens to all boards");
    }

    #[test]
    fn times_and_cron_agree() {
        assert_eq!(look("30m", true).cron(), format!("0,30 {} * * *", (0..24).map(|h| h.to_string()).collect::<Vec<_>>().join(",")));
        assert_eq!(look("1h", false).cron(), "0 8,9,10,11,12,13,14,15,16,17,18,19,20 * * 1-5");
        assert_eq!(look("4h", false).cron(), "0 8,12,16,20 * * 1-5");
        assert_eq!(look("day", false).cron(), "0 8 * * 1-5");
        assert_eq!(look("day", true).cron(), "0 8 * * *");
        // Friday evening to Monday morning.
        assert_eq!(look("1h", false).slots(at("2026-03-06 20:30")), (Some(at("2026-03-06 20:00")), Some(at("2026-03-09 08:00"))));
        assert_eq!(look("30m", true).slots(at("2026-03-07 23:45")), (Some(at("2026-03-07 23:30")), Some(at("2026-03-08 00:00"))));
        assert_eq!(look("day", true).slots(at("2026-03-07 07:00")), (Some(at("2026-03-06 08:00")), Some(at("2026-03-07 08:00"))));
    }

    #[test]
    fn activity_shows_latest_update_and_total_once() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir(d.path(), "b1")).unwrap();
        for n in 1..=3 {
            log(d.path(), "b1", &json!({"n": n}));
        }
        log(d.path(), "b1", &json!({"board":"red","ticket":"a","at":1,"text":"started","costUsd":0.12345,"acted":["sent","deleted"]}));
        let mut latest = json!({"board":"red","ticket":"a","at":2,"text":"finished","costUsd":0.23456,"acted":["deleted","posted"]});
        log(d.path(), "b1", &latest);
        let Page { rows, before: more, .. } = activity(d.path(), "b1", None, None, 3).unwrap();
        assert_eq!(rows[1], json!({"n":3}));
        latest["costUsd"] = json!(0.358);
        latest["acted"] = json!(["sent","deleted","posted"]);
        assert_eq!(rows, vec![latest, json!({"n":3}), json!({"n":2})]);
        assert!(more.is_some());
    }

    #[test]
    fn activity_pages_back_to_the_first_round() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir(d.path(), "b1")).unwrap();
        for n in 0..250 {
            log(d.path(), "b1", &json!({"n": n, "text": "x".repeat(200)}));
        }
        let (mut all, mut before) = (vec![], None);
        loop {
            let Page { rows, before: next, .. } = activity(d.path(), "b1", before, None, 20).unwrap();
            assert!(rows.len() == 20 || next.is_none());
            all.extend(rows.iter().map(|r| r["n"].as_u64().unwrap()));
            before = next;
            if before.is_none() {
                break;
            }
        }
        assert_eq!(all, (0..250).rev().collect::<Vec<u64>>());
        let empty = activity(d.path(), "none", None, None, 3).unwrap();
        assert!(empty.rows.is_empty() && empty.before.is_none() && empty.top == 0);
        log(d.path(), "gone", &json!({}));
        assert!(!dir(d.path(), "gone").exists());
    }

    #[test]
    fn started_work_is_kept_once_and_titles_compare_loosely() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir(d.path(), "b1")).unwrap();
        for id in ["t_1", "t_2", "t_1"] {
            add_started(d.path(), "b1", json!({"board":"red","id":id})).unwrap();
        }
        set_seen(d.path(), "b1", "abc").unwrap();
        let ids: Vec<_> = started(d.path(), "b1").iter().map(|r| r["id"].as_str().unwrap().to_string()).collect();
        assert_eq!((ids, seen(d.path(), "b1")), (vec!["t_1".into(), "t_2".into()], "abc".into()));
        assert!(same_title("Fix the login page!", "fix the Login page") && !same_title("", "!"));
    }
}

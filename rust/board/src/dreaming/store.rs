//! Dreaming's own files under `<data>/dreaming/` (`contracts/data-files.md`, "Dreaming") and the answers the page gets
//! from them. Days are read one at a time; nothing here opens a ticket or a chat.
//!
//! One writer: `Dreaming` holds its lock around every read-change-write (`Files::day_change`, `settings_change`).

use std::path::{Path, PathBuf};

use ckanban_core::datafile::{self, Format, Layout, Replace};
use ckanban_core::time;
use serde_json::{Map, Value, json};

pub type Obj = Map<String, Value>;

const PRETTY: Format = Format { layout: Layout::Indent(2), newline: true, replace: Replace::Atomic, private: false };
/// The place on a big board names thousands of files, so it is written without spaces.
const COMPACT: Format = Format { layout: Layout::Compact, newline: true, replace: Replace::Atomic, private: false };

/// When a night starts until the user picks a time.
pub const DEFAULT_AT: &str = "05:40";
/// The nights kept in the settings for "the last 7 days".
const NIGHTS_KEPT: usize = 60;
const USED_DAYS: f64 = 7.0;
pub const DAY_MS: f64 = 86_400_000.0;

pub fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

pub fn list<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// The four lists of a board on a day, in the page's order.
pub const LISTS: [&str; 4] = ["changes", "tickets", "noticed", "turnedDown"];

/// `YYYY-MM-DD` of a real calendar shape (digits and dashes only, so it is safe as a file name).
pub fn is_date(d: &str) -> bool {
    let b = d.as_bytes();
    b.len() == 10
        && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
        && matches!(d[5..7].parse::<u8>(), Ok(1..=12))
        && matches!(d[8..].parse::<u8>(), Ok(1..=31))
}

/// `HH:MM`, 24 hours, as the cron line that fires then.
pub fn cron_of(at: &str) -> Option<String> {
    let (h, m) = at.split_once(':')?;
    if h.len() != 2 || m.len() != 2 || !(h.to_string() + m).bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (h, m): (u8, u8) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then(|| format!("{m} {h} * * *"))
}

pub fn next_at(at: &str, now: f64) -> Option<f64> {
    crate::schedules::cron::next_fire(&crate::schedules::cron::parse(&cron_of(at)?).ok()?, now)
}

/// Whether any board has Dreaming or its suggestions on: only then does a night run.
pub fn any_on(settings: &Value) -> bool {
    ["boards", "suggest"].iter().any(|k| settings[*k].as_object().is_some_and(|b| !b.is_empty()))
}

#[derive(Clone)]
pub struct Files {
    pub dir: PathBuf,
}

impl Files {
    pub fn new(root: &Path) -> Files {
        Files { dir: root.join("dreaming") }
    }

    /// Err when the file is there but can't be read, so nothing writes over it.
    fn read(&self, name: &str) -> Result<Option<Value>, String> {
        let f = self.dir.join(name);
        match std::fs::read_to_string(&f) {
            Ok(t) => datafile::parse_json(&t).map(Some).ok_or_else(|| format!("{} isn't readable JSON", f.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", f.display())),
        }
    }

    fn write(&self, name: &str, v: &Value, f: Format) -> Result<(), String> {
        datafile::write_json(&self.dir.join(name), v, f).map_err(|e| format!("couldn't save dreaming/{name}: {e}"))
    }

    pub fn load(&self, name: &str) -> Result<Value, String> {
        Ok(self.read(name)?.unwrap_or(Value::Null))
    }

    pub fn save(&self, name: &str, v: &Value) -> Result<(), String> {
        self.write(name, v, PRETTY)
    }

    pub fn save_compact(&self, name: &str, v: &Value) -> Result<(), String> {
        self.write(name, v, COMPACT)
    }

    pub fn remove(&self, name: &str) {
        let _ = std::fs::remove_file(self.dir.join(name));
    }

    // ---- settings ----

    /// `{at, boards: {<slug>: <when it was switched on>}, suggest: {the same}, nextAt, nights}`; the defaults when there is no file.
    pub fn settings(&self) -> Result<Value, String> {
        let mut v = self.load("settings.json")?;
        if !v.is_object() {
            v = json!({});
        }
        if cron_of(s(&v, "at")).is_none() {
            v["at"] = DEFAULT_AT.into();
        }
        for k in ["boards", "suggest"] {
            if !v[k].is_object() {
                v[k] = json!({});
            }
        }
        Ok(v)
    }

    /// Changes the settings (the caller holds the lock).
    pub fn settings_change<T>(&self, f: impl FnOnce(&mut Value) -> T) -> Result<T, String> {
        let mut v = self.settings()?;
        let out = f(&mut v);
        self.save("settings.json", &v)?;
        Ok(out)
    }

    /// Adds what a night took to the settings, so "the last 7 days" opens no day.
    pub fn night_took(v: &mut Value, night: Value) {
        if !v["nights"].is_array() {
            v["nights"] = json!([]);
        }
        let l = v["nights"].as_array_mut().expect("set above");
        l.push(night);
        let over = l.len().saturating_sub(NIGHTS_KEPT);
        l.drain(..over);
    }

    /// Removes the saved answers of nights before `date`: they quote the records.
    pub fn old_nights_go(&self, date: &str) {
        for e in std::fs::read_dir(self.dir.join("nights")).into_iter().flatten().flatten() {
            if e.file_name().to_str().and_then(|n| n.get(..10)).is_some_and(|d| is_date(d) && d < date) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }

    // ---- days ----

    /// Every date with a day, oldest first: names only, one folder listing (a year is 365 names).
    pub fn dates(&self) -> Vec<String> {
        let mut out: Vec<String> = std::fs::read_dir(self.dir.join("days"))
            .map(|d| d.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".json")).filter(|n| is_date(n)).map(str::to_string)).collect())
            .unwrap_or_default();
        out.sort();
        out
    }

    pub fn day(&self, date: &str) -> Result<Option<Value>, String> {
        if !is_date(date) {
            return Ok(None);
        }
        self.read(&format!("days/{date}.json"))
    }

    /// Changes a day, made when it isn't there (the caller holds the lock).
    pub fn day_change<T>(&self, date: &str, f: impl FnOnce(&mut Value) -> T) -> Result<T, String> {
        let mut v = self.day(date)?.unwrap_or_else(|| json!({ "date": date, "nights": [], "boards": [], "read": [] }));
        let out = f(&mut v);
        self.save(&format!("days/{date}.json"), &v)?;
        Ok(out)
    }
}

/// The board's part of a day (`slug` None: all boards), made when it isn't there.
pub fn board_of<'a>(day: &'a mut Value, slug: Option<&str>, name: &str) -> &'a mut Value {
    if !day["boards"].is_array() {
        day["boards"] = json!([]);
    }
    let l = day["boards"].as_array_mut().expect("set above");
    let at = match l.iter().position(|b| b["slug"].as_str() == slug) {
        Some(i) => i,
        None => {
            l.push(json!({ "slug": slug, "name": name, "shared": false, "changes": [], "tickets": [], "noticed": [], "turnedDown": [] }));
            l.len() - 1
        }
    };
    &mut l[at]
}

/// A day's state from its nights (contract: running or failed when the last one is, else the best of them).
pub fn day_state(nights: &[Value]) -> &'static str {
    let last = nights.last().map(|n| s(n, "state")).unwrap_or("idle");
    if last == "running" {
        return "running";
    }
    if last == "failed" {
        return "failed";
    }
    let any = |k: &str| nights.iter().any(|n| s(n, "state") == k);
    if any("done") {
        "done"
    } else if any("nothing") {
        "nothing"
    } else {
        "idle"
    }
}

fn round1(n: f64) -> Value {
    json!((n * 10.0).round() / 10.0)
}

/// What the nights of the last 7 days took. A number is null when one of the nights that used an AI didn't know it.
pub fn used(settings: &Value, now: f64) -> Value {
    let since = now - USED_DAYS * DAY_MS;
    let nights: Vec<&Value> = list(settings, "nights").iter().filter(|n| time::value_ms(n.get("at")).is_some_and(|t| t >= since)).collect();
    // The normal work of a night and its suggestions are two accounts; either may have used no AI.
    let l: Vec<&Value> = nights.iter().flat_map(|n| [*n, &n["suggestions"]]).filter(|n| n["ai"].is_string()).collect();
    let sum = |k: &str| -> Option<f64> { (!l.is_empty()).then(|| l.iter().map(|n| n[k].as_f64()).sum::<Option<f64>>()).flatten() };
    json!({
        "days": USED_DAYS as i64,
        "nights": nights.iter().filter(|n| n["ai"].is_string() || n["suggestions"]["ai"].is_string()).count(),
        "ai": l.last().map(|n| n["ai"].clone()).unwrap_or(Value::Null),
        "weekPercent": sum("weekPercent").map(round1).unwrap_or(Value::Null),
        "costUsd": sum("costUsd").map(|n| json!((n * 10_000.0).round() / 10_000.0)).unwrap_or(Value::Null),
    })
}

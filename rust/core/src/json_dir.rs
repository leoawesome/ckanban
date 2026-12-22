//! A folder of small JSON files (schedules, jobs, automations, huddles, quick chats), parsed once and kept by each
//! file's mtime and size: `JsonDir` in `src/core/json-dir.ts`. A list costs a stat of the folder and of the live
//! entries; only files that changed are read again. Writers tell it about their own writes (`saved`, `touched`) so
//! those don't make it look at the whole folder.
//!
//! Bun slices the first read of a big folder with `pauser()`; here every call is plain blocking work meant to run
//! off the request path (a `spawn_blocking` task or a background thread), so there is no pause. Methods take
//! `&mut self`: share one behind a `Mutex`.

use crate::time::system_ms;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// How often every file of a folder is stat'ed again even though the folder itself didn't change.
pub const RECHECK_MS: f64 = 5.0 * 60_000.0;

pub struct Options<T> {
    /// Which file names are entries (e.g. `^[a-z0-9]+\.json$`, not `*.state.json`).
    pub matches: fn(&str) -> bool,
    /// The entry from the file's text; None leaves the file out.
    pub parse: fn(&str) -> Option<T>,
    pub sort: fn(&T, &T) -> std::cmp::Ordering,
    /// Entries still in play (a scheduled job, an open huddle): stat'ed on every list, so an edit made in place by
    /// another process shows at once.
    pub live: Option<fn(&T) -> bool>,
    pub now: fn() -> f64,
}

type Key = (u64, u64);

struct Entry<T> {
    key: Key,
    value: Option<Arc<T>>,
}

struct Dir<T> {
    mtime: f64,
    checked_at: f64,
    files: HashMap<String, Entry<T>>,
    list: Option<Arc<Vec<Arc<T>>>>,
    live: Option<Arc<Vec<Arc<T>>>>,
    gen: u64,
}

/// What `snapshot_unlocked` does after its first look at the cache.
enum Plan<T> {
    Fresh(Arc<Vec<Arc<T>>>),
    Scan(Scan<T>),
}

struct Scan<T> {
    /// The parsed files kept so far: only a file whose mtime or size moved is read again.
    known: HashMap<String, (Key, Option<Arc<T>>)>,
    gen: Option<u64>,
    now: f64,
    matches: fn(&str) -> bool,
    parse: fn(&str) -> Option<T>,
    sort: fn(&T, &T) -> std::cmp::Ordering,
}

pub struct JsonDir<T> {
    o: Options<T>,
    dirs: HashMap<PathBuf, Dir<T>>,
    rechecking: bool,
}

fn key_of(file: &Path) -> Option<Key> {
    let m = fs::metadata(file).ok()?;
    let mtime = m.modified().map(|t| system_ms(t).to_bits()).unwrap_or(0);
    Some((mtime, m.len()))
}

fn mtime_of(dir: &Path) -> Option<f64> {
    fs::metadata(dir).ok()?.modified().ok().map(system_ms)
}

/// `^[a-z0-9]+\.json$`: the entry files of schedules, jobs, automations and quick chats.
pub fn id_json(name: &str) -> bool {
    name.strip_suffix(".json").is_some_and(crate::layout::is_short_id)
}

/// `^h_[a-z0-9_]+\.json$` (case-insensitive): huddle files.
pub fn huddle_json(name: &str) -> bool {
    name.len() > 5 && name[name.len() - 5..].eq_ignore_ascii_case(".json") && crate::layout::is_huddle_id(&name[..name.len() - 5])
}

impl<T> JsonDir<T> {
    /// Reuse one verified entry during a strict scan. A normal list skips
    /// unreadable records, so callers must check cache misses themselves.
    pub fn unchanged(&self, dir: &Path, name: &str) -> Option<Arc<T>> {
        let entry = self.dirs.get(dir)?.files.get(name)?;
        (key_of(&dir.join(name))? == entry.key).then(|| entry.value.clone()).flatten()
    }

    pub fn new(o: Options<T>) -> Self {
        Self { o, dirs: HashMap::new(), rechecking: false }
    }

    /// The folder's entries, sorted. Shared: clone an entry before changing it.
    pub fn list(&mut self, dir: &Path) -> Arc<Vec<Arc<T>>> {
        let sort = self.o.sort;
        let Some(d) = self.current(dir) else { return Arc::default() };
        if d.list.is_none() {
            let mut v: Vec<Arc<T>> = d.files.values().filter_map(|f| f.value.clone()).collect();
            v.sort_by(|a, b| sort(a, b));
            d.list = Some(Arc::new(v));
        }
        d.list.clone().unwrap_or_default()
    }

    /// The folder's entries for a page reader that shares the cache behind a lock. It reuses the kept list between
    /// normal background lists (`saved` ends it at once, an atomic write from outside moves the folder's mtime, an
    /// in-place edit shows on the next normal list). When it must look again, the folder and its files are read with no lock held.
    /// `with` runs a short, memory-only step on the shared cache. NotFound is an empty folder; any other error is
    /// the caller's to report.
    pub fn snapshot_unlocked(dir: &Path, with: impl Fn(&mut dyn FnMut(&mut JsonDir<T>))) -> std::io::Result<Arc<Vec<Arc<T>>>> {
        let meta = match fs::metadata(dir).and_then(|m| m.modified()) {
            Ok(m) => system_ms(m),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Arc::default()),
            Err(e) => return Err(e),
        };
        let mut plan = None;
        with(&mut |c| plan = Some(c.plan(dir, meta)));
        let Some(plan) = plan else { return Ok(Arc::default()) };
        let plan = match plan {
            Plan::Fresh(list) => return Ok(list),
            Plan::Scan(p) => p,
        };
        let mut files = HashMap::new();
        for e in fs::read_dir(dir)? {
            let Ok(name) = e?.file_name().into_string() else { continue };
            if !(plan.matches)(&name) {
                continue;
            }
            let Some(key) = key_of(&dir.join(&name)) else { continue };
            let value = match plan.known.get(&name) {
                Some((k, v)) if *k == key => v.clone(),
                _ => read_entry(&dir.join(&name), plan.parse),
            };
            files.insert(name, Entry { key, value });
        }
        let mut v: Vec<Arc<T>> = files.values().filter_map(|f| f.value.clone()).collect();
        v.sort_by(|a, b| (plan.sort)(a, b));
        let list = Arc::new(v);
        let mut files = Some(files);
        // A write by this process since the plan wins: this answer is used once and the next read scans again.
        // A write from outside moves the folder's mtime past `meta`, so it is seen on the next read too.
        with(&mut |c| {
            let gen = c.dirs.get(dir).map(|d| d.gen);
            if gen != plan.gen {
                return;
            }
            if let Some(files) = files.take() {
                let d = Dir { mtime: meta, checked_at: plan.now, files, list: Some(list.clone()), live: None, gen: gen.unwrap_or(0) + 1 };
                c.dirs.insert(dir.to_path_buf(), d);
            }
        });
        Ok(list)
    }

    fn plan(&self, dir: &Path, mtime: f64) -> Plan<T> {
        let now = (self.o.now)();
        let d = self.dirs.get(dir);
        let fresh = d.filter(|d| d.mtime == mtime && now - d.checked_at < RECHECK_MS);
        if let Some(list) = fresh.and_then(|d| d.list.as_ref()) {
            return Plan::Fresh(list.clone());
        }
        Plan::Scan(Scan {
            known: d.map(|d| d.files.iter().map(|(n, e)| (n.clone(), (e.key, e.value.clone()))).collect()).unwrap_or_default(),
            gen: d.map(|d| d.gen),
            now,
            matches: self.o.matches,
            parse: self.o.parse,
            sort: self.o.sort,
        })
    }

    /// Only the live entries, sorted.
    pub fn live_list(&mut self, dir: &Path) -> Arc<Vec<Arc<T>>> {
        let all = self.list(dir);
        let live = self.o.live;
        let Some(d) = self.dirs.get_mut(dir) else { return Arc::default() };
        if d.live.is_none() {
            d.live = Some(Arc::new(all.iter().filter(|v| live.is_none_or(|f| f(v))).cloned().collect()));
        }
        d.live.clone().unwrap_or_default()
    }

    /// A number that moves on whenever the folder's list changes.
    pub fn version(&mut self, dir: &Path) -> u64 {
        self.current(dir).map_or(0, |d| d.gen)
    }

    /// The folder's mtime now, or None when it doesn't exist (pass it to `saved` / `touched`).
    pub fn mtime(&self, dir: &Path) -> Option<f64> {
        mtime_of(dir)
    }

    /// After a write (Some) or delete (None) of one entry file by this process. `mtime_before`: the folder's mtime
    /// just before; when it is the one the cache knows, the folder's new mtime is taken as ours (no rescan).
    pub fn saved(&mut self, dir: &Path, name: &str, value: Option<T>, mtime_before: Option<f64>) {
        let Some(d) = self.dirs.get_mut(dir) else { return };
        match value.and_then(|v| key_of(&dir.join(name)).map(|k| (k, v))) {
            Some((key, v)) => {
                d.files.insert(name.to_string(), Entry { key, value: Some(Arc::new(v)) });
            }
            None => {
                d.files.remove(name);
            }
        }
        if mtime_before.is_some() && mtime_before == Some(d.mtime) {
            if let Some(m) = mtime_of(dir) {
                d.mtime = m;
            }
        }
        changed(d);
    }

    /// After this process added a file to the folder that isn't an entry (a history or message log).
    pub fn touched(&mut self, dir: &Path, mtime_before: Option<f64>) {
        let Some(d) = self.dirs.get_mut(dir) else { return };
        if mtime_before.is_some() && mtime_before == Some(d.mtime) {
            if let Some(m) = mtime_of(dir) {
                d.mtime = m;
            }
        }
    }

    /// Stats every known file again to catch entries edited in place from outside. Once called, lists leave this to
    /// the caller's timer (every `RECHECK_MS`) instead of doing it inside whichever list comes next.
    pub fn recheck(&mut self, dir: &Path) {
        self.rechecking = true;
        let now = (self.o.now)();
        let parse = self.o.parse;
        let Some(d) = self.dirs.get_mut(dir) else { return };
        let mut any = false;
        let names: Vec<String> = d.files.keys().cloned().collect();
        for name in names {
            any |= refresh(d, dir, &name, parse);
        }
        if any {
            changed(d);
        }
        d.checked_at = d.checked_at.max(now);
    }

    /// The folder's cache, brought up to date; None when the folder doesn't exist.
    fn current(&mut self, dir: &Path) -> Option<&mut Dir<T>> {
        let Some(mtime) = mtime_of(dir) else {
            self.dirs.remove(dir);
            return None;
        };
        let now = (self.o.now)();
        let stale = match self.dirs.get(dir) {
            None => true,
            Some(d) => d.mtime != mtime || (!self.rechecking && now - d.checked_at >= RECHECK_MS),
        };
        if stale {
            return self.rescan(dir, mtime, now);
        }
        let live = self.o.live;
        let parse = self.o.parse;
        let d = self.dirs.get_mut(dir)?;
        // The folder is as it was: only live entries (all of them without a `live` rule) can have been rewritten in place.
        let names: Vec<String> = d.files.iter().filter(|(_, f)| f.value.as_ref().is_some_and(|v| live.is_none_or(|l| l(v)))).map(|(n, _)| n.clone()).collect();
        let mut any = false;
        for name in names {
            any |= refresh(d, dir, &name, parse);
        }
        if any {
            changed(d);
        }
        Some(d)
    }

    fn rescan(&mut self, dir: &Path, mtime: f64, now: f64) -> Option<&mut Dir<T>> {
        let names: Vec<String> = match fs::read_dir(dir) {
            Ok(rd) => rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| (self.o.matches)(n)).collect(),
            Err(_) => {
                self.dirs.remove(dir);
                return None;
            }
        };
        let mut old = self.dirs.remove(dir);
        let mut files = HashMap::new();
        let mut any = old.as_ref().is_none_or(|d| d.files.len() != names.len());
        for name in names {
            let prev = old.as_mut().and_then(|d| d.files.remove(&name));
            let Some(key) = key_of(&dir.join(&name)) else {
                any = true;
                continue;
            };
            let entry = match prev {
                Some(p) if p.key == key => p,
                _ => {
                    any = true;
                    Entry { key, value: read_entry(&dir.join(&name), self.o.parse) }
                }
            };
            files.insert(name, entry);
        }
        let d = match old {
            Some(o) if !any => Dir { mtime, checked_at: now, files, list: o.list, live: o.live, gen: o.gen },
            o => Dir { mtime, checked_at: now, files, list: None, live: None, gen: o.map_or(0, |o| o.gen) + 1 },
        };
        self.dirs.insert(dir.to_path_buf(), d);
        self.dirs.get_mut(dir)
    }
}

fn read_entry<T>(file: &Path, parse: fn(&str) -> Option<T>) -> Option<Arc<T>> {
    fs::read_to_string(file).ok().and_then(|t| parse(&t)).map(Arc::new)
}

/// Stats one known file again: re-read when it changed, dropped when it is gone. True when anything changed.
fn refresh<T>(d: &mut Dir<T>, dir: &Path, name: &str, parse: fn(&str) -> Option<T>) -> bool {
    let file = dir.join(name);
    match key_of(&file) {
        None => d.files.remove(name).is_some(),
        Some(key) if d.files.get(name).is_some_and(|f| f.key == key) => false,
        Some(key) => {
            d.files.insert(name.to_string(), Entry { key, value: read_entry(&file, parse) });
            true
        }
    }
}

fn changed<T>(d: &mut Dir<T>) {
    d.list = None;
    d.live = None;
    d.gen += 1;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::datafile::parse_json;
    use serde_json::Value;

    fn opts() -> Options<Value> {
        Options {
            matches: id_json,
            parse: parse_json,
            sort: |a, b| a["at"].as_str().cmp(&b["at"].as_str()),
            live: Some(|v| v["state"] == "scheduled"),
            now: crate::time::now_ms,
        }
    }

    #[test]
    fn page_reads_scan_with_no_lock_held_and_yield_to_a_write() {
        use std::sync::Mutex;
        let d = std::env::temp_dir().join(format!("ckrs-jsonpage-{}", crate::atomic::new_id()));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("a.json"), r#"{"at":"1"}"#).unwrap();
        let cache = Mutex::new(JsonDir::new(opts()));
        let read = || JsonDir::snapshot_unlocked(&d, |f| f(&mut cache.lock().unwrap())).unwrap();
        assert_eq!(read().len(), 1);
        assert!(Arc::ptr_eq(&read(), &read()), "an unchanged folder gives the kept list");
        // A save that lands between the scan and its result is not overwritten by the older scan.
        crate::atomic::atomic_write(&d.join("b.json"), r#"{"at":"2"}"#).unwrap();
        let step = std::cell::Cell::new(0);
        JsonDir::snapshot_unlocked(&d, |f| {
            step.set(step.get() + 1);
            if step.get() == 2 {
                let before = cache.lock().unwrap().mtime(&d);
                crate::atomic::atomic_write(&d.join("c.json"), r#"{"at":"3"}"#).unwrap();
                cache.lock().unwrap().saved(&d, "c.json", parse_json(r#"{"at":"3"}"#), before);
            }
            f(&mut cache.lock().unwrap());
        })
        .unwrap();
        assert_eq!(read().len(), 3);
        // No folder is an empty list; one that can't be read is an error, not "nothing there".
        assert!(JsonDir::snapshot_unlocked(Path::new("/nonexistent/ckrs"), |f| f(&mut cache.lock().unwrap())).unwrap().is_empty());
        assert!(JsonDir::snapshot_unlocked(&d.join("a.json"), |f| f(&mut cache.lock().unwrap())).is_err());
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn lists_sorted_and_follows_changes() {
        let d = std::env::temp_dir().join(format!("ckrs-jsondir-{}", crate::atomic::new_id()));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("b.json"), r#"{"at":"2","state":"done"}"#).unwrap();
        fs::write(d.join("a.json"), r#"{"at":"1","state":"scheduled"}"#).unwrap();
        fs::write(d.join("a.state.json"), "{}").unwrap();
        fs::write(d.join("bad.json"), "not json").unwrap();
        let mut j = JsonDir::new(opts());
        let l = j.list(&d);
        assert_eq!(l.iter().map(|v| v["at"].as_str().unwrap()).collect::<Vec<_>>(), ["1", "2"]);
        let v0 = j.version(&d);
        assert_eq!(j.live_list(&d).len(), 1);
        // A live entry rewritten in place (same folder mtime) shows at once.
        let before = j.mtime(&d);
        fs::write(d.join("a.json"), r#"{"at":"1","state":"done","more":true}"#).unwrap();
        assert_eq!(j.list(&d)[0]["more"], true);
        assert!(j.version(&d) > v0);
        // Our own write: no rescan needed.
        crate::atomic::atomic_write(&d.join("c.json"), r#"{"at":"0","state":"scheduled"}"#).unwrap();
        j.saved(&d, "c.json", parse_json(r#"{"at":"0","state":"scheduled"}"#), before);
        assert_eq!(j.list(&d)[0]["at"], "0");
        assert!(j.list(&Path::new("/nonexistent/ckrs")).is_empty());
        let _ = fs::remove_dir_all(d);
    }
}

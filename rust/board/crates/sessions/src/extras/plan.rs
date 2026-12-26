//! Plan %: how much of the Claude plan's 5-hour and weekly windows a ticket, its huddle helpers, a huddle or a
//! schedule used, so screens can show that in place of dollars.
//!
//! - `LogIndex`: the cost of every Claude Code message on this Mac (every transcript under `~/.claude/projects`,
//!   priced with the board's price table), per minute and per session, for the last 8 days. Read incrementally: each
//!   file from where the last read stopped (by size), files untouched since the horizon are never opened.
//! - `History` (`plan-windows.json`): every 5-hour and weekly window the plan check saw (start, end, utilization,
//!   when seen) with this Mac's cost in it (`machineUsd`, `seenMachineUsd` up to the check) and per session
//!   (`sessions`), so a window keeps its numbers after the transcripts are gone from the index. Parts never overlap:
//!   another window (a second Claude account, an early reset) takes over from the one before, and a window come back
//!   to gets another part (`record_one`, `groups`). Pruned to 21 days of 5-hour windows and 10 weeks of weekly ones,
//!   except windows open tickets still use (180 days at most); sessions under a tenth of a cent are left out.
//! - A share: a session's cost in a window × the window's % per dollar (`utilization ÷ seenMachineUsd`, so what ran
//!   after the last check counts at the same rate), capped so the whole Mac never adds up to more than 100%.
//!   Both sides of the fraction come from the same transcripts at the same prices.
//! - The background job (`Extras::start_plan`) asks for plan usage every 10 minutes while runs work (30 when idle,
//!   through the usage cache and its 4-minute reuse), reads new transcript lines every minute (5 when idle), writes
//!   the history when it changed and works out the cards' numbers; request paths only read memory.
//!
//! Every number is keyed by plan (`{ "claude": {...} }`) so another plan can be added next to it later.
//!
//! Claude-only: prices Claude Code's transcripts and reads its plan check (`Capabilities::usage_meter`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime};

use ckanban_core::jsnum::num;
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};

use super::Extras;
use super::learn::{ms, s};
use super::usage::{CodexRanges, FileAt, TicketRun, read_lines, ticket_runs};
use crate::provider::claude::prices::message_cost;

/// The plan the numbers are for (the key in every `plans` object).
pub const PROVIDER: &str = "claude";
const MINUTE: f64 = 60_000.0;
const HOUR: f64 = 3_600_000.0;
const DAY: f64 = 86_400_000.0;
/// Two answers whose reset times are this close are the same window (resets_at wobbles by seconds).
const SAME_WINDOW_MS: f64 = 15.0 * MINUTE;
/// How far back the transcript index reads: a weekly window and a day.
const INDEX_SPAN: f64 = 8.0 * DAY;
const KEEP_FIVE: f64 = 21.0 * DAY;
const KEEP_WEEK: f64 = 70.0 * DAY;
/// Windows an open ticket still uses are kept this long at most (the file stays bounded).
const KEEP_PINNED: f64 = 180.0 * DAY;
const MIN_SESSION_USD: f64 = 0.001;
/// Windows looked at for the dollar → % rate.
const RATE_WINDOWS: usize = 10;

pub const PLAN_FILE: &str = "plan-windows.json";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Kind {
    FiveHour,
    Week,
}

impl Kind {
    pub const ALL: [Kind; 2] = [Kind::FiveHour, Kind::Week];
    fn span(self) -> f64 {
        match self {
            Kind::FiveHour => 5.0 * HOUR,
            Kind::Week => 7.0 * DAY,
        }
    }
    /// The key in the API and the file.
    pub fn key(self) -> &'static str {
        match self {
            Kind::FiveHour => "fiveHour",
            Kind::Week => "week",
        }
    }
    /// The window's key in Anthropic's usage answer.
    fn usage_key(self) -> &'static str {
        match self {
            Kind::FiveHour => "five_hour",
            Kind::Week => "seven_day",
        }
    }
    fn keep(self) -> f64 {
        match self {
            Kind::FiveHour => KEEP_FIVE,
            Kind::Week => KEEP_WEEK,
        }
    }
    /// Below this Mac cost a window says too little about the rate.
    fn rate_floor_usd(self) -> f64 {
        match self {
            Kind::FiveHour => 1.0,
            Kind::Week => 5.0,
        }
    }
}

fn round6(x: f64) -> f64 {
    (x * 1e6).round() / 1e6
}

// ---------- the transcript index ----------

struct Msg {
    minute: i64,
    session: Arc<str>,
    cost: f64,
    /// When the file it counts for was made (ms). A copied conversation (Branch, the context check) holds the same
    /// messages under another session: they count for the file made first, whichever is read first.
    born: f64,
}

#[derive(Default)]
pub struct LogIndex {
    files: HashMap<PathBuf, u64>,
    total: BTreeMap<i64, f64>,
    sessions: HashMap<Arc<str>, BTreeMap<i64, f64>>,
    /// Each message once (Claude Code writes a line per content block, each with the usage).
    msgs: HashMap<u64, Msg>,
    /// Sessions a program started (`claude -p`, as the board does), not a person in a terminal.
    headless: HashSet<Arc<str>>,
    /// The index holds every message from here on (ms); infinite before the first scan.
    pub horizon: f64,
    pub scanned: bool,
    /// Messages read so far (new or grown).
    pub read: u64,
}

impl LogIndex {
    pub fn new() -> LogIndex {
        LogIndex { horizon: f64::INFINITY, ..Default::default() }
    }

    /// Catches up with the transcripts under `root` (blocking). Drops what is older than 8 days.
    pub fn scan(&mut self, root: &Path, now: f64) {
        let horizon = ((now - INDEX_SPAN) / MINUTE).floor() * MINUTE;
        self.trim(horizon);
        let mut names = Vec::new();
        let listed = jsonl_files(root, &mut names);
        for f in &names {
            let Ok(m) = std::fs::metadata(f) else { continue };
            let size = m.len();
            let born = m.created().or_else(|_| m.modified()).map(ckanban_core::time::system_ms).unwrap_or(f64::INFINITY);
            let offset = match self.files.get(f) {
                Some(o) => *o,
                None => {
                    let mtime = m.modified().map(ckanban_core::time::system_ms).unwrap_or(0.0);
                    if mtime < horizon {
                        continue;
                    }
                    0
                }
            };
            let offset = if size < offset { 0 } else { offset };
            if size == offset {
                self.files.insert(f.clone(), offset);
                continue;
            }
            let Ok(file) = std::fs::File::open(f) else { continue };
            let mut lines = Vec::new();
            let next = read_lines(&FileAt(file), offset, size, &mut |l| {
                if l.contains("\"usage\"") && l.contains("\"assistant\"") {
                    lines.push(l.to_string());
                }
            })
            .unwrap_or(offset);
            for l in &lines {
                self.add_line(l, horizon, born);
            }
            self.files.insert(f.clone(), next);
        }
        if listed {
            let live: HashSet<&PathBuf> = names.iter().collect();
            self.files.retain(|f, _| live.contains(f));
        }
        self.horizon = horizon;
        self.scanned = true;
    }

    fn trim(&mut self, horizon: f64) {
        if !self.scanned || horizon <= self.horizon {
            return;
        }
        let cut = (horizon / MINUTE).floor() as i64;
        self.total = self.total.split_off(&cut);
        for b in self.sessions.values_mut() {
            *b = b.split_off(&cut);
        }
        self.sessions.retain(|_, b| !b.is_empty());
        let live = &self.sessions;
        self.headless.retain(|x| live.contains_key(x));
        self.msgs.retain(|_, m| m.minute >= cut);
        self.horizon = horizon;
    }

    /// `born`: when the line's file was made (ms).
    pub fn add_line(&mut self, line: &str, horizon: f64, born: f64) {
        let Ok(j) = serde_json::from_str::<Value>(line) else { return };
        let Some(m) = j.get("message") else { return };
        if s(&j, "type") != "assistant" || !ckanban_core::jsnum::truthy(m.get("usage")) {
            return;
        }
        let Some(model) = m.get("model").and_then(Value::as_str).filter(|m| *m != "<synthetic>") else { return };
        let t = ms(s(&j, "timestamp"));
        if t.is_nan() || t < horizon {
            return;
        }
        let cost = message_cost(model, &m["usage"]);
        let id = m.get("id").and_then(Value::as_str).or_else(|| j.get("uuid").and_then(Value::as_str)).unwrap_or("");
        let req = j.get("requestId").and_then(Value::as_str).unwrap_or("");
        let mut h = std::collections::hash_map::DefaultHasher::new();
        format!("{id}:{req}").hash(&mut h);
        let key = h.finish();
        let session: Arc<str> = match self.sessions.get_key_value(s(&j, "sessionId")) {
            Some((k, _)) => k.clone(),
            None => Arc::from(s(&j, "sessionId")),
        };
        if s(&j, "entrypoint").starts_with("sdk") && !self.headless.contains(&session) {
            self.headless.insert(session.clone());
        }
        let (minute, sess, delta) = match self.msgs.get_mut(&key) {
            Some(e) => {
                if born < e.born {
                    e.born = born;
                    if e.session != session {
                        if let Some(c) = self.sessions.get_mut(&e.session).and_then(|b| b.get_mut(&e.minute)) {
                            *c -= e.cost;
                        }
                        *self.sessions.entry(session.clone()).or_default().entry(e.minute).or_insert(0.0) += e.cost;
                        e.session = session;
                    }
                }
                let d = cost - e.cost;
                e.cost = cost;
                (e.minute, e.session.clone(), d)
            }
            None => {
                let minute = (t / MINUTE).floor() as i64;
                self.msgs.insert(key, Msg { minute, session: session.clone(), cost, born });
                (minute, session, cost)
            }
        };
        self.read += 1;
        *self.total.entry(minute).or_insert(0.0) += delta;
        *self.sessions.entry(sess).or_default().entry(minute).or_insert(0.0) += delta;
    }

    /// Whether a program started this session.
    pub fn headless(&self, session: &str) -> bool {
        self.headless.contains(session)
    }

    /// The folder under `projects/` (it names the folder Claude ran in) of each of these sessions still indexed.
    pub fn folders(&self, of: &HashSet<&str>) -> HashMap<String, String> {
        let folder = |f: &Path| f.parent().and_then(Path::file_name).map(|d| d.to_string_lossy().into_owned());
        self.files
            .keys()
            .filter_map(|f| f.file_stem().and_then(|x| x.to_str()).filter(|x| of.contains(x)).map(|x| (x, f)))
            .filter_map(|(sid, f)| Some((sid.to_string(), folder(f)?)))
            .collect()
    }

    /// This Mac's cost between `start` and `end` (ms), in all and per session.
    pub fn between(&self, start: f64, end: f64) -> (f64, HashMap<String, f64>) {
        let from = (start / MINUTE).ceil() as i64;
        let to = (end / MINUTE).ceil() as i64;
        if to <= from {
            return (0.0, HashMap::new());
        }
        let total = self.total.range(from..to).map(|(_, c)| c).sum();
        let mut by = HashMap::new();
        for (sid, b) in &self.sessions {
            let c: f64 = b.range(from..to).map(|(_, c)| c).sum();
            if c >= MIN_SESSION_USD {
                by.insert(sid.to_string(), round6(c));
            }
        }
        (round6(total), by)
    }
}

fn jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let p = e.path();
        if ft.is_dir() {
            jsonl_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
    true
}

// ---------- the window history ----------

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Win {
    /// When this window started counting on this Mac: its natural start (reset time minus 5 hours or 7 days), or later
    /// when it took over from another window (another account, an early reset).
    pub start: f64,
    /// Its reset time, or earlier when another window took over before it.
    pub end: f64,
    /// The reset time Claude gave: the parts of one window (an account used, left and used again) share it.
    pub resets: f64,
    /// The plan's % used in this window when last seen.
    pub util: f64,
    pub seen_at: String,
    /// This Mac's Claude Code cost in the window (None until the index covered all of it).
    pub machine: Option<f64>,
    /// The same, up to the last check (`seen_at`).
    pub seen_machine: Option<f64>,
    pub sessions: HashMap<String, f64>,
}

/// % of the plan per dollar of this Mac's cost in a window; 0 when nothing ran here.
fn rate_of(util: f64, machine: Option<f64>, seen: Option<f64>) -> f64 {
    let Some(machine) = machine.filter(|m| *m > 0.0) else { return 0.0 };
    let seen = seen.unwrap_or(0.0);
    let r = if seen > 0.0 { util / seen } else { util / machine };
    r.min(100.0 / machine)
}

/// Windows sorted by start with no two overlapping (files written before parts existed could overlap, e.g. two
/// accounts): a window ends where the next one starts, or at its own last check when that is later.
fn untangle(mut l: Vec<Win>) -> Vec<Win> {
    l.sort_by(|a, b| a.start.total_cmp(&b.start));
    for i in 1..l.len() {
        let (a, b) = l.split_at_mut(i);
        let (prev, next) = (&mut a[i - 1], &mut b[0]);
        if prev.end > next.start {
            let cut = next.start.max(ms(&prev.seen_at)).min(prev.end).min(next.end);
            prev.end = cut.max(prev.start);
            next.start = cut;
        }
    }
    l.retain(|w| w.end > w.start);
    l
}

/// One plan window with every part of it on this Mac added up.
#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub resets: f64,
    pub util: f64,
    pub seen_at: String,
    pub machine: Option<f64>,
    pub seen_machine: Option<f64>,
    /// % of the plan per dollar of this Mac's cost in the window.
    pub rate: f64,
}

impl Win {

    fn to_json(&self) -> Value {
        let mut ids: Vec<&String> = self.sessions.keys().collect();
        ids.sort();
        let sessions: Map<String, Value> = ids.into_iter().map(|k| (k.clone(), num(self.sessions[k]))).collect();
        json!({
            "start": ckanban_core::time::iso(self.start), "end": ckanban_core::time::iso(self.end), "resetsAt": ckanban_core::time::iso(self.resets), "utilization": num(self.util),
            "seenAt": self.seen_at, "machineUsd": self.machine.map(num), "seenMachineUsd": self.seen_machine.map(num), "sessions": sessions,
        })
    }

    fn of(v: &Value) -> Option<Win> {
        let start = ms(s(v, "start"));
        let end = ms(s(v, "end"));
        if start.is_nan() || end.is_nan() {
            return None;
        }
        let sessions = v
            .get("sessions")
            .and_then(Value::as_object)
            .map(|o| o.iter().filter_map(|(k, c)| c.as_f64().map(|c| (k.clone(), c))).collect())
            .unwrap_or_default();
        let resets = ms(s(v, "resetsAt"));
        Some(Win {
            start,
            end,
            resets: if resets.is_nan() { end } else { resets },
            util: v.get("utilization").and_then(Value::as_f64).unwrap_or(0.0),
            seen_at: s(v, "seenAt").to_string(),
            machine: v.get("machineUsd").and_then(Value::as_f64),
            seen_machine: v.get("seenMachineUsd").and_then(Value::as_f64),
            sessions,
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct History {
    pub five: Vec<Win>,
    pub week: Vec<Win>,
}

impl History {
    pub fn list(&self, k: Kind) -> &Vec<Win> {
        match k {
            Kind::FiveHour => &self.five,
            Kind::Week => &self.week,
        }
    }
    fn list_mut(&mut self, k: Kind) -> &mut Vec<Win> {
        match k {
            Kind::FiveHour => &mut self.five,
            Kind::Week => &mut self.week,
        }
    }

    /// `plan-windows.json`, or when it doesn't exist yet the 5-hour windows of `usage-windows.json` (read only).
    pub fn load(file: &Path, legacy: &Path) -> History {
        if let Some(v) = std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
            let read = |k: Kind| v.pointer(&format!("/plans/{PROVIDER}/{}", k.key())).and_then(Value::as_array).map(|a| a.iter().filter_map(Win::of).collect()).unwrap_or_default();
            return History { five: untangle(read(Kind::FiveHour)), week: untangle(read(Kind::Week)) };
        }
        let five = ckanban_core::usage_windows::read_windows(legacy)
            .iter()
            .filter_map(Win::of)
            .map(|w| Win { machine: None, seen_machine: None, sessions: HashMap::new(), ..w })
            .collect();
        History { five: untangle(five), week: Vec::new() }
    }

    pub fn to_json(&self) -> Value {
        let list = |k: Kind| Value::Array(self.list(k).iter().map(Win::to_json).collect());
        json!({ "version": 1, "plans": { PROVIDER: { "fiveHour": list(Kind::FiveHour), "week": list(Kind::Week) } } })
    }

    /// Takes the 5-hour and weekly windows from a plan usage answer (`GET /api/usage`'s body). True when it changed.
    pub fn record(&mut self, answer: &Value) -> bool {
        let Some(windows) = answer.get("windows").and_then(Value::as_array) else { return false };
        let seen_at = s(answer, "fetchedAt").to_string();
        if ms(&seen_at).is_nan() {
            return false;
        }
        let mut changed = false;
        for k in Kind::ALL {
            let Some(w) = windows.iter().find(|w| s(w, "key") == k.usage_key()) else { continue };
            let resets = ms(s(w, "resetsAt"));
            let Some(util) = w.get("percent").and_then(Value::as_f64).filter(|_| !resets.is_nan()) else { continue };
            changed |= self.record_one(k, resets, util, &seen_at);
        }
        changed
    }

    /// One window of an answer. Each moment belongs to one window: when the plan reports a window other than the one
    /// seen last (the user switched Claude accounts, or Anthropic reset a limit early), the new one starts at its
    /// natural start or at the last check of the one before, whichever is later, and the one before ends there.
    /// Coming back to a window seen before adds a part to it; its parts share the plan's % (`groups`).
    fn record_one(&mut self, k: Kind, resets: f64, util: f64, seen_at: &str) -> bool {
        let span = k.span();
        let list = self.list_mut(k);
        let same = |w: &Win| (w.resets - resets).abs() < SAME_WINDOW_MS;
        // An answer older than what is known (of this window, or of the one going on) changes nothing.
        if list.iter().any(|w| same(w) && w.seen_at.as_str() >= seen_at) {
            return false;
        }
        let last = (0..list.len()).max_by(|a, b| list[*a].start.total_cmp(&list[*b].start));
        if last.is_some_and(|i| list[i].seen_at.as_str() > seen_at) {
            return false;
        }
        let sync = |list: &mut Vec<Win>| {
            for w in list.iter_mut().filter(|w| same(w)) {
                w.util = util;
                w.seen_at = seen_at.to_string();
                w.resets = resets;
            }
        };
        if let Some(i) = last.filter(|i| same(&list[*i])) {
            let w = &mut list[i];
            // Reset times wobble by seconds: a window that starts at its natural start moves with them.
            if (w.start - (w.resets - span)).abs() < MINUTE {
                w.start = resets - span;
            }
            w.end = resets;
            sync(list);
            return true;
        }
        let mut start = resets - span;
        if let Some(i) = last
            && list[i].end > start
        {
            start = start.max(ms(&list[i].seen_at)).min(resets);
        }
        for w in list.iter_mut().filter(|w| w.end > start) {
            w.end = start.max(w.start);
        }
        list.retain(|w| w.end > w.start);
        sync(list);
        list.push(Win { start, end: resets, resets, util, seen_at: seen_at.to_string(), ..Default::default() });
        list.sort_by(|a, b| a.start.total_cmp(&b.start));
        true
    }

    /// The plan's windows, each with its parts on this Mac added up, in the order they reset.
    pub fn groups(&self, k: Kind) -> Vec<Group> {
        let mut out: Vec<Group> = Vec::new();
        for w in self.list(k) {
            let add = |a: Option<f64>, b: Option<f64>| match (a, b) {
                (None, None) => None,
                (a, b) => Some(a.unwrap_or(0.0) + b.unwrap_or(0.0)),
            };
            match out.iter_mut().find(|g| g.resets == w.resets) {
                Some(g) => {
                    g.machine = add(g.machine, w.machine);
                    g.seen_machine = add(g.seen_machine, w.seen_machine);
                }
                None => out.push(Group { resets: w.resets, util: w.util, seen_at: w.seen_at.clone(), machine: w.machine, seen_machine: w.seen_machine, rate: 0.0 }),
            }
        }
        for g in out.iter_mut() {
            g.rate = rate_of(g.util, g.machine, g.seen_machine);
        }
        out.sort_by(|a, b| a.resets.total_cmp(&b.resets));
        out
    }

    /// The window `w` (a part of the list) belongs to.
    pub(super) fn group_of<'a>(groups: &'a [Group], w: &Win) -> Option<&'a Group> {
        groups.iter().find(|g| g.resets == w.resets)
    }

    /// This Mac's cost in every window the index covers whole. True when a number changed.
    pub fn summarize(&mut self, idx: &LogIndex, now: f64) -> bool {
        if !idx.scanned {
            return false;
        }
        let mut changed = false;
        for k in Kind::ALL {
            for w in self.list_mut(k).iter_mut() {
                if w.start < idx.horizon || w.start > now {
                    continue;
                }
                let (machine, sessions) = idx.between(w.start, w.end.min(now + MINUTE));
                let seen = ms(&w.seen_at);
                let seen_machine = if seen.is_nan() { machine } else { idx.between(w.start, w.end.min(seen)).0 };
                if w.machine != Some(machine) || w.seen_machine != Some(seen_machine) || w.sessions != sessions {
                    w.machine = Some(machine);
                    w.seen_machine = Some(seen_machine);
                    w.sessions = sessions;
                    changed = true;
                }
            }
        }
        changed
    }

    /// Drops windows older than 21 days (5-hour) or 10 weeks (weekly), except those with a session in `pinned` (the
    /// open tickets' sessions, so their numbers don't fall), which go after 180 days. A window goes with all its parts.
    /// Nothing is dropped while `pinned` isn't known yet.
    pub fn prune(&mut self, now: f64, pinned: Option<&HashSet<String>>) -> bool {
        let Some(pinned) = pinned else { return false };
        let mut changed = false;
        for k in Kind::ALL {
            let l = self.list_mut(k);
            let mut keep: HashSet<u64> = HashSet::new();
            for w in l.iter() {
                let recent = w.end > now - k.keep();
                let used = w.end > now - KEEP_PINNED && w.sessions.keys().any(|s| pinned.contains(s));
                if recent || used {
                    keep.insert(w.resets.to_bits());
                }
            }
            let n = l.len();
            l.retain(|w| keep.contains(&w.resets.to_bits()));
            changed |= l.len() != n;
        }
        changed
    }

    /// The part going on now (parts never overlap, so `share`'s `now` is the same one).
    pub fn current(&self, k: Kind, now: f64) -> Option<&Win> {
        self.list(k).iter().find(|w| w.start <= now && now < w.end)
    }

    /// % of the window per dollar from recent windows (median of the last 10 closed ones with enough activity, else
    /// the current one); None without history.
    pub fn rate(&self, k: Kind, now: f64) -> Option<f64> {
        let groups = self.groups(k);
        let ok = |g: &&Group| g.machine.is_some_and(|m| m >= k.rate_floor_usd()) && g.util >= 1.0;
        let mut rates: Vec<f64> = groups.iter().filter(|g| g.resets <= now).filter(ok).map(|g| g.rate).collect();
        if rates.is_empty() {
            let cur = self.current(k, now).and_then(|w| Self::group_of(&groups, w));
            rates = cur.filter(ok).map(|g| g.rate).into_iter().collect();
        }
        let from = rates.len().saturating_sub(RATE_WINDOWS);
        let mut last = rates[from..].to_vec();
        if last.is_empty() {
            return None;
        }
        last.sort_by(f64::total_cmp);
        let mid = last.len() / 2;
        Some(if last.len() % 2 == 1 { last[mid] } else { (last[mid - 1] + last[mid]) / 2.0 })
    }
}

// ---------- shares ----------

/// What a ticket's share is worked out from.
#[derive(Default, Debug, Clone)]
pub struct Sources {
    /// The ticket's own Claude sessions (every run's, and the one it has now).
    pub own: HashSet<String>,
    /// Its huddles' helper agents' sessions.
    pub helpers: HashSet<String>,
    /// Side calls (no transcript): (at ms, dollars).
    pub side: Vec<(f64, f64)>,
    pub runs: Vec<TicketRun>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Share {
    /// In the window going on now (None without one, or before its numbers are in).
    pub now: Option<f64>,
    /// All windows added up (None when the ticket ran only in windows with no numbers).
    pub total: Option<f64>,
    /// The huddle helpers' part of `total`.
    pub helpers: f64,
    /// Per run (as `runs`), its part of the ticket's own share.
    pub runs: Vec<Option<f64>>,
}

pub fn share(h: &History, k: Kind, src: &Sources, now: f64) -> Share {
    let mut out = Share { runs: vec![None; src.runs.len()], ..Default::default() };
    let mut known = false;
    let mut total = 0.0;
    // A ticket none of whose sessions any window saw (transcripts gone, or never written) counts at its runs' own
    // reported price; one whose sessions are known counts only what its transcripts say, so a run that crosses a
    // window's end isn't counted twice.
    let sessions_known = src.own.iter().any(|id| h.five.iter().chain(&h.week).any(|w| w.sessions.contains_key(id)));
    let groups = h.groups(k);
    // For dollars in a window where this Mac's transcripts show nothing (rate 0): the recent rate, else unknown.
    let recent = std::cell::OnceCell::new();
    // Every part of the window going on now counts (an account left and used again).
    let current = h.current(k, now).map(|w| w.resets);
    for w in h.list(k) {
        let Some(_) = w.machine else { continue };
        let inside = |t: f64| w.start <= t && t < w.end;
        let sum = |ids: &HashSet<String>| ids.iter().filter_map(|i| w.sessions.get(i)).sum::<f64>();
        let cli: Vec<f64> = src.runs.iter().map(|r| r.parts.iter().filter(|(at, _)| inside(ms(at))).map(|(_, c)| c).sum()).collect();
        let cli_sum: f64 = cli.iter().sum();
        let own = if sessions_known { sum(&src.own) } else { cli_sum };
        let helpers = sum(&src.helpers);
        let side: f64 = src.side.iter().filter(|(t, _)| inside(*t)).map(|(_, c)| c).sum();
        let mut rate = History::group_of(&groups, w).map_or(0.0, |g| g.rate);
        if rate == 0.0 && own + side + helpers > 0.0 {
            match *recent.get_or_init(|| h.rate(k, now)) {
                Some(r) => rate = r,
                None => continue,
            }
        }
        let mine = (own + side + helpers) * rate;
        if current == Some(w.resets) {
            *out.now.get_or_insert(0.0) += mine;
        }
        if own + side + helpers + cli_sum == 0.0 {
            continue;
        }
        known = true;
        total += mine;
        out.helpers += helpers * rate;
        if cli_sum > 0.0 {
            for (i, c) in cli.iter().enumerate() {
                if *c > 0.0 {
                    *out.runs[i].get_or_insert(0.0) += c / cli_sum * own * rate;
                }
            }
        }
    }
    let ran = !src.runs.is_empty() || !src.side.is_empty() || !src.helpers.is_empty();
    let any = h.list(k).iter().any(|w| w.machine.is_some());
    out.total = if known || (any && !ran) { Some(total) } else { None };
    out
}

/// `{ "claude": { "fiveHour": x, "week": y } }` from a share per kind (null for unknown).
pub fn plans_of(f: impl Fn(Kind) -> Option<f64>) -> Value {
    let mut m = Map::new();
    for k in Kind::ALL {
        m.insert(k.key().into(), f(k).map(num).unwrap_or(Value::Null));
    }
    json!({ PROVIDER: m })
}

#[derive(Default)]
struct FamilyPlan {
    claude: [Option<f64>; 2],
    codex: CodexRanges,
}

impl FamilyPlan {
    fn add(&mut self, claude: [Option<f64>; 2], codex: &CodexRanges) {
        self.codex.extend(codex);
        for (total, value) in self.claude.iter_mut().zip(claude) {
            if let Some(v) = value {
                *total.get_or_insert(0.0) += v;
            }
        }
    }

    fn value(self) -> Value {
        let mut result = plans_of(|k| self.claude[k as usize]);
        if let Some(c) = self.codex.totals() {
            result["codex"] = super::usage::codex_json(c);
        } else if self.claude.iter().all(Option::is_none) {
            return Value::Null;
        }
        result
    }
}

#[cfg(test)]
fn weekly_run(start: u32, end: u32) -> Vec<TicketRun> {
    let mut log = [start, end].map(|used| json!({"run":1,"event":{"type":"system","subtype":"rate_limits",
        "rate_limits":{"primary":{"windowDurationMins":10080,"usedPercent":used,"resetsAt":9000000}}}})).to_vec();
    log.push(json!({"run":1,"event":{"type":"result"}}));
    ticket_runs(&log)
}

#[test]
fn overlapping_codex_tasks_count_each_point_once() {
    let mut plan = FamilyPlan::default();
    for (start, end) in [(65, 69), (65, 69), (68, 70), (72, 73)] {
        plan.add([None; 2], &super::usage::codex_total(&weekly_run(start, end)));
    }
    assert_eq!(plan.value()["codex"]["week"].as_f64(), Some(6.0));
}

#[test]
fn codex_account_reports_across_parallel_tasks() {
    // Completed runs with nonzero changes during one 47% to 69% week segment.
    // Each tuple is (first report, last report, number of runs). Naive addition yields 111.
    let mut family = FamilyPlan::default();
    let mut src = Sources::default();
    for (start, end, count) in [
        (47, 48, 3), (48, 49, 4), (49, 50, 5), (50, 51, 4), (51, 52, 5), (51, 53, 1),
        (52, 53, 2), (53, 54, 4), (54, 55, 5), (55, 56, 4), (55, 57, 2), (56, 57, 3),
        (57, 58, 3), (58, 59, 4), (59, 60, 4), (60, 61, 3), (60, 62, 2), (61, 62, 2),
        (62, 63, 4), (62, 64, 1), (63, 64, 1), (63, 65, 2), (63, 66, 2), (64, 65, 2),
        (64, 66, 1), (64, 67, 1), (65, 66, 2), (65, 67, 1), (66, 67, 2), (66, 68, 2),
        (66, 69, 1), (67, 68, 2), (67, 69, 2), (68, 69, 3),
    ] {
        for _ in 0..count {
            let runs = weekly_run(start, end);
            family.add([None; 2], &super::usage::codex_total(&runs));
            src.runs.extend(runs);
        }
    }
    let card = family.value();
    let detail = super::usage::ticket_usage(&src, &History::default(), 0.0, None, &Value::Null, 0.0, card.clone());
    assert_eq!(card["codex"]["week"].as_f64(), Some(22.0));
    assert_eq!(detail["family"], card);
    assert_eq!(detail["plans"]["codex"]["week"]["total"], card["codex"]["week"]);
}

#[test]
fn mixed_feature_keeps_codex_windows_separate() {
    let mut plan = FamilyPlan::default();
    plan.add([Some(16.0), None], &CodexRanges::default());
    plan.add([None; 2], &super::usage::codex_total(&weekly_run(0, 6)));
    plan.add([None; 2], &super::usage::codex_total(&weekly_run(6, 7)));
    let value = plan.value();
    assert_eq!(value["claude"]["fiveHour"].as_f64(), Some(16.0));
    assert_eq!(value["codex"]["week"].as_f64(), Some(7.0));
    assert!(value["codex"]["fiveHour"].is_null());
}


/// Side calls with their times (`side-spend.jsonl`, a small file).
fn side_entries(file: &Path) -> Vec<(f64, f64)> {
    let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|e| {
            let c = e.get("costUsd").and_then(Value::as_f64).filter(|c| *c > 0.0)?;
            let t = ms(s(&e, "at"));
            (!t.is_nan()).then_some((t, c))
        })
        .collect()
}

// ---------- the meter ----------

pub(super) type Stamp = (u64, Option<SystemTime>);

pub(super) fn stamp(p: &Path) -> Stamp {
    std::fs::metadata(p).map(|m| (m.len(), m.modified().ok())).unwrap_or((0, None))
}

/// A card's numbers, kept until its sources change.
#[derive(Clone)]
struct Card {
    key: (Stamp, Stamp, u64, u64),
    plan: [Option<f64>; 2],
    /// Retain intervals for family aggregation and cache totals for card reads.
    codex: Arc<CodexRanges>,
    codex_totals: Option<[Option<f64>; 2]>,
    /// Its own and its helpers' sessions.
    sessions: Arc<Vec<String>>,
}

pub struct PlanMeter {
    file: PathBuf,
    projects: PathBuf,
    index: Mutex<LogIndex>,
    hist: RwLock<Arc<History>>,
    /// Bumped whenever the history changes.
    generation: AtomicU64,
    cards: RwLock<HashMap<(String, String), Card>>,
    families: RwLock<HashMap<(String, String), Value>>,
    side: Mutex<HashMap<PathBuf, (Stamp, Arc<Vec<(f64, f64)>>)>>,
    /// The sessions of the tickets that show numbers (open ones): windows they use aren't pruned. None until the cards
    /// were worked out once.
    pinned: RwLock<Option<Arc<HashSet<String>>>>,
    read: AtomicU64,
    /// Whose sessions they are, for "What used the 5 hours" (`plan_use.rs`). None until worked out once.
    pub(super) uses: RwLock<Option<Arc<super::plan_use::UseIndex>>>,
    /// A screen shows the list: the background job makes its next pass now.
    pub(super) wanted: tokio::sync::Notify,
    /// Passes made, for Refresh to wait for the next one.
    pub(super) passes: tokio::sync::watch::Sender<u64>,
}

static METER: OnceLock<Arc<PlanMeter>> = OnceLock::new();

/// The board's meter, once the board started it (views, huddles and schedules read it).
pub fn meter() -> Option<&'static Arc<PlanMeter>> {
    METER.get()
}

impl crate::index::view::PlanShares for PlanMeter {
    fn card(&self, slug: &str, id: &str) -> Value {
        PlanMeter::card(self, slug, id)
    }
    fn family(&self, slug: &str, id: &str) -> Value {
        PlanMeter::family(self, slug, id)
    }
}

impl PlanMeter {
    pub fn new(root: &Path, projects: PathBuf) -> PlanMeter {
        let file = root.join(PLAN_FILE);
        let hist = History::load(&file, &ckanban_core::DataDir::new(root).usage_windows());
        PlanMeter {
            file,
            projects,
            index: Mutex::new(LogIndex::new()),
            hist: RwLock::new(Arc::new(hist)),
            generation: AtomicU64::new(0),
            cards: RwLock::new(HashMap::new()),
            families: RwLock::new(HashMap::new()),
            side: Mutex::new(HashMap::new()),
            pinned: RwLock::new(None),
            read: AtomicU64::new(0),
            uses: RwLock::new(None),
            wanted: tokio::sync::Notify::new(),
            passes: tokio::sync::watch::channel(0).0,
        }
    }

    /// Runs `f` on the transcript index. Only for the background job: the index is locked while transcripts are read.
    pub(super) fn with_index<T>(&self, f: impl FnOnce(&LogIndex) -> T) -> T {
        f(&self.index.lock())
    }

    pub fn history(&self) -> Arc<History> {
        self.hist.read().clone()
    }

    /// Transcript messages the index has read (as of the last pass): the same number means nothing ran on this Mac.
    fn messages_read(&self) -> u64 {
        self.read.load(Ordering::Relaxed)
    }

    /// One pass of the background job (blocking): the plan answer (if one was asked for), new transcript lines, the
    /// windows' numbers; the file is written only when something changed.
    pub fn tick(&self, answer: Option<&Value>, now: f64) {
        let mut h = (*self.history()).clone();
        let mut changed = answer.is_some_and(|a| h.record(a));
        {
            let mut idx = self.index.lock();
            idx.scan(&self.projects, now);
            changed |= h.summarize(&idx, now);
            self.read.store(idx.read, Ordering::Relaxed);
        }
        changed |= h.prune(now, self.pinned.read().as_deref());
        if changed {
            let text = serde_json::to_string(&h.to_json()).unwrap_or_default();
            if let Err(e) = ckanban_core::atomic::atomic_write(&self.file, text) {
                eprintln!("[plan] couldn't save {}: {e}", self.file.display());
            }
            *self.hist.write() = Arc::new(h);
            self.generation.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// `{ claude: { fiveHour, week } }`: dollars as plan % at the recent rate; null when there is no history.
    pub fn usd_to_plan(&self, usd: f64, now: f64) -> Value {
        let h = self.history();
        let rates: Vec<Option<f64>> = Kind::ALL.iter().map(|k| h.rate(*k, now)).collect();
        if rates.iter().all(Option::is_none) {
            return Value::Null;
        }
        plans_of(|k| rates[k as usize].map(|r| usd * r))
    }

    /// What these sessions used (all windows added up), e.g. a huddle's helpers.
    pub fn sessions_plan(&self, sessions: HashSet<String>, now: f64) -> Value {
        let h = self.history();
        let src = Sources { helpers: sessions, ..Default::default() };
        plans_of(|k| share(&h, k, &src, now).total)
    }

    /// The card's `{ claude: { fiveHour, week } }` (all windows added up), with `codex` beside it when a Codex run
    /// reported its plan; null until worked out or when unknown.
    pub fn card(&self, slug: &str, id: &str) -> Value {
        let cards = self.cards.read();
        let Some(c) = cards.get(&(slug.to_string(), id.to_string())) else { return Value::Null };
        let codex = c.codex_totals;
        if c.plan.iter().all(Option::is_none) && codex.is_none() {
            return Value::Null;
        }
        let mut v = plans_of(|k| c.plan[k as usize]);
        if let Some(x) = codex {
            v["codex"] = super::usage::codex_json(x);
        }
        v
    }

    /// A main ticket's feature total (itself and every ticket below it).
    pub fn family(&self, slug: &str, id: &str) -> Value {
        self.families.read().get(&(slug.to_string(), id.to_string())).cloned().unwrap_or(Value::Null)
    }

    pub(super) fn side_of(&self, file: &Path) -> Arc<Vec<(f64, f64)>> {
        let st = stamp(file);
        if let Some((s, v)) = self.side.lock().get(file)
            && *s == st
        {
            return v.clone();
        }
        let v = Arc::new(side_entries(file));
        self.side.lock().insert(file.to_path_buf(), (st, v.clone()));
        v
    }
}

impl Extras {
    /// What a ticket's plan share is worked out from (blocking: reads its run log from where it stopped).
    pub fn plan_sources(&self, slug: &str, id: &str, huddles: &[Arc<Value>]) -> Sources {
        let dir = ckanban_core::DataDir::new(self.root());
        let activity = self.run_logs.entries(&dir.activity_path(slug, id));
        let mut own: HashSet<String> = activity.iter().filter_map(|e| e.pointer("/event/session_id").and_then(Value::as_str)).filter(|x| !x.is_empty()).map(str::to_string).collect();
        if let Some(t) = self.core.index.ticket(slug, id) {
            own.extend(super::plan_use::saved_sessions(&t.json).map(str::to_string));
        }
        Sources { own, helpers: helper_sessions(huddles, id), side: self.plan.side_of(&dir.side_spend_path(slug, id)).to_vec(), runs: ticket_runs(&activity) }
    }

    /// A feature's total: the main ticket and every ticket below it (blocking).
    pub fn family_plan(&self, slug: &str, id: &str, now: f64) -> Value {
        // An open feature's total is worked out in the background already.
        let known = self.plan.family(slug, id);
        if !known.is_null() {
            return known;
        }
        let list = self.core.index.list(slug);
        let huddles = self.huddles.list(slug);
        let h = self.plan.history();
        let mut ids: Vec<String> = crate::index::family::family_below(&list, id).into_iter().map(|i| list.at(i).id.clone()).collect();
        if !ids.iter().any(|x| x == id) {
            ids.push(id.to_string());
        }
        let mut sum = FamilyPlan::default();
        for t in &ids {
            let src = self.plan_sources(slug, t, &huddles);
            let mut plan = [None; 2];
            for k in Kind::ALL {
                plan[k as usize] = share(&h, k, &src, now).total;
            }
            sum.add(plan, &super::usage::codex_total(&src.runs));
        }
        sum.value()
    }

    /// The cards' numbers: every ticket that shows a cost (working, In progress, Review) and the families of open
    /// main tickets. A card is worked out again only when its run log, side calls, helpers or the history changed.
    fn refresh_cards(&self, now: f64) {
        let dir = ckanban_core::DataDir::new(self.root());
        let generation = self.plan.generation.load(Ordering::Relaxed);
        let h = self.plan.history();
        // A copy: views keep reading the current numbers until the new ones replace them in one swap below.
        let old = self.plan.cards.read().clone();
        let mut cards: HashMap<(String, String), Card> = HashMap::new();
        let mut families: HashMap<(String, String), Value> = HashMap::new();
        let runs = &self.core.services.runs;
        for p in dir.list_profiles().unwrap_or_default() {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            let list = self.core.index.list(&slug);
            let mut wanted: Vec<usize> = Vec::new();
            let mut mains: Vec<usize> = Vec::new();
            for (i, t) in list.tickets.iter().enumerate() {
                let shows = t.status == "in_progress" || t.status == "review" || runs.is_running(&slug, &t.id);
                if shows {
                    wanted.push(i);
                }
                if t.main && t.status != "done" {
                    mains.push(i);
                    wanted.push(i);
                    wanted.extend(crate::index::family::family_below(&list, &t.id));
                }
            }
            if wanted.is_empty() {
                continue;
            }
            wanted.sort_unstable();
            wanted.dedup();
            let huddles = self.huddles.list(&slug);
            for i in wanted {
                let id = list.at(i).id.clone();
                let helpers = helper_sessions(&huddles, &id);
                let mut hh = std::collections::hash_map::DefaultHasher::new();
                let mut hs: Vec<&String> = helpers.iter().collect();
                hs.sort();
                hs.hash(&mut hh);
                let key = (stamp(&dir.activity_path(&slug, &id)), stamp(&dir.side_spend_path(&slug, &id)), hh.finish(), generation);
                let k2 = (slug.clone(), id.clone());
                let card = match old.get(&k2) {
                    Some(c) if c.key == key => c.clone(),
                    _ => {
                        let src = self.plan_sources(&slug, &id, &huddles);
                        let plan = [share(&h, Kind::FiveHour, &src, now).total, share(&h, Kind::Week, &src, now).total];
                        let codex = Arc::new(super::usage::codex_total(&src.runs));
                        Card { key, plan, codex_totals: codex.totals(), codex, sessions: Arc::new(src.own.iter().chain(&src.helpers).cloned().collect()) }
                    }
                };
                cards.insert(k2, card);
            }
            for m in mains {
                let id = list.at(m).id.clone();
                let mut sum = FamilyPlan::default();
                let mut members: Vec<usize> = crate::index::family::family_below(&list, &id);
                members.push(m);
                members.sort_unstable();
                members.dedup();
                for i in members {
                    if let Some(c) = cards.get(&(slug.clone(), list.at(i).id.clone())) {
                        sum.add(c.plan, &c.codex);
                    }
                }
                let value = sum.value();
                if !value.is_null() {
                    families.insert((slug.clone(), id), value);
                }
            }
        }
        let pinned: HashSet<String> = cards.values().flat_map(|c| c.sessions.iter().cloned()).collect();
        *self.plan.cards.write() = cards;
        *self.plan.families.write() = families;
        *self.plan.pinned.write() = Some(Arc::new(pinned));
    }

    /// `GET /api/plan`: the plan's windows now (from the usage answer), the dollar → % rates, how many tickets work, and
    /// until when Claude tickets wait for a limit (over every account, as the tickets themselves say it). Blocking, short.
    pub fn plan_totals(&self, answer: &Value, now: f64) -> Value {
        let h = self.plan.history();
        let windows = answer.get("windows").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut m = Map::new();
        for k in Kind::ALL {
            let w = windows.iter().find(|w| s(w, "key") == k.usage_key());
            m.insert(
                k.key().into(),
                json!({
                    "utilization": w.and_then(|w| w.get("percent")).cloned().unwrap_or(Value::Null),
                    "resetsAt": w.and_then(|w| w.get("resetsAt")).cloned().unwrap_or(Value::Null),
                    "pctPerUsd": h.rate(k, now).map(num),
                }),
            );
        }
        let working = self.core.services.runs.running_tickets().len();
        let mut out = json!({ "plans": { PROVIDER: m }, "working": working, "fetchedAt": answer.get("fetchedAt").cloned().unwrap_or(Value::Null) });
        out["fullUntil"] = json!(ckanban_core::claude_accounts::full_until(self.root(), now).map(ckanban_core::time::iso));
        out["credit"] = json!(ckanban_core::claude_accounts::pool().is_none_or(|p| p.credit()));
        if let Some(e) = answer.get("error") {
            out["error"] = e.clone();
        }
        if answer.get("stale").is_some() {
            out["stale"] = true.into();
        }
        out
    }

    /// Starts the background job (see the module's notes). `plan(true)` is the plan usage answer through the usage
    /// cache (it may ask Anthropic), `plan(false)` the cached answer only: every answer the cache gets (the header's
    /// checks, Refresh) is recorded too.
    pub fn start_plan(self: &Arc<Self>, plan: Arc<dyn Fn(bool) -> futures_util::future::BoxFuture<'static, Value> + Send + Sync>) {
        let _ = METER.set(self.plan.clone());
        let _ = crate::index::view::PLAN_SHARES.set(self.plan.clone());
        let x = self.clone();
        let task = tokio::spawn(async move {
            // Let the board finish starting first; the first plan check waits longer so a short-lived daemon (tests,
            // the speed check) never asks Anthropic on its own.
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(20)) => {}
                _ = x.plan.wanted.notified() => {}
            }
            // Cards get their numbers from the saved history at once; the first transcript read can take a while.
            let x0 = x.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let now = ckanban_core::time::now_ms();
                x0.refresh_uses(now);
                x0.refresh_cards(now);
            })
            .await;
            let started = ckanban_core::time::now_ms();
            let (mut last_plan, mut last_scan) = (started - 7.0 * MINUTE, f64::NEG_INFINITY);
            // Messages read when the plan was last asked, and the last answer recorded.
            let mut read_at_ask: Option<u64> = None;
            let mut recorded = String::new();
            let mut asked = false;
            loop {
                let now = ckanban_core::time::now_ms();
                let active = !x.core.services.runs.running_tickets().is_empty();
                let (plan_every, scan_every) = if active { (10.0 * MINUTE, MINUTE) } else { (30.0 * MINUTE, 5.0 * MINUTE) };
                let mut answer = None;
                // A screen that shows the list: the usage cache decides whether Anthropic is really asked (at most
                // every 4 minutes).
                if asked {
                    answer = Some(plan(true).await);
                } else if now - last_plan >= plan_every {
                    last_plan = now;
                    // While idle, ask only when something ran on this Mac since the last ask.
                    let read = x.plan.messages_read();
                    if active || read_at_ask != Some(read) {
                        read_at_ask = Some(read);
                        answer = Some(plan(true).await);
                    }
                }
                let answer = match answer {
                    Some(a) => Some(a),
                    None => Some(plan(false).await).filter(|a| a.get("windows").is_some() && s(a, "fetchedAt") != recorded),
                };
                asked = false;
                if let Some(a) = &answer {
                    recorded = s(a, "fetchedAt").to_string();
                }
                if answer.is_some() || now - last_scan >= scan_every {
                    last_scan = now;
                    let x2 = x.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let now = ckanban_core::time::now_ms();
                        x2.plan.tick(answer.as_ref(), now);
                        x2.refresh_uses(now);
                        x2.refresh_cards(now);
                    })
                    .await;
                    x.plan.passes.send_modify(|n| *n += 1);
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(30)) => {}
                    _ = x.plan.wanted.notified() => {
                        asked = true;
                        // However many screens ask, at most one pass every few seconds.
                        tokio::time::sleep(Duration::from_millis(500).max(Duration::from_secs(5).saturating_sub(Duration::from_millis((ckanban_core::time::now_ms() - last_scan).max(0.0) as u64)))).await;
                    }
                }
            }
        });
        self.core.on_stop("plan meter", move || task.abort());
    }
}

/// The helper agents' sessions of the huddles a ticket hosts.
pub fn helper_sessions(huddles: &[Arc<Value>], ticket_id: &str) -> HashSet<String> {
    huddles
        .iter()
        .filter(|h| s(h, "hostTicket") == ticket_id)
        .flat_map(|h| h.get("participants").and_then(Value::as_array).cloned().unwrap_or_default())
        .flat_map(|p| agent_sessions(&p))
        .collect()
}

/// A helper agent's sessions: the one it has now and those it had before (`pastSessionIds`: "allow changes" gives a
/// started helper a new one). Empty for anyone else.
pub fn agent_sessions(p: &Value) -> Vec<String> {
    if s(p, "kind") != "agent" {
        return Vec::new();
    }
    let past = p.get("pastSessionIds").and_then(Value::as_array).into_iter().flatten();
    p.get("sessionId").into_iter().chain(past).filter_map(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: &str = "2026-12-01T10:00:00.000Z";

    fn line(sid: &str, id: &str, at: &str, out_tokens: u64) -> String {
        json!({ "type": "assistant", "sessionId": sid, "timestamp": at, "requestId": format!("r{id}"),
            "message": { "id": id, "model": "claude-opus-5-5", "usage": { "output_tokens": out_tokens } } })
        .to_string()
    }

    #[test]
    fn index_reads_new_lines_only_and_prices_per_session() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("proj");
        std::fs::create_dir_all(dir.join("s1/subagents")).unwrap();
        // 50,000 output tokens of Opus 5.5 = $1.
        std::fs::write(dir.join("s1.jsonl"), format!("{}\n{}\n", line("s1", "m1", T0, 50_000), line("s1", "m1", T0, 50_000))).unwrap();
        std::fs::write(dir.join("s1/subagents/agent-a.jsonl"), format!("{}\n", line("s1", "m2", "2026-12-01T10:01:00.000Z", 25_000))).unwrap();
        std::fs::write(dir.join("s2.jsonl"), format!("{}\n", line("s2", "m3", "2026-12-01T11:00:00.000Z", 100_000))).unwrap();
        let now = ms("2026-12-01T12:00:00.000Z");
        let mut idx = LogIndex::new();
        idx.scan(d.path(), now);
        let (all, by) = idx.between(ms("2026-12-01T09:00:00.000Z"), now);
        assert_eq!(all, 3.5);
        assert_eq!(by["s1"], 1.5);
        assert_eq!(by["s2"], 2.0);
        // An appended line is read from where the last scan stopped; the rest isn't read again.
        let mut f = std::fs::OpenOptions::new().append(true).open(dir.join("s2.jsonl")).unwrap();
        std::io::Write::write_all(&mut f, format!("{}\n", line("s2", "m4", "2026-12-01T11:30:00.000Z", 50_000)).as_bytes()).unwrap();
        idx.scan(d.path(), now);
        assert_eq!(idx.between(ms("2026-12-01T09:00:00.000Z"), now).0, 4.5);
        assert_eq!(idx.between(ms("2026-12-01T10:30:00.000Z"), now).0, 3.0);
    }

    /// The board copies a conversation under a new id (Branch, the context check): the copy holds the same messages.
    #[test]
    fn a_copied_conversation_keeps_its_cost_with_the_original() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("proj");
        std::fs::create_dir_all(&p).unwrap();
        let now = ms("2026-12-06T12:00:00.000Z");
        let (l1, l2) = (|s: &str| line(s, "m1", "2026-12-06T10:00:30.000Z", 1000), |s: &str| line(s, "m2", "2026-12-06T10:05:30.000Z", 2000));
        std::fs::write(p.join("old.jsonl"), format!("{}\n", l1("old"))).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        // Whatever order the folder lists them in, one of these copies would come before the original.
        for i in 0..8 {
            std::fs::write(p.join(format!("copy{i}.jsonl")), format!("{}\n", l1(&format!("copy{i}")))).unwrap();
        }
        let mut idx = LogIndex::new();
        idx.scan(d.path(), now);
        let day = |idx: &LogIndex| idx.between(now - 5.0 * HOUR, now);
        let (total, by) = day(&idx);
        assert_eq!(by.keys().collect::<Vec<_>>(), ["old"]);
        // A copy read before the original's newest line gives it back when that line is read.
        idx.add_line(&l2("copy1"), now - DAY, now);
        idx.add_line(&l2("old"), now - DAY, now - DAY);
        let (both, by) = day(&idx);
        assert_eq!(by.keys().collect::<Vec<_>>(), ["old"]);
        assert!((both - total * 3.0).abs() < 1e-6 && (by["old"] - both).abs() < 1e-6);
    }

    fn answer(five: f64, five_end: &str, week: f64, week_end: &str, at: &str) -> Value {
        json!({ "windows": [
            { "key": "five_hour", "label": "x", "percent": five, "resetsAt": five_end },
            { "key": "seven_day", "label": "y", "percent": week, "resetsAt": week_end },
        ], "fetchedAt": at })
    }

    #[test]
    fn history_records_both_windows_and_works_out_shares() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("proj");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("t1.jsonl"), format!("{}\n", line("t1", "a", "2026-12-01T10:10:00.000Z", 50_000))).unwrap();
        std::fs::write(dir.join("h1.jsonl"), format!("{}\n", line("h1", "b", "2026-12-01T10:20:00.000Z", 50_000))).unwrap();
        std::fs::write(dir.join("me.jsonl"), format!("{}\n", line("me", "c", "2026-12-01T10:30:00.000Z", 100_000))).unwrap();
        let mut h = History::default();
        assert!(h.record(&answer(20.0, "2026-12-01T15:00:00.000Z", 4.0, "2026-12-05T00:00:00.000Z", "2026-12-01T11:00:00.000Z")));
        // The same window seen again (reset time a few seconds off) is updated, not added.
        assert!(h.record(&answer(40.0, "2026-12-01T15:00:04.000Z", 8.0, "2026-12-05T00:00:00.000Z", "2026-12-01T12:00:00.000Z")));
        assert!(!h.record(&answer(10.0, "2026-12-01T15:00:00.000Z", 1.0, "2026-12-05T00:00:00.000Z", "2026-12-01T11:30:00.000Z")));
        assert_eq!((h.five.len(), h.week.len()), (1, 1));
        let now = ms("2026-12-01T12:30:00.000Z");
        let mut idx = LogIndex::new();
        idx.scan(d.path(), now);
        assert!(h.summarize(&idx, now));
        assert!(!h.summarize(&idx, now));
        assert_eq!(h.five[0].machine, Some(4.0));
        let src = Sources { own: ["t1".to_string()].into(), helpers: ["h1".to_string()].into(), ..Default::default() };
        let five = share(&h, Kind::FiveHour, &src, now);
        // $2 of the Mac's $4 while the plan says 40%: 20%, half of it from the helper.
        assert_eq!(five.total, Some(20.0));
        assert_eq!(five.now, Some(20.0));
        assert_eq!(five.helpers, 10.0);
        assert_eq!(share(&h, Kind::Week, &src, now).total, Some(4.0));
        // Every session on the Mac adds up to the plan's own number.
        let all = Sources { own: ["t1", "h1", "me"].iter().map(|x| x.to_string()).collect(), ..Default::default() };
        assert_eq!(share(&h, Kind::FiveHour, &all, now).total, Some(40.0));
        // The file round-trips.
        let file = d.path().join(PLAN_FILE);
        std::fs::write(&file, h.to_json().to_string()).unwrap();
        assert_eq!(History::load(&file, &d.path().join("none.json")), h);
        // $1 ≈ 10% of a 5-hour window here.
        assert_eq!(h.rate(Kind::FiveHour, now), Some(10.0));
    }

    #[test]
    fn a_ticket_with_no_history_is_unknown_and_runs_split_by_cost() {
        let h = History::default();
        let at = |a: &str, c: f64| (a.to_string(), c);
        let run = |parts: Vec<(String, f64)>| TicketRun { run: json!(1), kind: json!("work"), started_at: json!(T0), model: None, tokens: 0.0, cost_usd: 0.0, parts, codex: Default::default() };
        let src = Sources { own: ["t".to_string()].into(), runs: vec![run(vec![at("2026-12-01T10:10:00.000Z", 1.0)]), run(vec![at("2026-12-01T10:20:00.000Z", 3.0)])], ..Default::default() };
        let now = ms("2026-12-01T12:00:00.000Z");
        assert_eq!(share(&h, Kind::FiveHour, &src, now).total, None);
        let mut h = History::default();
        h.five.push(Win {
            start: ms(T0),
            end: ms("2026-12-01T15:00:00.000Z"),
            resets: ms("2026-12-01T15:00:00.000Z"),
            util: 50.0,
            seen_at: "2026-12-01T12:00:00.000Z".into(),
            machine: Some(10.0),
            seen_machine: Some(10.0),
            sessions: [("t".to_string(), 8.0)].into(),
        });
        let s = share(&h, Kind::FiveHour, &src, now);
        assert_eq!(s.total, Some(40.0));
        assert_eq!(s.runs, vec![Some(10.0), Some(30.0)]);
        // Nothing in the week: 0, known.
        assert_eq!(share(&h, Kind::Week, &src, now).total, None);
        // Run cost in a window where no transcript shows anything (rate 0): unknown without a recent rate, else
        // the run's own cost at that rate.
        let mut h0 = History::default();
        let empty = Win { machine: Some(0.0), seen_machine: Some(0.0), sessions: HashMap::new(), ..h.five[0].clone() };
        h0.five.push(empty.clone());
        assert_eq!(share(&h0, Kind::FiveHour, &src, now).total, None);
        let mut old = h.five[0].clone();
        old.start -= DAY;
        old.end -= DAY;
        old.resets -= DAY;
        old.sessions = [("other".to_string(), 10.0)].into();
        h0.five.insert(0, old);
        // The day before: 50% for $10, 5%/$; the runs' $4 → 20%.
        assert_eq!(share(&h0, Kind::FiveHour, &src, now).total, Some(20.0));
    }

    #[test]
    fn switching_accounts_gives_each_moment_one_window() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("proj");
        std::fs::create_dir_all(&dir).unwrap();
        // Account A: $2 at 10:30 (ticket a). Switch to B at about 12:45: $1 at 13:00 (ticket b). Back to A at 15:30
        // (A's week still going): $1 at 15:40 (ticket a2).
        std::fs::write(dir.join("a.jsonl"), format!("{}\n", line("a", "1", "2026-12-01T10:30:00.000Z", 100_000))).unwrap();
        std::fs::write(dir.join("b.jsonl"), format!("{}\n", line("b", "2", "2026-12-01T13:00:00.000Z", 50_000))).unwrap();
        std::fs::write(dir.join("a2.jsonl"), format!("{}\n", line("a2", "3", "2026-12-01T15:40:00.000Z", 50_000))).unwrap();
        let mut h = History::default();
        // A: 5h window 10:00-15:00, week ending 5 Dec.
        assert!(h.record(&answer(100.0, "2026-12-01T15:00:00.000Z", 30.0, "2026-12-05T00:00:00.000Z", "2026-12-01T12:30:00.000Z")));
        // B: its 5h window started 11:00 (used elsewhere), week ending 7 Dec.
        assert!(h.record(&answer(10.0, "2026-12-01T16:00:00.000Z", 5.0, "2026-12-07T00:00:00.000Z", "2026-12-01T13:30:00.000Z")));
        // A's parts end at its last check (12:30), B's start there: nothing overlaps.
        assert_eq!(h.five.len(), 2);
        assert_eq!(h.five[0].end, ms("2026-12-01T12:30:00.000Z"));
        assert_eq!(h.five[1].start, ms("2026-12-01T12:30:00.000Z"));
        assert_eq!(h.week[0].end, ms("2026-12-01T12:30:00.000Z"));
        // Back to A: A's week gets a second part, B's week ends at its last check.
        assert!(h.record(&answer(1.0, "2026-12-01T20:30:00.000Z", 40.0, "2026-12-05T00:00:00.000Z", "2026-12-01T15:45:00.000Z")));
        assert_eq!(h.week.len(), 3);
        assert_eq!(h.week[1].end, ms("2026-12-01T13:30:00.000Z"));
        assert_eq!((h.week[2].start, h.week[2].resets), (ms("2026-12-01T13:30:00.000Z"), ms("2026-12-05T00:00:00.000Z")));
        assert_eq!(h.week[0].util, 40.0);
        for k in Kind::ALL {
            let l = h.list(k);
            assert!(l.windows(2).all(|p| p[0].end <= p[1].start), "{k:?} parts overlap");
        }
        let now = ms("2026-12-01T16:30:00.000Z");
        let mut idx = LogIndex::new();
        idx.scan(d.path(), now);
        h.summarize(&idx, now);
        let src = |id: &str| Sources { own: [id.to_string()].into(), ..Default::default() };
        let week = |id: &str| share(&h, Kind::Week, &src(id), now).total.unwrap();
        // A's week: 40% over A's $3 on this Mac (both parts), B's 5%: every session counted once, at its own plan's rate.
        assert!((week("a") - 80.0 / 3.0).abs() < 1e-9);
        assert!((week("a2") - 40.0 / 3.0).abs() < 1e-9);
        assert!((week("b") - 5.0).abs() < 1e-9);
        // The share's `now` counts every part of the window going on: A's first one too.
        let cur = h.current(Kind::Week, now).unwrap();
        assert_eq!(cur.resets, ms("2026-12-05T00:00:00.000Z"));
        assert!((share(&h, Kind::Week, &src("a2"), now).now.unwrap() - 40.0 / 3.0).abs() < 1e-9);
        assert!((share(&h, Kind::Week, &src("a"), now).now.unwrap() - 80.0 / 3.0).abs() < 1e-9);
        assert_eq!(share(&h, Kind::Week, &src("b"), now).now, Some(0.0));
    }

    #[test]
    fn an_early_reset_ends_the_old_window_and_pruning_keeps_open_tickets() {
        let mut h = History::default();
        h.record(&answer(80.0, "2026-12-01T15:00:00.000Z", 10.0, "2026-12-05T00:00:00.000Z", "2026-12-01T11:00:00.000Z"));
        // Anthropic reset the 5-hour limit at 12:00: the next answer has a window ending 17:00.
        h.record(&answer(2.0, "2026-12-01T17:00:00.000Z", 10.0, "2026-12-05T00:00:00.000Z", "2026-12-01T12:10:00.000Z"));
        assert_eq!((h.five[0].end, h.five[1].start), (ms("2026-12-01T12:00:00.000Z"), ms("2026-12-01T12:00:00.000Z")));
        h.five[0].sessions = [("open".to_string(), 1.0)].into();
        h.five[1].sessions = [("done".to_string(), 1.0)].into();
        let later = ms("2026-12-30T00:00:00.000Z");
        // Not known yet which tickets are open: nothing goes.
        assert!(!h.prune(later, None));
        let pinned: HashSet<String> = ["open".to_string()].into();
        assert!(h.prune(later, Some(&pinned)));
        assert_eq!(h.five.len(), 1);
        assert_eq!(h.five[0].sessions.keys().next().map(String::as_str), Some("open"));
        // Half a year on, it goes too.
        assert!(h.prune(ms("2027-06-30T00:00:00.000Z"), Some(&pinned)));
        assert!(h.five.is_empty());
    }

    #[test]
    fn an_old_file_with_overlapping_windows_is_untangled() {
        let w = |start: &str, end: &str, seen: &str| Win { start: ms(start), end: ms(end), resets: ms(end), seen_at: seen.into(), ..Default::default() };
        let l = untangle(vec![w("2026-12-01T12:00:00.000Z", "2026-12-01T17:00:00.000Z", "2026-12-01T13:00:00.000Z"), w("2026-12-01T10:00:00.000Z", "2026-12-01T15:00:00.000Z", "2026-12-01T11:30:00.000Z")]);
        assert_eq!(l.len(), 2);
        assert_eq!((l[0].end, l[1].start), (ms("2026-12-01T12:00:00.000Z"), ms("2026-12-01T12:00:00.000Z")));
    }

    #[test]
    fn a_helper_keeps_its_old_sessions() {
        let huddles = vec![Arc::new(json!({ "hostTicket": "t1", "participants": [
            { "kind": "agent", "handle": "r", "sessionId": "new", "pastSessionIds": ["old"] },
            { "kind": "ticket-main", "sessionId": "main" },
        ] }))];
        let got = helper_sessions(&huddles, "t1");
        assert_eq!(got, ["new".to_string(), "old".to_string()].into());
        let got = helper_sessions(&[Arc::new(json!({ "hostTicket": "t1", "participants": [{ "kind": "agent", "sessionId": null, "pastSessionIds": ["old"] }] }))], "t1");
        assert_eq!(got, ["old".to_string()].into());
    }

    /// On this Mac (`cargo test -p ckanban-board real_mac_numbers -- --ignored --nocapture`): reads the real
    /// transcripts and the last plan answer, then adds up every ticket's share on every board and compares it with
    /// what Claude reports. Reads only; writes nothing.
    #[test]
    #[ignore]
    fn real_mac_numbers() {
        let home = ckanban_core::home::home_dir();
        let data = std::env::var("CKANBAN_HOME").map(PathBuf::from).unwrap_or_else(|_| home.join(".claude-kanban"));
        let last: Value = serde_json::from_str(&std::fs::read_to_string(data.join("usage-last.json")).unwrap()).unwrap();
        let answer = last["last"].clone();
        let now = ckanban_core::time::now_ms();
        let mut h = History::load(&data.join(PLAN_FILE), &data.join("usage-windows.json"));
        h.record(&answer);
        let t0 = std::time::Instant::now();
        let mut idx = LogIndex::new();
        idx.scan(&super::super::usage::claude_projects_dir(), now);
        let first = t0.elapsed();
        let t1 = std::time::Instant::now();
        idx.scan(&super::super::usage::claude_projects_dir(), now);
        println!("first scan {first:?} ({} files), second scan {:?}", idx.files.len(), t1.elapsed());
        h.summarize(&idx, now);
        let mut tickets: Vec<(String, Sources)> = Vec::new();
        let profiles = data.join("profiles");
        for b in std::fs::read_dir(&profiles).unwrap().flatten() {
            let huddles: Vec<Arc<Value>> = std::fs::read_dir(b.path().join("huddles"))
                .map(|rd| rd.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "json")).filter_map(|e| serde_json::from_str(&std::fs::read_to_string(e.path()).ok()?).ok()).map(Arc::new).collect())
                .unwrap_or_default();
            let Ok(rd) = std::fs::read_dir(b.path().join("tickets")) else { continue };
            for t in rd.flatten() {
                let id = t.file_name().to_string_lossy().to_string();
                let Ok(text) = std::fs::read_to_string(t.path().join("activity.jsonl")) else { continue };
                if std::fs::metadata(t.path().join("activity.jsonl")).and_then(|m| m.modified()).map(ckanban_core::time::system_ms).unwrap_or(0.0) < now - 8.0 * DAY {
                    continue;
                }
                let own: HashSet<String> = text.lines().filter(|l| l.contains("\"session_id\"")).filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter_map(|e| e.pointer("/event/session_id").and_then(Value::as_str).map(str::to_string)).collect();
                tickets.push((id.clone(), Sources { own, helpers: helper_sessions(&huddles, &id), ..Default::default() }));
            }
        }
        for k in Kind::ALL {
            let Some(w) = h.current(k, now) else { continue };
            let groups = h.groups(k);
            let g = History::group_of(&groups, w).unwrap();
            let sum: f64 = tickets.iter().map(|(_, s)| share(&h, k, s, now).now.unwrap_or(0.0)).sum();
            let mut top: Vec<(String, f64)> = tickets.iter().map(|(i, s)| (i.clone(), share(&h, k, s, now).now.unwrap_or(0.0))).filter(|x| x.1 > 0.0).collect();
            top.sort_by(|a, b| b.1.total_cmp(&a.1));
            println!(
                "{}: Claude says {:.1}% (seen {}), Mac ${:.2} (${:.2} by then), board tickets add up to {:.1}% ({} tickets); rate {:.3}%/$; top {:?}",
                k.key(), g.util, g.seen_at, g.machine.unwrap_or(0.0), g.seen_machine.unwrap_or(0.0), sum, top.len(), g.rate, &top[..top.len().min(5)]
            );
        }
        println!("rates: 5h {:?}, week {:?}; file would be {} bytes", h.rate(Kind::FiveHour, now), h.rate(Kind::Week, now), h.to_json().to_string().len());
    }
}

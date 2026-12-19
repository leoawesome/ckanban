//! `src/usage/ticket-usage.ts`: a ticket's runs and their cost from `RunLogIndex` (its run log, only the lines that
//! matter, read from where it stopped), and the Usage tab's answer with the plan % worked out in `plan.rs`. Also `team-usage` (`src/huddle/huddle-usage.ts`)
//! and a ticket's huddle teammates' spend (`teammateSpend`), from the huddle files every board keeps.
//! All file work is blocking: callers run it on the blocking pool.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use ckanban_core::jsonl::ReadAt;
use ckanban_core::jsnum::num;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Map, Value};

use super::learn::s;
use crate::runs::js::{strict_eq, to_string};
use crate::runs::run_log::{log_stat, open_log};

const LOG_CHUNK: u64 = 1 << 20;

/// `num`: a finite number above 0, else 0.
fn pos(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64).filter(|x| x.is_finite() && *x > 0.0).unwrap_or(0.0)
}

// ---------- reading whole lines ----------

/// `readLines`: the whole lines between `from` and `to`, a chunk at a time; the offset after the last whole line.
pub fn read_lines(src: &dyn ReadAt, from: u64, to: u64, each: &mut dyn FnMut(&str)) -> std::io::Result<u64> {
    let mut carry: Vec<u8> = Vec::new();
    let mut pos = from;
    while pos < to {
        let end = to.min(pos + LOG_CHUNK);
        let mut got = vec![0u8; (end - pos) as usize];
        let mut n = 0;
        while n < got.len() {
            let r = src.read_at(&mut got[n..], pos + n as u64)?;
            if r == 0 {
                break;
            }
            n += r;
        }
        got.truncate(n);
        pos = end;
        carry.extend_from_slice(&got);
        let Some(cut) = carry.iter().rposition(|b| *b == b'\n') else { continue };
        let text = String::from_utf8_lossy(&carry[..cut]).into_owned();
        for line in text.split('\n') {
            each(line);
        }
        carry.drain(..=cut);
        if n == 0 {
            break;
        }
    }
    Ok(pos - carry.len() as u64)
}

// ---------- machine-wide Claude Code cost ----------

// Claude-only: Claude Code's transcripts, for the plan meter (`Capabilities::usage_meter`).
pub fn claude_projects_dir() -> PathBuf {
    let base = std::env::var("CLAUDE_CONFIG_DIR").ok().filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| ckanban_core::home::home_dir().join(".claude"));
    base.join("projects")
}

/// A file read at offsets (`read_lines`).
pub struct FileAt(pub std::fs::File);

impl ReadAt for FileAt {
    fn size(&self) -> u64 {
        self.0.metadata().map(|m| m.len()).unwrap_or(0)
    }
    fn read_at(&self, buf: &mut [u8], pos: u64) -> std::io::Result<usize> {
        std::os::unix::fs::FileExt::read_at(&self.0, buf, pos)
    }
}

// ---------- per-ticket runs ----------

/// `TicketRun`.
#[derive(Clone, Debug)]
pub struct TicketRun {
    pub run: Value,
    pub kind: Value,
    pub started_at: Value,
    pub model: Option<String>,
    pub tokens: f64,
    pub cost_usd: f64,
    /// (at, cost) per result event.
    pub parts: Vec<(String, f64)>,
    /// Codex: the share of its plan's 5-hour and weekly windows the run used, from the plan reports in its log
    /// (`codex_share`); None for a run with no report (every other AI).
    pub codex: CodexRanges,
}

impl TicketRun {
    pub fn to_json(&self) -> Value {
        json!({
            "run": self.run, "kind": self.kind, "startedAt": self.started_at, "model": self.model, "tokens": num(self.tokens),
            "costUsd": num(self.cost_usd), "parts": self.parts.iter().map(|(at, c)| json!({ "at": at, "cost": num(*c) })).collect::<Vec<_>>(),
        })
    }
}

/// `ticketRuns`: a ticket's activity split into runs with their cost and tokens.
pub fn ticket_runs(activity: &[Value]) -> Vec<TicketRun> {
    struct Cur {
        r: TicketRun,
        marked: bool,
        done: bool,
        models: Vec<(String, f64)>,
        /// Codex: the last plan report's (used %, reset s) per window kind.
        plan_seen: HashMap<(String, usize), (f64, f64)>,
    }
    let mut out: Vec<Cur> = Vec::new();
    let mut last_total: HashMap<String, f64> = HashMap::new();
    let mut last_model: HashMap<String, (f64, f64)> = HashMap::new();
    for e in activity {
        let Some(ev) = e.get("event").filter(|v| v.is_object() || v.is_array()) else { continue };
        let ty = s(ev, "type");
        let marker = ty == "ckanban_run";
        let init = ty == "system" && s(ev, "subtype") == "init";
        let run = e.get("run").cloned().unwrap_or(Value::Null);
        let new = match out.last() {
            None => true,
            Some(c) => marker || !strict_eq(&c.r.run, &run) || e.get("run").is_none() != c.r.run.is_null() || (init && c.done && !c.marked),
        };
        if new {
            let kind = if marker {
                match ev.get("kind") {
                    Some(Value::Null) | None => Value::String("run".into()),
                    Some(k) => k.clone(),
                }
            } else {
                Value::String("run".into())
            };
            out.push(Cur {
                r: TicketRun { run, kind, started_at: e.get("at").cloned().unwrap_or(Value::Null), model: None, tokens: 0.0, cost_usd: 0.0, parts: Vec::new(), codex: Default::default() },
                marked: marker,
                done: false,
                models: Vec::new(),
                plan_seen: HashMap::new(),
            });
        }
        let cur = out.last_mut().expect("a run");
        if init && !cur.marked && cur.r.kind.as_str() == Some("run") && s(ev, "permissionMode") == "plan" {
            cur.r.kind = Value::String("planning".into());
        }
        if ty == "system" && s(ev, "subtype") == "rate_limits" {
            codex_share(&mut cur.plan_seen, &mut cur.r.codex, ev.get("rate_limits"));
            continue;
        }
        if ty != "result" {
            continue;
        }
        cur.done = true;
        let sid = match ev.get("session_id") {
            Some(Value::Null) | None => String::new(),
            Some(v) => to_string(v),
        };
        let total = pos(ev.get("total_cost_usd"));
        let prev = last_total.get(&sid).copied().unwrap_or(0.0);
        let cost = if total >= prev { total - prev } else { total };
        last_total.insert(sid.clone(), total);
        cur.r.cost_usd += cost;
        cur.r.parts.push((e.get("at").map(to_string).unwrap_or_else(|| "undefined".into()), cost));
        let mu = ev.get("modelUsage").and_then(Value::as_object).filter(|m| !m.is_empty());
        if let Some(mu) = mu {
            for (model, u) in mu {
                let now_tokens = pos(u.get("inputTokens")) + pos(u.get("outputTokens")) + pos(u.get("cacheReadInputTokens")) + pos(u.get("cacheCreationInputTokens"));
                let now_cost = pos(u.get("costUSD"));
                let k = format!("{sid}|{model}");
                let (bt, bc) = last_model.get(&k).copied().unwrap_or((0.0, 0.0));
                let grew = now_tokens >= bt && now_cost >= bc;
                last_model.insert(k, (now_tokens, now_cost));
                cur.r.tokens += if grew { now_tokens - bt } else { now_tokens };
                let add = if grew { now_cost - bc } else { now_cost };
                match cur.models.iter_mut().find(|(m, _)| m == model) {
                    Some(e) => e.1 += add,
                    None => cur.models.push((model.clone(), add)),
                }
            }
        } else if let Some(u) = ev.get("usage").filter(|u| ckanban_core::jsnum::truthy(Some(u))) {
            cur.r.tokens += pos(u.get("input_tokens")) + pos(u.get("output_tokens")) + pos(u.get("cache_read_input_tokens")) + pos(u.get("cache_creation_input_tokens"));
        }
    }
    out.into_iter()
        .filter(|c| c.done)
        .map(|mut c| {
            let mut models = c.models.clone();
            models.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            c.r.model = models.first().map(|m| m.0.clone());
            c.r
        })
        .collect()
}

/// Two plan reports whose reset times are this close (seconds) are the same window.
const SAME_WINDOW_S: f64 = 15.0 * 60.0;

/// Which window kind a Codex plan window is (0: 5-hour, 1: weekly), by its length, else by its place.
fn codex_kind(id: &str, w: &Value) -> Option<usize> {
    match w.get("windowDurationMins").and_then(Value::as_u64) {
        Some(300) => Some(0),
        Some(10080) => Some(1),
        Some(_) => None,
        None => match id {
            "primary" => Some(0),
            "secondary" => Some(1),
            _ => None,
        },
    }
}

/// Keep the observed intervals until the last aggregation (run, ticket or family).
/// Codex reports account-wide usage, so even the union can include unrelated work.
#[derive(Clone, Debug, Default)]
pub struct CodexRanges(Vec<Interval>);

#[derive(Clone, Debug)]
struct Interval {
    account: String,
    kind: usize,
    reset: f64,
    start: f64,
    end: f64,
}

impl CodexRanges {
    pub(super) fn extend(&mut self, other: &Self) {
        self.0.extend_from_slice(&other.0);
    }

    pub(super) fn totals(&self) -> Option<[Option<f64>; 2]> {
        if self.0.is_empty() {
            return None;
        }
        let mut totals = [None; 2];
        let mut ranges: Vec<_> = self.0.iter().collect();
        ranges.sort_unstable_by(|a, b| (&a.account, a.kind).cmp(&(&b.account, b.kind)).then_with(|| a.reset.total_cmp(&b.reset)));
        let mut rest = ranges.as_mut_slice();
        while let Some(&first) = rest.first() {
            let n = rest.partition_point(|r| r.account == first.account && r.kind == first.kind && r.reset - first.reset <= SAME_WINDOW_S);
            let (window, tail) = rest.split_at_mut(n);
            rest = tail;
            window.sort_unstable_by(|a, b| a.start.total_cmp(&b.start));
            let total = totals[first.kind].get_or_insert(0.0);
            let mut through: f64 = 0.0;
            for r in window {
                *total += (r.end - through.max(r.start)).max(0.0);
                through = through.max(r.end);
            }
        }
        Some(totals)
    }
}

/// The first sample sets a baseline. Only a confirmed later reset starts from zero.
/// Older logs carry no account ID and share the board's default Codex account.
fn codex_share(seen: &mut HashMap<(String, usize), (f64, f64)>, share: &mut CodexRanges, rl: Option<&Value>) {
    let Some(rl) = rl else { return };
    let account = s(rl, "accountId");
    for id in ["primary", "secondary"] {
        let Some(w) = rl.get(id).filter(|w| w.is_object()) else { continue };
        let Some(kind) = codex_kind(id, w) else { continue };
        let Some(end) = w.get("usedPercent").and_then(Value::as_f64).filter(|u| u.is_finite()) else { continue };
        let Some(reset) = w.get("resetsAt").and_then(Value::as_f64).filter(|t| *t > 0.0) else { continue };
        let key = (account.to_string(), kind);
        let Some((was, at)) = seen.get_mut(&key) else {
            seen.insert(key, (end, reset));
            continue;
        };
        if reset < *at - SAME_WINDOW_S {
            continue;
        }
        if reset > *at + SAME_WINDOW_S {
            *at = reset;
            *was = 0.0;
        }
        let start = *was;
        *was = start.max(end);
        share.0.push(Interval { account: account.to_string(), kind, reset: *at, start, end });
    }
}

pub(super) fn codex_total(runs: &[TicketRun]) -> CodexRanges {
    let mut ranges = CodexRanges::default();
    for r in runs {
        ranges.extend(&r.codex);
    }
    ranges
}

/// `{ fiveHour, week }` of a Codex share.
pub fn codex_json(v: [Option<f64>; 2]) -> Value {
    json!({ "fiveHour": v[0].map(num), "week": v[1].map(num) })
}

/// `GET .../tickets/:id/usage`: the ticket's runs with dollars (the Usage tab's fold), and its plan %: per plan,
/// per window kind, the share now, in all and from its huddle helpers, and per run (`plans`, `runs[].plans`).
/// The older fields stay: `pct5h`, `totals.pctCurrentWindow` and `pctLifetime` are the 5-hour numbers.
pub fn ticket_usage(src: &super::plan::Sources, hist: &super::plan::History, now: f64, window_error: Option<&str>, teammates: &Value, side: f64, family: Value) -> Value {
    use super::plan::{Kind, PROVIDER, plans_of, share};
    let shares: Vec<super::plan::Share> = Kind::ALL.iter().map(|k| share(hist, *k, src, now)).collect();
    let five = &shares[Kind::FiveHour as usize];
    let out_runs: Vec<Value> = src
        .runs
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let mut plans = plans_of(|k| shares[k as usize].runs[i]);
            if let Some(c) = r.codex.totals() {
                plans["codex"] = codex_json(c);
            }
            json!({
                "run": r.run, "kind": r.kind, "startedAt": r.started_at, "model": r.model, "tokens": num(r.tokens),
                "costUsd": num(r.cost_usd), "pct5h": five.runs[i].map(num), "plans": plans,
            })
        })
        .collect();
    let mut plan = Map::new();
    for k in Kind::ALL {
        let sh = &shares[k as usize];
        let window = hist.current(k, now).map(|w| json!({ "utilization": num(w.util), "resetsAt": ckanban_core::time::iso(w.resets), "seenAt": w.seen_at }));
        plan.insert(
            k.key().into(),
            json!({ "now": sh.now.map(num), "total": sh.total.map(num), "helpers": num(sh.helpers), "window": window, "pctPerUsd": hist.rate(k, now).map(num) }),
        );
    }
    let mut plans = Map::new();
    plans.insert(PROVIDER.into(), Value::Object(plan));
    // Codex: its share per window kind, from its own plan reports (no "now" or helpers: those are Claude's).
    if let Some(c) = codex_total(&src.runs).totals() {
        plans.insert("codex".into(), json!({ "fiveHour": { "total": c[0].map(num) }, "week": { "total": c[1].map(num) } }));
    }
    let team_cost = teammates.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0);
    let run_cost = src.runs.iter().fold(0.0, |a, r| a + r.cost_usd);
    let current = hist.current(Kind::FiveHour, now);
    let window = current.map(|w| json!({ "utilization": num(w.util), "resetsAt": ckanban_core::time::iso(w.resets), "seenAt": w.seen_at }));
    json!({
        "runs": out_runs,
        "totals": {
            "costUsd": num(run_cost + team_cost + side),
            "tokens": num(src.runs.iter().fold(0.0, |a, r| a + r.tokens)),
            "pctCurrentWindow": five.now.map(num),
            "pctLifetime": five.total.map(num),
        },
        "plans": plans,
        "family": family,
        "teammates": if team_cost != 0.0 && !team_cost.is_nan() { teammates.clone() } else { Value::Null },
        "sideCostUsd": num(side),
        "window": window,
        "windowError": if current.is_some() { Value::Null } else { window_error.map_or(Value::Null, |e| Value::String(e.into())) },
    })
}

// ---------- run log ----------

const RUN_FIELDS: [&str; 9] = ["type", "subtype", "kind", "permissionMode", "session_id", "total_cost_usd", "modelUsage", "usage", "rate_limits"];

static RUN_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^\{"run":(\d+),"at":"([^"]*)""#).expect("run line pattern"));

#[derive(Default)]
struct RunLog {
    offset: u64,
    size: u64,
    entries: Arc<Vec<Value>>,
    last_run: Option<f64>,
}

/// `RunLogIndex`: per log file, the entries `ticket_runs` needs, read from where the last read stopped.
#[derive(Default)]
pub struct RunLogIndex {
    files: Mutex<HashMap<PathBuf, Arc<Mutex<RunLog>>>>,
}

impl RunLogIndex {
    pub fn new() -> RunLogIndex {
        RunLogIndex::default()
    }

    /// `entries` (blocking).
    pub fn entries(&self, file: &Path) -> Vec<Value> {
        let slot = self.files.lock().entry(file.to_path_buf()).or_default().clone();
        let mut st = slot.lock();
        let Some(ls) = log_stat(file) else {
            *st = RunLog::default();
            return Vec::new();
        };
        let size = ls.size;
        if size < st.size {
            *st = RunLog::default();
        }
        if size <= st.offset {
            st.size = size;
            return st.entries.to_vec();
        }
        let Some(reader) = open_log(file) else { return st.entries.to_vec() };
        let size = size.min(reader.size());
        let mut entries = st.entries.to_vec();
        let mut last_run = st.last_run;
        let next = read_lines(&reader, st.offset, size, &mut |line| add_entry(&mut entries, &mut last_run, line));
        match next {
            Ok(n) => {
                st.offset = n;
                st.size = size;
                st.entries = Arc::new(entries);
                st.last_run = last_run;
                st.entries.to_vec()
            }
            Err(_) => {
                *st = RunLog::default();
                Vec::new()
            }
        }
    }
}

fn add_entry(entries: &mut Vec<Value>, last_run: &mut Option<f64>, line: &str) {
    if line.is_empty() {
        return;
    }
    let plan_report = line.contains("\"subtype\":\"rate_limits\"");
    let wanted = plan_report || line.contains("\"ckanban_run\"") || line.contains("\"subtype\":\"init\"") || line.contains("\"type\":\"result\"");
    if wanted {
        let Some(Value::Object(mut e)) = crate::runs::js::parse(line) else { return };
        let Some(ev) = e.get("event").filter(|v| v.is_object() || v.is_array()) else { return };
        let mut slim = Map::new();
        for k in RUN_FIELDS {
            if let Some(v) = ev.get(k) {
                slim.insert(k.into(), if k == "rate_limits" { slim_rate_limits(v) } else { v.clone() });
            }
        }
        e.insert("event".into(), Value::Object(slim));
        *last_run = Some(e.get("run").and_then(Value::as_f64).unwrap_or(f64::NAN));
        // Codex reports its plan after every model call: of a stretch in the same windows, only the first and the
        // latest are kept (what the share needs), so the kept entries stay few on long runs.
        if plan_report && entries.len() >= 2 && same_report_stretch(&entries[entries.len() - 2], &entries[entries.len() - 1], &e) {
            *entries.last_mut().expect("two entries") = Value::Object(e);
        } else {
            entries.push(Value::Object(e));
        }
        return;
    }
    let Some(m) = RUN_LINE.captures(line) else { return };
    let run: f64 = m[1].parse().unwrap_or(f64::NAN);
    if Some(run) == *last_run {
        return;
    }
    *last_run = Some(run);
    entries.push(json!({ "run": num(run), "at": &m[2], "event": { "type": "other" } }));
}

/// Keep only the account identifier and plan windows.
fn slim_rate_limits(rl: &Value) -> Value {
    let mut m = Map::new();
    if let Some(account) = rl.get("accountId") {
        m.insert("accountId".into(), account.clone());
    }
    for id in ["primary", "secondary"] {
        if let Some(w) = rl.get(id).filter(|w| w.is_object()) {
            let mut o = Map::new();
            for k in ["usedPercent", "windowDurationMins", "resetsAt"] {
                if let Some(v) = w.get(k) {
                    o.insert(k.into(), v.clone());
                }
            }
            m.insert(id.into(), Value::Object(o));
        }
    }
    Value::Object(m)
}

/// Whether `a`, `b` and the new `c` are plan reports of one run, all in the same windows (then `b` can go).
fn same_report_stretch(a: &Value, b: &Value, c: &Map<String, Value>) -> bool {
    let report = |e: &Value| e.pointer("/event/subtype").and_then(Value::as_str) == Some("rate_limits");
    let resets = |e: &Value| -> Vec<Option<f64>> {
        ["primary", "secondary"].iter().map(|id| e.pointer(&format!("/event/rate_limits/{id}/resetsAt")).and_then(Value::as_f64)).collect()
    };
    let c = Value::Object(c.clone());
    let same = |x: &Value, y: &Value| {
        if x.pointer("/event/rate_limits/accountId") != y.pointer("/event/rate_limits/accountId") {
            return false;
        }
        resets(x).iter().zip(resets(y)).all(|(p, q)| match (p, q) {
            (Some(p), Some(q)) => (p - q).abs() <= SAME_WINDOW_S,
            (None, None) => true,
            _ => false,
        })
    };
    report(a) && report(b) && a.get("run") == b.get("run") && b.get("run") == c.get("run") && same(a, b) && same(b, &c)
}

// ---------- huddles: teammates' spend and team usage ----------

/// `teammateSpend`: what the agents of a ticket's huddles spent.
pub fn teammate_spend(huddles: &[Arc<Value>], ticket_id: &str) -> Value {
    let mut out: Vec<Value> = Vec::new();
    let mut total = 0.0;
    for h in huddles {
        if s(h, "hostTicket") != ticket_id {
            continue;
        }
        let teammates: Vec<(String, Value, f64)> = h
            .get("participants")
            .and_then(Value::as_array)
            .map(|ps| {
                ps.iter()
                    .filter(|p| s(p, "kind") == "agent" && p.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0) > 0.0)
                    .map(|p| (s(p, "handle").to_string(), p.get("role").cloned().unwrap_or(Value::Null), p.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0)))
                    .collect()
            })
            .unwrap_or_default();
        if teammates.is_empty() {
            continue;
        }
        let cost = teammates.iter().fold(0.0, |a, t| a + t.2);
        total += cost;
        out.push(json!({
            "id": h.get("id"), "status": h.get("status"), "createdAt": h.get("createdAt"), "costUsd": num(cost),
            "teammates": teammates.iter().map(|(handle, role, c)| json!({ "handle": handle, "role": role, "costUsd": num(*c) })).collect::<Vec<_>>(),
        }));
    }
    json!({ "costUsd": num(total), "huddles": out })
}

/// Recent huddles kept per teammate or template.
pub const RECENT_HUDDLES: usize = 5;

fn summary(list: &[Value]) -> Value {
    let mut recent: Vec<&Value> = list.iter().collect();
    recent.sort_by(|a, b| crate::runs::js::locale_compare(s(b, "at"), s(a, "at")));
    let cost = list.iter().fold(0.0, |a, u| a + u.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0));
    json!({
        "huddles": list.len(),
        "lastUsed": recent.first().map(|u| u["at"].clone()),
        "costUsd": num((cost * 10000.0).round() / 10000.0),
        "recent": recent.into_iter().take(RECENT_HUDDLES).cloned().collect::<Vec<_>>(),
    })
}

/// `huddleUsage`: usage per preset name and per template name. `input`: (board, huddle, host ticket's title).
pub fn huddle_usage(input: &[(String, Arc<Value>, Option<String>)]) -> Value {
    let mut by_preset: Vec<(String, Vec<Value>)> = Vec::new();
    let mut by_template: Vec<(String, Vec<Value>)> = Vec::new();
    let add = |m: &mut Vec<(String, Vec<Value>)>, k: &str, u: Value| match m.iter_mut().find(|(x, _)| x == k) {
        Some(e) => e.1.push(u),
        None => m.push((k.to_string(), vec![u])),
    };
    for (board, h, title) in input {
        let created = h.get("createdAt").cloned().unwrap_or(Value::Null);
        let base = |at: Value, cost: f64| json!({ "board": board, "huddle": h.get("id"), "ticket": h.get("hostTicket"), "title": title, "at": at, "costUsd": num(cost) });
        let mut presets: Vec<(String, Value, f64)> = Vec::new();
        let parts = h.get("participants").and_then(Value::as_array).cloned().unwrap_or_default();
        for p in &parts {
            let preset = p.get("preset").filter(|v| ckanban_core::jsnum::truthy(Some(v))).map(to_string);
            let Some(preset) = preset else { continue };
            if s(p, "kind") == "human" {
                continue;
            }
            let joined = p.get("joinedAt").filter(|v| ckanban_core::jsnum::truthy(Some(v))).cloned().unwrap_or(created.clone());
            let c = p.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0);
            match presets.iter_mut().find(|(n, _, _)| *n == preset) {
                Some(e) => {
                    let later = to_string(&e.1) > to_string(&joined);
                    if !later {
                        e.1 = joined;
                    }
                    e.2 += c;
                }
                None => presets.push((preset, joined, c)),
            }
        }
        for (name, at, c) in presets {
            add(&mut by_preset, &name, base(at, c));
        }
        if let Some(t) = h.get("template").filter(|v| ckanban_core::jsnum::truthy(Some(v))).map(to_string) {
            let c = parts.iter().fold(0.0, |a, p| a + p.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0));
            add(&mut by_template, &t, base(created.clone(), c));
        }
    }
    let out = |m: Vec<(String, Vec<Value>)>| Value::Object(m.into_iter().map(|(k, v)| (k, summary(&v))).collect());
    json!({ "teammates": out(by_preset), "templates": out(by_template) })
}

/// Every board's huddle files, kept by mtime and size (`Store.huddleIndex`), sorted by `createdAt`.
pub struct HuddleFiles {
    root: PathBuf,
    dir: Mutex<ckanban_core::json_dir::JsonDir<Value>>,
}

impl HuddleFiles {
    pub fn new(root: &Path) -> HuddleFiles {
        let o = ckanban_core::json_dir::Options {
            matches: ckanban_core::json_dir::huddle_json,
            parse: |t| serde_json::from_str::<Value>(t).ok().map(ckanban_core::jsnum::normalize),
            sort: |a, b| s(a, "createdAt").cmp(s(b, "createdAt")),
            live: None,
            now: ckanban_core::time::now_ms,
        };
        HuddleFiles { root: root.to_path_buf(), dir: Mutex::new(ckanban_core::json_dir::JsonDir::new(o)) }
    }

    /// A board's huddles (blocking).
    pub fn list(&self, slug: &str) -> Arc<Vec<Arc<Value>>> {
        let d = ckanban_core::DataDir::new(&self.root).huddles_dir(slug);
        self.dir.lock().list(&d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_split_and_priced() {
        let a = vec![
            json!({ "run": 1, "at": "2026-11-16T10:00:00.000Z", "event": { "type": "ckanban_run", "kind": "work" } }),
            json!({ "run": 1, "at": "2026-11-16T10:05:00.000Z", "event": { "type": "result", "session_id": "s", "total_cost_usd": 0.5, "modelUsage": { "opus": { "inputTokens": 10, "costUSD": 0.5 } } } }),
            json!({ "run": 2, "at": "2026-11-16T11:00:00.000Z", "event": { "type": "other" } }),
            json!({ "run": 2, "at": "2026-11-16T11:05:00.000Z", "event": { "type": "result", "session_id": "s", "total_cost_usd": 0.75 } }),
        ];
        let r = ticket_runs(&a);
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].kind, json!("work"));
        assert_eq!(r[0].model.as_deref(), Some("opus"));
        assert_eq!(r[1].cost_usd, 0.25);
    }

    #[test]
    fn codex_share_from_plan_reports() {
        let rl = |five: f64, week: f64, reset: f64| json!({ "type": "system", "subtype": "rate_limits", "rate_limits": {
            "primary": { "usedPercent": five, "windowDurationMins": 300, "resetsAt": reset },
            "secondary": { "usedPercent": week, "windowDurationMins": 10080, "resetsAt": 9_000_000.0 } } });
        let at = |run: u32, ev: Value| json!({ "run": run, "at": "2026-12-10T18:30:00.000Z", "event": ev });
        let a = vec![
            at(1, json!({ "type": "ckanban_run", "kind": "work" })),
            at(1, rl(9.0, 2.0, 1000.0)),
            at(1, rl(11.0, 2.0, 1000.0)),
            at(1, json!({ "type": "result", "session_id": "th" })),
            // Run 2 crosses a reset of the 5-hour window: the new window's whole % counts.
            at(2, json!({ "type": "ckanban_run", "kind": "chat" })),
            at(2, rl(98.0, 3.0, 1000.0)),
            at(2, rl(99.0, 3.0, 1000.0)),
            at(2, rl(4.0, 4.0, 19_000.0)),
            at(2, json!({ "type": "result", "session_id": "th" })),
            // A Claude run: no Codex share.
            at(3, json!({ "type": "result", "session_id": "c", "total_cost_usd": 0.1 })),
        ];
        let r = ticket_runs(&a);
        assert_eq!(r[0].codex.totals().unwrap_or_default(), [Some(2.0), Some(0.0)]);
        assert_eq!(r[1].codex.totals().unwrap_or_default(), [Some(5.0), Some(1.0)]);
        assert_eq!(r[2].codex.totals().unwrap_or_default(), [None, None]);
        assert_eq!(codex_total(&r).totals(), Some([Some(7.0), Some(1.0)]));
        assert_eq!(codex_total(&r[2..]).totals(), None);
    }

    #[test]
    fn codex_requires_a_baseline_and_keeps_accounts_and_resets_separate() {
        let mut ranges = CodexRanges::default();
        let mut seen = HashMap::new();
        let report = |account: &str, used: u32, reset: Option<u32>| slim_rate_limits(&json!({
            "accountId": account, "primary": {"usedPercent": used, "resetsAt": reset}
        }));
        for r in [report("a", 20, None), report("a", 22, None), report("a", 65, Some(1000)), report("b", 65, Some(1000))] {
            codex_share(&mut seen, &mut ranges, Some(&r));
        }
        assert_eq!(ranges.totals(), None);
        for r in [report("a", 69, Some(1001)), report("a", 69, None), report("a", 69, Some(1000)), report("b", 69, Some(1000))] {
            codex_share(&mut seen, &mut ranges, Some(&r));
        }
        assert_eq!(ranges.totals(), Some([Some(8.0), None]));
        codex_share(&mut seen, &mut ranges, Some(&report("b", 95, Some(19000))));
        assert_eq!(ranges.totals(), Some([Some(103.0), None]));
    }

    #[test]
    fn run_log_keeps_first_and_latest_plan_report() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        let line = |used: u32, reset: u32| format!("{{\"run\":1,\"at\":\"a\",\"event\":{{\"type\":\"system\",\"subtype\":\"rate_limits\",\"provider\":\"codex\",\"rate_limits\":{{\"limitId\":\"codex\",\"primary\":{{\"usedPercent\":{used},\"windowDurationMins\":300,\"resetsAt\":{reset}}},\"credits\":{{}}}}}}}}\n");
        let text = [line(1, 1000), line(2, 1000), line(3, 1000), line(4, 1000), line(1, 20000), line(2, 20000)].concat();
        std::fs::write(&f, text).unwrap();
        let e = RunLogIndex::new().entries(&f);
        let used: Vec<u64> = e.iter().map(|x| x.pointer("/event/rate_limits/primary/usedPercent").and_then(Value::as_u64).unwrap()).collect();
        assert_eq!(used, vec![1, 4, 1, 2]);
        assert!(e[0].pointer("/event/rate_limits/credits").is_none());
        assert_eq!(ticket_runs(&[e, vec![json!({ "run": 1, "at": "b", "event": { "type": "result" } })]].concat())[0].codex.totals().unwrap()[0], Some(5.0));
    }

    #[test]
    fn run_log_keeps_what_matters() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("activity.jsonl");
        std::fs::write(&f, "{\"run\":1,\"at\":\"a\",\"event\":{\"type\":\"assistant\",\"big\":1}}\n{\"run\":1,\"at\":\"b\",\"event\":{\"type\":\"result\",\"total_cost_usd\":1,\"result\":\"x\"}}\n{\"run\":2,\"at\":\"c\",\"event\":{\"type\":\"user\"}}\n").unwrap();
        let idx = RunLogIndex::new();
        let e = idx.entries(&f);
        assert_eq!(e.len(), 3);
        assert_eq!(e[0], json!({ "run": 1, "at": "a", "event": { "type": "other" } }));
        assert_eq!(e[1]["event"], json!({ "type": "result", "total_cost_usd": 1 }));
        assert_eq!(e[2]["run"], json!(2));
    }
}

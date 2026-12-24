//! Wait records (`src/helper/waits.ts`): one per (ticket, thing it waits on), in `<root>/waits.json`, written whole
//! (one-space indent, fixed `.tmp`, a final newline) on every change, keys in Bun's order. Pure bookkeeping.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ckanban_core::datafile;
use ckanban_core::jsnum::num;
use ckanban_core::time::{iso, parse_date};
use serde_json::{Map, Value, json};

pub type Rec = Map<String, Value>;

pub const CLOSED_KEEP_MS: f64 = 7.0 * 24.0 * 3_600_000.0;
pub const FALLBACK_MS: f64 = 5.0 * 60_000.0;
pub const BOOT_GRACE_MS: f64 = 2.0 * 60_000.0;
pub const DIGEST_MS: f64 = 4.0 * 3_600_000.0;

/// How the waits file was found at start-up.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WaitsStart {
    Missing,
    Present,
    Corrupt,
}

// ---- reading a record ----

pub fn rs<'a>(r: &'a Rec, k: &str) -> &'a str {
    r.get(k).and_then(Value::as_str).unwrap_or("")
}
/// A string field, None when missing, null or empty (JS truthiness of a string).
pub fn ro<'a>(r: &'a Rec, k: &str) -> Option<&'a str> {
    r.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}
pub fn rb(r: &Rec, k: &str) -> bool {
    crate::runs::js::truthy(r.get(k))
}
/// `Date.parse` of a field (NaN when missing).
pub fn rms(r: &Rec, k: &str) -> f64 {
    ro(r, k).and_then(parse_date).unwrap_or(f64::NAN)
}
pub fn reminders(r: &Rec) -> &[Value] {
    r.get("reminders").and_then(Value::as_array).map(|a| a.as_slice()).unwrap_or(&[])
}
fn vs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}
pub fn step_sent(x: &Value) -> bool {
    vs(x, "sentAt").is_some()
}
pub fn step_flag(x: &Value, k: &str) -> bool {
    crate::runs::js::truthy(x.get(k))
}
/// A reminder step not sent yet.
pub fn pending(r: &Rec) -> bool {
    reminders(r).iter().any(|s| !step_sent(s))
}
/// An urgent alert or one of its steps reached the user.
pub fn alerted(r: &Rec) -> bool {
    reminders(r).iter().any(|x| step_sent(x) && !step_flag(x, "failed") && !step_flag(x, "skipped"))
}
/// Steps this wait has used so far.
pub fn steps_used(r: &Rec) -> f64 {
    let before = r.get("stepsUsed").and_then(Value::as_f64).unwrap_or(0.0);
    before + reminders(r).iter().filter(|x| step_sent(x) && !step_flag(x, "skipped")).count() as f64
}
/// An urgent notify_user the board sent itself (not through the helper's AI).
pub fn direct_urgent(r: &Rec) -> bool {
    rb(r, "urgent") && rs(r, "kind") == "message" && ro(r, "toldVia") == Some("direct")
}
pub fn is_open(r: &Rec) -> bool {
    ro(r, "closedAt").is_none()
}
/// The Stop reminders or Not urgent tap saved on a message or a wait record: how and when.
pub fn tap_of(m: &Rec) -> Option<(&'static str, f64)> {
    let t = m.get("tapped")?;
    let how = match t.get("how").and_then(Value::as_str) {
        Some("got-it") => "got-it",
        Some("not-urgent") => "not-urgent",
        _ => return None,
    };
    Some((how, t.get("at").and_then(Value::as_str).and_then(parse_date).unwrap_or(f64::NAN)))
}

/// The tap on this ticket alone, of an alert about several (`mark_tapped` in runner.rs), since the alert went out at `at`.
pub fn tapped_since(r: &Rec, at: &str) -> Option<(&'static str, f64)> {
    let sent = parse_date(at)?;
    tap_of(r).filter(|(_, t)| *t >= sent)
}
/// When the user opened the ticket after `at` (a message's time), the open: that message is settled for this wait,
/// since opening the ticket is the user seeing what it was about. None when not opened, or opened before `at`.
pub fn opened_after<'a>(r: &'a Rec, at: &str) -> Option<&'a str> {
    let o = ro(r, "openedAt")?;
    (parse_date(o)? > parse_date(at)?).then_some(o)
}
/// `closedAt === null` (an open record under that key).
pub fn closed_null(r: Option<&Rec>) -> bool {
    r.is_some_and(|r| matches!(r.get("closedAt"), Some(Value::Null)))
}

/// What a told mark replaces, to give it back.
#[derive(Clone, Debug)]
pub struct Claim {
    pub key: String,
    pub told_at: Value,
    pub told_via: Value,
    pub fallback_at: Value,
    pub digest_at: Value,
}

pub fn claim_of(r: &Rec) -> Claim {
    let g = |k: &str| r.get(k).cloned().unwrap_or(Value::Null);
    Claim { key: rs(r, "key").to_string(), told_at: g("toldAt"), told_via: g("toldVia"), fallback_at: g("fallbackAt"), digest_at: g("digestAt") }
}

/// What opening a record needs.
#[derive(Clone, Debug, PartialEq)]
pub struct NewWait {
    pub board: String,
    pub ticket_id: String,
    pub kind: String,
    pub identity: String,
    pub question: String,
    pub label: String,
    pub since: String,
    pub urgent: bool,
    pub why: Option<String>,
}

pub fn normalize_question(text: &str) -> String {
    crate::runs::js::trim(&crate::runs::js::squash_ws(text)).to_lowercase()
}

pub fn question_hash(text: &str) -> String {
    crate::chat::sha256::hex(normalize_question(text).as_bytes())[..16].to_string()
}

/// What makes a wait "the same wait" for a ticket.
/// The identity of a sign-in alert's wait record: a `message` record the board told itself. Each browser's pause has
/// its own (`<slug>/<id>|signin:<browserId>`, `sign_in_identity`); alerts stored before 15 Dec have the bare
/// `<slug>/<id>|signin`.
pub const SIGN_IN_IDENTITY: &str = "signin";

/// A sign-in alert's identity for the pause in this browser (two pauses on one ticket, the run's and a huddle
/// helper's, are two alerts, each carrying on in its own browser).
pub fn sign_in_identity(browser_id: &str) -> String {
    if browser_id.is_empty() { SIGN_IN_IDENTITY.to_string() } else { format!("{SIGN_IN_IDENTITY}:{browser_id}") }
}

/// A record key of a sign-in alert, of any browser or an old one.
pub fn is_sign_in_key(key: &str) -> bool {
    key.split('#').next().unwrap_or(key).rsplit_once('|').is_some_and(|(_, i)| i == SIGN_IN_IDENTITY || i.starts_with(&format!("{SIGN_IN_IDENTITY}:")))
}

/// Messages that wait for the user's Send (`send_alerts.rs`): the cards, as `send_cards::waiting_key` names them.
const SEND_IDENTITY: &str = "send:";

pub fn send_identity(cards: &str) -> String {
    format!("{SEND_IDENTITY}{cards}")
}

/// The cards a wait's identity or a record's key is about; None for any other wait.
pub fn send_cards_of(identity: &str) -> Option<Vec<&str>> {
    let i = identity.split('#').next().unwrap_or(identity);
    let i = i.rsplit_once('|').map_or(i, |(_, i)| i);
    i.strip_prefix(SEND_IDENTITY).map(|l| l.split(',').collect())
}

pub fn wait_identity(kind: &str, question: Option<&str>) -> String {
    match question.filter(|q| !q.is_empty()) {
        Some(q) if kind == "questions" => format!("q:{}", question_hash(q)),
        Some(q) if kind == "message" => format!("m:{}", question_hash(q)),
        _ => kind.to_string(),
    }
}

pub fn record_key(board: &str, ticket_id: &str, identity: &str) -> String {
    format!("{board}/{ticket_id}|{identity}")
}

/// Records as read from disk, made safe to use (`normalizeRecords`).
pub fn normalize_records(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let str_of = |r: &Map<String, Value>, k: &str| r.get(k).and_then(Value::as_str).map(str::to_string);
    for (k, v) in raw {
        let Some(r) = v.as_object() else { continue };
        let (Some(board), Some(ticket)) = (str_of(r, "board").filter(|s| !s.is_empty()), str_of(r, "ticketId").filter(|s| !s.is_empty())) else { continue };
        let reminders: Vec<Value> = r
            .get("reminders")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter(|x| x.get("channel").is_some_and(Value::is_string) && x.get("dueAt").is_some_and(Value::is_string)).cloned().collect())
            .unwrap_or_default();
        let opt = |k: &str| str_of(r, k).map(Value::String).unwrap_or(Value::Null);
        // `??`: an empty string is kept.
        let since = str_of(r, "since").or_else(|| str_of(r, "queuedAt")).unwrap_or_else(|| iso(0.0));
        let queued = str_of(r, "queuedAt").or_else(|| str_of(r, "since")).unwrap_or_else(|| iso(0.0));
        let mut m = r.clone();
        m.insert("key".into(), k.clone().into());
        m.insert("board".into(), board.into());
        m.insert("ticketId".into(), ticket.into());
        m.insert("kind".into(), str_of(r, "kind").unwrap_or_else(|| "message".into()).into());
        m.insert("question".into(), str_of(r, "question").unwrap_or_default().into());
        m.insert("label".into(), str_of(r, "label").unwrap_or_default().into());
        m.insert("since".into(), since.into());
        m.insert("queuedAt".into(), queued.into());
        m.insert("toldAt".into(), opt("toldAt"));
        m.insert("toldVia".into(), opt("toldVia"));
        m.insert("fallbackAt".into(), opt("fallbackAt"));
        m.insert("digestAt".into(), opt("digestAt"));
        m.insert("reminders".into(), Value::Array(reminders));
        m.insert("closedAt".into(), opt("closedAt"));
        out.insert(k.clone(), Value::Object(m));
    }
    out
}

/// `recordForMessage`: the record a message's item meant.
pub fn record_for_message<'a>(all: impl Iterator<Item = &'a Rec>, key: &str, id: &str, at: &str) -> Option<&'a Rec> {
    let prefix = format!("{key}#");
    let recs: Vec<&Rec> = all.filter(|r| rs(r, "key") == key || rs(r, "key").starts_with(&prefix)).collect();
    if let Some(r) = recs.iter().find(|r| ro(r, "messageId") == Some(id) || reminders(r).iter().any(|s| vs(s, "messageId") == Some(id))) {
        return Some(r);
    }
    let at = parse_date(at).unwrap_or(f64::NAN);
    let mut c: Vec<&Rec> = recs.into_iter().filter(|r| !(rms(r, "queuedAt") > at)).collect();
    // A stable sort, newest queued first (NaN compares as equal, as JS's comparator gives NaN).
    c.sort_by(|a, b| {
        let d = rms(b, "queuedAt") - rms(a, "queuedAt");
        if d > 0.0 { std::cmp::Ordering::Greater } else if d < 0.0 { std::cmp::Ordering::Less } else { std::cmp::Ordering::Equal }
    });
    c.first().copied()
}

pub type Closed = Arc<dyn Fn(Vec<Rec>) + Send + Sync>;

/// The waits file (`WaitStore`).
pub struct WaitStore {
    pub file: PathBuf,
    pub start: WaitsStart,
    pub boot_at: f64,
    records: Map<String, Value>,
    notify_user_at: Map<String, Value>,
    first_summary_pending: Option<bool>,
    now: Arc<dyn Fn() -> f64 + Send + Sync>,
    pub on_closed: Option<Closed>,
    /// After every write: the open-alert count may have changed (it only wakes the recount, never takes a lock).
    pub on_saved: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl WaitStore {
    pub fn new(root: &Path, now: Arc<dyn Fn() -> f64 + Send + Sync>) -> WaitStore {
        let file = root.join("waits.json");
        let mut w = WaitStore { file, start: WaitsStart::Missing, boot_at: now(), records: Map::new(), notify_user_at: Map::new(), first_summary_pending: None, now, on_closed: None, on_saved: None };
        w.start = w.load();
        w
    }

    fn load(&mut self) -> WaitsStart {
        let text = match std::fs::read_to_string(&self.file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return WaitsStart::Missing,
            Err(e) => return self.aside(&e.to_string()),
        };
        // `js::parse`: a lone surrogate Bun wrote (a cut through an emoji) reads as Bun reads it.
        let v = crate::runs::js::parse(&text);
        let recs = v.as_ref().and_then(|v| v.get("records")).filter(|r| r.is_object() || r.is_array());
        let Some(recs) = recs else { return self.aside(if v.is_none() { "not JSON" } else { "no records" }) };
        let v = v.as_ref().expect("checked");
        self.records = recs.as_object().map(normalize_records).unwrap_or_default();
        self.notify_user_at = v.get("notifyUserAt").and_then(Value::as_object).cloned().unwrap_or_default();
        self.first_summary_pending = Some(crate::runs::js::truthy(v.get("firstSummaryPending")));
        WaitsStart::Present
    }

    fn aside(&self, why: &str) -> WaitsStart {
        let aside = format!("{}.corrupt-{}", self.file.display(), (self.now)() as i64);
        let _ = std::fs::rename(&self.file, &aside);
        eprintln!("helper: waits.json could not be read ({why}); set aside as {aside}");
        WaitsStart::Corrupt
    }

    pub fn save(&self) {
        let mut m = Map::new();
        m.insert("version".into(), json!(1));
        m.insert("records".into(), Value::Object(self.records.clone()));
        m.insert("notifyUserAt".into(), Value::Object(self.notify_user_at.clone()));
        if let Some(f) = self.first_summary_pending {
            m.insert("firstSummaryPending".into(), f.into());
        }
        if let Err(e) = datafile::write_json(&self.file, &Value::Object(m), datafile::formats::WAITS) {
            eprintln!("helper: can't write waits.json: {e}");
        }
        if let Some(f) = &self.on_saved {
            f();
        }
    }

    pub fn first_summary_pending(&self) -> bool {
        self.first_summary_pending == Some(true)
    }

    pub fn set_first_summary_pending(&mut self, v: bool) {
        self.first_summary_pending = Some(v);
        self.save();
    }

    pub fn get(&self, key: &str) -> Option<&Rec> {
        self.records.get(key).and_then(Value::as_object)
    }

    pub fn all(&self) -> impl Iterator<Item = &Rec> {
        self.records.values().filter_map(Value::as_object)
    }

    pub fn all_values(&self) -> Vec<Value> {
        self.records.values().cloned().collect()
    }

    pub fn open(&self) -> Vec<Rec> {
        self.all().filter(|r| is_open(r)).cloned().collect()
    }

    pub fn open_for(&self, board: &str, ticket: Option<&str>) -> Vec<Rec> {
        self.all().filter(|r| is_open(r) && rs(r, "board") == board && ticket.is_none_or(|t| rs(r, "ticketId") == t)).cloned().collect()
    }

    pub fn for_message(&self, key: &str, id: &str, at: &str) -> Option<Rec> {
        record_for_message(self.all(), key, id, at).cloned()
    }

    pub fn fallback_for(&self, queued: f64) -> String {
        iso((queued + FALLBACK_MS).max(self.boot_at + BOOT_GRACE_MS))
    }

    /// Opens a record (or returns the open one with that key). told: already told another way.
    pub fn add(&mut self, w: &NewWait, seeded: bool, told: Option<&str>) -> Rec {
        self.add_seen(w, seeded, told, None)
    }

    /// When the user last opened this ticket, as the waits know it: the latest `openedAt` of any of its records,
    /// open or closed (a closed one renamed to `key#since` still counts). Only this ticket's records count; the
    /// list is the in-memory one, which `prune` keeps to open records and a week of closed ones.
    pub fn last_opened(&self, board: &str, ticket: &str) -> Option<f64> {
        self.all().filter(|r| rs(r, "board") == board && rs(r, "ticketId") == ticket).map(|r| rms(r, "openedAt")).filter(|t| t.is_finite()).reduce(f64::max)
    }

    /// `add`, also knowing when the user last opened the ticket (its `seenAt`). A new wait whose `since` is at or
    /// before the user's last open of the ticket starts opened: the user already saw what it is about, so it gets
    /// `openedAt`, counts as told ("opened") and has no fallback or digest, and a passed-on message closes, as
    /// `opened` leaves them. A wait from after the last open alerts as usual.
    pub fn add_seen(&mut self, w: &NewWait, seeded: bool, told: Option<&str>, seen_at: Option<f64>) -> Rec {
        let key = record_key(&w.board, &w.ticket_id, &w.identity);
        if let Some(have) = self.records.get_mut(&key).and_then(Value::as_object_mut)
            && is_open(have)
        {
            if w.urgent && !rb(have, "urgent") {
                have.insert("urgent".into(), true.into());
                let why = w.why.clone().map(Value::String).or_else(|| have.get("why").filter(|x| !x.is_null()).cloned()).unwrap_or(Value::Null);
                have.insert("why".into(), why);
                let out = have.clone();
                self.save();
                return out;
            }
            return have.clone();
        }
        if let Some(Value::Object(have)) = self.records.shift_remove(&key) {
            let k = format!("{key}#{}", rs(&have, "since"));
            let mut have = have;
            have.insert("key".into(), k.clone().into());
            self.records.insert(k, Value::Object(have));
        }
        let now = (self.now)();
        let last_open = self.last_opened(&w.board, &w.ticket_id).into_iter().chain(seen_at.filter(|t| t.is_finite())).reduce(f64::max);
        let seen = last_open.filter(|o| parse_date(&w.since).is_some_and(|since| *o >= since));
        let mut r = Map::new();
        r.insert("key".into(), key.clone().into());
        r.insert("board".into(), w.board.clone().into());
        r.insert("ticketId".into(), w.ticket_id.clone().into());
        r.insert("kind".into(), w.kind.clone().into());
        r.insert("question".into(), w.question.clone().into());
        r.insert("label".into(), w.label.clone().into());
        r.insert("since".into(), w.since.clone().into());
        r.insert("queuedAt".into(), iso(now).into());
        if seeded {
            r.insert("seeded".into(), true.into());
        }
        if w.urgent {
            r.insert("urgent".into(), true.into());
        }
        r.insert("why".into(), w.why.clone().map(Value::String).unwrap_or(Value::Null));
        r.insert("toldAt".into(), if told.is_some() { iso(now).into() } else { Value::Null });
        r.insert("toldVia".into(), told.map(|t| Value::String(t.into())).unwrap_or(Value::Null));
        let quiet = seeded || told.is_some();
        r.insert("fallbackAt".into(), if quiet { Value::Null } else { self.fallback_for(now).into() });
        r.insert("digestAt".into(), if quiet { Value::Null } else { iso(now + DIGEST_MS).into() });
        r.insert("reminders".into(), json!([]));
        r.insert("closedAt".into(), Value::Null);
        if let Some(o) = seen {
            r.insert("openedAt".into(), iso(o).into());
            if told.is_none() {
                r.insert("toldAt".into(), iso(now).into());
                r.insert("toldVia".into(), "opened".into());
            }
            r.insert("fallbackAt".into(), Value::Null);
            r.insert("digestAt".into(), Value::Null);
        }
        self.records.insert(key.clone(), Value::Object(r.clone()));
        self.prune();
        self.save();
        if seen.is_some() && w.kind == "message" {
            return self.close(&[key], "opened").pop().unwrap_or(r);
        }
        r
    }

    /// Moves an open record to the key of `w` (same wait, known by its real question).
    pub fn rekey(&mut self, from: &str, w: &NewWait) -> Option<Rec> {
        let key = record_key(&w.board, &w.ticket_id, &w.identity);
        let r = self.get(from)?.clone();
        if !is_open(&r) || key == from || closed_null(self.get(&key)) {
            return None;
        }
        if let Some(prev) = self.get(&key).cloned() {
            let k = format!("{key}#{}", rs(&prev, "since"));
            let mut prev = prev;
            prev.insert("key".into(), k.clone().into());
            self.records.insert(k, Value::Object(prev));
        }
        self.records.shift_remove(from);
        let mut moved = r.clone();
        moved.insert("key".into(), key.clone().into());
        moved.insert("question".into(), w.question.clone().into());
        moved.insert("label".into(), w.label.clone().into());
        if w.urgent {
            moved.insert("urgent".into(), true.into());
        }
        let why = w.why.clone().map(Value::String).or_else(|| r.get("why").filter(|x| !x.is_null()).cloned()).unwrap_or(Value::Null);
        moved.insert("why".into(), why);
        self.records.insert(key, Value::Object(moved.clone()));
        self.save();
        Some(moved)
    }

    /// Changes a record (Object.assign) and saves.
    pub fn update(&mut self, key: &str, patch: Vec<(&str, Value)>) -> Option<Rec> {
        let r = self.records.get_mut(key).and_then(Value::as_object_mut)?;
        for (k, v) in patch {
            r.insert(k.into(), v);
        }
        let out = r.clone();
        self.save();
        Some(out)
    }

    pub fn mark_told(&mut self, keys: &[String], via: &str, message_id: Option<&str>) {
        let at = iso((self.now)());
        let mut changed = false;
        for k in keys {
            let Some(r) = self.records.get_mut(k).and_then(Value::as_object_mut) else { continue };
            if ro(r, "toldAt").is_some() {
                continue;
            }
            r.insert("toldAt".into(), at.clone().into());
            r.insert("toldVia".into(), via.into());
            r.insert("messageId".into(), message_id.map(|m| Value::String(m.into())).unwrap_or(Value::Null));
            r.insert("fallbackAt".into(), Value::Null);
            r.insert("digestAt".into(), Value::Null);
            changed = true;
        }
        if changed {
            self.save();
        }
    }

    pub fn unclaim(&mut self, prev: &[Claim]) {
        let mut changed = false;
        for p in prev {
            let Some(r) = self.records.get_mut(&p.key).and_then(Value::as_object_mut) else { continue };
            if p.told_at.as_str().is_some_and(|s| !s.is_empty()) || !is_open(r) {
                continue;
            }
            r.insert("toldAt".into(), Value::Null);
            r.insert("toldVia".into(), Value::Null);
            r.insert("fallbackAt".into(), p.fallback_at.clone());
            r.insert("digestAt".into(), p.digest_at.clone());
            changed = true;
        }
        if changed {
            self.save();
        }
    }

    fn drop_pending(r: &mut Rec, why: &str) {
        let kept: Vec<Value> = reminders(r).iter().filter(|s| step_sent(s)).cloned().collect();
        r.insert("reminders".into(), Value::Array(kept));
        r.insert("remindersStopped".into(), why.into());
    }

    pub fn stop_reminders(&mut self, key: &str, why: &str) -> bool {
        let Some(r) = self.records.get_mut(key).and_then(Value::as_object_mut) else { return false };
        if !pending(r) {
            return false;
        }
        Self::drop_pending(r, why);
        self.save();
        true
    }

    pub fn close(&mut self, keys: &[String], why: &str) -> Vec<Rec> {
        let at = iso((self.now)());
        let mut out = Vec::new();
        for k in keys {
            let Some(r) = self.records.get_mut(k).and_then(Value::as_object_mut) else { continue };
            if !is_open(r) {
                continue;
            }
            if pending(r) {
                Self::drop_pending(r, why);
            }
            r.insert("closedAt".into(), at.clone().into());
            r.insert("closedWhy".into(), why.into());
            r.insert("fallbackAt".into(), Value::Null);
            r.insert("digestAt".into(), Value::Null);
            out.push(r.clone());
        }
        if !out.is_empty() {
            self.save();
            if let Some(f) = &self.on_closed {
                f(out.clone());
            }
        }
        out
    }

    /// The user opened the ticket: openedAt, reminders stop; passed-on messages close.
    pub fn opened(&mut self, board: &str, ticket: &str) -> Vec<Rec> {
        self.opened_how(board, ticket, false)
    }

    /// `opened`. An urgent message not told yet (held for the morning) stays as it is: it still goes out. auto: the
    /// user's board said "seen" by itself (the ticket changed while open on screen), which doesn't count as reading
    /// an urgent alert the board sent itself.
    pub fn opened_how(&mut self, board: &str, ticket: &str, auto: bool) -> Vec<Rec> {
        let at = iso((self.now)());
        let keys: Vec<String> = self
            .open_for(board, Some(ticket))
            .iter()
            .filter(|r| !(rb(r, "urgent") && rs(r, "kind") == "message" && ro(r, "toldAt").is_none()))
            .filter(|r| !(auto && direct_urgent(r)))
            .map(|r| rs(r, "key").to_string())
            .collect();
        let mut msgs = Vec::new();
        for k in &keys {
            if let Some(r) = self.records.get_mut(k).and_then(Value::as_object_mut) {
                r.insert("openedAt".into(), at.clone().into());
                if pending(r) {
                    Self::drop_pending(r, "opened");
                }
                if rs(r, "kind") == "message" {
                    msgs.push(k.clone());
                }
            }
        }
        if !keys.is_empty() {
            self.save();
        }
        self.close(&msgs, "opened");
        keys.iter().filter_map(|k| self.get(k).cloned()).collect()
    }

    pub fn has_pending_reminder(&self, board: &str, ticket: &str) -> bool {
        self.open_for(board, Some(ticket)).iter().any(pending)
    }

    pub fn last_notify_user(&self, board: &str, ticket: &str) -> Option<f64> {
        self.notify_user_at.get(&format!("{board}/{ticket}")).and_then(Value::as_f64)
    }

    pub fn set_notify_user(&mut self, board: &str, ticket: &str, at: f64) {
        self.notify_user_at.insert(format!("{board}/{ticket}"), num(at));
        self.save();
    }

    fn prune(&mut self) {
        let now = (self.now)();
        let cut = now - CLOSED_KEEP_MS;
        self.records.retain(|_, r| r.as_object().is_none_or(|r| !(ro(r, "closedAt").is_some() && rms(r, "closedAt") < cut)));
        let day = now - 24.0 * 3_600_000.0;
        self.notify_user_at.retain(|_, at| !at.as_f64().is_some_and(|a| a < day));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(opened: Option<&str>) -> Rec {
        let mut r = Map::new();
        r.insert("openedAt".into(), opened.map(|o| Value::String(o.into())).unwrap_or(Value::Null));
        r
    }

    #[test]
    fn opened_after_the_message_settles_it() {
        let r = rec(Some("2026-11-29T03:52:00.000Z"));
        assert_eq!(opened_after(&r, "2026-11-29T03:36:00.000Z"), Some("2026-11-29T03:52:00.000Z"));
        assert_eq!(opened_after(&r, "2026-11-29T03:46:00.000Z"), Some("2026-11-29T03:52:00.000Z"));
    }

    #[test]
    fn opened_before_the_message_or_never_leaves_it_open() {
        assert_eq!(opened_after(&rec(Some("2026-11-29T03:30:00.000Z")), "2026-11-29T03:36:00.000Z"), None);
        assert_eq!(opened_after(&rec(Some("2026-11-29T03:36:00.000Z")), "2026-11-29T03:36:00.000Z"), None);
        assert_eq!(opened_after(&rec(None), "2026-11-29T03:36:00.000Z"), None);
        assert_eq!(opened_after(&rec(Some("2026-11-29T03:52:00.000Z")), ""), None);
    }

    #[test]
    fn opening_drops_pending_steps_and_keeps_the_wait_open() {
        let dir = std::env::temp_dir().join(format!("waits-opened-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let t = Arc::new(std::sync::atomic::AtomicU64::new(parse_date("2026-11-29T03:36:00.000Z").unwrap() as u64));
        let c = t.clone();
        let mut w = WaitStore::new(&dir, Arc::new(move || c.load(std::sync::atomic::Ordering::SeqCst) as f64));
        let nw = NewWait { board: "p".into(), ticket_id: "t".into(), kind: "review".into(), identity: "review".into(), question: String::new(), label: String::new(), since: String::new(), urgent: true, why: None };
        let key = rs(&w.add(&nw, false, Some("helper")), "key").to_string();
        w.update(&key, vec![("reminders", json!([{ "channel": "push", "dueAt": "2026-11-29T03:36:00.000Z", "sentAt": "2026-11-29T03:36:00.000Z" }, { "channel": "mac", "dueAt": "2026-11-29T03:46:00.000Z" }]))]);
        t.fetch_add(16 * 60_000, std::sync::atomic::Ordering::SeqCst);
        w.opened("p", "t");
        let r = w.get(&key).unwrap().clone();
        assert!(is_open(&r) && !pending(&r));
        assert_eq!(rs(&r, "remindersStopped"), "opened");
        assert_eq!(opened_after(&r, "2026-11-29T03:46:00.000Z"), Some("2026-11-29T03:52:00.000Z"));
        // Nothing left to expire, so the runner sends no "I've stopped reminding you" for it.
        assert!(!w.stop_reminders(&key, "expired"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn store(name: &str, at: &str) -> (WaitStore, Arc<std::sync::atomic::AtomicU64>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("waits-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let t = Arc::new(std::sync::atomic::AtomicU64::new(parse_date(at).unwrap() as u64));
        let c = t.clone();
        (WaitStore::new(&dir, Arc::new(move || c.load(std::sync::atomic::Ordering::SeqCst) as f64)), t, dir)
    }

    fn wait(kind: &str, since: &str) -> NewWait {
        NewWait { board: "p".into(), ticket_id: "t".into(), kind: kind.into(), identity: kind.into(), question: "q".into(), label: String::new(), since: since.into(), urgent: true, why: None }
    }

    #[test]
    fn a_new_wait_from_before_the_last_open_starts_opened_even_after_its_old_record_is_renamed() {
        let (mut w, t, dir) = store("renamed", "2026-12-04T06:51:42.000Z");
        w.add(&wait("review", "2026-12-04T06:51:42.000Z"), false, None);
        t.fetch_add(36 * 60_000, std::sync::atomic::Ordering::SeqCst);
        w.opened("p", "t");
        w.close(&["p/t|review".into()], "cleared");
        // Same key again: the old record moves to `key#since` and its openedAt still counts.
        let r = w.add(&wait("review", "2026-12-04T06:51:42.000Z"), false, None);
        assert!(w.get("p/t|review#2026-12-04T06:51:42.000Z").is_some());
        assert_eq!(rs(&r, "openedAt"), "2026-12-04T07:27:42.000Z");
        assert_eq!(rs(&r, "toldVia"), "opened");
        assert!(ro(&r, "fallbackAt").is_none() && ro(&r, "digestAt").is_none() && is_open(&r));
        assert_eq!(w.last_opened("p", "t"), parse_date("2026-12-04T07:27:42.000Z"));
        assert_eq!(w.last_opened("p", "other"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_tickets_seen_at_counts_and_a_passed_on_message_closes() {
        let (mut w, _t, dir) = store("seen", "2026-12-04T08:00:00.000Z");
        let seen = parse_date("2026-12-04T07:30:00.000Z");
        let r = w.add_seen(&wait("message", "2026-12-04T07:00:00.000Z"), false, None, seen);
        assert_eq!(rs(&r, "closedWhy"), "opened");
        assert_eq!(rs(&r, "openedAt"), "2026-12-04T07:30:00.000Z");
        // Told another way already: that stays as it was.
        let r = w.add_seen(&wait("review", "2026-12-04T07:30:00.000Z"), false, Some("restart"), seen);
        assert_eq!(rs(&r, "toldVia"), "restart");
        assert_eq!(rs(&r, "openedAt"), "2026-12-04T07:30:00.000Z");
        // From after the open: alerts as before.
        let r = w.add_seen(&wait("questions", "2026-12-04T07:31:00.000Z"), false, None, seen);
        assert!(ro(&r, "openedAt").is_none() && ro(&r, "toldAt").is_none() && ro(&r, "fallbackAt").is_some() && ro(&r, "digestAt").is_some());
        // No since: as before.
        let r = w.add_seen(&wait("limit", ""), false, None, seen);
        assert!(ro(&r, "openedAt").is_none() && ro(&r, "fallbackAt").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

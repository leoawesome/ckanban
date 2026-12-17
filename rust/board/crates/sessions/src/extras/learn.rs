//! `src/board/learn.ts`: the board's pile of lessons, which corrections are new, matching and promotion, the board's
//! rules file, undo by note, the side calls' answers and prompts. Plain helpers on JSON values kept in Bun's key order
//! (the pile and the change log are Bun's files, written byte for byte alike); the daemon side is `learner.rs`.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::prompts::js::slice16;
use crate::team::memory::{RULES, RULES_CAP};
use crate::team::notes::{note_text, parse_notes, Note, Scope, ALL_ROLES, NOTE_MAX};
pub use crate::team::notes::serialize_rules;

/// Candidates seen once are dropped after this many days.
pub const EXPIRE_DAYS: f64 = 60.0;
/// Most candidates kept per kind.
pub const PILE_CAP: usize = 300;
/// Candidates a matching call is shown.
pub const SHORTLIST: usize = 25;
/// Changes kept in the log.
pub const CHANGES_CAP: usize = 500;
/// Days between tidy passes.
pub const TIDY_DAYS: f64 = 7.0;
/// Days before a board the tidy couldn't bring to `RULES_CAP` is tried again.
pub const TRIM_RETRY_DAYS: f64 = 1.0;
/// Longest lesson an answer may give: a new one, a merge or a sharpened one (`NOTE_MAX`). A longer text is refused
/// whole, never cut (`whole`).
pub const MERGED_MAX: usize = NOTE_MAX;
pub const DAY: f64 = 86_400_000.0;

// ---- small JSON helpers ----

pub fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// `typeof v === "string" ? v.trim() : ""`.
fn str_trim(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|x| crate::prompts::js::trim(x).to_string()).unwrap_or_default()
}

/// `Date.parse` of an ISO time; NaN when it isn't one.
pub fn ms(s: &str) -> f64 {
    ckanban_core::time::parse_date(s).unwrap_or(f64::NAN)
}

/// `emptyPile()`.
pub fn empty_pile() -> Value {
    json!({ "candidates": [], "scanned": {} })
}

/// `{ ...emptyPile(), ...v }` of a read pile (null when it isn't one: `emptyPile()`).
pub fn pile_of(v: Option<Value>) -> Value {
    match v {
        Some(Value::Object(m)) if m.get("candidates").is_some_and(Value::is_array) => {
            let mut out = Map::new();
            out.insert("candidates".into(), Value::Null);
            out.insert("scanned".into(), json!({}));
            for (k, x) in m {
                out.insert(k, x);
            }
            Value::Object(out)
        }
        _ => empty_pile(),
    }
}

pub fn candidates(pile: &Value) -> &Vec<Value> {
    static EMPTY: Vec<Value> = Vec::new();
    pile.get("candidates").and_then(Value::as_array).unwrap_or(&EMPTY)
}

pub fn candidates_mut(pile: &mut Value) -> &mut Vec<Value> {
    if !pile.get("candidates").is_some_and(Value::is_array) {
        pile["candidates"] = json!([]);
    }
    pile["candidates"].as_array_mut().expect("candidates is a list")
}

// ---- Which corrections are new ----

/// `Corrections` (lessons.ts): session entries and the follow-up tickets as JSON.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Corrections {
    pub messages: Vec<Value>,
    pub reopened: bool,
    pub changes_requested: bool,
    /// `{ id, title }`.
    pub follow_ups: Vec<(String, String)>,
}

impl Corrections {
    pub fn to_json(&self) -> Value {
        json!({
            "messages": self.messages, "reopened": self.reopened, "changesRequested": self.changes_requested,
            "followUps": self.follow_ups.iter().map(|(id, title)| json!({ "id": id, "title": title })).collect::<Vec<_>>(),
        })
    }
}

/// `e.uuid || e.at`.
fn msg_key(e: &Value) -> String {
    let u = s(e, "uuid");
    format!("msg:{}", if u.is_empty() { s(e, "at") } else { u })
}

/// `correctionKeys`.
pub fn correction_keys(c: &Corrections) -> Vec<String> {
    let mut out: Vec<String> = c.messages.iter().map(msg_key).collect();
    if c.reopened {
        out.push("reopen".into());
    }
    if c.changes_requested {
        out.push("changes".into());
    }
    out.extend(c.follow_ups.iter().map(|(id, _)| format!("addon:{id}")));
    out
}

/// `newCorrections`.
pub fn new_corrections(c: &Corrections, seen: &[String]) -> Corrections {
    let has: HashSet<&str> = seen.iter().map(String::as_str).collect();
    Corrections {
        messages: c.messages.iter().filter(|e| !has.contains(msg_key(e).as_str())).cloned().collect(),
        reopened: c.reopened && !has.contains("reopen"),
        changes_requested: c.changes_requested && !has.contains("changes"),
        follow_ups: c.follow_ups.iter().filter(|(id, _)| !has.contains(format!("addon:{id}").as_str())).cloned().collect(),
    }
}

/// `ticketKey`: the first ticket of the follow-up chain. `tickets`: (id, madeFrom).
pub fn ticket_key(slug: &str, id: &str, made_from: Option<&str>, tickets: &[(String, Option<String>)]) -> String {
    let by_id: HashMap<&str, Option<&str>> = tickets.iter().map(|(i, m)| (i.as_str(), m.as_deref())).collect();
    let mut cur = (id, made_from);
    let mut seen = HashSet::new();
    while let Some(m) = cur.1.filter(|m| !m.is_empty()) {
        let Some(next) = by_id.get(m) else { break };
        if seen.contains(cur.0) {
            break;
        }
        seen.insert(cur.0);
        cur = (m, *next);
    }
    format!("ticket:{slug}/{}", cur.0)
}

pub fn huddle_key(slug: &str, hid: &str) -> String {
    format!("huddle:{slug}/{hid}")
}

// ---- Matching and promotion ----

static WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]{3,}").expect("words pattern"));

fn words(s: &str) -> HashSet<String> {
    WORDS.find_iter(&s.to_lowercase()).map(|m| m.as_str().to_string()).collect()
}

/// `sameShelf`.
fn same_shelf(a: &Value, kind: &str, dest: &Value) -> bool {
    if s(a, "kind") != kind {
        return false;
    }
    let ad = &a["dest"];
    if s(dest, "kind") == "rules" || s(ad, "kind") == "rules" {
        return ad.get("slug") == dest.get("slug");
    }
    if s(dest, "scope") == "general" && s(ad, "scope") == "general" {
        true
    } else {
        ad.get("slug") == dest.get("slug")
    }
}

/// `shortlist`: indexes into the pile's candidates.
pub fn shortlist(pile: &Value, kind: &str, dest: &Value, text: &str, n: usize) -> Vec<Value> {
    let pool: Vec<&Value> = candidates(pile).iter().filter(|c| same_shelf(c, kind, dest)).collect();
    if pool.len() <= n {
        return pool.into_iter().cloned().collect();
    }
    let w = words(text);
    let mut scored: Vec<(usize, &Value)> = pool.into_iter().map(|c| (words(s(c, "text")).iter().filter(|x| w.contains(*x)).count(), c)).collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| s(b.1, "lastAt").cmp(s(a.1, "lastAt"))));
    scored.into_iter().take(n).map(|(_, c)| c.clone()).collect()
}

/// `sourceCount`.
pub fn source_count(c: &Value) -> usize {
    c.get("sources").and_then(Value::as_array).map_or(0, |a| a.iter().map(|x| s(x, "key")).collect::<HashSet<_>>().len())
}

fn truthy(v: Option<&Value>) -> bool {
    ckanban_core::jsnum::truthy(v)
}

/// `shouldPromote`.
pub fn should_promote(c: &Value) -> bool {
    s(c, "state") == "watching" && truthy(c.get("general")) && !s(c, "text").is_empty() && (source_count(c) >= 2 || truthy(c.get("standing")))
}

/// `Learned`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Learned {
    pub text: String,
    pub r#match: Option<String>,
    pub standing: Option<String>,
    pub evidence: String,
    pub mistake: String,
    /// The learning call's `for`: Some(true) "replies" (how Claude talks to the user), Some(false) "work".
    pub replies: Option<bool>,
    /// When `match` is a saved rule ("r3"): that rule made more concrete by this correction; "" otherwise.
    pub sharper: String,
}

impl Learned {
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "text": self.text, "match": self.r#match, "standing": self.standing, "evidence": self.evidence, "mistake": self.mistake });
        if let Some(r) = self.replies {
            v["replies"] = Value::Bool(r);
        }
        if !self.sharper.is_empty() {
            v["sharper"] = Value::String(self.sharper.clone());
        }
        v
    }
}

/// The teammate whose small job wrote (or last worded) lesson `i`, as the screens show it.
pub fn written_by(pile: &mut Value, i: usize, by: &Option<Value>) {
    if let (Some(by), Some(c)) = (by, candidates_mut(pile).get_mut(i)) {
        c["by"] = by.clone();
    }
}

/// `addToPile`: the index of the candidate the lesson went to.
pub fn add_to_pile(pile: &mut Value, l: &Learned, kind: &str, dest: &Value, source: &Value, user_text: Option<&str>, new_id: &mut dyn FnMut() -> String) -> usize {
    let text = note_text(&l.text);
    let standing = match (&l.standing, user_text) {
        (Some(st), Some(u)) if !st.is_empty() && !u.is_empty() => {
            let t = crate::prompts::js::trim(st);
            u.to_lowercase().contains(&t.to_lowercase()) && crate::prompts::js::len16(t) > 2
        }
        _ => false,
    };
    let at = s(source, "at").to_string();
    let hit = l.r#match.as_ref().and_then(|m| candidates(pile).iter().position(|c| s(c, "id") == m && same_shelf(c, kind, dest)));
    if let Some(i) = hit {
        let hit = &mut candidates_mut(pile)[i];
        let key = s(source, "key").to_string();
        let sources = hit.get_mut("sources").and_then(Value::as_array_mut);
        if let Some(src) = sources
            && !src.iter().any(|x| s(x, "key") == key && s(x, "at") == at)
        {
            src.push(source.clone());
        }
        hit["lastAt"] = Value::String(at);
        if standing {
            hit["standing"] = Value::Bool(true);
        }
        if let Some(r) = l.replies
            && !hit.get("replies").is_some_and(Value::is_boolean)
        {
            hit["replies"] = Value::Bool(r);
        }
        if s(hit, "state") == "watching" && !text.is_empty() && (!truthy(hit.get("general")) || s(hit, "text").is_empty()) {
            hit["text"] = Value::String(text.clone());
            hit["general"] = Value::Bool(true);
        }
        if s(&hit["dest"], "kind") == "notes" && s(dest, "kind") == "notes" && s(hit, "state") == "watching" {
            if s(&hit["dest"], "role") != s(dest, "role") {
                hit["dest"]["role"] = Value::String(ALL_ROLES.into());
            }
            if s(dest, "scope") == "general" || hit["dest"].get("slug") != dest.get("slug") {
                hit["dest"]["scope"] = Value::String("general".into());
            }
        }
        return i;
    }
    let mut c = Map::new();
    c.insert("id".into(), Value::String(new_id()));
    c.insert("kind".into(), Value::String(kind.into()));
    let shown = if text.is_empty() { note_text(s(source, "quote")) } else { text.clone() };
    c.insert("text".into(), Value::String(shown));
    c.insert("general".into(), Value::Bool(!text.is_empty()));
    c.insert("dest".into(), dest.clone());
    c.insert("sources".into(), json!([source]));
    c.insert("firstAt".into(), Value::String(at.clone()));
    c.insert("lastAt".into(), Value::String(at));
    c.insert("state".into(), Value::String("watching".into()));
    if standing {
        c.insert("standing".into(), Value::Bool(true));
    }
    if let Some(r) = l.replies {
        c.insert("replies".into(), Value::Bool(r));
    }
    let list = candidates_mut(pile);
    list.push(Value::Object(c));
    list.len() - 1
}

/// `prune`: `{ ...pile, candidates }`.
pub fn prune(pile: &mut Value, now_ms: f64, cap: usize) {
    let cut = now_ms - EXPIRE_DAYS * DAY;
    let mut cs: Vec<Value> = candidates(pile)
        .iter()
        .filter(|c| !(s(c, "state") == "watching" && source_count(c) < 2 && ms(s(c, "lastAt")) < cut))
        .cloned()
        .collect();
    for kind in ["ticket", "huddle"] {
        let mine: Vec<usize> = (0..cs.len()).filter(|&i| s(&cs[i], "kind") == kind).collect();
        if mine.len() <= cap {
            continue;
        }
        let mut order: Vec<usize> = mine.iter().copied().filter(|&i| matches!(s(&cs[i], "state"), "watching" | "saved")).collect();
        let rank = |i: usize| if s(&cs[i], "state") == "watching" { 0 } else { 1 };
        order.sort_by(|&a, &b| rank(a).cmp(&rank(b)).then_with(|| s(&cs[a], "lastAt").cmp(s(&cs[b], "lastAt"))));
        let drop: HashSet<usize> = order.into_iter().take(mine.len() - cap).collect();
        cs = cs.into_iter().enumerate().filter(|(i, _)| !drop.contains(i)).map(|(_, c)| c).collect();
    }
    pile["candidates"] = Value::Array(cs);
}

// ---- Undo and redo ----

fn key(n: &Note) -> String {
    note_text(&n.text).to_lowercase()
}

fn texts(md: Option<&str>) -> Vec<Note> {
    md.map(parse_notes).unwrap_or_default()
}

/// Counts by key, keys in first-seen order (a JS Map).
fn counts(ns: &[Note]) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    for n in ns {
        let k = key(n);
        match out.iter_mut().find(|(x, _)| *x == k) {
            Some(e) => e.1 += 1,
            None => out.push((k, 1)),
        }
    }
    out
}

fn count_of(c: &[(String, usize)], k: &str) -> usize {
    c.iter().find(|(x, _)| x == k).map_or(0, |e| e.1)
}

fn nth(ns: &[Note], k: &str, n: usize) -> isize {
    let mut seen = 0;
    let mut last = -1;
    for (i, x) in ns.iter().enumerate() {
        if key(x) != k {
            continue;
        }
        last = i as isize;
        seen += 1;
        if seen == n {
            return i as isize;
        }
    }
    last
}

/// `shiftNotes`.
pub fn shift_notes(current: &[Note], from: Option<&str>, to: Option<&str>) -> Vec<Note> {
    let a = texts(from);
    let b = texts(to);
    let in_a = counts(&a);
    let in_b = counts(&b);
    let mut out: Vec<Note> = current.to_vec();
    let mut was: isize = -1;
    for (k, n) in &in_a {
        let mut extra = *n as isize - count_of(&in_b, k) as isize;
        while extra > 0 {
            let Some(i) = out.iter().position(|x| key(x) == *k) else { break };
            let i = i as isize;
            if was < 0 || i < was {
                was = i;
            }
            out.remove(i as usize);
            extra -= 1;
        }
    }
    let mut rank: HashMap<String, usize> = HashMap::new();
    let ranks: Vec<usize> = b
        .iter()
        .map(|n| {
            let r = rank.get(&key(n)).copied().unwrap_or(0) + 1;
            rank.insert(key(n), r);
            r
        })
        .collect();
    for (i, n) in b.iter().enumerate() {
        let k = key(n);
        if ranks[i] <= count_of(&in_a, &k) || count_of(&counts(&out), &k) >= ranks[i] {
            continue;
        }
        let mut at: isize = -1;
        if was >= 0 {
            at = was.min(out.len() as isize);
            was = -1;
        }
        let mut j = i as isize - 1;
        while j >= 0 && at < 0 {
            let x = nth(&out, &key(&b[j as usize]), ranks[j as usize]);
            if x >= 0 {
                at = x + 1;
            }
            j -= 1;
        }
        let mut j = i + 1;
        while j < b.len() && at < 0 {
            at = nth(&out, &key(&b[j]), ranks[j]);
            j += 1;
        }
        out.insert(at.max(0) as usize, n.clone());
    }
    out
}

// ---- Side call answers ----

/// `jsonObject`: the first `{` to the last `}`, parsed; None when it isn't an object (arrays count, as in Bun).
pub fn json_object(text: &str) -> Option<Value> {
    let from = text.find('{')?;
    let to = text.rfind('}')?;
    if to < from {
        return None;
    }
    let v = crate::runs::js::parse(&text[from..=to])?;
    (v.is_object() || v.is_array()).then_some(v)
}

/// `l?.rule ?? l?.text`.
fn rule_or_text(l: &Value) -> Option<&Value> {
    match l.get("rule") {
        Some(Value::Null) | None => l.get("text"),
        x => x,
    }
}

/// A `for` answer: "replies" Some(true), "work" Some(false), anything else None.
fn audience(v: Option<&Value>) -> Option<bool> {
    match str_trim(v).to_lowercase().as_str() {
        "replies" => Some(true),
        "work" => Some(false),
        _ => None,
    }
}

/// A lesson's text as one line, whole or refused: "" when it is over `MERGED_MAX`. A lesson is never shortened by
/// cutting; the line it would have replaced stays.
fn whole(v: Option<&Value>) -> String {
    let t = note_text(&str_trim(v));
    if crate::prompts::js::len16(&t) > MERGED_MAX { String::new() } else { t }
}

/// The lesson texts in an answer (the learning call's, the huddle one's or a tidy's) that are over `MERGED_MAX`.
pub fn over_limit(answer: &str) -> Vec<String> {
    let Some(v) = json_object(answer) else { return Vec::new() };
    let list = |k: &str| v.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
    let mut texts: Vec<String> = Vec::new();
    for l in list("lessons") {
        texts.push(note_text(&str_trim(rule_or_text(&l))));
        texts.push(note_text(&str_trim(l.get("sharper"))));
    }
    texts.extend(list("ops").iter().map(|o| note_text(&str_trim(o.get("text")))));
    texts.retain(|t| crate::prompts::js::len16(t) > MERGED_MAX);
    texts
}

/// What the one retry adds to the prompt: which texts were too long, and the limit.
pub fn too_long_note(long: &[String]) -> String {
    let list: Vec<String> = long.iter().map(|t| format!("- {} characters: {t}", crate::prompts::js::len16(t))).collect();
    format!(
        "YOUR LAST ANSWER WAS REFUSED: these texts are over the limit of {MERGED_MAX} characters, and the board never cuts a lesson:\n{}\n\nGive the whole answer again, as the same JSON. Say each of these in fewer words, in two or three full sentences of at most {MERGED_MAX} characters together, keeping what to do and when. If one can't be said that shortly, leave that change out: the saved lesson then stays as it is.",
        list.join("\n")
    )
}

/// `parseLearned`. A rule or sharper text over the limit comes back as "": a refused rule is still listed, so its
/// correction is kept (without general words) and can come up again.
pub fn parse_learned(text: &str, ids: &[String], max: usize, keep_empty: bool) -> Option<Vec<Learned>> {
    let v = json_object(text)?;
    let lessons = v.get("lessons")?.as_array()?;
    let mut out = Vec::new();
    for l in lessons {
        let t = whole(rule_or_text(l));
        let refused = t.is_empty() && !str_trim(rule_or_text(l)).is_empty();
        let m = str_trim(l.get("match"));
        if t.is_empty() && m.is_empty() && !keep_empty && !refused {
            continue;
        }
        let standing = str_trim(l.get("standing"));
        out.push(Learned {
            text: t,
            r#match: (!m.is_empty() && ids.contains(&m)).then_some(m),
            standing: (!standing.is_empty()).then_some(standing),
            evidence: slice16(&note_text(&str_trim(l.get("evidence"))), 300).to_string(),
            mistake: slice16(&note_text(&str_trim(l.get("mistake"))), 300).to_string(),
            replies: audience(l.get("for")),
            sharper: whole(l.get("sharper")),
        });
    }
    out.truncate(max);
    Some(out)
}

/// One note in a tidy call's numbered list; `uid` stands in for the note object's identity in Bun.
#[derive(Clone, Debug, PartialEq)]
pub struct TidyNote {
    pub role: String,
    pub note: Note,
    pub uid: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub enum TidyOp {
    Merge { ids: Vec<usize>, text: String, to: String, why: String },
    Rewrite { id: usize, text: String, to: String, why: String },
    Remove { id: usize, why: String },
}

impl TidyOp {
    pub fn to_json(&self) -> Value {
        match self {
            TidyOp::Merge { ids, text, to, why } => json!({ "op": "merge", "ids": ids, "text": text, "to": to, "why": why }),
            TidyOp::Rewrite { id, text, to, why } => json!({ "op": "rewrite", "id": id, "text": text, "to": to, "why": why }),
            TidyOp::Remove { id, why } => json!({ "op": "remove", "id": id, "why": why }),
        }
    }
    pub fn ids(&self) -> Vec<usize> {
        match self {
            TidyOp::Merge { ids, .. } => ids.clone(),
            TidyOp::Rewrite { id, .. } | TidyOp::Remove { id, .. } => vec![*id],
        }
    }
    /// The file its text goes to.
    pub fn to(&self) -> Option<&str> {
        match self {
            TidyOp::Merge { to, .. } | TidyOp::Rewrite { to, .. } => Some(to),
            TidyOp::Remove { .. } => None,
        }
    }
}

/// `Number.isInteger(n)` as a 1-based index.
fn int_of(v: &Value) -> Option<f64> {
    let f = v.as_f64()?;
    (f.is_finite() && f.fract() == 0.0).then_some(f)
}

/// JS SameValueZero for the values a Set keeps apart.
fn same(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(x), Some(y)) => x == y,
        _ => a == b && !a.is_object() && !a.is_array(),
    }
}

/// `parseTidy`.
pub fn parse_tidy(text: &str, list: &[TidyNote], roles: &[String]) -> Option<Vec<TidyOp>> {
    let v = json_object(text)?;
    let ops = v.get("ops")?.as_array()?;
    let mut used: HashSet<usize> = list.iter().enumerate().filter(|(_, n)| n.note.by == "you").map(|(i, _)| i + 1).collect();
    let ok = |n: &Value, used: &HashSet<usize>| int_of(n).is_some_and(|f| f >= 1.0 && f <= list.len() as f64 && !used.contains(&(f as usize)));
    let role = |to: Option<&Value>, first: usize| match to.and_then(Value::as_str).map(crate::prompts::js::trim) {
        Some(t) if roles.iter().any(|r| r == t) => t.to_string(),
        _ => list[first - 1].role.clone(),
    };
    let mut out = Vec::new();
    for o in ops {
        let why = slice16(&note_text(&str_trim(o.get("why"))), 200).to_string();
        // Over the limit: the step is left out and its notes stay.
        let t = whole(o.get("text"));
        let ids: Vec<Value> = match o.get("ids") {
            Some(Value::Array(a)) => {
                let mut u: Vec<Value> = Vec::new();
                for x in a {
                    if !u.iter().any(|y| same(x, y)) {
                        u.push(x.clone());
                    }
                }
                u
            }
            _ => match o.get("id") {
                Some(x) => vec![x.clone()],
                None => vec![],
            },
        };
        fn to_of(o: &Value) -> Option<&Value> {
            match o.get("to") {
                Some(Value::Null) | None => o.get("file"),
                x => x,
            }
        }
        match o.get("op").and_then(Value::as_str) {
            Some("merge") => {
                if ids.len() < 2 || !ids.iter().all(|n| ok(n, &used)) || t.is_empty() {
                    continue;
                }
                let ns: Vec<usize> = ids.iter().map(|n| int_of(n).unwrap() as usize).collect();
                used.extend(ns.iter().copied());
                let to = role(to_of(o), ns[0]);
                out.push(TidyOp::Merge { ids: ns, text: t, to, why });
            }
            Some("rewrite") => {
                if ids.len() != 1 || !ok(&ids[0], &used) || t.is_empty() {
                    continue;
                }
                let id = int_of(&ids[0]).unwrap() as usize;
                used.insert(id);
                let to = role(to_of(o), id);
                if t == note_text(&list[id - 1].note.text) && to == list[id - 1].role {
                    continue;
                }
                out.push(TidyOp::Rewrite { id, text: t, to, why });
            }
            Some("remove") => {
                if ids.len() != 1 || !ok(&ids[0], &used) {
                    continue;
                }
                let id = int_of(&ids[0]).unwrap() as usize;
                used.insert(id);
                out.push(TidyOp::Remove { id, why });
            }
            _ => {}
        }
    }
    Some(out)
}

/// Role files in key order, each note with its identity.
pub type Files = Vec<(String, Vec<(usize, Note)>)>;

fn file_of<'a>(files: &'a Files, role: &str) -> Option<&'a Vec<(usize, Note)>> {
    files.iter().find(|(r, _)| r == role).map(|(_, v)| v)
}

/// `applyTidyOp`. `next_uid` gives the new note its identity.
pub fn apply_tidy_op(files: &Files, op: &TidyOp, list: &[TidyNote], today: &str, next_uid: &mut usize) -> Files {
    let ids = op.ids();
    let refs: Vec<&TidyNote> = ids.iter().map(|n| &list[n - 1]).collect();
    let gone: HashSet<usize> = refs.iter().map(|r| r.uid).collect();
    let mut out: Files = files.iter().map(|(r, ns)| (r.clone(), ns.iter().filter(|(u, _)| !gone.contains(u)).cloned().collect())).collect();
    let (text, to) = match op {
        TidyOp::Remove { .. } => return out,
        TidyOp::Merge { text, to, .. } | TidyOp::Rewrite { text, to, .. } => (text, to),
    };
    // A board's lessons (newest first by the date each was last confirmed): a merge keeps the newest one's place and
    // date, so the file stays in that order. Teammate notes keep the first one's place and get today's date.
    let rules = refs.iter().all(|r| r.role == RULES);
    let first = if rules { ids.iter().zip(&refs).min_by_key(|(n, _)| **n).map_or(refs[0], |(_, r)| *r) } else { refs[0] };
    let mut note = first.note.clone();
    note.text = text.clone();
    if matches!(op, TidyOp::Merge { .. }) {
        let newest = refs.iter().filter_map(|r| r.note.date.clone().filter(|d| !d.is_empty())).max();
        note.date = Some(if rules { newest.unwrap_or_else(|| today.to_string()) } else { today.to_string() });
        // A merge says where one of its lessons came from when the kept one doesn't.
        if note.ticket.is_none() && note.huddle.is_none() {
            note.ticket = refs.iter().find_map(|r| r.note.ticket.clone());
            note.huddle = if note.ticket.is_none() { refs.iter().find_map(|r| r.note.huddle.clone()) } else { None };
        }
        // Lessons for replies and for the work merged into one: the sort pass decides again.
        if refs.iter().any(|r| r.note.replies != first.note.replies) {
            note.replies = None;
        }
    }
    *next_uid += 1;
    let uid = *next_uid;
    let first_file = file_of(files, &first.role).cloned().unwrap_or_default();
    let at: isize = if *to == first.role { first_file.iter().position(|(u, _)| *u == first.uid).map_or(-1, |i| i as isize) } else { 0 };
    let place = if at <= 0 { 0 } else { first_file[..at as usize].iter().filter(|(u, _)| !gone.contains(u)).count() };
    match out.iter_mut().find(|(r, _)| r == to) {
        Some((_, v)) => {
            let place = place.min(v.len());
            v.insert(place, (uid, note));
        }
        None => out.push((to.clone(), vec![(uid, note)])),
    }
    out
}

// ---- Prompts ----

const GENERAL: &str = "A lesson is one short rule (at most 200 characters) that would help on a different task: what to do and when. No ticket or issue ids, ticket names, people, message numbers, counts, or paths and examples that only fit this one task (a command or file name only when the rule can't be followed without it).";

/// How a lesson is sorted: the learning call and the sort pass both use it.
const AUDIENCE: &str = "Set \"for\" to \"replies\" when the rule is only about how a teammate talks with the user (how it words, orders or shortens its replies and reports to the user, what it asks the user and when, when it waits for the user's yes) or about steps that only the run talking to the user takes (asking the user, getting approvals, marking tasks or tickets done, reporting progress, putting the work live, restarting the app, asking the user to pick new work). Set it to \"work\" when the rule is about doing the work itself (checks, tests, tools, files, finishing every part, trying a fix on the real screen), even when the mistake showed up in a reply. Drafts of messages, posts or documents written for other people (customers, colleagues, the public) are work too, so a rule about how to write them is \"work\". Teammates also run tasks that nobody talks to and that report to another teammate: they get the \"work\" rules only.";

const PLAIN: &str = "Write for a person who is not technical: plain everyday words. No filler, no em dashes, no arrows standing in for words, no made-up abbreviations. Write in the language the user writes in.";

pub static LEARN_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You help an AI teammate stop repeating mistakes on a person's project. You get a finished task: what was asked, the conversation, the user's corrections, SAVED: the rules this board already gives every run, each as [r1] text, and PILE: lessons noted on earlier tasks, each as [id] text.

Find mistakes the teammate made that the user had to correct. Only count one that would come back on other tasks in this project; skip one-off slips, changes of mind, and new wishes that were not mistakes. Return 0 to 3 lessons; fewer is better, and none is often the honest answer.

{GENERAL} When the mistake can't be put that way, set rule to \"\".

For each lesson, set match to the id of the SAVED rule or PILE lesson that says the same thing (following one makes following the other unnecessary), or \"\" when none does.
When it matches a SAVED rule, the teammate had that rule and still made the mistake: set sharper to that rule rewritten to be more concrete about what to do and when, so it would have stopped this mistake. Keep every instruction the rule has, add nothing that isn't in the rule or this correction, at most {MERGED_MAX} characters in full sentences (a longer one is refused; say it in fewer words instead of adding one more clause each time). Otherwise set sharper to \"\".
Set standing to the user's exact words, copied character for character from what they typed, only when they said the rule holds from now on (\"always\", \"never\", \"from now on\", \"every time\", or the same in their language); otherwise \"\".
{AUDIENCE}

Answer with JSON only, no other text:
{{\"lessons\":[{{\"mistake\":\"...\",\"evidence\":\"...\",\"rule\":\"...\",\"for\":\"work\",\"match\":\"\",\"sharper\":\"\",\"standing\":\"\"}}]}}
- mistake: what went wrong, one plain sentence.
- evidence: the user's own words that corrected it, quoted exactly (shorten with … if long).

{PLAIN}"
    )
});

pub static HUDDLE_LEARN_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You keep the notes that AI teammates get in their instructions. An agent that finished its job proposed lessons for future agents. You also get PILE: lessons noted before, each as [id] text.

For each proposed lesson, in order:
- rule: the lesson rewritten as a general rule. {GENERAL} When it can't be put that way, \"\".
- match: the id of the PILE lesson that says the same thing (following one makes following the other unnecessary), or \"\".

Answer with JSON only, no other text, one entry per proposed lesson:
{{\"lessons\":[{{\"rule\":\"...\",\"match\":\"\"}}]}}

{PLAIN}"
    )
});

pub static TIDY_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You tidy the notes that AI teammates get in their instructions. Fewer, sharper notes are better: extra notes distract the agents. You get the notes as a numbered list, each with the file (role) it is in; \"_all\" is read by every role.

For each note that should change, return one step:
- \"rewrite\": the note in general words, or moved to another file with \"to\" (a general note in one role's file goes to \"_all\"). {GENERAL}
- \"merge\": two or more notes that say the same thing become one, in \"to\" (\"_all\" when they come from different roles).
- \"remove\": a note that only fit one task, a stale fact, or one another note already covers.
Leave good notes out (no step means keep). Never invent a rule that isn't in the notes. Every step needs \"why\": one short plain sentence.

Answer with JSON only, no other text:
{{\"ops\":[{{\"op\":\"rewrite\",\"id\":3,\"text\":\"...\",\"to\":\"_all\",\"why\":\"...\"}},{{\"op\":\"merge\",\"ids\":[1,4],\"text\":\"...\",\"to\":\"_all\",\"why\":\"...\"}},{{\"op\":\"remove\",\"id\":2,\"why\":\"...\"}}]}}

{PLAIN}"
    )
});

/// The tidy pass for a board's lessons (`learned-rules.md`); `TIDY_SYSTEM` is for huddle teammates' notes.
pub static RULES_TIDY_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You tidy the lessons the AI runs of a board learned from the user's corrections. Every run on the board gets them in its instructions, at most {RULES_CAP} of them. You get them as a numbered list, newest first, each with the date it was last confirmed (the latest correction that matched it), and ALREADY: the instructions every run on the board reads anyway.

For each lesson that should change, return one step:
- \"merge\": two or more lessons that say the same thing, or ask for the same behaviour in the same situation, become one. The result must read as one rule about one thing and keep every instruction of the lessons it replaces that still matters; lessons glued together into a list don't count. At most {MERGED_MAX} characters.
- \"remove\": a lesson that only fit one past task, is no longer true, is already covered by another lesson, or only repeats something ALREADY says. A lesson that adds anything to ALREADY (a detail, a case, a when) stays.
- \"rewrite\": only for a lesson that names one past task (ticket or issue ids, ticket names, people, examples that only fit that task) or doesn't say clearly what to do and when. Keep every instruction it has.
Leave every other lesson out: no step means it stays word for word. Never reword a good lesson just to make it shorter or to change its style. Never invent a rule that isn't in the lessons. Lessons the user wrote can't be changed.

When there are more than {RULES_CAP} lessons, bring them to {RULES_CAP} or fewer: first merge lessons that say the same thing, then remove the ones least likely to matter again: narrow ones first, and among those the ones last confirmed longest ago. Don't remove a lesson only because it is old: a lesson nobody had to correct again usually works.

Every step needs \"why\": one short plain sentence about the lessons themselves, for the user. Name another lesson by what it says, never by its number.

Answer with JSON only, no other text:
{{\"ops\":[{{\"op\":\"merge\",\"ids\":[1,4],\"text\":\"...\",\"why\":\"...\"}},{{\"op\":\"remove\",\"id\":2,\"why\":\"...\"}},{{\"op\":\"rewrite\",\"id\":3,\"text\":\"...\",\"why\":\"...\"}}]}}

{PLAIN}"
    )
});

/// The board-lesson tidy's prompt: how many there are against the limit, the lessons numbered from 1 with the date each
/// was last confirmed, then what every run reads anyway (`already_text`).
pub fn rules_tidy_prompt(list: &[TidyNote], already: &str) -> String {
    let notes: Vec<String> = list
        .iter()
        .enumerate()
        .map(|(i, n)| {
            let when = match n.note.date.as_deref().filter(|d| !d.is_empty()) {
                Some(d) => format!("last confirmed {d}"),
                None => "date unknown".into(),
            };
            let mine = if n.note.by == "you" { ", written by the user" } else { "" };
            format!("{}. [{when}{mine}] {}", i + 1, note_text(&n.note.text))
        })
        .collect();
    format!("{} lessons (limit {RULES_CAP}):\n{}\n\nALREADY:\n{already}", list.len(), notes.join("\n"))
}

// ---- What every run reads anyway ----

/// How much of each instruction file a check is shown: they are read in full while they are this small (a project's
/// AGENTS.md or CLAUDE.md is a few thousand characters); a bigger file is cut here so a check's cost stays flat.
pub const INSTRUCTIONS_MAX: usize = 20_000;

/// The board's own instructions that every run and chat gets (`prompts::rules`), for spotting a lesson that only
/// repeats them.
pub static BOARD_INSTRUCTIONS: LazyLock<String> = LazyLock::new(|| {
    use crate::prompts::rules as r;
    [
        r::PLAIN_WORDS.as_str(),
        r::URGENCY_RULE,
        r::FILE_LINK_RULE,
        r::FOLLOW_UP_RULE.as_str(),
        r::BOARD_RULE.as_str(),
        r::SCHEDULES_RULE,
        r::JOB_RULE,
    ]
    .join("\n\n")
});

/// What every run on a board reads anyway: the board's instructions, the project's rules files (each cut on its own)
/// and the user's own
// Claude-only: the user's Claude Code instructions; another provider has its own file.
/// `~/.claude/CLAUDE.md` (None: no such file), as one block for a prompt.
pub fn already_text(project: &[String], user: Option<&str>) -> String {
    let cut = |t: &str| {
        let t = crate::prompts::js::trim(t);
        if crate::prompts::js::len16(t) > INSTRUCTIONS_MAX { format!("{}\n(cut here)", slice16(t, INSTRUCTIONS_MAX)) } else { t.to_string() }
    };
    let mut parts = vec![format!("<board-instructions>\n{}\n</board-instructions>", *BOARD_INSTRUCTIONS)];
    for p in project.iter().filter(|p| !crate::prompts::js::trim(p).is_empty()) {
        parts.push(format!("<project-rules>\n{}\n</project-rules>", cut(p)));
    }
    if let Some(u) = user.filter(|u| !crate::prompts::js::trim(u).is_empty()) {
        parts.push(format!("<user-claude-md>\n{}\n</user-claude-md>", cut(u)));
    }
    parts.join("\n\n")
}

/// The check a lesson gets before it is saved to a board's rules: does it only repeat what every run reads anyway?
pub static REPEAT_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You check a new lesson before a board of AI teammates saves it into every run's instructions. Every run already reads ALREADY: the board's own instructions, the project's rules (its AGENTS.md or CLAUDE.md) and the user's own CLAUDE.md. A lesson that only says again what ALREADY says adds nothing.

Set repeats to true only when everything the lesson asks for is already in ALREADY, in any words. When the lesson adds anything (a detail, a case, a when, a stricter or more exact step), set it to false.

Answer with JSON only, no other text:
{{\"repeats\":false,\"why\":\"...\"}}
- why: when it repeats, one short plain sentence saying which instructions already say it; otherwise \"\".

{PLAIN}"
    )
});

/// The repeat check's prompt.
pub fn repeat_prompt(lesson: &str, already: &str) -> String {
    format!("LESSON:\n{}\n\nALREADY:\n{already}", note_text(lesson))
}

/// The repeat check's answer: Some((repeats, why)); None when it isn't JSON with a yes or no.
pub fn parse_repeat(text: &str) -> Option<(bool, String)> {
    let v = json_object(text)?;
    let r = v.get("repeats")?.as_bool()?;
    Some((r, slice16(&note_text(&str_trim(v.get("why"))), 200).to_string()))
}

// ---- Saved rules a correction matches ----

/// The board's rules as the learning call sees them: `[r1] text`, newest first.
pub fn saved_text(rules: &[Note]) -> String {
    if rules.is_empty() {
        return "(none)".into();
    }
    rules.iter().enumerate().map(|(i, r)| format!("[r{}] {}", i + 1, note_text(&r.text))).collect::<Vec<_>>().join("\n")
}

/// The ids the learning call may match a saved rule with: r1 to rN.
pub fn saved_ids(n: usize) -> Vec<String> {
    (1..=n).map(|i| format!("r{i}")).collect()
}

/// A match id that names a saved rule ("r3"): its index in the rules list.
pub fn saved_index(id: &str, n: usize) -> Option<usize> {
    let i: usize = id.strip_prefix('r')?.parse().ok()?;
    (1..=n).contains(&i).then(|| i - 1)
}

/// A saved rule a new correction confirmed: dated `today` and moved to the top (the file is newest first by the date
/// each rule was last confirmed), with `sharper` as its new text when it was made sharper. Unchanged when the rule
/// isn't in the file any more (an undo or a tidy since).
pub fn confirm_rule(notes: &[Note], rule: &str, sharper: Option<&str>, ticket: Option<&str>, today: &str) -> Vec<Note> {
    let k = note_text(rule).to_lowercase();
    let Some(i) = notes.iter().position(|n| note_text(&n.text).to_lowercase() == k) else { return notes.to_vec() };
    let mut n = notes[i].clone();
    n.date = Some(today.to_string());
    if let Some(t) = sharper {
        n.text = note_text(t);
        // A line that never said where it came from now has a source: the ticket that made it sharper.
        if n.ticket.is_none() && n.huddle.is_none() && n.by == "board" {
            n.ticket = ticket.map(String::from);
        }
    }
    let nk = note_text(&n.text).to_lowercase();
    let mut out = vec![n];
    out.extend(notes.iter().enumerate().filter(|(j, x)| *j != i && note_text(&x.text).to_lowercase() != nk).map(|(_, x)| x.clone()));
    out
}

/// Boards whose lessons are over `RULES_CAP`, leaving out one the tidy already tried in the last `TRIM_RETRY_DAYS` (`pile.trimTriedAt`).
pub fn boards_to_trim(counts: &[(String, usize)], pile: &Value, now: f64) -> Vec<String> {
    counts
        .iter()
        .filter(|(_, n)| *n > RULES_CAP)
        .filter(|(b, _)| pile.get("trimTriedAt").and_then(|t| t.get(b)).and_then(Value::as_str).is_none_or(|at| now - ms(at) >= TRIM_RETRY_DAYS * DAY))
        .map(|(b, _)| b.clone())
        .collect()
}

pub static SORT_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You sort the lessons a board of AI teammates learned from the user's corrections. You get them as a numbered list.

{AUDIENCE}

Answer with JSON only, no other text, one entry per lesson:
{{\"lessons\":[{{\"id\":1,\"for\":\"work\"}}]}}"
    )
});

/// The sort pass's prompt: the lessons not sorted yet, numbered from 1.
pub fn sort_prompt(notes: &[Note]) -> String {
    notes.iter().enumerate().map(|(i, n)| format!("{}. {}", i + 1, note_text(&n.text))).collect::<Vec<_>>().join("\n")
}

/// The sort pass's answer: (list number, replies) for each lesson it sorted; None when the answer isn't JSON.
pub fn parse_sort(text: &str, count: usize) -> Option<Vec<(usize, bool)>> {
    let v = json_object(text)?;
    let mut out: Vec<(usize, bool)> = Vec::new();
    for l in v.get("lessons")?.as_array()? {
        let Some(id) = l.get("id").and_then(int_of).filter(|f| *f >= 1.0 && *f <= count as f64).map(|f| f as usize) else { continue };
        let Some(r) = audience(l.get("for")) else { continue };
        if !out.iter().any(|(i, _)| *i == id) {
            out.push((id, r));
        }
    }
    Some(out)
}

/// `pileText`.
pub fn pile_text(cs: &[Value]) -> String {
    if cs.is_empty() {
        return "(empty)".into();
    }
    cs.iter().map(|c| format!("[{}] {}", s(c, "id"), s(c, "text"))).collect::<Vec<_>>().join("\n")
}

/// `huddleLearnPrompt`: lessons as (text, evidence).
pub fn huddle_learn_prompt(role: &str, lessons: &[(String, String)], pile: &[Value]) -> String {
    let list: Vec<String> = lessons
        .iter()
        .enumerate()
        .map(|(i, (t, e))| format!("{}. {t}{}", i + 1, if e.is_empty() { String::new() } else { format!(" (evidence: {e})") }))
        .collect();
    [format!("Proposed by an agent in the role \"{role}\":"), list.join("\n"), format!("PILE:\n{}", pile_text(pile))].join("\n\n")
}

/// `tidyPrompt`.
pub fn tidy_prompt(list: &[TidyNote], roles: &[String]) -> String {
    let notes: Vec<String> = list.iter().enumerate().map(|(i, n)| format!("{}. ({}) {}", i + 1, n.role, note_text(&n.note.text))).collect();
    [format!("Files: {}", roles.join(", ")), format!("Notes:\n{}", notes.join("\n"))].join("\n\n")
}

/// `whereText`: where a lesson went, in plain words.
pub fn where_text(d: &Value) -> String {
    if s(d, "kind") == "rules" {
        return "Rule for this board".into();
    }
    let role = s(d, "role");
    let who = if role == ALL_ROLES { "every teammate" } else { role };
    format!("Note for {who}{}", if s(d, "scope") == "general" { ", all boards" } else { "" })
}

/// A note's scope name.
pub fn scope_of(d: &Value) -> Scope {
    if s(d, "scope") == "general" { Scope::General } else { Scope::Repo }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(text: &str, replies: Option<bool>) -> Note {
        Note { text: text.into(), by: "board".into(), date: Some("2026-12-06".into()), replies, ..Default::default() }
    }

    #[test]
    fn the_learning_answer_says_who_a_lesson_is_for_and_the_pile_keeps_it() {
        let text = r#"{"lessons":[{"mistake":"m","evidence":"e","rule":"Answer the question first","for":"replies"},{"rule":"Run the checks","for":"WORK"},{"rule":"Something","for":"maybe"}]}"#;
        let found = parse_learned(text, &[], 3, false).unwrap();
        assert_eq!(found.iter().map(|l| l.replies).collect::<Vec<_>>(), vec![Some(true), Some(false), None]);
        assert_eq!(found[0].to_json()["replies"], Value::Bool(true));
        assert!(found[2].to_json().get("replies").is_none());
        let mut pile = empty_pile();
        let dest = json!({ "kind": "rules", "slug": "b" });
        let src = json!({ "kind": "ticket", "key": "ticket:b/t_1", "at": "2026-12-06T00:00:00.000Z", "quote": "q" });
        let mut n = 0;
        let mut id = || {
            n += 1;
            format!("c{n}")
        };
        let i = add_to_pile(&mut pile, &found[0], "ticket", &dest, &src, None, &mut id);
        assert_eq!(candidates(&pile)[i]["replies"], Value::Bool(true));
        // A later match keeps the first answer; an untagged candidate takes one.
        let again = Learned { r#match: Some("c1".into()), replies: Some(false), ..found[0].clone() };
        let src2 = json!({ "kind": "ticket", "key": "ticket:b/t_2", "at": "2026-12-06T01:00:00.000Z", "quote": "q" });
        add_to_pile(&mut pile, &again, "ticket", &dest, &src2, None, &mut || "c9".into());
        assert_eq!(candidates(&pile)[0]["replies"], Value::Bool(true));
        candidates_mut(&mut pile)[0].as_object_mut().unwrap().remove("replies");
        add_to_pile(&mut pile, &again, "ticket", &dest, &src2, None, &mut || "c9".into());
        assert_eq!(candidates(&pile)[0]["replies"], Value::Bool(false));
    }

    #[test]
    fn the_sort_answer_is_read_by_list_number() {
        let ns = vec![note("Lead with the answer", None), note("Run the tests", None)];
        assert_eq!(sort_prompt(&ns), "1. Lead with the answer\n2. Run the tests");
        let got = parse_sort(r#"Sure: {"lessons":[{"id":1,"for":"replies"},{"id":2,"for":"work"},{"id":2,"for":"replies"},{"id":7,"for":"work"},{"id":1.5,"for":"work"}]}"#, 2).unwrap();
        assert_eq!(got, vec![(1, true), (2, false)]);
        assert_eq!(parse_sort("no json", 2), None);
        assert!(SORT_SYSTEM.contains("\"replies\"") && LEARN_SYSTEM.contains("\"for\""));
    }

    #[test]
    fn merging_a_lesson_about_replies_with_one_about_the_work_leaves_it_for_the_sort_pass() {
        let a = note("Say it plainly", Some(true));
        let b = note("Run the tests", Some(false));
        let list = vec![TidyNote { role: RULES.into(), note: a.clone(), uid: 1 }, TidyNote { role: RULES.into(), note: b.clone(), uid: 2 }];
        let files: Files = vec![(RULES.into(), vec![(1, a.clone()), (2, b)])];
        let merge = TidyOp::Merge { ids: vec![1, 2], text: "Both".into(), to: RULES.into(), why: "same".into() };
        let mut uid = 2;
        let out = apply_tidy_op(&files, &merge, &list, "2026-12-07", &mut uid);
        assert_eq!(out[0].1[0].1.replies, None);
        let rewrite = TidyOp::Rewrite { id: 1, text: "Say it in plain words".into(), to: RULES.into(), why: "clearer".into() };
        let out = apply_tidy_op(&files, &rewrite, &list, "2026-12-07", &mut uid);
        assert_eq!(out[0].1[0].1.replies, Some(true));
    }

    #[test]
    fn the_lesson_tidy_is_told_the_limit_the_dates_and_what_runs_read_anyway() {
        let n = |t: &str, by: &str, date: Option<&str>| Note { text: t.into(), by: by.into(), date: date.map(String::from), ..Default::default() };
        let list = vec![
            TidyNote { role: RULES.into(), note: n("Test first", "board", Some("2026-12-01")), uid: 1 },
            TidyNote { role: RULES.into(), note: n("Ask before posting", "you", None), uid: 2 },
        ];
        assert_eq!(
            rules_tidy_prompt(&list, "<board-instructions>x</board-instructions>"),
            "2 lessons (limit 30):\n1. [last confirmed 2026-12-01] Test first\n2. [date unknown, written by the user] Ask before posting\n\nALREADY:\n<board-instructions>x</board-instructions>"
        );
        let sys = RULES_TIDY_SYSTEM.as_str();
        assert!(sys.contains("bring them to 30 or fewer") && sys.contains("lessons glued together into a list don't count"));
        assert!(sys.contains("Never reword a good lesson just to make it shorter") && sys.contains("At most 600 characters"));
        assert!(sys.contains("last confirmed longest ago") && sys.contains("Don't remove a lesson only because it is old"));
        // Board rules have no roles or files: the steps' reasons can't talk about them.
        for word in ["role", "file", "_all", "teammate"] {
            assert!(!sys.contains(word), "{word} in the rules tidy prompt");
        }
    }

    #[test]
    fn drafts_for_other_people_are_work_and_steps_only_the_user_facing_run_takes_are_replies() {
        for p in [SORT_SYSTEM.as_str(), LEARN_SYSTEM.as_str()] {
            assert!(p.contains("Drafts of messages, posts or documents written for other people (customers, colleagues, the public) are work too"), "{p}");
            assert!(p.contains("asking the user, getting approvals, marking tasks or tickets done, reporting progress"), "{p}");
        }
    }

    #[test]
    fn the_learning_call_can_match_a_saved_rule_and_make_it_sharper() {
        let rules = vec![note("Report on a job", Some(true)), note("Run the tests", Some(false))];
        assert_eq!(saved_text(&rules), "[r1] Report on a job\n[r2] Run the tests");
        assert_eq!(saved_text(&[]), "(none)");
        let mut ids = vec!["c1".to_string()];
        ids.extend(saved_ids(rules.len()));
        let text = r#"{"lessons":[{"rule":"x","match":"r2","sharper":"Run the related tests before saying it is done."},{"rule":"y","match":"r9"},{"rule":"z","match":"c1"}]}"#;
        let got = parse_learned(text, &ids, 3, false).unwrap();
        assert_eq!(got[0].r#match.as_deref(), Some("r2"));
        assert_eq!(got[0].sharper, "Run the related tests before saying it is done.");
        assert_eq!(got[0].to_json()["sharper"], "Run the related tests before saying it is done.");
        assert_eq!((got[1].r#match.as_deref(), got[1].sharper.as_str()), (None, ""));
        assert!(got[1].to_json().get("sharper").is_none());
        assert_eq!(saved_index("r2", 2), Some(1));
        assert_eq!((saved_index("r3", 2), saved_index("r0", 2), saved_index("c1", 2)), (None, None, None));
    }

    /// A lesson is a whole text or nothing: an answer over the limit is refused (the old line stays), never shortened
    /// by cutting. Before 17 Dec 2026 a sharpened rule, a merge and a new rule were sliced at 400 or 300 characters.
    #[test]
    fn an_answer_over_the_limit_is_refused_never_cut() {
        let long = "When a job runs for long, say what it does now and when it should end. ".repeat(10).trim().to_string();
        let ids = saved_ids(1);
        for field in ["rule", "sharper"] {
            let mut l = json!({ "mistake": "m", "evidence": "e", "match": "r1" });
            l[field] = json!(long);
            let got = parse_learned(&json!({ "lessons": [l] }).to_string(), &ids, 3, false).unwrap();
            let text = if field == "rule" { &got[0].text } else { &got[0].sharper };
            assert!(text.is_empty(), "{field} must be refused, not cut to: ...{}", &text[text.len().saturating_sub(40)..]);
        }
        let list = vec![TidyNote { role: RULES.into(), note: note("A", None), uid: 1 }, TidyNote { role: RULES.into(), note: note("B", None), uid: 2 }];
        let ops = json!({ "ops": [{ "op": "merge", "ids": [1, 2], "text": long, "why": "same" }, { "op": "rewrite", "id": 1, "text": long, "why": "x" }] });
        assert_eq!(parse_tidy(&ops.to_string(), &list, &[RULES.into()]).unwrap(), vec![], "both steps are refused, so A and B stay");
        assert_eq!(over_limit(&ops.to_string()), vec![long.clone(), long.clone()]);
        assert!(too_long_note(std::slice::from_ref(&long)).contains("over the limit of 600 characters"));
        // A refused new rule keeps its correction; one at the limit is kept whole.
        let l = json!({ "lessons": [{ "rule": long, "evidence": "e" }] }).to_string();
        assert_eq!(parse_learned(&l, &ids, 3, false).unwrap().len(), 1);
        let full = "a".repeat(MERGED_MAX);
        let l = json!({ "lessons": [{ "rule": full, "match": "r1", "sharper": full }] }).to_string();
        let got = parse_learned(&l, &ids, 3, false).unwrap();
        assert_eq!((got[0].text.len(), got[0].sharper.len()), (MERGED_MAX, MERGED_MAX));
        assert!(over_limit(&l).is_empty());
    }

    #[test]
    fn a_confirmed_rule_moves_to_the_top_with_todays_date() {
        let ns = vec![note("Newest", Some(false)), note("Report on a job", Some(true)), note("Say when it stalls", None)];
        let out = confirm_rule(&ns, "report on a job", None, None, "2026-12-08");
        assert_eq!(out.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(), vec!["Report on a job", "Newest", "Say when it stalls"]);
        assert_eq!((out[0].date.as_deref(), out[0].replies), (Some("2026-12-08"), Some(true)));
        // Sharpened: the new words, and a rule that already said them goes.
        let out = confirm_rule(&ns, "Report on a job", Some("Say when it stalls"), Some("t_1"), "2026-12-08");
        assert_eq!(out.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(), vec!["Say when it stalls", "Newest"]);
        assert_eq!(confirm_rule(&ns, "Gone", Some("x"), None, "2026-12-08"), ns);
    }

    #[test]
    fn merging_board_lessons_keeps_the_newest_ones_place_and_date() {
        let n = |t: &str, d: &str| Note { text: t.into(), by: "board".into(), date: Some(d.into()), replies: Some(false), ..Default::default() };
        let ns = vec![n("A", "2026-12-05"), n("B", "2026-12-01"), n("C", "2026-11-20"), n("D", "2026-11-02")];
        let list: Vec<TidyNote> = ns.iter().enumerate().map(|(i, x)| TidyNote { role: RULES.into(), note: x.clone(), uid: i + 1 }).collect();
        let files: Files = vec![(RULES.into(), ns.iter().cloned().enumerate().map(|(i, x)| (i + 1, x)).collect())];
        let merge = TidyOp::Merge { ids: vec![4, 2], text: "B and D".into(), to: RULES.into(), why: "same".into() };
        let mut uid = 4;
        let out = apply_tidy_op(&files, &merge, &list, "2026-12-13", &mut uid);
        let got: Vec<(String, Option<String>)> = out[0].1.iter().map(|(_, x)| (x.text.clone(), x.date.clone())).collect();
        assert_eq!(got, vec![("A".into(), Some("2026-12-05".into())), ("B and D".into(), Some("2026-12-01".into())), ("C".into(), Some("2026-11-20".into()))]);
        // Teammate notes are as before: the first one's place, today's date.
        let tl: Vec<TidyNote> = list.iter().map(|t| TidyNote { role: "qa".into(), ..t.clone() }).collect();
        let tf: Files = vec![("qa".into(), files[0].1.clone())];
        let out = apply_tidy_op(&tf, &TidyOp::Merge { ids: vec![4, 2], text: "B and D".into(), to: "qa".into(), why: "same".into() }, &tl, "2026-12-13", &mut uid);
        assert_eq!((out[0].1[2].1.text.as_str(), out[0].1[2].1.date.as_deref()), ("B and D", Some("2026-12-13")));
    }

    #[test]
    fn what_runs_read_anyway_has_the_board_the_project_and_the_user() {
        let all = already_text(&["# Project\n- Test first".to_string()], Some("- Lead with the answer"));
        assert!(all.starts_with("<board-instructions>\n") && all.contains(KEYS_PART));
        assert!(all.contains("<project-rules>\n# Project\n- Test first\n</project-rules>"));
        assert!(all.ends_with("<user-claude-md>\n- Lead with the answer\n</user-claude-md>"));
        let none = already_text(&[], Some("  "));
        assert!(!none.contains("<project-rules>") && !none.contains("<user-claude-md>"));
        let big = already_text(&["x".repeat(INSTRUCTIONS_MAX + 10)], None);
        assert!(big.contains("(cut here)") && big.len() < INSTRUCTIONS_MAX + BOARD_INSTRUCTIONS.len() + 200);
        assert_eq!(parse_repeat(r#"ok {"repeats":true,"why":"The board already says it."}"#), Some((true, "The board already says it.".into())));
        assert_eq!(parse_repeat(r#"{"repeats":"maybe"}"#), None);
        assert_eq!(repeat_prompt("Lead  with it", "A"), "LESSON:\nLead with it\n\nALREADY:\nA");
    }

    const KEYS_PART: &str = "never print, echo, cat or log a value";

    #[test]
    fn only_boards_over_the_limit_are_trimmed_and_a_failed_try_waits_a_day() {
        let counts = vec![("big".to_string(), 31), ("full".to_string(), 30), ("tried".to_string(), 55), ("old".to_string(), 40)];
        let now = ms("2026-12-07T12:00:00.000Z");
        let pile = json!({ "trimTriedAt": { "tried": "2026-12-07T01:00:00.000Z", "old": "2026-12-06T11:00:00.000Z" } });
        assert_eq!(boards_to_trim(&counts, &pile, now), vec!["big".to_string(), "old".to_string()]);
        assert_eq!(boards_to_trim(&counts, &json!({}), now).len(), 3);
    }
}

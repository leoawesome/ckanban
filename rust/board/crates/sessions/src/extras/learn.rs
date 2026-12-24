//! `src/board/learn.ts`: the board's pile of lessons, which corrections are new, matching and promotion, the board's
//! rules file, undo by note, the side calls' answers and prompts. Plain helpers on JSON values kept in Bun's key order
//! (the pile and the change log are Bun's files, written byte for byte alike); the daemon side is `learner.rs`, the
//! weekly clean-up `clean.rs`.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::prompts::js::slice16;
use crate::team::facts::{self, Fact};
use crate::team::memory::RULE_MAX;
use crate::team::notes::{note_text, parse_notes, Note, Scope, ALL_ROLES};
pub use crate::team::notes::serialize_rules;

/// Candidates seen once are dropped after this many days.
pub const EXPIRE_DAYS: f64 = 60.0;
/// Most candidates kept per kind.
pub const PILE_CAP: usize = 300;
/// Candidates a matching call is shown.
pub const SHORTLIST: usize = 25;
/// Days between clean-ups.
pub const TIDY_DAYS: f64 = 7.0;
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

/// What the user wrote after a ticket's run that could be a correction (`lessons::corrections`), as session entries.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Corrections {
    pub messages: Vec<Value>,
    /// The ticket was moved back to be reworked. Said beside the messages, never read alone.
    pub reopened: bool,
}

/// `e.uuid || e.at`.
fn msg_key(e: &Value) -> String {
    let u = s(e, "uuid");
    format!("msg:{}", if u.is_empty() { s(e, "at") } else { u })
}

/// `correctionKeys`: each message is read once.
pub fn correction_keys(c: &Corrections) -> Vec<String> {
    c.messages.iter().map(msg_key).collect()
}

/// `newCorrections`.
pub fn new_corrections(c: &Corrections, seen: &[String]) -> Corrections {
    let has: HashSet<&str> = seen.iter().map(String::as_str).collect();
    Corrections { messages: c.messages.iter().filter(|e| !has.contains(msg_key(e).as_str())).cloned().collect(), reopened: c.reopened }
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
    /// A meeting's lesson that is something true about this one project: its topic and title as a fact.
    pub fact: Option<(String, String)>,
}

impl Learned {
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "text": self.text, "match": self.r#match, "standing": self.standing, "evidence": self.evidence, "mistake": self.mistake });
        if let Some(r) = self.replies {
            v["replies"] = Value::Bool(r);
        }
        if let Some((topic, title)) = &self.fact {
            v["fact"] = json!({ "topic": topic, "title": title });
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

/// `prune`: `{ ...pile, candidates }`, at most `cap` lessons of each kind, the oldest dropped first. A full list of
/// corrections (`ticket`) loses saved ones before waiting ones: the memory holds those rules, and `confirm` makes a new
/// entry when one is matched again, while a waiting one is nowhere else. Meeting lessons (`huddle`) lose waiting ones
/// first: a new one is compared with the saved ones in this list.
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
        let first = if kind == "ticket" { "saved" } else { "watching" };
        let rank = |i: usize| if s(&cs[i], "state") == first { 0 } else { 1 };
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

/// A lesson's text as one line, whole or refused: "" when it is over `RULE_MAX`. A lesson is never shortened by
/// cutting; the line it would have replaced stays.
pub(super) fn whole(v: Option<&Value>) -> String {
    let t = note_text(&str_trim(v));
    if crate::prompts::js::len16(&t) > RULE_MAX { String::new() } else { t }
}

/// The rules in an answer (the learning call's, the meeting one's or a clean-up's) that are over `RULE_MAX`.
pub fn over_limit(answer: &str) -> Vec<String> {
    let Some(v) = json_object(answer) else { return Vec::new() };
    let list = |k: &str| v.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
    let mut texts: Vec<String> = list("lessons").iter().map(|l| note_text(&str_trim(rule_or_text(l)))).collect();
    texts.extend(list("ops").iter().filter(|o| matches!(s(o, "op"), "merge" | "shorten")).map(|o| note_text(&str_trim(o.get("text")))));
    texts.retain(|t| crate::prompts::js::len16(t) > RULE_MAX);
    texts
}

/// What the one retry adds to the prompt: which texts were too long, and the limit.
pub fn too_long_note(long: &[String]) -> String {
    let list: Vec<String> = long.iter().map(|t| format!("- {} characters: {t}", crate::prompts::js::len16(t))).collect();
    format!(
        "YOUR LAST ANSWER WAS REFUSED: these rules are over the limit of {RULE_MAX} characters, and the board never cuts a rule:\n{}\n\nGive the whole answer again, as the same JSON. Say each of these in one or two full sentences of at most {RULE_MAX} characters together: what to do and when. If one can't be said that shortly, leave that change out: the saved line then stays as it is.",
        list.join("\n")
    )
}

/// Whether the learning call's answer is one: the JSON it was asked for, also with nothing in it.
pub fn answered(text: &str) -> bool {
    let Some(Value::Object(m)) = json_object(text) else { return false };
    m.is_empty() || ["lessons", "facts"].iter().any(|k| m.get(*k).is_some_and(Value::is_array))
}

/// `parseLearned`. A rule over the limit comes back as "": it is still listed, so its correction is kept (without
/// general words) and can come up again.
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
            fact: l.get("fact").filter(|f| f.is_object()).map(|f| (str_trim(f.get("topic")), str_trim(f.get("title")))),
        });
    }
    out.truncate(max);
    Some(out)
}

/// Most facts one answer can add.
const FACTS_MAX: usize = 3;

/// The learning call's facts, each with the user's words it comes from. `made`: a fact from its topic, title and text.
pub fn parse_facts(text: &str, made: impl Fn(&str, &str, &str) -> Fact) -> Vec<(Fact, String)> {
    let Some(v) = json_object(text) else { return Vec::new() };
    let list = v.get("facts").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut out = Vec::new();
    for f in &list {
        let t = str_trim(f.get("text"));
        // A fact is saved whole or not at all, like a rule.
        if t.is_empty() || crate::prompts::js::len16(&t) > facts::FACT_MAX {
            continue;
        }
        out.push((made(&str_trim(f.get("topic")), &str_trim(f.get("title")), &t), str_trim(f.get("evidence"))));
    }
    out.truncate(FACTS_MAX);
    out
}

/// Titles of facts a learning call is shown, newest first.
const KNOWN_MAX: usize = 150;

/// The facts the board knows, as the learning call sees them: `- topic: title`.
pub fn known_text(all: &[Fact]) -> String {
    if all.is_empty() {
        return "(none)".into();
    }
    all.iter().take(KNOWN_MAX).map(|f| format!("- {}: {}", f.topic, f.title)).collect::<Vec<_>>().join("\n")
}

/// `Number.isInteger(n)` as a 1-based index.
fn int_of(v: &Value) -> Option<f64> {
    let f = v.as_f64()?;
    (f.is_finite() && f.fract() == 0.0).then_some(f)
}

// ---- Prompts ----

const GENERAL: &str = "A lesson is one short rule about one thing (at most 200 characters, full sentences) that would help on a different task: what to do and when. No ticket or issue ids, ticket names, people, message numbers, counts, or paths and examples that only fit this one task (a command or file name only when the rule can't be followed without it).";

/// How a lesson is sorted: the learning call and the sort pass both use it.
const AUDIENCE: &str = "Set \"for\" to \"replies\" when the rule is only about how a teammate talks with the user (how it words, orders or shortens its replies and reports to the user, what it asks the user and when, when it waits for the user's yes) or about steps that only the run talking to the user takes (asking the user, getting approvals, marking tasks or tickets done, reporting progress, putting the work live, restarting the app, asking the user to pick new work). Set it to \"work\" when the rule is about doing the work itself (checks, tests, tools, files, finishing every part, trying a fix on the real screen), even when the mistake showed up in a reply. Drafts of messages, posts or documents written for other people (customers, colleagues, the public) are work too, so a rule about how to write them is \"work\". Teammates also run tasks that nobody talks to and that report to another teammate: they get the \"work\" rules only.";

pub(super) const PLAIN: &str = "Write for a person who is not technical: plain everyday words. No filler, no em dashes, no arrows standing in for words, no made-up abbreviations. Write in the language the user writes in.";

pub static LEARN_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You decide what a board of AI teammates remembers from a finished task. You get what was asked, the conversation, what the user wrote after a run, SAVED: the rules every run already gets, each as [r1] text, PILE: lessons noted on earlier tasks, each as [id] text, and FACTS: the titles of what the board already knows.

Most of what a user writes teaches nothing: a question, a status check, a command, a wish or an idea, a yes or no, an answer, news (\"I deleted two\", \"it is restarted\"), impatience (\"why so slow\"). Return nothing for those. Nothing at all is the right answer for most tasks, and a wrong line costs every later run.

LESSONS: a mistake the teammate made that the user corrected in their own words, saying or clearly implying what it should have done, and that would come back on other tasks. A like or dislike they state in general (\"I don't like long reports\") counts too. Skip one-off slips, changes of mind and new wishes. 0 to 2 lessons.
{GENERAL} When the mistake can't be put that way, set rule to \"\".
For each lesson, set match to the id of the SAVED rule or PILE lesson that says the same thing (following one makes following the other unnecessary), or \"\" when none does. A saved rule is never changed by this.
Set standing to the user's exact words, copied character for character from what they typed, only when they said the rule holds from now on (\"always\", \"never\", \"from now on\", \"every time\", \"in future\", \"remember\", or the same in their language); otherwise \"\".
{AUDIENCE}

FACTS TO ADD: something true about this project that the user told the teammate because it had it wrong or couldn't know it, and that another task could get wrong too: what is offered and what isn't, a price or a size that stays, a name, an account, where something is, a decision that stays. This is where a true point goes that is too narrow for a rule. 0 to 3 facts. Leave out what only matters today or for this one task: what happened, what is done or still open, who replied or is away, what to do next, how this one text or picture should look. Leave out what FACTS already says; a fact that adds to one or changes it is new.

Answer with JSON only, no other text:
{{\"lessons\":[{{\"mistake\":\"...\",\"evidence\":\"...\",\"rule\":\"...\",\"for\":\"work\",\"match\":\"\",\"standing\":\"\"}}],\"facts\":[{{\"topic\":\"...\",\"title\":\"...\",\"text\":\"...\",\"evidence\":\"...\"}}]}}
- mistake: what went wrong, one plain sentence.
- evidence: the user's own words it comes from, quoted exactly (shorten with … if long). Without such words there is no lesson and no fact.
- topic: one or two words, one that FACTS already uses when it fits.
- title: at most 100 characters, so a reader knows whether to open it.
- text: the fact in one to four full sentences, with every number, name and exception the user gave.

{PLAIN}"
    )
});

pub static HUDDLE_LEARN_SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You keep the memory that a board's AI teammates get in their instructions. An agent that finished its job in a meeting proposed lessons for every teammate. You also get PILE: lessons noted before, each as [id] text.

For each proposed lesson, in order:
- rule: the lesson rewritten as a general rule. {GENERAL} When it can't be put that way, \"\".
- match: the id of the PILE lesson that says the same thing (following one makes following the other unnecessary), or \"\".
- fact: only when it isn't a way of working but something true about this one project that other tasks need too (how a part works, a limit, where something is): {{\"topic\":\"one or two words\",\"title\":\"at most 100 characters, so a reader knows whether to open it\"}}; the lesson's own words are then kept as the fact's text. Otherwise null. What only mattered in that meeting is neither.

Answer with JSON only, no other text, one entry per proposed lesson:
{{\"lessons\":[{{\"rule\":\"...\",\"match\":\"\",\"fact\":null}}]}}

{PLAIN}"
    )
});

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
/// each rule was last confirmed). Its words never change: until Dec 2026 each repeat added a clause, and one rule grew
/// on 17 tickets. Unchanged when the rule isn't in the file any more (an undo or a clean-up since).
pub fn confirm_rule(notes: &[Note], rule: &str, today: &str) -> Vec<Note> {
    let k = note_text(rule).to_lowercase();
    let Some(i) = notes.iter().position(|n| note_text(&n.text).to_lowercase() == k) else { return notes.to_vec() };
    let mut out = vec![Note { date: Some(today.to_string()), ..notes[i].clone() }];
    out.extend(notes.iter().enumerate().filter(|(j, _)| *j != i).map(|(_, x)| x.clone()));
    out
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
pub fn huddle_learn_prompt(lessons: &[(String, String)], pile: &[Value]) -> String {
    let list: Vec<String> = lessons
        .iter()
        .enumerate()
        .map(|(i, (t, e))| format!("{}. {t}{}", i + 1, if e.is_empty() { String::new() } else { format!(" (evidence: {e})") }))
        .collect();
    [format!("PROPOSED:\n{}", list.join("\n")), format!("PILE:\n{}", pile_text(pile))].join("\n\n")
}

/// Where a line went, in plain words.
pub fn where_text(rule: bool, scope: Scope) -> String {
    format!("{} for {}", if rule { "Rule" } else { "Fact" }, if scope == Scope::General { "all boards" } else { "this board" })
}

/// Which memory a candidate goes to. Every line is for every teammate, also one from before Dec 2026 that names a role.
pub fn scope_of(d: &Value) -> Scope {
    if s(d, "kind") == "notes" && s(d, "scope") == "general" { Scope::General } else { Scope::Repo }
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
    fn drafts_for_other_people_are_work_and_steps_only_the_user_facing_run_takes_are_replies() {
        for p in [SORT_SYSTEM.as_str(), LEARN_SYSTEM.as_str()] {
            assert!(p.contains("Drafts of messages, posts or documents written for other people (customers, colleagues, the public) are work too"), "{p}");
            assert!(p.contains("asking the user, getting approvals, marking tasks or tickets done, reporting progress"), "{p}");
        }
    }

    #[test]
    fn the_learning_call_can_match_a_saved_rule() {
        let rules = vec![note("Report on a job", Some(true)), note("Run the tests", Some(false))];
        assert_eq!(saved_text(&rules), "[r1] Report on a job\n[r2] Run the tests");
        assert_eq!(saved_text(&[]), "(none)");
        let mut ids = vec!["c1".to_string()];
        ids.extend(saved_ids(rules.len()));
        let text = r#"{"lessons":[{"rule":"x","match":"r2"},{"rule":"y","match":"r9"},{"rule":"z","match":"c1"}]}"#;
        let got = parse_learned(text, &ids, 3, false).unwrap();
        assert_eq!(got.iter().map(|l| l.r#match.as_deref()).collect::<Vec<_>>(), vec![Some("r2"), None, Some("c1")]);
        assert_eq!(saved_index("r2", 2), Some(1));
        assert_eq!((saved_index("r3", 2), saved_index("r0", 2), saved_index("c1", 2)), (None, None, None));
    }

    /// A lesson is a whole text or nothing: an answer over the limit is refused (the old line stays), never shortened
    /// by cutting. Before 17 Dec 2026 a merge and a new rule were sliced at 400 or 300 characters.
    #[test]
    fn an_answer_over_the_limit_is_refused_never_cut() {
        let long = "When a job runs for long, say what it does now and when it should end. ".repeat(4).trim().to_string();
        // A refused new rule keeps its correction; one at the limit is kept whole.
        let l = json!({ "lessons": [{ "rule": long, "evidence": "e" }] }).to_string();
        let got = parse_learned(&l, &[], 3, false).unwrap();
        assert_eq!((got.len(), got[0].text.as_str()), (1, ""));
        assert_eq!(over_limit(&l), vec![long.clone()]);
        assert!(too_long_note(std::slice::from_ref(&long)).contains("over the limit of 200 characters"));
        let ops = json!({ "ops": [{ "op": "merge", "ids": ["r1", "r2"], "text": long }, { "op": "merge_facts", "ids": ["f1", "f2"], "text": long }] });
        assert_eq!(over_limit(&ops.to_string()), vec![long.clone()], "a fact may be longer");
        let full = "a".repeat(RULE_MAX);
        let l = json!({ "lessons": [{ "rule": full }] }).to_string();
        assert_eq!(parse_learned(&l, &[], 3, false).unwrap()[0].text.len(), RULE_MAX);
        assert!(over_limit(&l).is_empty());
    }

    #[test]
    fn a_fact_is_read_with_the_words_it_comes_from() {
        let made = |topic: &str, title: &str, text: &str| Fact::from_note(&note(text, None), topic, title, text);
        let long = "a".repeat(facts::FACT_MAX + 1);
        let text = json!({ "lessons": [], "facts": [
            { "topic": "Products", "title": "Table tops", "text": "Quartz only.", "evidence": "only quartz" },
            { "title": "", "text": "Visits are free. Always.", "evidence": "free" },
            { "title": "Empty", "text": " " }, { "title": "Long", "text": long },
        ] }).to_string();
        let got = parse_facts(&text, made);
        assert_eq!(got.iter().map(|(f, e)| (f.topic.as_str(), f.title.as_str(), e.as_str())).collect::<Vec<_>>(), vec![("Products", "Table tops", "only quartz"), ("Other", "Visits are free", "free")]);
        assert_eq!(known_text(&[got[0].0.clone()]), "- Products: Table tops");
        assert_eq!(known_text(&[]), "(none)");
        assert!(parse_facts("no json", |_, _, _| Fact::default()).is_empty());
    }

    #[test]
    fn a_confirmed_rule_moves_to_the_top_with_todays_date() {
        let ns = vec![note("Newest", Some(false)), note("Report on a job", Some(true)), note("Say when it stalls", None)];
        let out = confirm_rule(&ns, "report on a job", "2026-12-08");
        assert_eq!(out.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(), vec!["Report on a job", "Newest", "Say when it stalls"]);
        assert_eq!((out[0].date.as_deref(), out[0].replies), (Some("2026-12-08"), Some(true)));
        assert_eq!(confirm_rule(&ns, "Gone", "2026-12-08"), ns);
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
}

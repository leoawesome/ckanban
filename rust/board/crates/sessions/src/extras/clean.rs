//! The clean-up of a memory (`team/memory.rs`): once a week, when there are too many rules, and when the user asks.
//! One call reads a board's rules and facts (or the ones for all boards) and answers with steps; each step is checked
//! here, then written and logged on its own by `learner.rs`, so each has its own Undo. Plain helpers on text.
//!
//! What no step may do, whatever the answer says:
//! - lose words: a shortened rule's old text becomes a fact, a merged fact keeps every number, and a line goes only
//!   when a named other line covers it, says otherwise and is newer, or when its own date has passed;
//! - loosen a rule that says to ask before something is sent, posted, paid or deleted;
//! - remove what the user wrote.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::learn::{json_object, ms, s, whole, PLAIN};
use crate::prompts::js::len16;
use crate::team::asks::{asks_first, still_asks};
use crate::team::facts::{self, Fact, FACT_MAX};
use crate::team::memory::{self, Memory, RULES_AIM, RULES_CAP, RULE_MAX};
use crate::team::notes::{note_key, note_text, Note, Scope};
use crate::team::store::Fail;

/// How much of the facts' texts one call reads; the rest is shown by title and can't be merged this time.
const TEXTS_MAX: usize = 40_000;

/// The lines a call is shown, in the order of their ids: `r1`.. rules, `f1`.. facts, `a1`.. the rules for all boards
/// (read only, when a board is cleaned).
#[derive(Clone, Debug, Default)]
pub struct Lines {
    pub rules: Vec<Note>,
    pub facts: Vec<Fact>,
    pub also: Vec<Note>,
    /// Facts from this one on were shown without their text.
    whole_facts: usize,
}

impl Lines {
    pub fn of(m: &Memory, scope: Scope) -> Lines {
        let shelf = m.at(scope);
        let mut left = TEXTS_MAX;
        let whole_facts = shelf.facts.iter().take_while(|f| left.checked_sub(len16(&f.text)).map(|n| left = n).is_some()).count();
        let also = if scope == Scope::Repo { m.all.rules.clone() } else { Vec::new() };
        Lines { rules: shelf.rules.clone(), facts: shelf.facts.clone(), also, whole_facts }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty() && self.facts.is_empty()
    }

    fn rule(&self, id: &str) -> Option<usize> {
        index(id, 'r', self.rules.len())
    }
    fn fact(&self, id: &str) -> Option<usize> {
        index(id, 'f', self.facts.len())
    }

    /// The lines a clean-up should have dealt with and didn't: a rule over the limit, a fact without a title of its own.
    /// One more call is made for these (`prompt`'s `again`), with what is wrong with each.
    pub fn left(&self) -> Vec<String> {
        let long = self.rules.iter().enumerate().filter(|(_, n)| len16(&n.text) > RULE_MAX).map(|(i, _)| format!("r{}: too long", i + 1));
        long.chain(self.facts.iter().enumerate().filter(|(_, f)| unnamed(f)).map(|(i, _)| format!("f{}: needs a topic and a title", i + 1))).collect()
    }
}

/// A fact whose title is only its first words cut off, or that still has the topic it was moved with.
fn unnamed(f: &Fact) -> bool {
    f.title.ends_with('…') || f.topic == memory::OWN_LINES
}

fn index(id: &str, kind: char, n: usize) -> Option<usize> {
    let i: usize = id.strip_prefix(kind)?.parse().ok()?;
    (1..=n).contains(&i).then(|| i - 1)
}

fn who(n: &Note) -> &'static str {
    if n.older {
        "source unknown"
    } else if n.by == "you" {
        "the user wrote it"
    } else if n.by == memory::CHAT {
        "the user asked to save it"
    } else if n.huddle.is_some() || (n.by != "board" && n.ticket.is_none()) {
        "from a meeting"
    } else {
        "from the user's correction"
    }
}

/// The clean-up's prompt. `already`: what every run reads anyway (`learn::already_text`). `again`: on the second call,
/// what the first one left (`Lines::left`) and its steps that were left out.
pub fn prompt(l: &Lines, already: &str, today: &str, again: &[String]) -> String {
    let when = |d: &Option<String>| d.clone().filter(|d| !d.is_empty()).unwrap_or_else(|| "no date".into());
    let rule = |k: char, i: usize, n: &Note| {
        let size = len16(&n.text);
        let long = if size > RULE_MAX { format!(", {size} characters, too long") } else { String::new() };
        format!("[{k}{}] ({}, {}{long}) {}", i + 1, when(&n.date), who(n), note_text(&n.text))
    };
    let list = |k: char, ns: &[Note]| ns.iter().enumerate().map(|(i, n)| rule(k, i, n)).collect::<Vec<_>>().join("\n");
    let facts: Vec<String> = l
        .facts
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let bare = if unnamed(f) { ", needs a topic and a title" } else { "" };
            let head = format!("[f{}] {} | {} ({}, {}{bare})", i + 1, f.topic, f.title, when(&f.date), who(&f.source()));
            if i < l.whole_facts { format!("{head}\n{}", f.text) } else { format!("{head} (text not shown)") }
        })
        .collect();
    let or_none = |t: String| if t.is_empty() { "(none)".to_string() } else { t };
    let mut parts = vec![
        format!("Today is {today}."),
        format!("RULES ({}, aim for {RULES_AIM}, never over {RULES_CAP}):\n{}", l.rules.len(), or_none(list('r', &l.rules))),
        format!("FACTS ({}):\n{}", l.facts.len(), or_none(facts.join("\n\n"))),
    ];
    if !l.also.is_empty() {
        parts.push(format!("ALSO (rules for all boards that every run here gets too; you can't change them):\n{}", list('a', &l.also)));
    }
    parts.push(format!("ALREADY:\n{already}"));
    if !again.is_empty() {
        parts.push(format!("This memory was just cleaned up, and these lines still need a step. Give one for each of them and for no other line:\n- {}", again.join("\n- ")));
    }
    parts.join("\n\n")
}

pub static SYSTEM: LazyLock<String> = LazyLock::new(|| {
    format!(
        "You clean up the memory of a board of AI teammates. RULES say how to work: every run gets all of them in full, so there must be few, each short and about one thing. FACTS say what is true about the project: a run sees only their titles and opens the ones it needs. ALREADY is what every run reads anyway. Each line has the date it was last confirmed and where it came from.

Give one step for each line that should change:
- \"merge\": two or more rules that say the same thing, or ask for the same behaviour in the same situation, become one. \"ids\", \"text\".
- \"shorten\": a rule that is over {RULE_MAX} characters, about more than one thing, or cut off in the middle of a sentence. \"id\", \"text\": the one thing it asks for and when. Its old words are kept as a fact: give \"details\" with a topic and a title for it. Every rule marked \"too long\" gets a step. A rule that says to ask, wait for a yes or never do something keeps saying so.
- \"to_fact\": a line among the rules that only says what is true (a price, what is offered, where something is, how one part works), or fits one narrow job only. \"id\", \"topic\", \"title\". Its words stay as they are.
- \"merge_facts\": two or more facts about the same thing, or short ones that a teammate would open for the same job, become one. \"ids\", \"topic\", \"title\", \"text\" with every number, name, date and exception of all of them. When a newer one says otherwise, the newer one is right: say what no longer holds in \"outdated\".
- \"name\": a fact whose title doesn't tell a reader whether to open it, or whose topic should be one that others use. \"id\", \"topic\", \"title\". Every fact marked \"needs a topic and a title\" gets this step or is merged.
- \"remove\": a line that another line says as well, that a newer line has replaced, or that ALREADY says completely. \"id\", and \"by\": the id of that other line, or \"already\". A line that only held until a date in it that has passed: \"by\": \"date\".
Leave every other line out: no step means it stays word for word. Never reword a good rule to change its style. Never invent anything. Never drop something that is still true: when a rule must go to make room, make it a fact.

A merged or shortened rule is one or two full sentences of at most {RULE_MAX} characters. When the rules you merge say more than fits, also give \"details\": {{\"topic\":\"...\",\"title\":\"...\"}}; their old words are then kept as a fact.
Aim for {RULES_AIM} rules: merge first, then turn the narrowest into facts. A rule isn't bad because it is old: nobody had to correct it again. What the user wrote can be merged, and shortened when it is too long, never removed.
Topics are one or two words; use few, and the same one for lines about the same thing. A title is at most 100 characters.

When two rules say opposite things, the user's newer words win: remove the older one with \"by\" the newer. Except when that would let a teammate send, post, publish, pay, buy or delete something without asking, and the user hasn't clearly decided that: then change neither and list them under \"clashes\".

Every step and clash needs \"why\": one short plain sentence for the user about the lines themselves. Name a line by what it says, never by its id.

Answer with JSON only, no other text:
{{\"ops\":[{{\"op\":\"merge\",\"ids\":[\"r1\",\"r4\"],\"text\":\"...\",\"details\":null,\"why\":\"...\"}},{{\"op\":\"shorten\",\"id\":\"r2\",\"text\":\"...\",\"details\":{{\"topic\":\"...\",\"title\":\"...\"}},\"why\":\"...\"}},{{\"op\":\"to_fact\",\"id\":\"r3\",\"topic\":\"...\",\"title\":\"...\",\"why\":\"...\"}},{{\"op\":\"merge_facts\",\"ids\":[\"f1\",\"f2\"],\"topic\":\"...\",\"title\":\"...\",\"text\":\"...\",\"outdated\":\"\",\"why\":\"...\"}},{{\"op\":\"name\",\"id\":\"f3\",\"topic\":\"...\",\"title\":\"...\",\"why\":\"...\"}},{{\"op\":\"remove\",\"id\":\"r5\",\"by\":\"r1\",\"why\":\"...\"}}],\"clashes\":[{{\"ids\":[\"r6\",\"r7\"],\"why\":\"...\"}}]}}

{PLAIN}"
    )
});

/// A topic and a title.
#[derive(Clone, Debug, PartialEq)]
pub struct Name {
    pub topic: String,
    pub title: String,
}

/// One checked step. It holds the lines themselves, not their numbers: a line that changed since the call was made is
/// not found, and the step is left out.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// Rules that become one. `keep`: the old words also stay, as a fact.
    Rules { old: Vec<Note>, text: String, keep: Option<Name> },
    ToFact { old: Note, name: Name },
    Facts { old: Vec<Fact>, name: Name, text: String },
    Name { old: Fact, name: Name },
    DropRule(Note),
    DropFact(Fact),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Planned {
    pub step: Step,
    pub why: String,
}

/// Two rules that say opposite things about asking first: both stay, and the user is told.
#[derive(Clone, Debug, PartialEq)]
pub struct Clash {
    pub texts: Vec<String>,
    pub why: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Plan {
    pub steps: Vec<Planned>,
    pub clashes: Vec<Clash>,
    /// Steps of the answer that were left out, and why (for the log).
    pub refused: Vec<String>,
}

/// Numbers in a text ("1,200" and "1200" are one). A merge that loses one lost something.
fn numbers(t: &str) -> HashSet<String> {
    static N: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\d[\d.,]*").expect("numbers"));
    N.find_iter(t).map(|m| m.as_str().trim_end_matches(['.', ',']).replace(',', "")).collect()
}

/// Whether a line only held until a date in it that has passed: every date it names is before `today`, and one without
/// a year is the nearest to when the line was written. "This week" has passed a month after that.
fn past(t: &str, written: Option<&str>, today: &str) -> bool {
    const MONTHS: &str = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
    static ISO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b\d{4}-\d\d-\d\d\b").expect("dates"));
    static DAY_FIRST: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\b(\d{{1,2}})(?:st|nd|rd|th)? ({MONTHS})[a-z]*(?:,? (\d{{4}}))?\b")).expect("dates"));
    static MONTH_FIRST: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\b({MONTHS})[a-z]* (\d{{1,2}})(?:st|nd|rd|th)?(?:,? (\d{{4}}))?\b")).expect("dates"));
    static SOON: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(today|tomorrow|tonight|this week|next week|this month)\b").expect("dates"));
    let at = |d: &str| ms(&format!("{d}T00:00:00.000Z"));
    let (now, from) = (at(today), at(written.unwrap_or(today)));
    let t = t.to_lowercase();
    let mut days: Vec<f64> = ISO.find_iter(&t).map(|m| at(m.as_str())).collect();
    let mut named = |day: &str, month: &str, year: Option<&str>| {
        let m = MONTHS.split('|').position(|x| x == month).map_or(0, |i| i + 1);
        let on = |y: i32| at(&format!("{y:04}-{m:02}-{day:0>2}"));
        let near: i32 = written.unwrap_or(today).get(..4).and_then(|y| y.parse().ok()).unwrap_or(0);
        days.push(match year.and_then(|y| y.parse().ok()) {
            Some(y) => on(y),
            None => [near - 1, near, near + 1].into_iter().map(on).min_by(|a, b| (a - from).abs().total_cmp(&(b - from).abs())).unwrap_or(f64::NAN),
        });
    };
    for c in DAY_FIRST.captures_iter(&t) {
        named(&c[1], &c[2], c.get(3).map(|y| y.as_str()));
    }
    for c in MONTH_FIRST.captures_iter(&t) {
        named(&c[2], &c[1], c.get(3).map(|y| y.as_str()));
    }
    if days.is_empty() {
        return SOON.is_match(&t) && now - from > 31.0 * 86_400_000.0;
    }
    // A date that isn't one (31 Feb) is NaN, which is before nothing.
    days.iter().all(|d| *d < now)
}

/// The answer's steps, each checked against the lines it was shown. None when it isn't JSON with steps.
/// `today`: YYYY-MM-DD.
pub fn parse(answer: &str, l: &Lines, today: &str) -> Option<Plan> {
    let v = json_object(answer)?;
    let ops = v.get("ops")?.as_array()?;
    let mut plan = Plan::default();
    // A line is in one step. `leans`: lines another one was removed for; they may still be merged or shortened, never
    // dropped. `dropped`: no longer rules or facts, so they cover nothing.
    let (mut used, mut leans, mut dropped): (HashSet<String>, HashSet<String>, HashSet<String>) = Default::default();
    for o in ops {
        let ids: Vec<String> = match o.get("ids").and_then(Value::as_array) {
            Some(a) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            None => o.get("id").and_then(Value::as_str).map(str::to_string).into_iter().collect(),
        };
        let drops = matches!(s(o, "op"), "remove" | "to_fact");
        if drops && ids.iter().any(|i| leans.contains(i)) {
            plan.refused.push(format!("{}: another line was removed because of it", said(o, &ids, l)));
            continue;
        }
        match check(o, &ids, (l, today), &used, &dropped) {
            Ok(step) => {
                if drops {
                    leans.insert(s(o, "by").to_string());
                    dropped.extend(ids.iter().cloned());
                }
                used.extend(ids);
                plan.steps.push(Planned { step, why: note_text(s(o, "why")) });
            }
            Err(why) => plan.refused.push(format!("{}: {why}", said(o, &ids, l))),
        }
    }
    for c in v.get("clashes").and_then(Value::as_array).into_iter().flatten() {
        let texts: Vec<String> = c.get("ids").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter_map(|id| {
            l.rule(id).map(|i| &l.rules[i]).or_else(|| index(id, 'a', l.also.len()).map(|i| &l.also[i])).map(|n| note_text(&n.text))
        }).collect();
        if texts.len() > 1 {
            plan.clashes.push(Clash { texts, why: note_text(s(c, "why")) });
        }
    }
    Some(plan)
}

/// A step by the words of its lines: their numbers change with every step made.
fn said(o: &Value, ids: &[String], l: &Lines) -> String {
    let words = |id: &String| l.rule(id).map(|i| l.rules[i].text.as_str()).or_else(|| l.fact(id).map(|i| l.facts[i].title.as_str())).unwrap_or("?");
    let list: Vec<String> = ids.iter().map(|i| format!("“{}”", facts::short(&note_text(words(i)), 80))).collect();
    format!("{} {}", s(o, "op"), list.join(" and "))
}

fn check(o: &Value, ids: &[String], (l, today): (&Lines, &str), used: &HashSet<String>, dropped: &HashSet<String>) -> Result<Step, String> {
    let no = |m: &str| Err(m.to_string());
    if ids.is_empty() || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return no("it names no line, or one twice");
    }
    if ids.iter().any(|i| used.contains(i)) {
        return no("another step has that line already");
    }
    let rules = || ids.iter().map(|i| l.rule(i).map(|i| l.rules[i].clone())).collect::<Option<Vec<Note>>>().ok_or("no such rule");
    let known = || ids.iter().map(|i| l.fact(i).map(|i| (i, l.facts[i].clone()))).collect::<Option<Vec<(usize, Fact)>>>().ok_or("no such fact");
    let name_in = |v: &Value| Name { topic: note_text(s(v, "topic")), title: note_text(s(v, "title")) };
    let named = |n: Name| if n.title.is_empty() || n.topic.is_empty() { Err("it gives no title or topic".to_string()) } else { Ok(n) };
    match s(o, "op") {
        op @ ("merge" | "shorten") => {
            let old = rules()?;
            if (op == "merge") != (old.len() > 1) {
                return no("a merge needs two rules or more, shortening one");
            }
            let text = whole(o.get("text"));
            if text.is_empty() {
                return no("no text, or one over the limit");
            }
            let too_long = old.iter().any(|n| len16(&n.text) > RULE_MAX);
            if op == "shorten" {
                if old[0].by == "you" && !too_long {
                    return no("the user's own words stay");
                }
                if note_key(&text) == note_key(&old[0].text) {
                    return no("it changes nothing");
                }
            }
            if old.iter().any(|n| asks_first(&n.text)) && !still_asks(&text) {
                return no("it would loosen a rule about asking first");
            }
            let details = o.get("details").filter(|d| d.is_object()).map(name_in);
            // A shortened rule's words always stay somewhere; merged ones when they were too long, lose a number, or the
            // answer says so.
            let lost = old.iter().any(|n| numbers(&n.text).iter().any(|x| !numbers(&text).contains(x)));
            let keep = (op == "shorten" || too_long || lost || details.is_some()).then(|| details.unwrap_or(Name { topic: String::new(), title: String::new() }));
            Ok(Step::Rules { old, text, keep })
        }
        "to_fact" => {
            let old = rules()?;
            let [old] = old.as_slice() else { return no("one rule at a time") };
            if old.by == "you" {
                return no("the user's own words stay a rule");
            }
            // Only a title of a fact is in the prompt: too weak for a rule that keeps something from going out.
            if asks_first(&old.text) {
                return no("a rule about asking first stays a rule");
            }
            Ok(Step::ToFact { old: old.clone(), name: named(name_in(o))? })
        }
        "merge_facts" => {
            let old = known()?;
            if old.len() < 2 {
                return no("a merge needs two facts or more");
            }
            if old.iter().any(|(i, _)| *i >= l.whole_facts) {
                return no("it didn't see the whole text of one of them");
            }
            let text = facts::clean_text(s(o, "text"));
            if text.is_empty() || len16(&text) > FACT_MAX {
                return no("no text, or one over the limit");
            }
            let old: Vec<Fact> = old.into_iter().map(|(_, f)| f).collect();
            let has = numbers(&text);
            let newest = old.iter().max_by_key(|f| f.date.clone()).expect("two or more");
            let lost = |f: &Fact| numbers(&f.text).iter().any(|n| !has.contains(n));
            if lost(newest) || (note_text(s(o, "outdated")).is_empty() && old.iter().any(lost)) {
                return no("a number got lost");
            }
            let longest = old.iter().map(|f| len16(&f.text)).max().unwrap_or(0);
            if len16(&text) * 2 < longest {
                return no("too much of the text got lost");
            }
            Ok(Step::Facts { old, name: named(name_in(o))?, text })
        }
        "name" => {
            let old = known()?;
            let [(_, old)] = old.as_slice() else { return no("one fact at a time") };
            let name = named(name_in(o))?;
            if name.topic == old.topic && name.title == old.title {
                return no("it changes nothing");
            }
            Ok(Step::Name { old: old.clone(), name })
        }
        "remove" => {
            let [id] = ids else { return no("one line at a time") };
            let by = s(o, "by");
            if by == id || dropped.contains(by) {
                return no("the line that covers it is gone");
            }
            let other: Option<(&str, &Option<String>)> = l
                .rule(by)
                .map(|i| (l.rules[i].text.as_str(), &l.rules[i].date))
                .or_else(|| index(by, 'a', l.also.len()).map(|i| (l.also[i].text.as_str(), &l.also[i].date)))
                .or_else(|| l.fact(by).map(|i| (l.facts[i].text.as_str(), &l.facts[i].date)));
            let (text, date) = l
                .rule(id)
                .map(|i| (l.rules[i].text.as_str(), l.rules[i].date.as_deref()))
                .or_else(|| l.fact(id).map(|i| (l.facts[i].text.as_str(), l.facts[i].date.as_deref())))
                .ok_or("no such line")?;
            match (by, other) {
                ("date", _) if past(text, date, today) => {}
                ("date", _) => return no("it has no date that has passed"),
                ("already", _) => {}
                (_, Some(_)) => {}
                _ => return no("it doesn't say which line covers it"),
            }
            if let Some(i) = l.rule(id) {
                let n = &l.rules[i];
                if n.by == "you" {
                    return no("the user's own words stay");
                }
                // A fact is only a title in the prompt: it can't stand in for a rule.
                if l.fact(by).is_some() {
                    return no("a fact can't replace a rule");
                }
                if asks_first(&n.text) && !(by == "already" || other.is_some_and(|(t, _)| still_asks(t))) {
                    return no("it would loosen a rule about asking first");
                }
                return Ok(Step::DropRule(n.clone()));
            }
            let i = l.fact(id).ok_or("no such line")?;
            if l.facts[i].by == "you" {
                return no("the user's own words stay");
            }
            if i >= l.whole_facts {
                return no("it didn't see its whole text");
            }
            Ok(Step::DropFact(l.facts[i].clone()))
        }
        other => no(&format!("no such step: {other:?}")),
    }
}

const CHANGED: &str = "that line changed meanwhile";

fn take_rule(m: &mut Memory, scope: Scope, old: &Note) -> Result<(usize, Note), Fail> {
    let list = &mut m.at_mut(scope).rules;
    let at = list.iter().position(|n| n.text == old.text).ok_or_else(|| Fail::new(409, CHANGED))?;
    Ok((at, list.remove(at)))
}

fn take_fact(m: &mut Memory, scope: Scope, old: &Fact) -> Result<(usize, Fact), Fail> {
    let list = &mut m.at_mut(scope).facts;
    let at = list.iter().position(|f| f.id == old.id && f.text == old.text).ok_or_else(|| Fail::new(409, CHANGED))?;
    Ok((at, list.remove(at)))
}

/// A few topics of the board's own words are better than an empty one.
const DETAILS: &str = "How we work";

/// Makes one step in the memory as it is now.
pub fn apply(m: &mut Memory, scope: Scope, step: &Step) -> Result<(), Fail> {
    match step {
        Step::Rules { old, text, keep } => {
            let taken: Vec<(usize, Note)> = old.iter().map(|n| take_rule(m, scope, n)).collect::<Result<_, _>>()?;
            // The newest one's place, date and source; the user's own words stay theirs.
            let newest = taken.iter().map(|(_, n)| n).max_by_key(|n| n.date.clone()).expect("a rule");
            let mut now = Note { text: text.clone(), ..newest.clone() };
            if let Some((_, mine)) = taken.iter().find(|(_, n)| n.by == "you" && !n.older) {
                now = Note { text: text.clone(), date: now.date, ..mine.clone() };
            } else if now.ticket.is_none() && now.huddle.is_none()
                && let Some((_, n)) = taken.iter().find(|(_, n)| n.ticket.is_some() || n.huddle.is_some())
            {
                now = Note { text: text.clone(), date: now.date, ..n.clone() };
            }
            // Rules for replies and for the work merged into one: the sort pass decides again.
            if taken.iter().any(|(_, n)| n.replies != now.replies) {
                now.replies = None;
            }
            if let Some(name) = keep {
                let topic = if name.topic.is_empty() { DETAILS } else { &name.topic };
                let words = taken.iter().map(|(_, n)| note_text(&n.text)).collect::<Vec<_>>().join("\n");
                let title = if name.title.is_empty() { text.as_str() } else { name.title.as_str() };
                let f = Fact::from_note(&now, topic, title, &words);
                facts::add_by_date(&mut m.at_mut(scope).facts, f);
            }
            memory::add_by_date(&mut m.at_mut(scope).rules, now);
        }
        Step::ToFact { old, name } => {
            let (_, n) = take_rule(m, scope, old)?;
            facts::add_by_date(&mut m.at_mut(scope).facts, memory::rule_to_fact(&n, &name.topic, &name.title));
        }
        Step::Facts { old, name, text } => {
            let taken: Vec<(usize, Fact)> = old.iter().map(|f| take_fact(m, scope, f)).collect::<Result<_, _>>()?;
            // The newest one stays, so its count of openings does too.
            let newest = taken.iter().map(|(_, f)| f).max_by_key(|f| f.date.clone()).expect("a fact");
            let f = Fact { topic: facts::clean_topic(&name.topic), title: facts::clean_title(&name.title, text), text: text.clone(), ..newest.clone() };
            facts::add_by_date(&mut m.at_mut(scope).facts, f);
        }
        Step::Name { old, name } => {
            let (at, f) = take_fact(m, scope, old)?;
            let title = facts::clean_title(&name.title, &f.text);
            m.at_mut(scope).facts.insert(at, Fact { topic: facts::clean_topic(&name.topic), title, ..f });
        }
        Step::DropRule(old) => {
            take_rule(m, scope, old)?;
        }
        Step::DropFact(old) => {
            take_fact(m, scope, old)?;
        }
    }
    Ok(())
}

impl Step {
    /// The change's kind, the line as it is now and the lines it replaced, as the log and the page show them.
    pub fn told(&self) -> (&'static str, String, Vec<String>) {
        let old = |ns: &[Note]| ns.iter().map(|n| note_text(&n.text)).collect::<Vec<_>>();
        match self {
            Step::Rules { old: o, text, .. } => (if o.len() > 1 { "merged" } else { "shortened" }, text.clone(), old(o)),
            Step::ToFact { old: o, name } => ("to_fact", facts::clean_title(&name.title, &o.text), vec![note_text(&o.text)]),
            Step::Facts { old: o, name, text } => ("merged", facts::clean_title(&name.title, text), o.iter().map(|f| f.title.clone()).collect()),
            Step::Name { old: o, name } => ("renamed", facts::clean_title(&name.title, &o.text), vec![o.title.clone()]),
            Step::DropRule(o) => ("removed", note_text(&o.text), vec![note_text(&o.text)]),
            Step::DropFact(o) => ("removed", o.title.clone(), vec![o.title.clone()]),
        }
    }

    /// Whether the line it leaves is a rule.
    pub fn is_rule(&self) -> bool {
        matches!(self, Step::Rules { .. } | Step::DropRule(_))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule(text: &str, by: &str, date: &str) -> Note {
        Note { text: text.into(), by: by.into(), date: Some(date.into()), ..Default::default() }
    }
    fn fact(id: &str, text: &str, date: &str) -> Fact {
        Fact { id: id.into(), topic: "Prices".into(), title: id.into(), text: text.into(), by: "board".into(), date: Some(date.into()), ..Default::default() }
    }
    fn mem(rules: Vec<Note>, facts: Vec<Fact>) -> Memory {
        let mut m = Memory::default();
        m.board.rules = rules;
        m.board.facts = facts;
        m
    }
    fn plan(m: &Memory, ops: Value) -> Plan {
        parse(&json!({ "ops": ops }).to_string(), &Lines::of(m, Scope::Repo), "2026-12-23").unwrap()
    }
    fn run(m: &Memory, ops: Value) -> (Memory, Vec<String>) {
        let p = plan(m, ops);
        let mut now = m.clone();
        for s in &p.steps {
            apply(&mut now, Scope::Repo, &s.step).unwrap();
        }
        (now, p.refused)
    }

    #[test]
    fn a_shortened_rules_words_stay_as_a_fact() {
        let long = "Check the list first. ".repeat(12);
        let m = mem(vec![rule("Newer", "board", "2026-12-10"), rule(&long, "you", "2026-12-01")], vec![]);
        let (now, refused) = run(&m, json!([{ "op": "shorten", "id": "r2", "text": "Check the list first.", "why": "Too long." }]));
        assert!(refused.is_empty());
        assert_eq!(now.board.rules.iter().map(|r| (r.text.as_str(), r.by.as_str(), r.date.as_deref())).collect::<Vec<_>>(), vec![("Newer", "board", Some("2026-12-10")), ("Check the list first.", "you", Some("2026-12-01"))]);
        assert_eq!((now.board.facts[0].text.as_str(), now.board.facts[0].topic.as_str()), (long.trim(), DETAILS));
        // The user's words that fit stay word for word.
        let m = mem(vec![rule("Check the list first, always.", "you", "2026-12-01")], vec![]);
        assert_eq!(plan(&m, json!([{ "op": "shorten", "id": "r1", "text": "Check first." }])).steps, vec![]);
    }

    #[test]
    fn a_rule_about_asking_first_is_never_loosened() {
        let ask = "Draft the reply and send it only after the user says yes.";
        let m = mem(vec![rule(ask, "board", "2026-12-14"), rule("Send clear replies right away.", "board", "2026-12-10"), rule("Never delete a file without asking.", "board", "2026-12-01")], vec![]);
        for op in [
            json!({ "op": "merge", "ids": ["r1", "r2"], "text": "Send clear replies right away." }),
            json!({ "op": "shorten", "id": "r1", "text": "Send it well." }),
            json!({ "op": "to_fact", "id": "r1", "topic": "WhatsApp", "title": "Replies" }),
            json!({ "op": "remove", "id": "r1", "by": "r2" }),
        ] {
            let p = plan(&m, json!([op]));
            assert!(p.steps.is_empty() && p.refused.len() == 1, "{op}: {p:?}");
        }
        assert_eq!(plan(&m, json!([{ "op": "shorten", "id": "r1", "text": "Send a reply only after the user says yes." }])).steps.len(), 1);
        for plain in [
            "Use plain words.",
            "Read the customer's messages before you ask me something.",
            "Check the page on a phone.",
            "While a job is going, don't call it done; send a short note at each step.",
            "When the user asks for a fix, make it and send the link.",
            "Try an old message's reply option. Ask only after a real try.",
            "When asked to delete a page, click through the confirmation.",
            "Before drafting a customer message, read the whole chat.",
            "Check the chat shows the file, and write down a voice message before you report it.",
        ] {
            assert!(!asks_first(plain), "{plain}");
        }
        for guard in ["Never delete a shared file.", "Get a yes before you change paid ads.", "Add no price the owner did not approve.", "Don’t ever post it yourself.", "Show the draft before you send it."] {
            assert!(asks_first(guard), "{guard}");
        }
        let c = parse(&json!({ "ops": [], "clashes": [{ "ids": ["r1", "r2"], "why": "One says ask." }, { "ids": ["r9"] }] }).to_string(), &Lines::of(&m, Scope::Repo), "2026-12-23").unwrap().clashes;
        assert_eq!(c, vec![Clash { texts: vec![ask.into(), "Send clear replies right away.".into()], why: "One says ask.".into() }]);
    }

    #[test]
    fn a_line_goes_only_when_another_one_covers_it() {
        let m = mem(
            vec![rule("Run the related tests.", "board", "2026-12-10"), rule("Run tests.", "board", "2026-12-01"), rule("Mine", "you", "2026-12-01"), rule("Hold the release until 3 Dec.", "board", "2026-12-01")],
            vec![fact("a", "Quartz is 300.", "2026-12-01"), fact("b", "Visits are free.", "2026-12-01")],
        );
        let ok = |op: Value| plan(&m, json!([op])).steps.len() == 1;
        assert!(ok(json!({ "op": "remove", "id": "r2", "by": "r1" })) && ok(json!({ "op": "remove", "id": "r2", "by": "already" })) && ok(json!({ "op": "remove", "id": "r4", "by": "date" })));
        assert!(!ok(json!({ "op": "remove", "id": "r2" })) && !ok(json!({ "op": "remove", "id": "r2", "by": "date" })) && !ok(json!({ "op": "remove", "id": "r2", "by": "r2" })) && !ok(json!({ "op": "remove", "id": "r2", "by": "r99" })));
        assert!(!ok(json!({ "op": "remove", "id": "r3", "by": "r1" })), "the user's own words");
        assert!(!ok(json!({ "op": "remove", "id": "r2", "by": "f1" })), "a fact is only a title in the prompt");
        assert!(ok(json!({ "op": "remove", "id": "f1", "by": "r1" })) && !ok(json!({ "op": "remove", "id": "f1" })));
        // What the user wrote and what it saw only the title of stay, whoever covers it.
        let mut mine = m.clone();
        mine.board.facts[1].by = "you".into();
        mine.board.facts.push(fact("c", &"Long. ".repeat(8_000), "2026-12-01"));
        for id in ["f2", "f3"] {
            assert_eq!(plan(&mine, json!([{ "op": "remove", "id": id, "by": "already" }])).refused.len(), 1, "{id}");
        }
        // Two lines can't remove each other, and a line that covers another stays.
        let p = plan(&m, json!([{ "op": "remove", "id": "r2", "by": "r1" }, { "op": "remove", "id": "r1", "by": "r2" }, { "op": "to_fact", "id": "r1", "topic": "a", "title": "b" }]));
        assert_eq!((p.steps.len(), p.refused.len()), (1, 2));
    }

    #[test]
    fn a_date_counts_only_once_it_has_passed() {
        let on = |t: &str| past(t, Some("2026-12-01"), "2026-12-23");
        for t in ["Hold it until 3 Dec.", "No posts before December 12th, 2026", "Off from 2026-12-10 to 2026-12-22.", "Ask again by 22 dec"] {
            assert!(on(t), "{t}");
        }
        for t in ["Hold it until 3 Jan.", "From 20 Dec to 28 Dec", "Off until 2026-12-23.", "Wait until the owner is back", "It may 40 times", "Only this week", "Quartz is 300"] {
            assert!(!on(t), "{t}");
        }
        assert!(past("Only this week", Some("2026-11-01"), "2026-12-23") && past("Until 28 Dec", Some("2025-12-20"), "2026-12-23"));
    }

    #[test]
    fn merged_facts_keep_every_number() {
        let m = mem(vec![], vec![fact("a", "Quartz is 300 a foot, from 1,200 up.", "2026-12-10"), fact("b", "Sintered is 450 a foot.", "2026-12-01"), fact("c", "Quartz is 280 a foot.", "2026-11-01")]);
        let op = |ids: Value, text: &str, outdated: &str| json!([{ "op": "merge_facts", "ids": ids, "topic": "Prices", "title": "Table tops", "text": text, "outdated": outdated }]);
        assert_eq!(plan(&m, op(json!(["f1", "f2"]), "Quartz is 300 a foot.", "")).refused.len(), 1, "450 and 1,200 are lost");
        assert_eq!(plan(&m, op(json!(["f1", "f3"]), "Quartz is 280 a foot.", "the newer price")).refused.len(), 1, "the newer number stays");
        let (now, refused) = run(&m, op(json!(["f2", "f1", "f3"]), "Quartz is 300 a foot from 1200 up, sintered 450.", "Quartz at 280"));
        assert!(refused.is_empty(), "{refused:?}");
        assert_eq!(now.board.facts.iter().map(|f| (f.id.as_str(), f.title.as_str(), f.date.as_deref())).collect::<Vec<_>>(), vec![("a", "Table tops", Some("2026-12-10"))]);
    }

    #[test]
    fn a_line_that_changed_since_the_call_is_left_alone() {
        let m = mem(vec![rule("A", "board", "2026-12-10"), rule("B", "board", "2026-12-01")], vec![fact("a", "One", "2026-12-01")]);
        let p = plan(&m, json!([{ "op": "merge", "ids": ["r1", "r2"], "text": "A and B" }, { "op": "name", "id": "f1", "topic": "Limits", "title": "The one" }]));
        let mut now = m.clone();
        now.board.rules[1].text = "B changed".into();
        now.board.facts[0].text = "Two".into();
        for s in &p.steps {
            let mut try_it = now.clone();
            assert_eq!(apply(&mut try_it, Scope::Repo, &s.step).unwrap_err().status, 409);
        }
        let (named, _) = run(&m, json!([{ "op": "name", "id": "f1", "topic": "Limits", "title": "The one" }]));
        assert_eq!((named.board.facts[0].topic.as_str(), named.board.facts[0].title.as_str(), named.board.facts[0].text.as_str()), ("Limits", "The one", "One"));
        assert!(parse("sorry", &Lines::default(), "2026-12-23").is_none());
    }

    #[test]
    fn what_a_clean_up_left_is_asked_for_once_more() {
        let moved = Fact { topic: memory::OWN_LINES.into(), ..fact("Check both", "Check both.", "2026-12-01") };
        let cut = fact("When a check looks at…", "When a check looks at a text.", "2026-12-01");
        let m = mem(vec![rule("Short.", "board", "2026-12-10"), rule(&"Ask before you send. ".repeat(12), "board", "2026-12-01")], vec![fact("Prices of tops", "Quartz is 300.", "2026-12-02"), moved, cut]);
        let l = Lines::of(&m, Scope::Repo);
        assert_eq!(l.left(), ["r2: too long", "f2: needs a topic and a title", "f3: needs a topic and a title"]);
        let p = prompt(&l, "x", "2026-12-23", &l.left());
        assert!(p.ends_with("- r2: too long\n- f2: needs a topic and a title\n- f3: needs a topic and a title") && p.matches("needs a topic and a title)").count() == 2, "{p}");
        assert!(!prompt(&l, "x", "2026-12-23", &[]).contains("just cleaned up"));
        let refused = plan(&m, json!([{ "op": "shorten", "id": "r2", "text": "Do it." }])).refused;
        assert!(refused[0].starts_with("shorten “Ask before you send. Ask") && refused[0].contains("asking first"), "{refused:?}");
    }

    #[test]
    fn a_very_long_memory_is_shown_by_title_from_some_point_on() {
        let big = "a".repeat(TEXTS_MAX - 10);
        let m = mem(vec![], vec![fact("a", &big, "2026-12-10"), fact("b", "Not shown at all", "2026-12-01")]);
        let l = Lines::of(&m, Scope::Repo);
        let p = prompt(&l, "x", "2026-12-23", &[]);
        assert!(p.contains("[f2] Prices | b (2026-12-01, from the user's correction) (text not shown)") && !p.contains("Not shown at all"));
        let merge = json!([{ "op": "merge_facts", "ids": ["f1", "f2"], "topic": "a", "title": "b", "text": big }]);
        assert_eq!(plan(&m, merge).refused.len(), 1);
    }
}

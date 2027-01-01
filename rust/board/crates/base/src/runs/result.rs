//! A run's result line (`src/runs/result.ts`): the last `CKANBAN_RESULT: {...}` line of Claude's final text.

use serde_json::{Map, Value};

use super::js;

const PREFIX: &str = "CKANBAN_RESULT:";

#[derive(Debug, Clone, PartialEq)]
pub struct RunResult {
    /// "done", "blocked" or "questions".
    pub status: String,
    /// The last PR it reported (prUrl, else the last of prUrls).
    pub pr_url: Option<String>,
    /// Every PR it reported: prUrls plus prUrl.
    pub pr_urls: Vec<String>,
    pub summary: String,
    /// A quiet schedule's run says nothing needs the user.
    pub quiet: bool,
    /// A test ticket's result: "passed" or "problem".
    pub verdict: Option<String>,
    /// One thing the user can try that behaves differently now: Some("") when the run says it can't name one, None
    /// when the line has no `tryIt` (a run that changed nothing).
    pub try_it: Option<String>,
    /// Changes the run wanted to make but left alone because the ticket didn't ask for them (at most `MAX_IDEAS`).
    pub ideas: Vec<Idea>,
    /// The reusable way of working the user described, one plain line (`runloop/snippet_offer.rs`).
    pub way: Option<String>,
    /// The whole job is finished once the ticket's pull requests are merged (`git::pr::CLOSE_ON_MERGE`); None when the
    /// run didn't say.
    pub close_on_merge: Option<bool>,
    /// What it sent, paid, deleted or published with the user's Look around permission, one plain line each.
    pub acted: Vec<String>,
}

/// One change a run would like to make outside its ticket: the card offers it as a new Backlog ticket.
#[derive(Debug, Clone, PartialEq)]
pub struct Idea {
    pub title: String,
    pub why: String,
}

/// Ideas one run may leave; more are dropped.
pub const MAX_IDEAS: usize = 5;
const TITLE_MAX: usize = 120;
const WHY_MAX: usize = 1000;
/// The longest `way` kept: it is one line in other tickets' prompts.
pub const WAY_MAX: usize = 300;
const MAX_ACTED: usize = 10;

/// `s` trimmed, at most `max` characters (the last one `…` when cut).
pub fn cut(s: &str, max: usize) -> String {
    let s = js::trim(s);
    if s.chars().count() <= max { s.to_string() } else { format!("{}…", js::trim(&s.chars().take(max - 1).collect::<String>())) }
}

/// `ideas`: strings or `{title, why}` objects; empty titles are skipped.
fn parse_ideas(v: Option<&Value>) -> Vec<Idea> {
    let Some(list) = v.and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|i| {
            let (title, why) = match i {
                Value::String(s) => (s.as_str(), ""),
                Value::Object(o) => (
                    o.get("title").and_then(Value::as_str).unwrap_or(""),
                    o.get("why").or_else(|| o.get("detail")).and_then(Value::as_str).unwrap_or(""),
                ),
                _ => return None,
            };
            let title = cut(title, TITLE_MAX);
            (!title.is_empty()).then(|| Idea { title, why: cut(why, WHY_MAX) })
        })
        .take(MAX_IDEAS)
        .collect()
}

impl RunResult {
    /// The object Bun's `parseResult` returns, in its key order.
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("status".into(), Value::String(self.status.clone()));
        m.insert("prUrl".into(), self.pr_url.clone().map(Value::String).unwrap_or(Value::Null));
        m.insert("prUrls".into(), Value::Array(self.pr_urls.iter().cloned().map(Value::String).collect()));
        m.insert("summary".into(), Value::String(self.summary.clone()));
        if self.quiet {
            m.insert("quiet".into(), Value::Bool(true));
        }
        if let Some(v) = &self.verdict {
            m.insert("verdict".into(), Value::String(v.clone()));
        }
        if let Some(t) = &self.try_it {
            m.insert("tryIt".into(), Value::String(t.clone()));
        }
        if !self.ideas.is_empty() {
            let l = self.ideas.iter().map(|i| serde_json::json!({ "title": i.title, "why": i.why })).collect();
            m.insert("ideas".into(), Value::Array(l));
        }
        if let Some(w) = &self.way {
            m.insert("way".into(), Value::String(w.clone()));
        }
        if let Some(c) = self.close_on_merge {
            m.insert("closeOnMerge".into(), Value::Bool(c));
        }
        if !self.acted.is_empty() {
            m.insert("acted".into(), serde_json::json!(self.acted));
        }
        Value::Object(m)
    }
}

fn is_url(v: &Value) -> Option<&str> {
    v.as_str().filter(|u| u.starts_with("https://"))
}

/// `parseResult`.
pub fn parse_result(text: &str) -> Option<RunResult> {
    let line = text.split('\n').rfind(|l| l.contains(PREFIX))?;
    let json = js::trim(js::trim(&line[line.find(PREFIX)? + PREFIX.len()..]).trim_end_matches('`'));
    let v = js::parse(json)?;
    let status = v.get("status").and_then(Value::as_str).filter(|s| matches!(*s, "done" | "blocked" | "questions"))?.to_string();
    let mut pr_urls: Vec<String> = Vec::new();
    let listed = v.get("prUrls").and_then(Value::as_array).map(|a| a.iter().filter_map(is_url).collect::<Vec<_>>()).unwrap_or_default();
    let own = v.get("prUrl").and_then(is_url);
    for u in listed.into_iter().chain(own) {
        if !pr_urls.iter().any(|x| x == u) {
            pr_urls.push(u.to_string());
        }
    }
    let verdict = v.get("verdict").and_then(Value::as_str).filter(|s| matches!(*s, "passed" | "problem")).map(str::to_string);
    Some(RunResult {
        pr_url: own.map(str::to_string).or_else(|| pr_urls.last().cloned()),
        pr_urls,
        summary: v.get("summary").and_then(Value::as_str).unwrap_or("").to_string(),
        quiet: v.get("quiet") == Some(&Value::Bool(true)) && status == "done",
        verdict,
        try_it: v.get("tryIt").and_then(Value::as_str).map(|t| js::trim(t).to_string()),
        ideas: parse_ideas(v.get("ideas")),
        way: v.get("way").and_then(Value::as_str).map(|w| cut(&w.split_whitespace().collect::<Vec<_>>().join(" "), WAY_MAX)).filter(|w| !w.is_empty()),
        close_on_merge: v.get("closeOnMerge").and_then(Value::as_bool),
        acted: v.get("acted").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(|a| cut(a, WHY_MAX)).filter(|a| !a.is_empty()).take(MAX_ACTED).collect(),
        status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_line_wins() {
        let r = parse_result("x\nCKANBAN_RESULT: {\"status\":\"blocked\",\"prUrl\":null,\"summary\":\"a\"}\nCKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":\"https://x/1\",\"summary\":\"b\"}```").unwrap();
        assert_eq!(r.status, "done");
        assert_eq!(r.pr_url.as_deref(), Some("https://x/1"));
        assert_eq!(r.summary, "b");
        assert!(parse_result("CKANBAN_RESULT: {\"status\":\"nope\"}").is_none());
        let t = parse_result("CKANBAN_RESULT: {\"status\":\"done\",\"summary\":\"a\",\"tryIt\":\" Click Save twice \"}").unwrap();
        assert_eq!(t.try_it.as_deref(), Some("Click Save twice"));
        assert_eq!(t.to_json()["tryIt"], "Click Save twice");
        assert_eq!(parse_result("CKANBAN_RESULT: {\"status\":\"done\",\"tryIt\":\"\"}").unwrap().try_it.as_deref(), Some(""));
        assert!(parse_result("CKANBAN_RESULT: {\"status\":\"done\"}").unwrap().try_it.is_none());
        let i = parse_result(r#"CKANBAN_RESULT: {"status":"done","ideas":[{"title":" Rename foo ","why":"clearer"},"Split bar",{"why":"no title"},3,"a","b","c","d"]}"#).unwrap();
        assert_eq!(i.ideas.len(), MAX_IDEAS);
        assert_eq!(i.ideas[0], Idea { title: "Rename foo".into(), why: "clearer".into() });
        assert_eq!(i.ideas[1], Idea { title: "Split bar".into(), why: "".into() });
        assert_eq!(i.to_json()["ideas"][0]["title"], "Rename foo");
        assert!(parse_result("CKANBAN_RESULT: {\"status\":\"done\"}").unwrap().to_json().get("ideas").is_none());
        let close = |c: &str| parse_result(&format!(r#"CKANBAN_RESULT: {{"status":"done"{c}}}"#)).unwrap().close_on_merge;
        assert_eq!((close(r#","closeOnMerge":true"#), close(r#","closeOnMerge":false"#)), (Some(true), Some(false)));
        // Only a real yes or no counts.
        assert_eq!((close(r#","closeOnMerge":"true""#), close(r#","closeOnMerge":null"#), close("")), (None, None, None));
        let long = "x".repeat(300);
        let l = parse_result(&format!(r#"CKANBAN_RESULT: {{"status":"done","ideas":["{long}"]}}"#)).unwrap();
        assert_eq!(l.ideas[0].title.chars().count(), TITLE_MAX);
        let way = |w: &str| parse_result(&format!(r#"CKANBAN_RESULT: {{"status":"done","way":{w}}}"#)).unwrap().way;
        assert_eq!(way(r#"" Part by part.\n Stop after 3. ""#).as_deref(), Some("Part by part. Stop after 3."));
        assert_eq!((way("\" \""), way("3"), way("null")), (None, None, None));
        assert_eq!(way(&format!("\"{}\"", "x".repeat(400))).unwrap().chars().count(), WAY_MAX);
    }
}

//! A side call (`src/runs/side-call.ts`): one short answer outside any ticket's conversation, asked through
//! `Provider::side_call` (Claude's is `provider/claude/side_call.rs`). Here: what goes in and comes out, and the
//! ticket's side ledger (`side-spend.jsonl`) its cost goes to.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use ckanban_core::time::{day_key, iso, now_ms, system_ms, value_ms};
use parking_lot::Mutex;
use serde_json::{Map, Value};

use super::js;

// The Claude side caller, under its old path (the launch tests name it here).
pub use crate::provider::claude::side_call::{READ_TOOLS, SideCaller, helper_env, parse_side_result, side_call_args};

/// The error of a call with files whose AI takes none.
pub const NO_FILES: &str = "this AI can't open files in a small job";

/// A picture or PDF of a call, with the text that stands before it.
#[derive(Debug, Clone)]
pub struct SideFile {
    pub label: String,
    /// Its type, such as "image/png" or "application/pdf".
    pub media: &'static str,
    pub bytes: std::sync::Arc<[u8]>,
}

#[derive(Debug, Clone, Default)]
pub struct SideCallInput {
    pub prompt: String,
    /// Texts after the prompt, in order: what was looked up for the answers before (`dreaming/lookup.rs`). Claude gets each
    /// as a part of its own, so what it read in the call before is not paid in full again; any other AI gets one text.
    pub more: Vec<String>,
    /// Pictures and PDFs to look at, before the prompt. Only Claude takes them; for any other AI the call is an error
    /// (`NO_FILES`, `extras::side_caller`).
    pub files: Vec<SideFile>,
    pub system: String,
    /// Default: haiku.
    pub model: Option<String>,
    pub timeout_ms: Option<u64>,
    /// Read-only tools it may use (Read, Grep, Glob); default none.
    pub tools: Vec<String>,
    /// Folder it runs in (a reading call: the ticket's folder); default the caller's own side-calls folder.
    pub cwd: Option<PathBuf>,
    /// Structured output: the answer must match this JSON schema; the text is then that JSON.
    pub json_schema: Option<Value>,
    /// The board the call is for (its slug), when it has one: its "Short helper answers use" setting
    /// (`helperProvider`) picks the AI when no teammate has the job (`extras::side_caller`). None: no board setting applies.
    pub board: Option<String>,
    /// The job the call belongs to ("alerts", "small"), whose teammate makes it (`team::jobs`). None: "small".
    pub job: Option<&'static str>,
    /// The effort level for an AI other than Claude (filled in from the board's setting for that AI).
    pub effort: Option<String>,
}

impl SideCallInput {
    /// The call for an AI that takes one text.
    pub fn in_one(mut self) -> SideCallInput {
        for m in std::mem::take(&mut self.more) {
            self.prompt = format!("{}\n\n{m}", self.prompt);
        }
        self
    }
}

/// A failed call may still have cost money: `cost_usd` then.
#[derive(Debug, Clone, PartialEq)]
pub enum SideCallResult {
    /// `by`: the teammate that made the call, as screens show it (`{name, label, face}`); None without one.
    Ok { text: String, cost_usd: f64, model: String, by: Option<Value> },
    Err { error: String, cost_usd: Option<f64> },
}

impl SideCallResult {
    /// The answer with the teammate that gave it.
    pub fn by(self, who: Option<Value>) -> SideCallResult {
        match self {
            SideCallResult::Ok { text, cost_usd, model, .. } => SideCallResult::Ok { text, cost_usd, model, by: who },
            e => e,
        }
    }

    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        match self {
            SideCallResult::Ok { text, cost_usd, model, .. } => {
                m.insert("ok".into(), Value::Bool(true));
                m.insert("text".into(), Value::String(text.clone()));
                m.insert("costUsd".into(), ckanban_core::jsnum::num(*cost_usd));
                m.insert("model".into(), Value::String(model.clone()));
            }
            SideCallResult::Err { error, cost_usd } => {
                m.insert("ok".into(), Value::Bool(false));
                m.insert("error".into(), Value::String(error.clone()));
                if let Some(c) = cost_usd {
                    m.insert("costUsd".into(), ckanban_core::jsnum::num(*c));
                }
            }
        }
        Value::Object(m)
    }
}


// ---------- the ticket's side ledger ----------

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SideSpend {
    pub cost_usd: f64,
    /// Cost by local day (YYYY-MM-DD), first seen first.
    pub days: Vec<(String, f64)>,
    /// Paid calls by local day.
    pub calls: Vec<(String, u64)>,
}

impl SideSpend {
    pub fn to_json(&self) -> Value {
        use ckanban_core::jsnum::num;
        serde_json::json!({
            "costUsd": num(self.cost_usd),
            "days": Value::Object(self.days.iter().map(|(d, c)| (d.clone(), num(*c))).collect()),
            "calls": Value::Object(self.calls.iter().map(|(d, c)| (d.clone(), Value::from(*c))).collect()),
        })
    }
}

/// `addSideSpend`: records a side call's cost on the ticket (file: its side-spend.jsonl).
pub fn add_side_spend(file: &Path, kind: &str, cost_usd: f64, at_ms: Option<f64>) -> std::io::Result<()> {
    if cost_usd.is_nan() || cost_usd <= 0.0 {
        return Ok(());
    }
    let line = js::stringify(&serde_json::json!({ "at": iso(at_ms.unwrap_or_else(now_ms)), "kind": kind, "costUsd": ckanban_core::jsnum::num(cost_usd) }));
    ckanban_core::jsonl::append_line(file, &line)
}

static SIDE_CACHE: Mutex<Option<HashMap<PathBuf, (String, SideSpend)>>> = Mutex::new(None);

/// `readSideSpend`: what a ticket's side calls cost, re-read only when the file changed (blocking: reads the file).
pub fn read_side_spend(file: &Path) -> SideSpend {
    let version = match std::fs::metadata(file) {
        Ok(m) => format!("{}:{}", m.len(), m.modified().map(system_ms).unwrap_or(0.0)),
        Err(_) => {
            if let Some(c) = SIDE_CACHE.lock().as_mut() {
                c.remove(file);
            }
            return SideSpend::default();
        }
    };
    if let Some((v, s)) = SIDE_CACHE.lock().as_ref().and_then(|c| c.get(file))
        && *v == version
    {
        return s.clone();
    }
    let mut spend = SideSpend::default();
    let text = std::fs::read(file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    for line in text.split('\n') {
        if js::trim(line).is_empty() {
            continue;
        }
        let Some(e) = js::parse(line).filter(Value::is_object) else { continue };
        let cost = e.get("costUsd").and_then(Value::as_f64).filter(|c| *c > 0.0).unwrap_or(0.0);
        if cost == 0.0 {
            continue;
        }
        spend.cost_usd += cost;
        let day = value_ms(e.get("at")).map(day_key).unwrap_or_default();
        match spend.days.iter_mut().find(|(d, _)| *d == day) {
            Some(x) => x.1 += cost,
            None => spend.days.push((day.clone(), cost)),
        }
        match spend.calls.iter_mut().find(|(d, _)| *d == day) {
            Some(x) => x.1 += 1,
            None => spend.calls.push((day, 1)),
        }
    }
    SIDE_CACHE.lock().get_or_insert_with(HashMap::new).insert(file.to_path_buf(), (version, spend.clone()));
    spend
}

//! A huddle participant's own AI conversation, read-only, for the Huddle tab's session viewer
//! (`src/huddle/huddle-session.ts`): what the helper thought, the tools it ran and what it posted, from its transcript
//! (found by its session id; it stays after the huddle closes). Also the `huddle.session` events that tell an open
//! viewer to refetch.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::agents::Agents;
use super::model::*;
use super::service::{Huddles, R, SessionQuery};
use crate::team::Fail;

/// Longest text step sent (`STEP_TEXT_MAX`); the transcript has the rest.
pub const STEP_TEXT_MAX: usize = 4000;
const OUT_MAX: usize = 140;
/// Steps per page (`SESSION_PAGE`).
pub const SESSION_PAGE: f64 = 200.0;
/// Huddles closed this recently are still watched: a helper's last lines land just after the close stops it.
const CLOSED_GRACE_MS: f64 = 2.0 * 60_000.0;

pub(crate) fn clip(s: &str, n: usize) -> String {
    if crate::prompts::js::len16(s) > n { format!("{}…", crate::prompts::js::slice16(s, n - 1)) } else { s.to_string() }
}

/// `outputSummary`: a tool output in a few words: its only line, else how many lines (an error: its first line).
pub fn output_summary(text: &str, error: bool) -> String {
    let lines: Vec<&str> = text.split('\n').map(crate::prompts::js::trim).filter(|l| !l.is_empty()).collect();
    if lines.is_empty() {
        return if error { "error".into() } else { "no output".into() };
    }
    if lines.len() == 1 || error {
        return clip(lines[0], OUT_MAX);
    }
    format!("{} lines", lines.len())
}

/// A parsed session (`ParsedHuddleSession`), from the provider's chat history.
pub type Parsed = crate::provider::history::HelperSteps;

/// Parsed sessions by file, read again only when the file's size or mtime change (`HuddleSessionCache`).
#[derive(Default)]
pub struct SessionCache {
    items: Mutex<HashMap<PathBuf, (String, Arc<Parsed>)>>,
}

impl SessionCache {
    pub fn get(&self, file: &Path, history: &dyn crate::provider::HistoryFiles) -> Option<Arc<Parsed>> {
        let m = std::fs::metadata(file).ok()?;
        let key = format!("{}:{:?}", m.len(), m.modified().ok());
        if let Some((k, p)) = self.items.lock().get(file)
            && *k == key
        {
            return Some(p.clone());
        }
        let raw = std::fs::read_to_string(file).ok()?;
        let parsed = Arc::new(history.helper_steps(&raw));
        self.items.lock().insert(file.to_path_buf(), (key, parsed.clone()));
        Some(parsed)
    }
}

/// `participantSession`: newest last; `before` (a step index) pages back, `since` gives every step from that index on.
pub fn participant_session(a: &Agents, hs: &Huddles, slug: &str, hid: &str, handle: &str, q: &SessionQuery) -> R<Value> {
    let h = hs.get(slug, hid)?;
    let view = hs.view(slug, &h);
    let p = view.get("participants").and_then(Value::as_array).and_then(|ps| ps.iter().find(|p| p.get("handle").and_then(Value::as_str) == Some(handle))).cloned();
    let Some(Value::Object(p)) = p.filter(|p| p.get("kind").and_then(Value::as_str) != Some("human")) else {
        return Err(Fail::new(404, if handle == USER_HANDLE { "@you has no session".to_string() } else { format!("no participant @{handle}") }));
    };
    let agent = s(&p, "kind") == "agent";
    let sid = opt_s(&p, "sessionId").filter(|x| !x.is_empty());
    let file = match (agent, sid, &a.sessions) {
        (true, Some(id), Some(ss)) => ss.cache.file(id),
        _ => None,
    };
    let parsed = match (file.as_deref(), &a.sessions) {
        (Some(f), Some(ss)) => a.session_cache.get(f, &*ss.files),
        _ => None,
    };
    let all: &[Map<String, Value>] = parsed.as_ref().map(|p| p.steps.as_slice()).unwrap_or(&[]);
    let limit = q.limit.unwrap_or(SESSION_PAGE).floor().clamp(1.0, 1000.0) as usize;
    let steps: &[Map<String, Value>] = match q.since {
        Some(since) => &all[(since.floor().max(0.0) as usize).min(all.len())..],
        None => {
            let end = q.before.map(|b| b.floor().clamp(0.0, all.len() as f64) as usize).unwrap_or(all.len());
            &all[end.saturating_sub(limit)..end]
        }
    };
    let live = agent && b(&p, "running") && s(&p, "status") == "working";
    let current = if live { all.iter().rev().find(|s| s.contains_key("pending")).and_then(|s| s.get("i").cloned()) } else { None };
    // A helper on another AI than Claude: its model is the board's for that AI, and its steps aren't read yet (their
    // history readers give no helper steps).
    let ai = opt_s(&p, "provider").filter(|x| crate::provider::known_provider(x) && *x != crate::provider::CLAUDE);
    let steps_note = ai.filter(|_| agent).map(|x| format!("Steps of a helper on {} aren't shown here yet. Its messages are in the huddle.", crate::provider::provider_name(x)));
    let model = if let Some(x) = ai.filter(|_| agent) {
        let profile = a.board.profile(slug);
        Value::String(crate::provider::board_model(profile.as_ref(), x).0.unwrap_or_else(|| crate::provider::provider_name(x).to_string()))
    } else if agent {
        p.get("model").filter(|m| !m.is_null()).cloned().or_else(|| a_profile_model(a, slug)).unwrap_or(Value::Null)
    } else {
        p.get("model").cloned().unwrap_or(Value::Null)
    };
    let first = steps.first().and_then(|s| s.get("i")).and_then(Value::as_u64).map(|x| x as usize).unwrap_or(all.len());
    Ok(json!({
        "handle": s(&p, "handle"),
        "kind": s(&p, "kind"),
        "role": p.get("role").cloned().unwrap_or(Value::Null),
        "model": model,
        "mode": p.get("mode").cloned().unwrap_or(Value::Null),
        "status": p.get("status").cloned().unwrap_or(Value::Null),
        "live": live,
        "costUsd": p.get("costUsd").filter(|c| !c.is_null()).cloned().unwrap_or(json!(0)),
        "sessionId": if agent { p.get("sessionId").cloned().unwrap_or(Value::Null) } else { Value::Null },
        "snapshot": p.get("snapshot").cloned().unwrap_or(Value::Null),
        "ticketId": if s(&p, "kind") == "ticket-main" { p.get("ticketId").cloned().unwrap_or(Value::Null) } else { Value::Null },
        "file": file.map(|f| f.to_string_lossy().to_string()),
        "steps": steps,
        "total": all.len(),
        "hasMore": first > 0,
        "current": current,
        "stepsNote": steps_note,
    }))
}

fn a_profile_model(a: &Agents, slug: &str) -> Option<Value> {
    a.board.profile(slug).and_then(|p| p.get("model").filter(|m| !m.is_null()).cloned())
}

/// `participantTool`: one full tool call of a participant's session; None when the session or the call isn't there.
pub fn participant_tool(a: &Agents, hs: &Huddles, slug: &str, hid: &str, handle: &str, tool: &str) -> R<Option<Value>> {
    let h = hs.get(slug, hid)?;
    let Some(p) = participant(&h, handle) else { return Err(Fail::new(404, format!("no participant @{handle}"))) };
    let sid = opt_s(p, "sessionId").filter(|x| !x.is_empty());
    Ok(match (s(p, "kind"), sid, &a.sessions) {
        ("agent", Some(id), Some(ss)) => ss.cache.tool_detail(id, tool),
        _ => None,
    })
}

/// `pollHuddleSessions`: one pass; a `huddle.session` event for each helper whose session changed since the last
/// pass (the first pass only takes note). Blocking (reads the huddle lists, stats transcripts).
pub fn poll_sessions(hs: &Huddles, version: &dyn Fn(&str) -> Option<String>, state: &mut HashMap<String, String>, first: bool, now_ms: f64) {
    let mut seen = std::collections::HashSet::new();
    let boards: Vec<String> = std::fs::read_dir(hs.files.root().join("profiles"))
        .map(|rd| rd.flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    for slug in boards {
        for h in hs.files.index(&slug).iter() {
            if s(h, "status") == "closed" {
                let recent = opt_s(h, "closedAt").map(|c| ckanban_core::time::parse_date(c).unwrap_or(0.0)).is_some_and(|c| now_ms - c < CLOSED_GRACE_MS);
                if !recent {
                    continue;
                }
            }
            for p in participants(h) {
                let Some(sid) = opt_s(p, "sessionId").filter(|_| s(p, "kind") == "agent") else { continue };
                let key = format!("{slug}/{}/{}", s(h, "id"), s(p, "handle"));
                seen.insert(key.clone());
                let Some(v) = version(sid) else { continue };
                if state.get(&key) == Some(&v) {
                    continue;
                }
                let known = state.insert(key, v).is_some();
                if first && !known {
                    continue;
                }
                hs.emit_event(json!({ "type": "huddle.session", "profile": slug, "huddleId": s(h, "id"), "handle": s(p, "handle") }));
            }
        }
    }
    state.retain(|k, _| seen.contains(k));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_summaries() {
        assert_eq!(output_summary("", true), "error");
        assert_eq!(output_summary(" x \n", false), "x");
    }
}

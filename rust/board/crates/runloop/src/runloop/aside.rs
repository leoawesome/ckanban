//! "Ask aside": what a side question about a working ticket starts from (`quickchat/service/side.rs`). The ticket's run
//! leaves how it was launched here (`SideSeed`), so the side chat gets the same model, instructions and features: Claude
//! then reuses what it has already read of the conversation instead of paying for all of it again.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::board::{RunLoop, ts};
use crate::provider::{CLAUDE, RunSetup};
use crate::runs::js;

/// How a ticket's run was launched, without its identity, keys, tool servers and prompt.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SideSeed {
    pub cwd: PathBuf,
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub chrome: bool,
    pub artifacts: bool,
    pub ultracode: bool,
}

impl SideSeed {
    pub fn of(s: &RunSetup) -> Self {
        SideSeed {
            cwd: s.cwd.clone(),
            instructions: s.instructions.clone(),
            model: s.model.clone(),
            effort: s.effort.clone(),
            chrome: s.features.chrome,
            artifacts: s.features.artifacts,
            ultracode: s.features.ultracode,
        }
    }

    /// As a side chat keeps it in its file (`sideRun`), for the questions that follow.
    pub fn to_json(&self) -> Value {
        json!({
            "cwd": self.cwd.to_string_lossy(), "instructions": self.instructions, "model": self.model, "effort": self.effort,
            "chrome": self.chrome, "artifacts": self.artifacts, "ultracode": self.ultracode,
        })
    }

    pub fn from_json(v: &Value) -> Option<Self> {
        let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let on = |k: &str| v.get(k).and_then(Value::as_bool).unwrap_or(false);
        Some(SideSeed {
            cwd: text("cwd")?.into(),
            instructions: text("instructions"),
            model: text("model"),
            effort: text("effort"),
            chrome: on("chrome"),
            artifacts: on("artifacts"),
            ultracode: on("ultracode"),
        })
    }

    /// `s` launched as the ticket's run was. Its conversation, identity, keys and tool servers stay its own.
    pub fn apply(&self, s: &mut RunSetup) {
        s.cwd = self.cwd.clone();
        s.instructions = self.instructions.clone();
        s.model = self.model.clone();
        s.effort = self.effort.clone();
        s.features.chrome = self.chrome;
        s.features.artifacts = self.artifacts;
        s.features.ultracode = self.ultracode;
    }
}

/// What a side question about a ticket needs to know of it.
pub struct AsideFrom {
    pub seed: SideSeed,
    pub title: String,
    /// The conversation the ticket's run is in, and the AI it is on.
    pub session: String,
    pub ai: String,
    /// The floating face of whoever sits at the desk.
    pub face: String,
}

impl RunLoop {
    /// The ticket's working run, for a side question; Err: why there is none now, in plain words. Blocking.
    pub fn aside_from(&self, slug: &str, id: &str) -> Result<AsideFrom, (u16, String)> {
        if self.get(slug, id).is_none() {
            return Err((404, format!("ticket {id} not found")));
        }
        let ai = self.run_provider(slug, id).map_err(|e| (409, e))?;
        let name = crate::provider::provider_name(ai.id());
        let Some(run) = self.run_of(slug, id) else {
            return Err((409, format!("{name} has just finished on this ticket, so you can ask in its chat.")));
        };
        let t = self.run_ticket(&run).ok_or_else(|| (404, format!("ticket {id} not found")))?;
        let starting = || (409, format!("{name} is still starting on this ticket. Try again in a moment."));
        let seed = run.st.lock().side_seed.clone().ok_or_else(starting)?;
        let session = ts(&t, "sessionId").filter(|s| !s.is_empty()).ok_or_else(starting)?.to_string();
        let key = self.seat_key(slug, &t);
        let personal = self.who(slug).is_some_and(|w| w.personal);
        let face = if !personal && crate::provider::known_provider(&key) { key } else { ckanban_core::floating_ais::teammate_id(&key) };
        Ok(AsideFrom { seed, title: t.title.clone(), session, ai: ai.id().to_string(), face })
    }
}

/// A Claude transcript as it can be resumed while its run goes on: when the newest message still has a tool call
/// without its result, it ends after what that message said before its first call (before the message, when it said
/// nothing); a line still being written is left out. Older unfinished calls stay as they are (Claude Code handles those itself).
pub fn whole_steps(raw: &str) -> &str {
    // Only the end is read: back to the start of the newest assistant message.
    let mut end = raw.len();
    let mut keep = raw.len();
    let mut newest: Option<String> = None;
    // Where the newest message starts, and where its words before its first call end.
    let mut first = raw.len();
    let mut said: Option<usize> = None;
    let (mut done, mut open) = (std::collections::HashSet::new(), false);
    while end > 0 {
        let start = raw[..end].trim_end_matches('\n').rfind('\n').map_or(0, |i| i + 1);
        let line = &raw[start..end];
        let last = end == raw.len();
        let line_end = std::mem::replace(&mut end, start);
        if js::trim(line).is_empty() {
            continue;
        }
        let Some(ev) = js::parse(line) else {
            if last {
                keep = start;
            }
            continue;
        };
        let blocks = || ev.pointer("/message/content").and_then(Value::as_array).into_iter().flatten();
        let id = |b: &Value, k: &str| b.get(k).and_then(Value::as_str).map(str::to_string);
        match ev.get("type").and_then(Value::as_str) {
            Some("user") => {
                let results: Vec<String> = blocks().filter_map(|b| id(b, "tool_use_id")).collect();
                if results.is_empty() {
                    break; // what the user said: nothing before it belongs to the newest message
                }
                done.extend(results);
            }
            Some("assistant") => {
                let msg = ev.pointer("/message/id").and_then(Value::as_str).unwrap_or("").to_string();
                if newest.as_ref().is_some_and(|n| *n != msg) {
                    break;
                }
                newest = Some(msg);
                first = start;
                let has = |kind: &str| blocks().any(|b| b.get("type").and_then(Value::as_str) == Some(kind));
                if has("tool_use") {
                    said = None;
                    open |= blocks().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use")).any(|b| id(b, "id").is_none_or(|i| !done.contains(&i)));
                } else if has("text") {
                    said = said.or(Some(line_end));
                }
            }
            _ => {}
        }
    }
    &raw[..if open { said.unwrap_or(first) } else { keep }]
}

/// A copy of the Claude conversation `from` as it is now, in the same folder; the copy's id. Blocking (reads the whole
/// transcript once), and nothing is held meanwhile.
pub fn copy_claude(from: &str, cwd: &Path) -> Result<String, String> {
    let not_yet = || "This ticket's chat has nothing to copy yet. Try again in a moment.".to_string();
    let src = crate::provider::transcript(CLAUDE, from).ok_or_else(not_yet)?;
    // Lossy: the line being written right now may end in the middle of a letter.
    let raw = String::from_utf8_lossy(&std::fs::read(&src).map_err(|e| e.to_string())?).into_owned();
    let kept = whole_steps(&raw);
    if js::trim(kept).is_empty() {
        return Err(not_yet());
    }
    let to = js::random_uuid();
    let dir = cwd.to_string_lossy();
    super::branch::write_fork(kept.to_string(), from, &to, &dir, &dir, &[])?;
    Ok(to)
}

/// The entries of a side chat that are its own: from its first question on, the first message after its copy was taken
/// (`side.at`). Any other chat's as they are.
pub fn own_entries(chat: &Map<String, Value>, entries: std::sync::Arc<Vec<Value>>) -> std::sync::Arc<Vec<Value>> {
    let Some(at) = chat.get("side").and_then(|s| s.get("at")).and_then(Value::as_str) else { return entries };
    let time = |e: &Value| e.get("at").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string);
    let mut from = entries.iter().position(|e| time(e).is_some_and(|t| t.as_str() >= at)).unwrap_or(entries.len());
    // One without a time right before its first own one is its own too (the question of an answer).
    while from > 0 && from < entries.len() && time(&entries[from - 1]).is_none() {
        from -= 1;
    }
    // Claude Code first adds a line of its own to a conversation that was cut in a step.
    from += entries[from..].iter().position(|e| e["role"] == "user" && e["kind"] == "text").unwrap_or(entries.len() - from);
    if from == 0 { entries } else { std::sync::Arc::new(entries[from..].to_vec()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(text: &str) -> String {
        json!({ "type": "user", "message": { "content": text } }).to_string()
    }
    fn call(msg: &str, tool: &str) -> String {
        json!({ "type": "assistant", "message": { "id": msg, "content": [{ "type": "tool_use", "id": tool }] } }).to_string()
    }
    fn result(tool: &str) -> String {
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": tool }] } }).to_string()
    }
    fn file(lines: &[String]) -> String {
        lines.join("\n") + "\n"
    }

    #[test]
    fn a_copy_taken_in_a_step_ends_before_that_step() {
        let before = [user("go"), call("m1", "t1"), result("t1")];
        let whole = file(&before);
        assert_eq!(whole_steps(&whole), whole, "every call has its result");
        // One call waits.
        let mut l = before.to_vec();
        l.push(call("m2", "t2"));
        assert_eq!(whole_steps(&file(&l)), whole);
        // Three calls at once, one still working: the whole message goes, with the results it already has.
        l.extend([call("m2", "t3"), result("t3"), json!({ "type": "attachment" }).to_string(), call("m2", "t4"), result("t4")]);
        assert_eq!(whole_steps(&file(&l)), whole);
        l.push(result("t2"));
        assert_eq!(whole_steps(&file(&l)), file(&l));
    }

    #[test]
    fn what_was_said_before_the_open_step_stays() {
        let block = |b: Value| json!({ "type": "assistant", "message": { "id": "m2", "content": [b] } }).to_string();
        let mut l = vec![user("go"), call("m1", "t1"), result("t1")];
        let before = l.clone();
        l.push(block(json!({ "type": "thinking", "thinking": "hm" })));
        // Only a thought and the open call: nothing said, so the message goes.
        let mut quiet = l.clone();
        quiet.push(call("m2", "t2"));
        assert_eq!(whole_steps(&file(&quiet)), file(&before));
        l.push(block(json!({ "type": "text", "text": "I pick mango." })));
        let said = file(&l);
        l.extend([call("m2", "t2"), call("m2", "t3"), result("t2")]);
        assert_eq!(whole_steps(&file(&l)), said);
    }

    #[test]
    fn a_half_written_line_and_an_old_unfinished_call() {
        let l = file(&[user("go"), call("m1", "lost"), user("carry on"), json!({ "type": "assistant", "message": { "id": "m2", "content": [{ "type": "text", "text": "ok" }] } }).to_string()]);
        assert_eq!(whole_steps(&l), l);
        assert_eq!(whole_steps(&format!("{l}{{\"type\":\"user\",\"mess")), l);
        assert_eq!(whole_steps(""), "");
        assert_eq!(whole_steps(&file(&[call("m1", "t1")])), "", "nothing but the step it is in");
    }

    #[test]
    fn a_side_chat_shows_only_what_came_after_the_copy() {
        let user = |at: &str| json!({ "role": "user", "kind": "text", "at": at });
        let ai = |at: &str| json!({ "role": "assistant", "kind": "text", "at": at });
        let all = std::sync::Arc::new(vec![user(""), ai("2026-12-25T10:00:00.000Z"), user(""), ai("2026-12-25T12:00:00.000Z"), ai("")]);
        let chat = |v: Value| v.as_object().cloned().unwrap();
        assert_eq!(own_entries(&chat(json!({})), all.clone()).len(), 5);
        assert_eq!(*own_entries(&chat(json!({ "side": { "at": "2026-12-25T11:00:00.000Z" } })), all.clone()), all[2..].to_vec());
        let side = chat(json!({ "side": { "at": "2026-12-25T11:00:00.000Z" } }));
        assert!(own_entries(&chat(json!({ "side": { "at": "2026-12-25T13:00:00.000Z" } })), all).is_empty());
        // Claude Code's own line for a conversation cut in a step comes before the question: not part of it.
        let cut = vec![ai("2026-12-25T10:00:00.000Z"), ai("2026-12-25T11:00:01.000Z"), user("2026-12-25T11:00:02.000Z"), ai("2026-12-25T11:00:03.000Z")];
        assert_eq!(*own_entries(&side, std::sync::Arc::new(cut.clone())), cut[2..].to_vec());
        assert!(own_entries(&side, std::sync::Arc::new(cut[..2].to_vec())).is_empty());
    }

    #[test]
    fn a_seed_keeps_the_runs_launch_and_never_its_identity() {
        let run = RunSetup {
            cwd: "/w".into(),
            instructions: Some("rules".into()),
            model: Some("opus".into()),
            effort: Some("high".into()),
            identity: crate::provider::Identity { ticket: Some("b/t_1".into()), ..Default::default() },
            features: crate::provider::Features { chrome: true, artifacts: true, ultracode: false },
            ..Default::default()
        };
        let seed = SideSeed::of(&run);
        assert_eq!(SideSeed::from_json(&seed.to_json()), Some(seed.clone()));
        let mut side = RunSetup::default();
        seed.apply(&mut side);
        assert_eq!((side.cwd, side.instructions, side.model, side.effort, side.features), (run.cwd, run.instructions, run.model, run.effort, run.features));
        assert_eq!(side.identity.ticket, None);
        assert_eq!(SideSeed::from_json(&json!({})), None);
    }
}

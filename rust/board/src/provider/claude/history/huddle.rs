//! A huddle helper's Claude transcript as the Huddle tab's viewer shows it (`parseHuddleSession` in
//! `src/huddle/huddle-session.ts`): what the helper thought, the tools it ran and what it posted.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::huddles::model::num;
use crate::huddles::session::{STEP_TEXT_MAX, clip, output_summary};
use crate::provider::history::HelperSteps as Parsed;

use super::subagents::tool_label;

fn result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|c| match c {
                Value::String(s) => s.clone(),
                _ => match c.get("type").and_then(Value::as_str) {
                    Some("text") => c.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                    Some("image") => "[image]".into(),
                    _ => String::new(),
                },
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn is_post_tool(name: &str) -> bool {
    name == "huddle_post" || name.ends_with("__huddle_post")
}

/// `parseHuddleSession`.
pub fn parse_huddle_session(raw: &str) -> Parsed {
    let mut out = Parsed::default();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let push = |out: &mut Parsed, kind: &str, text: String, at: &Option<String>, pending: bool| -> usize {
        let mut m = Map::new();
        m.insert("i".into(), json!(out.steps.len()));
        m.insert("kind".into(), kind.into());
        m.insert("text".into(), text.into());
        m.insert("at".into(), at.clone().map(Value::from).unwrap_or(Value::Null));
        if pending {
            m.insert("pending".into(), true.into());
        }
        out.steps.push(m);
        out.steps.len() - 1
    };
    for line in raw.split('\n') {
        if line.is_empty() {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(line) else { continue };
        let at = ev.get("timestamp").and_then(Value::as_str).map(str::to_string);
        if let Some(a) = &at {
            if out.started_at.is_none() {
                out.started_at = Some(a.clone());
            }
            out.last_at = Some(a.clone());
        }
        if crate::team::jsv::truthy(ev.get("isSidechain")) || crate::team::jsv::truthy(ev.get("isMeta")) {
            continue;
        }
        let content = ev.get("message").and_then(|m| m.get("content"));
        let ty = ev.get("type").and_then(Value::as_str);
        if ty == Some("user") {
            let has_result = content.and_then(Value::as_array).is_some_and(|a| a.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")));
            if matches!(content, Some(Value::String(_))) || (content.is_some_and(Value::is_array) && !has_result) {
                let text = match content {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Array(a)) => a.iter().map(|b| if b.get("type").and_then(Value::as_str) == Some("text") { b.get("text").and_then(Value::as_str).unwrap_or("") } else { "" }).collect::<Vec<_>>().join("\n"),
                    _ => String::new(),
                };
                let t = crate::prompts::js::trim(&text);
                let lead = text.trim_start();
                if t.is_empty() || lead.starts_with('<') || lead.starts_with("[Request interrupted") || lead.starts_with("Caveat:") {
                    continue;
                }
                let woke = out.steps.iter().any(|s| s.get("kind").and_then(Value::as_str) == Some("wake"));
                push(&mut out, "wake", if woke { "Woke up with new huddle messages".into() } else { "Started on its job".into() }, &at, false);
                continue;
            }
            let Some(blocks) = content.and_then(Value::as_array) else { continue };
            for b in blocks {
                if b.get("type").and_then(Value::as_str) != Some("tool_result") {
                    continue;
                }
                let Some(&i) = b.get("tool_use_id").and_then(Value::as_str).and_then(|id| by_id.get(id)) else { continue };
                let step = &mut out.steps[i];
                step.shift_remove("pending");
                let text = result_text(b.get("content"));
                let err = crate::team::jsv::truthy(b.get("is_error"));
                if err {
                    step.insert("error".into(), true.into());
                }
                if step.get("kind").and_then(Value::as_str) == Some("post") {
                    let seq = regex::Regex::new(r"Posted #(\d+)").ok().and_then(|re| re.captures(&text).map(|c| c[1].to_string()));
                    if let Some(n) = seq.and_then(|n| n.parse::<f64>().ok()) {
                        step.insert("seq".into(), num(n));
                    } else if err {
                        step.insert("out".into(), output_summary(&text, true).into());
                    }
                } else {
                    step.insert("out".into(), output_summary(&text, err).into());
                }
            }
            continue;
        }
        let Some(blocks) = content.and_then(Value::as_array).filter(|_| ty == Some("assistant")) else { continue };
        for b in blocks {
            let bt = b.get("type").and_then(Value::as_str);
            if bt == Some("tool_use") {
                let name = b.get("name").map(|v| crate::team::jsv::js_string(Some(v))).unwrap_or_default();
                let i = if is_post_tool(&name) {
                    let text = b.get("input").and_then(|x| x.get("text")).map(|v| crate::team::jsv::js_string(Some(v))).unwrap_or_default();
                    push(&mut out, "post", clip(crate::prompts::js::trim(&text), STEP_TEXT_MAX), &at, true)
                } else {
                    push(&mut out, "tool", tool_label(b), &at, true)
                };
                if let Some(id) = b.get("id").and_then(Value::as_str) {
                    out.steps[i].insert("id".into(), id.into());
                    by_id.insert(id.to_string(), i);
                }
            } else if matches!(bt, Some("text" | "thinking")) {
                let t = b.get("text").or_else(|| b.get("thinking")).and_then(Value::as_str);
                if let Some(t) = t {
                    let t = crate::prompts::js::trim(t);
                    if !t.is_empty() {
                        push(&mut out, "text", clip(t, STEP_TEXT_MAX), &at, false);
                    }
                }
            }
        }
    }
    out
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_steps_posts_and_wakes() {
        let lines = [
            json!({ "type": "user", "timestamp": "t0", "message": { "content": "You just joined the huddle" } }),
            json!({ "type": "assistant", "timestamp": "t1", "message": { "content": [
                { "type": "thinking", "thinking": "Let me look" },
                { "type": "tool_use", "id": "a", "name": "Bash", "input": { "command": "ls\nmore" } },
                { "type": "tool_use", "id": "b", "name": "mcp__ckanban__huddle_post", "input": { "text": " Found it " } },
            ] } }),
            json!({ "type": "user", "timestamp": "t2", "message": { "content": [
                { "type": "tool_result", "tool_use_id": "a", "content": "one\ntwo" },
                { "type": "tool_result", "tool_use_id": "b", "content": [{ "type": "text", "text": "Posted #7" }] },
            ] } }),
            json!({ "type": "user", "timestamp": "t3", "message": { "content": "New huddle messages" } }),
        ];
        let raw = lines.iter().map(|l| l.to_string()).collect::<Vec<_>>().join("\n");
        let p = parse_huddle_session(&raw);
        let kinds: Vec<&str> = p.steps.iter().map(|s| s["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["wake", "text", "tool", "post", "wake"]);
        assert_eq!(p.steps[0]["text"], "Started on its job");
        assert_eq!(p.steps[4]["text"], "Woke up with new huddle messages");
        assert_eq!(p.steps[2]["text"], "Bash: ls");
        assert_eq!(p.steps[2]["out"], "2 lines");
        assert!(!p.steps[2].contains_key("pending"));
        assert_eq!(p.steps[3]["text"], "Found it");
        assert_eq!(p.steps[3]["seq"], 7);
        assert_eq!(p.started_at.as_deref(), Some("t0"));
        assert_eq!(p.last_at.as_deref(), Some("t3"));
    }
}

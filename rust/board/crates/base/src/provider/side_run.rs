//! A side call (`Provider::side_call`) for an AI with no one-shot command of its own (Codex, Gemini, Grok): one short
//! read-only run in a new conversation, its last answer the call's text. No tool servers, no file changes, no
//! commands; the board's instructions are the call's `system`. A `json_schema` call is asked for the JSON in words
//! and its answer is cut down to the JSON value.

use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

use super::{Conversation, Provider, RunSetup, RunWatch};
use crate::runs::js;
use crate::runs::side_call::{SideCallInput, SideCallResult};

/// The run a side call is: read only, no tools, in the call's folder (else the board's side-calls folder).
pub fn side_setup(i: &SideCallInput) -> RunSetup {
    let cwd = i.cwd.clone().unwrap_or_else(|| ckanban_core::DataDir::from_env().root.join("side-calls"));
    let mut prompt = i.prompt.clone();
    if let Some(s) = &i.json_schema {
        prompt = format!("{prompt}\n\nAnswer with only one JSON value that matches this JSON schema, no other words and no code fence:\n{}", js::stringify(s));
    }
    RunSetup {
        cwd,
        conversation: Some(Conversation::New(crate::runs::js::random_uuid())),
        prompt: Some(prompt),
        instructions: Some(i.system.clone()).filter(|s| !s.is_empty()),
        model: i.model.clone(),
        effort: i.effort.clone(),
        no_edit: true,
        no_commands: true,
        tools: None,
        ..Default::default()
    }
}

/// The JSON value in an answer: the whole text, else from its first `{` or `[` to the matching last one (a fence or a
/// sentence around it).
pub fn json_in(text: &str) -> Option<String> {
    let t = js::trim(text);
    if js::parse(t).is_some_and(|v| v.is_object() || v.is_array()) {
        return Some(t.to_string());
    }
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(a), Some(b)) = (t.find(open), t.rfind(close))
            && a < b
            && js::parse(&t[a..=b]).is_some()
        {
            return Some(t[a..=b].to_string());
        }
    }
    None
}

/// The call's result from the run's events: the last turn's answer, or its error.
pub fn side_result(events: &[Value], code: i32, stderr: &str, schema: bool, model: &str) -> SideCallResult {
    let result = events.iter().rev().find(|e| e.get("type").and_then(Value::as_str) == Some("result"));
    let text = result.and_then(|r| r.get("result")).and_then(Value::as_str).map(|t| js::trim(t).to_string()).unwrap_or_default();
    let failed = result.is_none_or(|r| js::truthy(r.get("is_error")));
    if failed || text.is_empty() {
        let why = [text.as_str(), js::trim(stderr)].into_iter().find(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| format!("the AI ended with code {code} and no answer"));
        return SideCallResult::Err { error: why, cost_usd: None };
    }
    if !schema {
        return SideCallResult::Ok { text, cost_usd: 0.0, model: model.to_string(), by: None };
    }
    match json_in(&text) {
        Some(j) => SideCallResult::Ok { text: j, cost_usd: 0.0, model: model.to_string(), by: None },
        None => SideCallResult::Err { error: "The answer wasn't the JSON asked for".into(), cost_usd: None },
    }
}

/// Makes the call through `p.start`, stopped after the call's timeout (default 90 s). Nothing is priced: these AIs
/// report no dollars.
pub fn side_run(p: &dyn Provider, i: SideCallInput) -> BoxFuture<'static, SideCallResult> {
    let setup = side_setup(&i);
    let _ = std::fs::create_dir_all(&setup.cwd);
    let model = i.model.clone().unwrap_or_else(|| p.id().to_string());
    let schema = i.json_schema.is_some();
    let handle = p.start(setup, RunWatch { on_event: Box::new(|_| {}), on_waiting: None, on_tasks: None, stall_ms: 0, on_stall: None });
    let timeout = Duration::from_millis(i.timeout_ms.unwrap_or(90_000));
    Box::pin(async move {
        let out = match tokio::time::timeout(timeout, handle.wait()).await {
            Ok(out) => out,
            Err(_) => {
                handle.stop();
                let _ = handle.wait().await;
                return SideCallResult::Err { error: format!("No answer within {} seconds", timeout.as_secs()), cost_usd: None };
            }
        };
        side_result(&out.events, out.code, &out.stderr, schema, &model)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_is_cut_out_of_the_answer() {
        assert_eq!(json_in("{\"a\":1}").as_deref(), Some("{\"a\":1}"));
        assert_eq!(json_in("Here:\n```json\n{\"a\": [1]}\n```").as_deref(), Some("{\"a\": [1]}"));
        assert_eq!(json_in("[1, 2] done").as_deref(), Some("[1, 2]"));
        assert_eq!(json_in("no json"), None);
    }

    #[test]
    fn the_last_answer_is_the_text() {
        let ok = [json!({ "type": "result", "result": "first" }), json!({ "type": "result", "result": " Short title \n" })];
        assert_eq!(side_result(&ok, 0, "", false, "codex"), SideCallResult::Ok { text: "Short title".into(), cost_usd: 0.0, model: "codex".into(), by: None });
        let schema = [json!({ "type": "result", "result": "```json\n{\"ok\":true}\n```" })];
        assert!(matches!(side_result(&schema, 0, "", true, "m"), SideCallResult::Ok { text, .. } if text == "{\"ok\":true}"));
        let err = [json!({ "type": "result", "is_error": true, "result": "quota" })];
        assert_eq!(side_result(&err, 1, "", false, "m"), SideCallResult::Err { error: "quota".into(), cost_usd: None });
        assert!(matches!(side_result(&[], 1, "not signed in", false, "m"), SideCallResult::Err { error, .. } if error == "not signed in"));
    }

    #[test]
    fn a_side_run_is_read_only_without_tools() {
        let s = side_setup(&SideCallInput { prompt: "p".into(), system: "s".into(), json_schema: Some(json!({ "type": "object" })), ..Default::default() });
        assert!(s.no_edit && s.no_commands && s.tools.is_none());
        assert_eq!(s.instructions.as_deref(), Some("s"));
        assert!(s.prompt.unwrap().contains("\"type\":\"object\""));
    }
}

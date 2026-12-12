//! Claude's chat history: its transcripts under `<config>/projects/<project>/<session>.jsonl` (and what Claude Code
//! writes next to them: `<session>/subagents/agent-<id>.jsonl`, workflow runs) turned into the board's common chat
//! format (`provider::history`).
//!
//! - `parser.rs`: one transcript, fed as it grows, into a `Parsed` (`SessionParser`, Bun's `session-parser.ts`).
//! - `subagents.rs`, `workflows.rs`: the Agent (Task) and Workflow tools' own transcripts, merged into their rows.
//! - `tooldetail.rs`: one tool call in full; `huddle.rs`: a huddle helper's transcript as steps.
//! - `files.rs`: where Claude keeps transcripts.
//!
//! The board's own meaning of text and tool calls (prompt markers, cards, mockups, setup blocks) is shared and lives in
//! `sessions/` (`markers`, `cards`, `text`); the parser calls it on Claude's text and `tool_use` blocks.

pub mod files;
pub mod huddle;
pub mod parser;
pub mod subagents;
pub mod tooldetail;
pub mod workflows;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use super::install::encode_project_dir;
use crate::provider::history::{ChatHistory, HelperSteps, HistoryFiles, HistoryReader, Obj, Parsed};
use crate::sessions::js;
use parser::SessionParser;
use subagents::SubagentCache;
use workflows::WorkflowCache;

/// Claude's transcripts under `~/.claude/projects` (or `CLAUDE_CONFIG_DIR`).
pub struct ClaudeHistory;

impl ChatHistory for ClaudeHistory {
    fn transcript(&self, id: &str) -> Option<PathBuf> {
        files::find_session_file(&files::projects_dir(None), id)
    }

    fn files(&self, folder: Option<&Path>) -> Arc<dyn HistoryFiles> {
        let projects = folder.map(Path::to_path_buf).unwrap_or_else(|| files::projects_dir(None));
        Arc::new(ClaudeFiles::new(&projects))
    }
}

/// The code that turns a transcript into the chat format: its hash goes into the saved summaries' tag.
const CODE: [&str; 4] = [include_str!("parser.rs"), include_str!("subagents.rs"), include_str!("workflows.rs"), include_str!("mod.rs")];

/// One Claude projects folder, with the sub-agent and workflow files read so far (each read again only when it
/// changed).
pub struct ClaudeFiles {
    projects: PathBuf,
    agents: SubagentCache,
    workflows: WorkflowCache,
}

impl ClaudeFiles {
    pub fn new(projects: &Path) -> Self {
        ClaudeFiles { projects: projects.to_path_buf(), agents: SubagentCache::new(), workflows: WorkflowCache::new() }
    }

    fn workflow_run(&self, file: Option<&Path>, w: &Obj) -> Option<Value> {
        let run = w.get("runId").and_then(Value::as_str).filter(|r| !r.is_empty())?;
        self.workflows.load(file?, run)
    }
}

impl HistoryReader for SessionParser {
    fn feed(&mut self, bytes: &[u8]) {
        SessionParser::feed(self, bytes)
    }

    fn result(&mut self) -> Arc<Parsed> {
        SessionParser::result(self)
    }
}

impl HistoryFiles for ClaudeFiles {
    fn root(&self) -> &Path {
        &self.projects
    }

    fn scan(&self) -> HashMap<String, PathBuf> {
        files::scan_session_files(&self.projects)
    }

    /// `<project>/<session>.jsonl` is the transcript; `<project>/<session>/...` its sub-agents and workflows.
    fn changed(&self, parts: &[String]) -> Option<(String, bool)> {
        // A project folder itself: nothing in it to look at yet (its files come as their own events).
        if parts.len() < 2 {
            return None;
        }
        let own = parts.len() == 2 && parts[1].ends_with(".jsonl");
        let session_id = if own { parts[1][..parts[1].len() - 6].to_string() } else { parts[1].clone() };
        (!session_id.is_empty()).then_some((session_id, own))
    }

    fn reader(&self) -> Box<dyn HistoryReader> {
        Box::new(SessionParser::new())
    }

    fn code(&self) -> &'static [&'static str] {
        &CODE
    }

    fn side_version(&self, file: &Path) -> String {
        let agents = self.agents.version(file);
        let wf = self.workflows.version(file);
        format!("{}{}", if agents.is_empty() { String::new() } else { format!("|{agents}") }, if wf.is_empty() { String::new() } else { format!("|w{wf}") })
    }

    fn merge_key(&self, file: &Path, p: &Parsed) -> Option<String> {
        let (has_agents, has_workflows) = (p.has("agent"), p.has("workflow"));
        if !has_agents && !has_workflows {
            return None;
        }
        Some(format!(
            "{}|{}",
            if has_agents { self.agents.version(file) } else { String::new() },
            if has_workflows { self.workflows.version(file) } else { String::new() }
        ))
    }

    fn merge(&self, file: &Path, p: &Parsed) -> Vec<Value> {
        let transcripts = if p.has("agent") { self.agents.load(file) } else { HashMap::new() };
        p.entries
            .iter()
            .map(|e| {
                let mut e = e.clone();
                let Some(o) = e.as_object_mut() else { return e };
                if let Some(a) = o.get("agent").and_then(Value::as_object) {
                    let id = a.get("toolUseId").and_then(Value::as_str).unwrap_or("");
                    let merged = subagents::with_transcript(a, transcripts.get(id));
                    o.insert("agent".into(), Value::Object(merged));
                } else if let Some(w) = o.get("workflow").and_then(Value::as_object) {
                    let run = self.workflow_run(Some(file), w);
                    let merged = workflows::with_run(w, run.as_ref(), None);
                    o.insert("workflow".into(), Value::Object(merged));
                }
                e
            })
            .collect()
    }

    fn tool_detail(&self, file: &Path, tool_use_id: &str) -> Option<Value> {
        let mut all = vec![file.to_path_buf()];
        all.extend(subagents::subagent_files(file));
        tooldetail::find_tool_detail_in(&all, tool_use_id)
    }

    fn tool_outputs(&self, file: &Path) -> Option<HashMap<String, String>> {
        std::fs::read(file).ok().map(|b| tooldetail::tool_outputs(&String::from_utf8_lossy(&b)))
    }

    fn workflow_script(&self, file: Option<&Path>, w: &Obj) -> Option<String> {
        workflows::workflow_script(w, self.workflow_run(file, w).as_ref())
    }

    fn workflow_agent(&self, file: Option<&Path>, view: &Obj, agent_id: &str) -> Option<Value> {
        workflows::workflow_agent_detail(view, self.workflow_run(file, view).as_ref(), agent_id)
    }

    fn recent(&self, project_path: &str, limit: usize) -> Vec<Obj> {
        list_sessions(&self.projects, project_path, limit)
    }

    fn helper_steps(&self, raw: &str) -> HelperSteps {
        huddle::parse_huddle_session(raw)
    }
}

/// `promptText`: the first prompt as a one-line preview.
fn prompt_text(content: &Value) -> Option<String> {
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|c| if c.get("type").and_then(Value::as_str) == Some("text") { js::string_or_empty(c.get("text")) } else { String::new() }).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    };
    let t = js::trim(&text);
    if t.is_empty() || t.starts_with('<') || ["Base directory for this skill", "Caveat:", "[Request interrupted"].iter().any(|p| t.starts_with(p)) {
        return None;
    }
    Some(js::cut16(&js::squash_spaces(t), 160).to_string())
}

/// `listSessions`: the sessions in the project folder's transcripts folder, most recently active first.
pub fn list_sessions(projects: &Path, project_path: &str, limit: usize) -> Vec<Obj> {
    let dir = projects.join(encode_project_dir(project_path));
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut files: Vec<(String, std::path::PathBuf, f64)> = Vec::new();
    for e in rd.flatten() {
        let Ok(name) = e.file_name().into_string() else { continue };
        let Some(id) = name.strip_suffix(".jsonl") else { continue };
        // Bun's statSync throws on a file gone meanwhile, and the whole list is empty then.
        let Ok(m) = std::fs::metadata(e.path()) else { return Vec::new() };
        files.push((id.to_string(), e.path(), subagents::mtime_ms(&m).trunc()));
    }
    files.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    files
        .into_iter()
        .take(limit)
        .map(|(id, file, mtime)| {
            let (mut title, mut ai, mut first): (Option<String>, Option<String>, Option<String>) = (None, None, None);
            let raw = std::fs::read(&file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
            for line in raw.split('\n') {
                if line.is_empty() {
                    continue;
                }
                let is_title = line.contains("\"custom-title\"") || line.contains("\"ai-title\"");
                if !is_title && (first.is_some() || !line.contains("\"user\"")) {
                    continue;
                }
                let Ok(ev) = serde_json::from_str::<Value>(line) else { continue };
                let ty = ev.get("type").and_then(Value::as_str);
                if ty == Some("custom-title") && ev.get("customTitle").is_some_and(Value::is_string) {
                    title = ev["customTitle"].as_str().map(str::to_string);
                } else if ty == Some("ai-title") && ev.get("aiTitle").is_some_and(Value::is_string) {
                    ai = ev["aiTitle"].as_str().map(str::to_string);
                } else if first.is_none() && ty == Some("user") && ev.get("message").and_then(|m| m.get("role")).and_then(Value::as_str) == Some("user") {
                    first = prompt_text(ev["message"].get("content").unwrap_or(&Value::Null));
                }
            }
            let mut o = Obj::new();
            o.insert("id".into(), Value::String(id));
            o.insert("title".into(), title.or(ai).map(Value::String).unwrap_or(Value::Null));
            o.insert("firstPrompt".into(), first.map(Value::String).unwrap_or(Value::Null));
            o.insert("lastActive".into(), Value::String(ckanban_core::time::iso(mtime)));
            o
        })
        .collect()
}


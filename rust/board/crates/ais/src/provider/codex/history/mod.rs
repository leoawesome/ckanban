//! Codex's chat history: its rollout files (`files.rs`) turned into the board's common chat format
//! (`provider::history`) by `parser.rs`. Codex has no sub-agent transcripts, workflows or huddle helpers on the board,
//! so those parts answer empty.

pub mod files;
pub mod parser;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use crate::provider::history::{ChatHistory, HelperSteps, HistoryFiles, HistoryReader, Obj, Parsed};
use crate::sessions::js;
use parser::RolloutParser;

/// Same cap as Claude's tool detail (UTF-16 units).
const TOOL_OUTPUT_MAX: usize = 8000;
/// Same cap as Claude's tool outputs for chat search.
const SEARCH_OUTPUT_MAX: usize = 20_000;
/// How many of the newest day folders `recent` looks in.
const RECENT_DAYS: usize = 31;

/// Codex's rollout files under `~/.codex/sessions` (or `CODEX_HOME`).
pub struct CodexHistory;

impl ChatHistory for CodexHistory {
    fn transcript(&self, id: &str) -> Option<PathBuf> {
        files::find_rollout(&files::sessions_dir(), id)
    }

    fn files(&self, folder: Option<&Path>) -> Arc<dyn HistoryFiles> {
        Arc::new(CodexFiles::new(folder.map(Path::to_path_buf).unwrap_or_else(files::sessions_dir)))
    }
}

/// The code that turns a rollout into the chat format: its hash goes into the saved summaries' tag.
const CODE: [&str; 3] = [include_str!("parser.rs"), include_str!("mod.rs"), crate::provider::clean::CLEAN_SRC];

/// One Codex sessions folder.
pub struct CodexFiles {
    sessions: PathBuf,
}

impl CodexFiles {
    pub fn new(sessions: PathBuf) -> Self {
        CodexFiles { sessions }
    }
}

impl HistoryReader for RolloutParser {
    fn feed(&mut self, bytes: &[u8]) {
        RolloutParser::feed(self, bytes)
    }

    fn result(&mut self) -> Arc<Parsed> {
        RolloutParser::result(self)
    }
}

/// The completed items of a rollout, with the line's time (only lines that may hold `needle`).
fn items<'a>(raw: &'a str, needle: &'a str) -> impl Iterator<Item = Value> + 'a {
    raw.split('\n').filter(move |l| l.contains("item_completed") && l.contains(needle)).filter_map(|l| {
        let ev: Value = serde_json::from_str(l).ok()?;
        (js::at(&ev, &["payload", "type"]).and_then(Value::as_str) == Some("item_completed")).then(|| js::at(&ev, &["payload", "item"]).cloned()).flatten()
    })
}

fn read(file: &Path) -> Option<String> {
    std::fs::read(file).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// The first prompt as a one-line preview (the board's own instructions and Codex's context left out).
fn prompt_text(item: &Value) -> Option<String> {
    let u = crate::sessions::markers::user_text(item.get("content")?)?;
    let t = js::trim(&u.text);
    (u.kind == "text" && !t.is_empty()).then(|| js::cut16(&js::squash_spaces(t), 160).to_string())
}

impl HistoryFiles for CodexFiles {
    fn root(&self) -> &Path {
        &self.sessions
    }

    /// Only the threads of the last days: the sessions folder holds every Codex conversation on the Mac and is never
    /// walked; older threads are found by id (`find`).
    fn scan(&self) -> HashMap<String, PathBuf> {
        files::recent_rollouts(&self.sessions, ckanban_core::time::now_ms() as i64)
    }

    fn find(&self, id: &str) -> Option<PathBuf> {
        files::find_rollout(&self.sessions, id)
    }

    /// `YYYY/MM/DD/rollout-<time>-<id>.jsonl`; nothing sits next to a rollout.
    fn changed(&self, parts: &[String]) -> Option<(String, bool)> {
        if parts.len() != 4 {
            return None;
        }
        files::thread_id_of(&parts[3]).map(|id| (id.to_string(), true))
    }

    fn reader(&self) -> Box<dyn HistoryReader> {
        Box::new(RolloutParser::in_folder(self.sessions.clone()))
    }

    fn code(&self) -> &'static [&'static str] {
        &CODE
    }

    fn side_version(&self, _file: &Path) -> String {
        String::new()
    }

    fn merge_key(&self, _file: &Path, _p: &Parsed) -> Option<String> {
        None
    }

    fn merge(&self, _file: &Path, p: &Parsed) -> Vec<Value> {
        (*p.entries).clone()
    }

    fn tool_detail(&self, file: &Path, tool_use_id: &str) -> Option<Value> {
        let raw = read(file)?;
        // `<item id>:<n>` is the n-th file of one change.
        let item_id = tool_use_id.split(':').next().unwrap_or(tool_use_id);
        let needle = serde_json::to_string(item_id).unwrap_or_default();
        let item = items(&raw, &needle).find(|i| i.get("id").and_then(Value::as_str) == Some(item_id))?;
        let c = parser::calls(&item).into_iter().find(|c| c.id == tool_use_id)?;
        let truncated = js::len16(&c.output) > TOOL_OUTPUT_MAX;
        let output = if truncated { js::cut16(&c.output, TOOL_OUTPUT_MAX).to_string() } else { c.output };
        Some(json!({ "id": c.id, "name": c.name, "input": ckanban_core::jsnum::normalize(c.input), "output": output, "isError": c.error, "truncated": truncated }))
    }

    fn tool_outputs(&self, file: &Path) -> Option<HashMap<String, String>> {
        let raw = read(file)?;
        let mut out = HashMap::new();
        for item in items(&raw, "") {
            for c in parser::calls(&item) {
                let text = if js::len16(&c.output) > SEARCH_OUTPUT_MAX { js::cut16(&c.output, SEARCH_OUTPUT_MAX).to_string() } else { c.output };
                out.insert(c.id, text);
            }
        }
        Some(out)
    }

    fn workflow_script(&self, _file: Option<&Path>, _workflow: &Obj) -> Option<String> {
        None
    }

    fn workflow_agent(&self, _file: Option<&Path>, _view: &Obj, _agent_id: &str) -> Option<Value> {
        None
    }

    /// The threads started in `project_path`, newest first: only the newest day folders are looked in, and only each
    /// file's first lines read.
    fn recent(&self, project_path: &str, limit: usize) -> Vec<Obj> {
        let mut found: Vec<(f64, Obj)> = Vec::new();
        for dir in files::newest_day_dirs(&self.sessions, RECENT_DAYS) {
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let Ok(name) = e.file_name().into_string() else { continue };
                let Some(id) = files::thread_id_of(&name) else { continue };
                let head = files::head_lines(&e.path(), 60);
                let meta: Option<Value> = head.first().and_then(|l| serde_json::from_str(l).ok());
                if meta.as_ref().and_then(|m| js::at(m, &["payload", "cwd"])).and_then(Value::as_str) != Some(project_path) {
                    continue;
                }
                let first = head.iter().filter(|l| l.contains("UserMessage")).find_map(|l| {
                    let ev: Value = serde_json::from_str(l).ok()?;
                    let item = js::at(&ev, &["payload", "item"])?;
                    (item.get("type").and_then(Value::as_str) == Some("UserMessage")).then(|| prompt_text(item)).flatten()
                });
                let mtime = e.metadata().map(|m| crate::sessions::cache::mtime_ms(&m).trunc()).unwrap_or(0.0);
                let mut o = Obj::new();
                o.insert("id".into(), json!(id));
                o.insert("title".into(), Value::Null);
                o.insert("firstPrompt".into(), first.map(Value::String).unwrap_or(Value::Null));
                o.insert("lastActive".into(), json!(ckanban_core::time::iso(mtime)));
                found.push((mtime, o));
            }
            if found.len() >= limit {
                break;
            }
        }
        found.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        found.into_iter().take(limit).map(|(_, o)| o).collect()
    }

    fn helper_steps(&self, _raw: &str) -> HelperSteps {
        HelperSteps::default()
    }
}

#[cfg(test)]
mod tests;

//! Chat history (piece 5): a provider's stored conversations, turned into the board's common chat format.
//!
//! The shared code in `sessions/` (the cache of parsed conversations, the card summaries, the watcher and its change
//! feed, the chat routes and chat search) works only on what this file defines: it never reads a provider's files.
//! A provider gives a `HistoryFiles` for its conversations folder; that turns each conversation into a `Parsed` through
//! a `HistoryReader` fed the file's new bytes (incremental: the cache keeps the read offset and feeds only what the file
//! gained), finds conversations, and reads what sits next to them (sub-agents, workflows, one tool call in full).
//!
//! Every method here is blocking (stats, reads, parses): callers run them in `spawn_blocking`.
//!
//! # The common chat format
//!
//! A conversation is a `Parsed`: a title, `entries` (the chat rows, oldest first), the artifacts it published, its
//! last message, what it left open (`pending`), and `cache` (how cold the conversation is; null when the provider
//! can't tell). Each entry is a JSON object, the shape the web UI gets:
//!
//! - always: `uuid` (unique in the conversation), `at` (ISO time; the conversation's last known time when an item has
//!   none), `role` (`user` | `assistant`), `kind` (`text`, `tool`, `agent`, `workflow`, `board`: the board's own
//!   note), `text`.
//! - optional, set only when they apply: `toolUseId` (a `tool` row: the call's id for the tool route), `agent` (a
//!   helper agent: `toolUseId`, `description`, `type`, `background`, `status`, `startedAt`, `endedAt`, `updatedAt`,
//!   `steps`, `stepCount`, `current`, `result`, `error`), `workflow` (a scripted run of many agents), `command`,
//!   `commandOutput`, `peer`, `huddleId`, `setup`, `wake`, `rewind` and the board's own cards (questions, proposals...).
//!
//! No optional key is required: a provider without sub-agents, workflows, rewind or slash commands never sets them.
//! Codex's items (`codex/history/parser.rs`, read from the rollout file's `item_completed` lines) fit as:
//! - `UserMessage`: a `user` entry (`text`, or `board` for the board's own prompts, read by
//!   `sessions::markers::user_text` as for Claude); no `rewind` (Claude-only).
//! - `AgentMessage` (commentary and final answer alike): an `assistant` `text` entry; board blocks in its text are read
//!   by `sessions::markers` as for Claude.
//! - `Reasoning`: no entry (Claude's thinking blocks aren't shown in the chat either).
//! - `CommandExecution`, `FileChange`, `McpToolCall` (and any other step, named by its kind): an `assistant` `tool`
//!   entry with `toolUseId` = the item id, labelled with Claude's tool names so the chat draws them the same way
//!   (`Bash: <command>`, `Write: <path>` for a new file, `MultiEdit: <path>` for a changed one, one row per file,
//!   `mcp__<server>__<tool>`); `error` when it failed. `tool_detail` gives its full input and output. A board tool's
//!   call (`mcpToolCall` of the `ckanban` server) becomes its card through `sessions::markers::card_entry`.
//!
//! Several providers' folders are read as one through `Combined` (`provider::all_chat_files`): the board's session
//! cache finds a conversation in the main folder's scan or, failing that, through `HistoryFiles::find` (Codex: from
//! the thread id's day folder, without walking the sessions tree), and the change feed watches every `roots` folder.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value};

/// A JS-like object: keys in insertion order.
pub type Obj = Map<String, Value>;

/// One conversation in the common chat format (see the module docs).
#[derive(Debug, Clone, Default)]
pub struct Parsed {
    pub title: Value,
    pub entries: Arc<Vec<Value>>,
    pub artifacts: Vec<Value>,
    pub last_message: Value,
    /// `pendingSince`: openQuestions, openForm, openAsk?, openFormId?, openFormAt?, openFormRow?, pendingProposal, pendingProposalId?, smallJob?, replies?, pendingTeammates,
    /// pendingSquads, pendingAutomations, pendingKeys, pendingConnects, pendingScheduleDeletes, pendingHelperRules.
    pub pending: Obj,
    pub cache: Value,
}

impl Parsed {
    /// The whole `ParsedSession` as Bun's object (for fixtures and tests).
    pub fn to_json(&self) -> Value {
        let mut o = Obj::new();
        o.insert("title".into(), self.title.clone());
        o.insert("entries".into(), Value::Array((*self.entries).clone()));
        o.insert("artifacts".into(), Value::Array(self.artifacts.clone()));
        o.insert("lastMessage".into(), self.last_message.clone());
        for (k, v) in &self.pending {
            o.insert(k.clone(), v.clone());
        }
        o.insert("cache".into(), self.cache.clone());
        Value::Object(o)
    }

    /// Whether any entry has this key (`agent`, `workflow`).
    pub fn has(&self, key: &str) -> bool {
        self.entries.iter().any(|e| e.get(key).is_some())
    }
}

/// A huddle helper's conversation as the Huddle tab's viewer shows it: its steps (`i`, `kind`, `text`, `at`,
/// `pending`...), when it started and its last step's time.
#[derive(Default, Clone)]
pub struct HelperSteps {
    pub steps: Vec<Map<String, Value>>,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
}

/// Turns one conversation file into the common format as it grows. Feeding the file in pieces gives the same result as
/// feeding it whole; a half-written last line waits for the rest.
pub trait HistoryReader: Send {
    fn feed(&mut self, bytes: &[u8]);
    /// The conversation so far (cheap when nothing was fed since the last call).
    fn result(&mut self) -> Arc<Parsed>;
}

/// One provider's conversations folder. Blocking: call from `spawn_blocking`.
pub trait HistoryFiles: Send + Sync {
    /// The folder the change feed watches.
    fn root(&self) -> &Path;
    /// Every conversation file under the folder, by conversation id (a provider whose folder grows without bound may
    /// list only its recent files and find the rest with `find`).
    fn scan(&self) -> HashMap<String, PathBuf>;
    /// A conversation's file from its id alone, without a folder walk (Codex: the date folder its thread id names).
    /// None: not there, or the provider finds files only through `scan`.
    fn find(&self, _id: &str) -> Option<PathBuf> {
        None
    }
    /// Every folder the change feed watches (`root` first).
    fn roots(&self) -> Vec<PathBuf> {
        vec![self.root().to_path_buf()]
    }
    /// `changed` for a path under one of `roots`.
    fn changed_under(&self, _root: &Path, parts: &[String]) -> Option<(String, bool)> {
        self.changed(parts)
    }
    /// Which conversation a changed path belongs to (its parts under `root`): its id, and whether the path is the
    /// conversation file itself (else something next to it, such as a sub-agent's file). None: nothing to look at.
    fn changed(&self, parts: &[String]) -> Option<(String, bool)>;
    /// A fresh reader for one conversation file.
    fn reader(&self) -> Box<dyn HistoryReader>;
    /// A fresh reader for this file (a folder of several providers' files picks the file's own provider).
    fn reader_for(&self, _file: &Path) -> Box<dyn HistoryReader> {
        self.reader()
    }
    /// The provider's parsing code, hashed into the saved summaries' tag so a parsing fix remakes them.
    fn code(&self) -> &'static [&'static str];
    /// A change marker for what sits next to the conversation file (empty when nothing does), added to its version.
    fn side_version(&self, file: &Path) -> String;
    /// When `p` has rows filled from files next to it (sub-agents, workflows): a key that changes when those files do.
    fn merge_key(&self, file: &Path, p: &Parsed) -> Option<String>;
    /// `p`'s entries with those rows filled in.
    fn merge(&self, file: &Path, p: &Parsed) -> Vec<Value>;
    /// One tool call in full: `{ id, name, input, output, isError, truncated }`.
    fn tool_detail(&self, file: &Path, tool_use_id: &str) -> Option<Value>;
    /// Every tool call's output by its id, for chat search with tool outputs (None: the file can't be read).
    fn tool_outputs(&self, file: &Path) -> Option<HashMap<String, String>>;
    /// A workflow row's script ("Show script"); `file` None when the conversation file is gone (the row may still
    /// carry it).
    fn workflow_script(&self, file: Option<&Path>, workflow: &Obj) -> Option<String>;
    /// One helper agent of a workflow row (`view`: the row as the chat shows it).
    fn workflow_agent(&self, file: Option<&Path>, view: &Obj, agent_id: &str) -> Option<Value>;
    /// The conversations started in a project folder, most recently active first (`id`, `title`, `firstPrompt`, `lastActive`).
    fn recent(&self, project_path: &str, limit: usize) -> Vec<Obj>;
    /// A huddle helper's conversation as steps.
    fn helper_steps(&self, raw: &str) -> HelperSteps;
}

/// Several providers' conversations folders as one (`provider::all_chat_files`): the first is the main one (its `root`,
/// `recent`, huddle helpers' steps); a conversation id is looked up in each in order, and everything about a file goes
/// to the provider whose folder holds it. Conversation ids are unique across providers (Claude's session ids and
/// Codex's thread ids are both UUIDs).
pub struct Combined {
    parts: Vec<Arc<dyn HistoryFiles>>,
    code: &'static [&'static str],
}

impl Combined {
    /// `parts`: the main folder first. Not empty.
    pub fn new(parts: Vec<Arc<dyn HistoryFiles>>) -> Self {
        assert!(!parts.is_empty(), "Combined needs a folder");
        // Made once per board (the sessions service): every provider's parsing code goes into the summaries' tag.
        let code: Vec<&'static str> = parts.iter().flat_map(|p| p.code().iter().copied()).collect();
        Combined { parts, code: Box::leak(code.into_boxed_slice()) }
    }

    fn main(&self) -> &Arc<dyn HistoryFiles> {
        &self.parts[0]
    }

    /// The provider whose folder holds `file` (the main one when none does).
    fn owner(&self, file: &Path) -> &Arc<dyn HistoryFiles> {
        self.parts.iter().find(|p| p.roots().iter().any(|r| file.starts_with(r))).unwrap_or(self.main())
    }
}

impl HistoryFiles for Combined {
    fn root(&self) -> &Path {
        self.main().root()
    }

    fn scan(&self) -> HashMap<String, PathBuf> {
        let mut all = HashMap::new();
        for p in self.parts.iter().rev() {
            all.extend(p.scan());
        }
        all
    }

    fn find(&self, id: &str) -> Option<PathBuf> {
        self.parts.iter().find_map(|p| p.find(id))
    }

    fn roots(&self) -> Vec<PathBuf> {
        self.parts.iter().flat_map(|p| p.roots()).collect()
    }

    fn changed(&self, parts: &[String]) -> Option<(String, bool)> {
        self.main().changed(parts)
    }

    fn changed_under(&self, root: &Path, parts: &[String]) -> Option<(String, bool)> {
        let p = self.parts.iter().find(|p| p.roots().iter().any(|r| r == root))?;
        p.changed_under(root, parts)
    }

    fn reader(&self) -> Box<dyn HistoryReader> {
        self.main().reader()
    }

    fn reader_for(&self, file: &Path) -> Box<dyn HistoryReader> {
        self.owner(file).reader_for(file)
    }

    fn code(&self) -> &'static [&'static str] {
        self.code
    }

    fn side_version(&self, file: &Path) -> String {
        self.owner(file).side_version(file)
    }

    fn merge_key(&self, file: &Path, p: &Parsed) -> Option<String> {
        self.owner(file).merge_key(file, p)
    }

    fn merge(&self, file: &Path, p: &Parsed) -> Vec<Value> {
        self.owner(file).merge(file, p)
    }

    fn tool_detail(&self, file: &Path, tool_use_id: &str) -> Option<Value> {
        self.owner(file).tool_detail(file, tool_use_id)
    }

    fn tool_outputs(&self, file: &Path) -> Option<HashMap<String, String>> {
        self.owner(file).tool_outputs(file)
    }

    fn workflow_script(&self, file: Option<&Path>, workflow: &Obj) -> Option<String> {
        file.map_or(self.main(), |f| self.owner(f)).workflow_script(file, workflow)
    }

    fn workflow_agent(&self, file: Option<&Path>, view: &Obj, agent_id: &str) -> Option<Value> {
        file.map_or(self.main(), |f| self.owner(f)).workflow_agent(file, view, agent_id)
    }

    fn recent(&self, project_path: &str, limit: usize) -> Vec<Obj> {
        self.main().recent(project_path, limit)
    }

    fn helper_steps(&self, raw: &str) -> HelperSteps {
        self.main().helper_steps(raw)
    }
}

/// Chat history: the provider's stored conversations.
pub trait ChatHistory: Send + Sync {
    /// The stored transcript of a conversation, if any. Blocking (looks on disk).
    fn transcript(&self, id: &str) -> Option<PathBuf>;
    /// Whether a chat guest's conversation is still there to resume; an AI may keep it in its ticket's folder (`ticket`:
    /// Grok). Blocking.
    fn guest_kept(&self, id: &str, _ticket: &Path) -> bool {
        self.transcript(id).is_some()
    }
    /// The conversations folder (`folder`, else the provider's own) for the chat view, cards and search.
    fn files(&self, folder: Option<&Path>) -> Arc<dyn HistoryFiles>;
}

// Helper steps' text (`huddles/session.rs` re-exports these).
/// Longest text step sent (`STEP_TEXT_MAX`); the transcript has the rest.
pub const STEP_TEXT_MAX: usize = 4000;
const OUT_MAX: usize = 140;
pub fn clip(s: &str, n: usize) -> String {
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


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
//! Codex's session items fit as:
//! - `userMessage`: a `user` entry (`text`, or `board` for the board's own prompts, read by
//!   `sessions::markers::user_text` as for Claude).
//! - `agentMessage`: an `assistant` `text` entry; board blocks in its text are read by `sessions::markers` as for
//!   Claude.
//! - `reasoning`: no entry (Claude's thinking blocks aren't shown in the chat either).
//! - `commandExecution`, `fileChange`, `mcpToolCall`: an `assistant` `tool` entry with a one-line label and
//!   `toolUseId` = the item id; `tool_detail` gives its full input and output. A board tool's call (`mcpToolCall` with
//!   the board server's tool name and arguments) becomes its card through `sessions::markers::card_entry`, given as
//!   `{name: "mcp__ckanban__<tool>", input}` (the name Claude gives it).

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
    /// `pendingSince`: openQuestions, openForm, openAsk?, openFormId?, pendingProposal, pendingProposalId?, pendingTeammates,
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
    /// Every conversation file under the folder, by conversation id.
    fn scan(&self) -> HashMap<String, PathBuf>;
    /// Which conversation a changed path belongs to (its parts under `root`): its id, and whether the path is the
    /// conversation file itself (else something next to it, such as a sub-agent's file). None: nothing to look at.
    fn changed(&self, parts: &[String]) -> Option<(String, bool)>;
    /// A fresh reader for one conversation file.
    fn reader(&self) -> Box<dyn HistoryReader>;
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

/// Chat history: the provider's stored conversations.
pub trait ChatHistory: Send + Sync {
    /// The stored transcript of a conversation, if any. Blocking (looks on disk).
    fn transcript(&self, id: &str) -> Option<PathBuf>;
    /// The conversations folder (`folder`, else the provider's own) for the chat view, cards and search.
    fn files(&self, folder: Option<&Path>) -> Arc<dyn HistoryFiles>;
}

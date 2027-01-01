//! Which AIs the user removed ("Your AIs" in Team, Defaults), for all boards: `<data>/ais.json`, `{ "removed": { "<ai>":
//! { "at", "instead" } } }`. An AI that isn't in there is in use, so a data folder from before this file keeps every AI.
//!
//! - One answer for the whole program (`removed`), from memory: lists, settings and runs ask it all the time. The server
//!   loads it once at its start (`load`) and writes it (`save`); the tool server and the command line ask the server.
//! - Until `load` nothing is removed (tests, and programs that only read old chats).
//! - `Guarded` is around every provider the board makes (`for_bin`, `Providers::new`): a removed AI starts no run, no
//!   short call and no copy, whoever asks. What only reads stays: old chats, whether it is installed, its models.
//! - A setting that still names a removed AI means the one that took over (`instead`, else the first in use).

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::future::BoxFuture;
use parking_lot::RwLock;
use serde_json::{Map, Value, json};

use super::clean::TextRules;
use super::run::{RunOutput, spawn_run};
use super::{CLAUDE, Capabilities, ChatHistory, CopyChat, LimitHit, MessageSpend, PROVIDER_IDS, Provider, RunHandle, RunSetup, RunWatch, Setup, provider_name};
use crate::runs::side_call::{SideCallInput, SideCallResult};

pub const FILE: &str = "ais.json";

#[derive(Default)]
struct State {
    file: Option<PathBuf>,
    /// The AI's id -> what is saved of its removal.
    removed: BTreeMap<String, Value>,
    /// The file is there but can't be read: what it says is unknown, so nothing is written over it.
    damaged: bool,
}

static STATE: RwLock<State> = RwLock::new(State { file: None, removed: BTreeMap::new(), damaged: false });

fn read(file: &Path) -> io::Result<BTreeMap<String, Value>> {
    let bytes = match std::fs::read(file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        b => b?,
    };
    let v: Value = serde_json::from_slice(&bytes)?;
    let list = v.get("removed").and_then(Value::as_object).ok_or_else(|| io::Error::other("no \"removed\" in it"))?;
    Ok(list.iter().filter(|(ai, _)| PROVIDER_IDS.contains(&ai.as_str())).map(|(ai, v)| (ai.clone(), v.clone())).collect())
}

/// Reads the list of the data folder `root`, once at the program's start. A damaged file counts as nothing removed (every
/// AI the user has keeps working) and is left alone. Blocking: one small file.
pub fn load(root: &Path) {
    let file = root.join(FILE);
    let got = read(&file);
    let mut s = STATE.write();
    s.damaged = got.is_err();
    if let Err(e) = &got {
        eprintln!("[ais] {} can't be read, so no AI counts as removed: {e}", file.display());
    }
    s.removed = got.unwrap_or_default();
    s.file = Some(file);
}

/// Saves that `ai` was removed (`Some`: `{ at, instead }`) or is in use again (`None`). The file first, then the memory.
/// Blocking.
pub fn save(ai: &str, removal: Option<Value>) -> io::Result<()> {
    let mut s = STATE.write();
    let Some(file) = s.file.clone() else { return Err(io::Error::other("the list of AIs isn't loaded")) };
    if s.damaged {
        return Err(io::Error::other(format!("{} is damaged. Repair or delete it, then restart the board", file.display())));
    }
    let mut next = s.removed.clone();
    match removal {
        Some(v) => next.insert(ai.to_string(), v),
        None => next.remove(ai),
    };
    if next != s.removed {
        let list: Map<String, Value> = next.clone().into_iter().collect();
        let text = serde_json::to_string_pretty(&json!({ "removed": list }))? + "\n";
        ckanban_core::atomic::atomic_write(&file, text)?;
        s.removed = next;
    }
    Ok(())
}

/// The user removed `ai`.
pub fn removed(ai: &str) -> bool {
    STATE.read().removed.contains_key(ai)
}

/// `refusal` for a program of its own that never loads the list (a command, the tool server): asks the file of the data
/// folder `root`. Blocking: one small file.
pub fn refusal_in(root: &Path, ai: &str) -> Option<String> {
    read(&root.join(FILE)).is_ok_and(|r| r.contains_key(ai)).then(|| refusal_words(ai))
}

/// The AIs in use, in the order lists show them.
pub fn in_use() -> Vec<&'static str> {
    let s = STATE.read();
    PROVIDER_IDS.into_iter().filter(|ai| !s.removed.contains_key(*ai)).collect()
}

/// "Gemini was removed from your AIs."
pub fn gone_words(ai: &str) -> String {
    format!("{} was removed from your AIs.", provider_name(ai))
}

/// Why nothing may be put on `ai` now; None while it is in use.
pub fn refusal(ai: &str) -> Option<String> {
    removed(ai).then(|| refusal_words(ai))
}

fn refusal_words(ai: &str) -> String {
    format!("{} Add it back in Team, Defaults, before you use it.", gone_words(ai))
}

/// The AI that stands where nothing (usable) is picked: Claude, or once Claude is removed the one that took over.
pub fn base() -> &'static str {
    let s = STATE.read();
    let Some(r) = s.removed.get(CLAUDE) else { return CLAUDE };
    let on = |ai: &&'static str| !s.removed.contains_key(*ai);
    let instead = r.get("instead").and_then(Value::as_str).and_then(|i| PROVIDER_IDS.into_iter().find(|ai| *ai == i));
    instead.filter(on).or_else(|| PROVIDER_IDS.into_iter().find(on)).unwrap_or(CLAUDE)
}

/// `p` behind the user's list (see the module).
pub fn guarded(p: Arc<dyn Provider>) -> Arc<dyn Provider> {
    Arc::new(Guarded(p))
}

struct Guarded(Arc<dyn Provider>);

impl Provider for Guarded {
    fn id(&self) -> &'static str {
        self.0.id()
    }
    fn routine_program(&self) -> Option<String> {
        if removed(self.id()) { None } else { self.0.routine_program() }
    }
    fn start(&self, setup: RunSetup, watch: RunWatch) -> RunHandle {
        match refusal(self.id()) {
            Some(why) => spawn_run(false, move |_| async move { RunOutput { code: 1, stderr: why, events: Vec::new() } }),
            None => self.0.start(setup, watch),
        }
    }
    fn fork(&self, from: &str, cwd: &Path) -> Result<String, String> {
        refusal(self.id()).map_or_else(|| self.0.fork(from, cwd), Err)
    }
    fn copy_conversation(&self, from: &str, from_cwd: &Path, to_cwd: &Path, before: Option<&str>) -> BoxFuture<'static, Result<String, String>> {
        match refusal(self.id()) {
            Some(why) => Box::pin(async move { Err(why) }),
            None => self.0.copy_conversation(from, from_cwd, to_cwd, before),
        }
    }
    fn side_call(&self, input: SideCallInput) -> BoxFuture<'static, SideCallResult> {
        match refusal(self.id()) {
            Some(error) => Box::pin(async move { SideCallResult::Err { error, cost_usd: None } }),
            None => self.0.side_call(input),
        }
    }

    // The rest only reads.
    fn capabilities(&self) -> Capabilities {
        self.0.capabilities()
    }
    fn setup(&self) -> BoxFuture<'static, Setup> {
        self.0.setup()
    }
    fn setup_hint(&self, error: &str) -> Option<&'static str> {
        self.0.setup_hint(error)
    }
    fn discard(&self, id: &str) {
        self.0.discard(id)
    }
    fn copy_chat(&self) -> CopyChat {
        self.0.copy_chat()
    }
    fn open_elsewhere(&self, id: &str, workdir: Option<&str>) -> BoxFuture<'static, bool> {
        self.0.open_elsewhere(id, workdir)
    }
    fn resume_command(&self, dir: &str, id: &str) -> Option<String> {
        self.0.resume_command(dir, id)
    }
    fn is_open_command(&self, line: &str, id: &str) -> bool {
        self.0.is_open_command(line, id)
    }
    fn text_rules(&self) -> &'static TextRules {
        self.0.text_rules()
    }
    fn final_text(&self, events: &[Value]) -> String {
        self.0.final_text(events)
    }
    fn turn_texts(&self, events: &[Value]) -> Vec<String> {
        self.0.turn_texts(events)
    }
    fn conversation_started(&self, events: &[Value]) -> bool {
        self.0.conversation_started(events)
    }
    fn conversation_id(&self, events: &[Value]) -> Option<String> {
        self.0.conversation_id(events)
    }
    fn message_spend(&self, event: &Value) -> Option<MessageSpend> {
        self.0.message_spend(event)
    }
    fn limit(&self, events: &[Value], stderr: &str) -> Option<LimitHit> {
        self.0.limit(events, stderr)
    }
    fn transient_error(&self, events: &[Value], stderr: &str) -> Option<String> {
        self.0.transient_error(events, stderr)
    }
    fn conversation_missing(&self, error: &str, events: &[Value]) -> bool {
        self.0.conversation_missing(error, events)
    }
    fn exit_words(&self, code: i32) -> String {
        self.0.exit_words(code)
    }
    fn missing_words(&self, id: &str) -> String {
        self.0.missing_words(id)
    }
    fn held_elsewhere(&self, error: &str) -> bool {
        self.0.held_elsewhere(error)
    }
    fn history(&self) -> &dyn ChatHistory {
        self.0.history()
    }
    fn usage(&self) -> Value {
        self.0.usage()
    }
    fn watch_usage(&self) {
        self.0.watch_usage()
    }
    fn want_usage(&self) {
        // Its meter isn't shown, so nobody asks it.
        if !removed(self.id()) {
            self.0.want_usage()
        }
    }
}

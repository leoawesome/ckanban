//! The Chat page: one ongoing chat per teammate, for all boards. The user tells a teammate what to do there, it
//! hands the work to tickets, and the board writes in the chat when one of them needs the user or is done. The contract
//! is `contracts/api.md`, "Chat page"; which file holds what is in this folder's README.
//!
//! The chats are the teammates' home chats (`runloop/src/quickchat/`) on one board, the chats' home: on a new
//! install the main teammate's own board (`team/own_board.rs`). On unless the user switched it off: then nothing here
//! writes, sends or runs.
//!
//! In the top crate because it needs the chats, the tickets, the alerts and the schedules. Those crates reach it only
//! through the hooks `rust/src/board_mode.rs` sets.

pub mod answers;
pub mod asked;
pub mod cards;
pub mod chats;
pub mod decide;
pub mod desk;
pub mod files;
pub mod handed;
pub mod lines;
pub mod news;
pub mod others;
pub mod questions;
pub mod remind;
pub mod routes;
pub mod rules;
pub mod search;
pub mod settings;
pub mod tickets;
pub mod trips;
pub mod wake;

use std::sync::Arc;

use parking_lot::Mutex;
use serde_json::{Value, json};

use ckanban_core::DataDir;
use lines::Lines;
use settings::Files;

/// A refusal: HTTP status and one plain sentence.
pub type Fail = (u16, String);

/// What the page works with: the board's own services.
pub struct Deps {
    pub core: Arc<crate::core::Core>,
    pub team: Arc<crate::team::Team>,
    pub chats: Arc<crate::quickchat::QuickChats>,
    pub schedules: Arc<crate::schedules::Schedules>,
    pub helper: Arc<crate::helper::Helper>,
    pub runs: Arc<crate::runloop::RunLoop>,
}

pub struct ChatPage {
    pub d: Deps,
    pub files: Files,
    pub lines: Lines,
    /// Around every read-change-write of a file here. Never held across an AI call.
    pub(crate) lock: Mutex<()>,
    // A fire takes the scheduler lock then the page lock. Never take those in reverse.
    reminder_press: Mutex<()>,
    pub(crate) watch: news::Watch,
    /// Which tickets each chat's reply of now passed an answer to.
    pub(crate) passed: Mutex<answers::Passed>,
    /// The saved questions an answer is on its way for (`questions.rs`). Taken after `lock`, never before it.
    pub(crate) answering: Mutex<std::collections::HashSet<String>>,
}

/// One teammate's chat: the board that is the chats' home, and the teammate's id.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Place {
    pub home: String,
    pub bot: String,
}

impl ChatPage {
    pub fn new(d: Deps) -> Arc<ChatPage> {
        let files = Files::new(&d.core.root);
        let lines = Lines::new(&d.core.root);
        Arc::new(ChatPage { d, files, lines, reminder_press: Default::default(), lock: Mutex::new(()), watch: Default::default(), passed: Default::default(), answering: Default::default() })
    }

    pub(crate) fn data(&self) -> DataDir {
        DataDir::new(self.d.core.root.clone())
    }

    /// `chatpage.updated`: the teammate whose chat changed (a line, a seen mark), None for the settings.
    pub(crate) fn emit(&self, bot: Option<&str>) {
        self.d.core.bus.emit_json(json!({ "type": "chatpage.updated", "bot": bot }));
    }

    /// Every board in the user's order ("Less used" ones last), as `(slug, name)`.
    pub(crate) fn boards(&self) -> Vec<(String, String)> {
        let mut l = self.data().list_profiles().unwrap_or_default();
        l.sort_by_key(|p| p.record.get("lessUsed") == Some(&Value::Bool(true)));
        l.iter()
            .filter_map(|p| {
                let slug = p.slug()?.to_string();
                let name = p.record.str("name").filter(|n| !n.is_empty()).unwrap_or(&slug).to_string();
                Some((slug, name))
            })
            .collect()
    }

    /// Writes one line in a chat and tells the page. The one way in for news, reminders, hand-outs and "Saved".
    pub fn write_line(&self, at: &Place, line: lines::Line) -> Result<Value, String> {
        let v = {
            let _l = self.lock.lock();
            self.lines.add(at, line)?
        };
        self.emit(Some(&at.bot));
        Ok(v)
    }
}


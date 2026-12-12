//! `Sessions`: the R5 service in board mode. Holds the session cache, the conversations folder change feed, the watcher and
//! what the routes read tickets from; fills `api::SessionInfo` for the other modules.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;

use super::cache::{SUMMARIES_FILE, SessionCache, TextMask};
use super::chat_index::{ChatIndex, INDEX_DIR, Lister};
use super::feed::SessionFeed;
use super::ticket_files::{FileTickets, TicketSource};
use super::watcher::{Emit, Watcher, session_event};
use crate::api::{RunControl, SessionInfo, StandIn};
use crate::core::Core;
use crate::provider::HistoryFiles;

/// How often the watcher looks (Bun's 2 s).
pub const WATCH_EVERY: Duration = Duration::from_secs(2);

pub struct Sessions {
    /// The providers' conversations folders (Claude's `<config>/projects`, Codex's `~/.codex/sessions`): finds,
    /// reads and parses their files.
    pub files: Arc<dyn HistoryFiles>,
    pub cache: Arc<SessionCache>,
    pub tickets: Arc<dyn TicketSource>,
    pub feed: Arc<SessionFeed>,
    /// Every ticket's messages, for chat search (⌘K's "In chats").
    pub chat_index: Arc<ChatIndex>,
    /// Who runs what (R7a); "nothing running" until the run loop lands.
    pub runs: Mutex<Arc<dyn RunControl>>,
    watcher: Mutex<Option<Arc<Watcher>>>,
    /// The board's tickets and run state, for `chatReach`'s family and user-request rules (set at start).
    pub board: std::sync::OnceLock<Arc<crate::tickets::writer::Tickets>>,
}

impl Sessions {
    /// The service for the data folder `root`, with every provider's own conversations folder (Claude's from the
    /// environment, CLAUDE_CONFIG_DIR; Codex's, CODEX_HOME): a ticket's chat is read from whichever holds its
    /// conversation.
    pub fn new(root: &Path, mask: TextMask) -> Arc<Self> {
        Self::with_files(root, crate::provider::all_chat_files(), mask)
    }

    /// The same with the conversations in `folder`.
    pub fn with(root: &Path, folder: &Path, mask: TextMask) -> Arc<Self> {
        Self::with_files(root, crate::provider::claude_files(Some(folder)), mask)
    }

    fn with_files(root: &Path, files: Arc<dyn HistoryFiles>, mask: TextMask) -> Arc<Self> {
        let cache = SessionCache::with_files(files.clone(), Some(root.join(SUMMARIES_FILE)), Arc::new(ckanban_core::time::now_ms), mask);
        let feed = SessionFeed::new(files.clone());
        let chat_index = ChatIndex::new(files.clone(), cache.clone(), Some(root.join(INDEX_DIR)));
        Arc::new(Sessions {
            files,
            chat_index,
            cache,
            tickets: FileTickets::new(ckanban_core::DataDir::new(root)),
            feed,
            runs: Mutex::new(Arc::new(StandIn)),
            board: std::sync::OnceLock::new(),
            watcher: Mutex::new(None),
        })
    }

    pub fn runs(&self) -> Arc<dyn RunControl> {
        self.runs.lock().clone()
    }

    /// A ticket was written: the watcher looks at its session in the next pass.
    pub fn ticket_changed(&self, slug: &str, id: &str) {
        if let Some(w) = self.watcher.lock().as_ref() {
            w.ticket_changed(slug, id);
        }
    }

    /// Starts the change feed and the watcher (`session.updated` on the core's bus); both stop with the core, and the
    /// summaries file is written then.
    pub fn start(self: &Arc<Self>, core: &Arc<Core>) {
        *self.runs.lock() = core.services.runs.clone();
        self.cache.follow(&self.feed);
        if !self.feed.start() {
            eprintln!("[board] session feed: can't watch Claude's projects folder; looking at every ticket every 2 s");
        }
        let bus = core.bus.clone();
        let emit: Emit = Arc::new(move |slug, id, s| bus.emit_json(session_event(slug, id, s)));
        let w = Watcher::new(self.cache.clone(), self.tickets.clone(), Some(self.feed.clone()), emit, Arc::new(ckanban_core::time::now_ms));
        *self.watcher.lock() = Some(w.clone());
        let me_feed = self.feed.clone();
        let task = tokio::spawn(async move {
            let mut every = tokio::time::interval(WATCH_EVERY);
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                every.tick().await;
                let (w, feed) = (w.clone(), me_feed.clone());
                // One tick at a time: the next waits until this one's pass is done.
                let pass = move || {
                    feed.rewatch();
                    w.tick()
                };
                if tokio::task::spawn_blocking(pass).await.is_err() {
                    eprintln!("[board] session watcher: a pass failed");
                }
            }
        });
        let index_task = self.start_chat_index();
        let me = self.clone();
        core.on_stop("session watcher", move || {
            task.abort();
            index_task.abort();
            me.feed.stop();
            me.cache.flush_summaries();
        });
    }
}

impl Sessions {
    /// Every board's tickets from the board's store, for the chat search index (None until the board is up).
    fn chat_lister(&self) -> Option<Lister> {
        let board = self.board.get()?.clone();
        let source = self.tickets.clone();
        Some(Arc::new(move || source.boards().into_iter().map(|b| {
            let l = board.list(&b);
            (b, l.tickets.clone())
        }).collect()))
    }

    /// The summary of a ticket's session whose own file is gone, from its run log (announced when it changed).
    pub fn poll_log_now(&self, slug: &str, id: &str, sid: &str) {
        let w = self.watcher.lock().clone();
        if let Some(w) = w {
            w.poll_log(slug, id, sid, true, format!("{slug}/{id}"), Some(true));
        }
    }

    /// A search before the first pass (just after a start): that pass starts now on its own thread, not 15 s later.
    pub fn chat_index_kick(&self) {
        if !self.chat_index.indexing() || self.chat_index.busy() {
            return;
        }
        let Some(list) = self.chat_lister() else { return };
        let ix = self.chat_index.clone();
        std::thread::spawn(move || ix.pass(&list));
    }

    /// Keeps the chat search index up to date: a pass every CHAT_INDEX_EVERY on a blocking thread, the first a little
    /// after the start so it doesn't slow the first page.
    fn start_chat_index(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(CHAT_INDEX_FIRST).await;
            let mut every = tokio::time::interval(CHAT_INDEX_EVERY);
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                every.tick().await;
                let Some(list) = me.chat_lister() else { continue };
                let ix = me.chat_index.clone();
                if tokio::task::spawn_blocking(move || ix.pass(&list)).await.is_err() {
                    eprintln!("[board] chat search index: a pass failed");
                }
            }
        })
    }
}

/// How soon after the start the chat search index's first pass runs, and how often the next ones do.
const CHAT_INDEX_FIRST: Duration = Duration::from_secs(15);
const CHAT_INDEX_EVERY: Duration = Duration::from_secs(30);

impl SessionInfo for Sessions {
    /// The summary the watcher last made or announced (no file read here: callers may be on the async runtime).
    fn summary(&self, session_id: &str) -> Option<Value> {
        let w = self.watcher.lock().clone()?;
        w.known.lock().get(session_id).map(|(_, s)| s.clone())
    }

    fn summary_now(&self, session_id: &str) -> Option<Value> {
        self.summary(session_id).or_else(|| self.cache.summary(session_id))
    }

    fn version(&self, session_id: &str) -> Option<String> {
        let w = self.watcher.lock().clone()?;
        w.known.lock().get(session_id).map(|(v, _)| v.clone())
    }

    fn refresh(&self, slug: &str, id: &str, session_id: &str) {
        // Its own statement: the guard must not live through the transcript read below (every ticket write waits on it).
        let w = self.watcher.lock().clone();
        if let Some(w) = w {
            w.poll_one(slug, id, session_id, true, None);
        }
    }

    /// The parsed entries. Reads and parses the transcript: call it from a blocking thread.
    fn entries(&self, session_id: &str) -> Vec<Value> {
        self.cache.get(session_id).map(|p| (*p.entries).clone()).unwrap_or_default()
    }
}

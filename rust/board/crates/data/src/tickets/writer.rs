//! The board's ticket writes (plan 2.2): the writing half of `Store` (`createTicket`, `updateTicket`, `deleteTicket`,
//! `addComment` in `src/core/store.ts`) and the board calls on top of it (`createTicket`, `updateTicket`,
//! `deleteTicket`, `moveTicket`, `patch`, `addComment` in `src/board/`). The only code that writes `ticket.md` in
//! board mode.
//!
//! Each write takes the board's write lock, writes the file (atomic, Bun's bytes through `ckanban_core::ticket`),
//! puts the ticket in the index's listing (`Index::saved`) and sends `ticket.updated` or `ticket.deleted`, in that
//! order, so the file order is the order of the listing and of the events. Blocking: call from a blocking thread.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ckanban_core::atomic::new_id;
use ckanban_core::jsnum::truthy;
use ckanban_core::layout::new_ticket_id;
use ckanban_core::ticket::{self as tfile, NewTicket, Ticket};
use ckanban_core::time::{iso, now_ms};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};

/// `create_with` input: the model and effort the call itself named for a task (not the ones its teammate brought).
/// Never written; a repeated call is the same task only when they match.
pub(super) const PICKED: &str = "picked";
/// The key of `create`'s input holding fields written onto the new ticket as they are (`NewTicket::extra`): set only
/// by in-process callers such as a schedule's fire.
pub const EXTRA_FIELDS: &str = "_extraFields";

use super::hooks::{BoardHooks, NoHooks};
use super::norm::{normalize_needs, normalize_tags};
use crate::api::RunControl;
use crate::bus::Bus;
use crate::index::family::{feature_rows, main_of};
use crate::index::store::Index;
use crate::index::ticket::Tk;

/// The chat note when the user asks for one session with a move that doesn't start the work from Planning or Backlog.
pub const ONE_SESSION_NOT_STARTING: &str = "Couldn't run it as one session: it switches only when its work starts from Planning or Backlog.";

/// In `update`'s patch: the run answers a message the user typed, so its title may replace one the user gave before that time.
pub const TITLE_ASKED: &str = "titleAsked";

/// A refusal: the HTTP status and Bun's message.
pub type Refusal = (u16, String);

// Ignore bookkeeping writes during a reply. A changed plan (including a direct
// file edit) needs another approval. A different hasher after an upgrade safely
// expires the request. The nonce distinguishes approvals of identical text.
fn plan_revision(t: &Tk) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    (&t.id, &t.status, &t.title, &t.body).hash(&mut h);
    format!(":{:016x}", h.finish())
}

/// A ticket's AI settings. They can be saved while it works: the reply in progress keeps the ones it started with
/// (`runloop::board::RunSt::settings`), the next one starts with what is saved then.
pub const RUN_SETTINGS: [&str; 6] = ["provider", "model", "effort", "ultracode", "chrome", "browsers"];

/// Why another AI waits for the end of the work (`from` works, `to` was picked).
pub(super) fn working_ai_text(from: &str, to: &str) -> String {
    let (from, to) = (crate::provider::provider_name(from), crate::provider::provider_name(to));
    format!("{from} is working on this ticket right now: stop it first, then hand it to {to}. {to} starts a new chat from a summary of the finished work.")
}

pub fn bad(msg: impl Into<String>) -> Refusal {
    (400, msg.into())
}

/// `maskSaved`: the saved keys of this Mac hidden in a text about to be written.
pub type TextMask = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// `maskTicketText(slug, text)`: a ticket's title or body about to be written, with saved keys left out.
pub type BoardTextMask = Arc<dyn Fn(&str, &str) -> String + Send + Sync>;

type Written = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct Tickets {
    pub root: PathBuf,
    pub index: Arc<Index>,
    pub bus: Arc<Bus>,
    pub runs: Arc<dyn RunControl>,
    hooks: RwLock<Arc<dyn BoardHooks>>,
    mask: RwLock<TextMask>,
    ticket_mask: RwLock<Option<BoardTextMask>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    // Only during a start. Do not hold the write lock while stopping a chat or calling hooks.
    starting: Mutex<std::collections::HashSet<(String, String)>>,
    written: RwLock<Vec<Written>>,
    /// The board's teammates (`set_team`): the settings routes keep them in step, and `at_desk` asks them.
    team: std::sync::OnceLock<Arc<crate::team::Team>>,
    /// Tests: asked before each write to a ticket's folder, with the file; its error is the write's (a full disk).
    disk: std::sync::OnceLock<DiskCheck>,
    /// The Chat page's ear (`tickets/chat_page.rs`), set by the server.
    pub chat_page: std::sync::OnceLock<Arc<dyn super::chat_page::ChatPageHook>>,
}

/// A stand-in for a disk that refuses writes (`Tickets::stand_in_disk`).
pub type DiskCheck = Arc<dyn Fn(&std::path::Path) -> std::io::Result<()> + Send + Sync>;

/// What `Tickets::room` writes to see whether there is room: well over a run's end (its comment, the ticket's file).
const ROOM_BYTES: usize = 1 << 20;

pub fn now() -> String {
    iso(now_ms())
}

/// A new ticket's `createdAt`: now, but always after the last one this process handed out, so tickets made in the same
/// millisecond (a gather's new group, a plan's tasks, a quick script) still have distinct times and a family lists its
/// children oldest first (`Kids` sorts by `createdAt`; a tie fell back to board order, where the newest is on top).
fn created_ms() -> f64 {
    static LAST: Mutex<u64> = Mutex::new(0);
    let mut last = LAST.lock();
    *last = (now_ms() as u64).max(*last + 1);
    *last as f64
}

fn obj(t: &Ticket) -> Map<String, Value> {
    match t.to_json() {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

impl Tickets {
    pub fn new(index: Arc<Index>, bus: Arc<Bus>, runs: Arc<dyn RunControl>, mask: TextMask) -> Arc<Tickets> {
        Arc::new(Tickets {
            root: index.root().to_path_buf(),
            index,
            bus,
            runs,
            hooks: RwLock::new(Arc::new(NoHooks)),
            mask: RwLock::new(mask),
            ticket_mask: RwLock::new(None),
            locks: Mutex::new(HashMap::new()),
            starting: Default::default(),
            written: RwLock::new(Vec::new()),
            team: Default::default(),
            disk: Default::default(),
            chat_page: Default::default(),
        })
    }

    #[doc(hidden)]
    pub fn stand_in_disk(&self, f: DiskCheck) {
        let _ = self.disk.set(f);
    }

    fn disk(&self, file: &std::path::Path) -> std::io::Result<()> {
        self.disk.get().map_or(Ok(()), |f| f(file))
    }

    /// Whether the disk takes a ticket's next writes: a small file is written to its folder and removed.
    pub fn room(&self, slug: &str, id: &str) -> std::io::Result<()> {
        let file = self.ticket_dir(slug, id).join(format!(".room-{}", new_id()));
        let r = self.disk(&file).and_then(|()| std::fs::write(&file, vec![b' '; ROOM_BYTES]));
        let _ = std::fs::remove_file(&file);
        r
    }

    /// Shows `patch` on the ticket without writing it: for a disk with no room. The next write, or a start, takes the
    /// file's own values again.
    pub fn show(&self, slug: &str, id: &str, patch: Map<String, Value>) {
        let lock = self.lock(slug);
        let _g = lock.lock();
        let Some(t) = self.get(slug, id) else { return };
        let mut json = t.json.clone();
        json.extend(patch);
        let t = Arc::new(Tk { json, ..(*t).clone() });
        self.index.saved(slug, id, Some(t.clone()));
        self.emit(slug, &t);
    }

    /// `maskSaved` for comments (the server's pass store; no masking until set).
    pub fn set_mask(&self, mask: TextMask) {
        *self.mask.write() = mask;
    }

    /// `maskTicketText` for the title and body a ticket keeps in `ticket.md` (no masking until set).
    pub fn set_ticket_mask(&self, mask: BoardTextMask) {
        *self.ticket_mask.write() = Some(mask);
    }

    fn mask_ticket_text(&self, slug: &str, text: &str) -> String {
        match (text.is_empty(), self.ticket_mask.read().clone()) {
            (false, Some(m)) => m(slug, text),
            _ => text.to_string(),
        }
    }

    /// The board's teammates; tests without them work on the AI settings alone.
    pub fn set_team(&self, team: Arc<crate::team::Team>) {
        self.index.set_team(team.clone());
        let _ = self.team.set(team);
    }

    pub fn team(&self) -> Option<&Arc<crate::team::Team>> {
        self.team.get()
    }

    /// The later board steps' hooks (R2b, R6, R7a...); stand-ins until set.
    pub fn set_hooks(&self, hooks: Arc<dyn BoardHooks>) {
        *self.hooks.write() = hooks;
    }
    pub fn hooks(&self) -> Arc<dyn BoardHooks> {
        self.hooks.read().clone()
    }

    /// Called after each ticket write with (board, ticket id): the session watcher looks at it next (R5).
    pub fn on_written(&self, f: impl Fn(&str, &str) + Send + Sync + 'static) {
        self.written.write().push(Arc::new(f));
    }

    /// The board's write lock: one write of a board's tickets at a time.
    fn lock(&self, slug: &str) -> Arc<Mutex<()>> {
        self.locks.lock().entry(slug.to_string()).or_default().clone()
    }

    pub fn ticket_dir(&self, slug: &str, id: &str) -> PathBuf {
        self.index.ticket_dir(slug, id)
    }

    fn ticket_file(&self, slug: &str, id: &str) -> PathBuf {
        self.ticket_dir(slug, id).join("ticket.md")
    }

    /// `getTicket`: the ticket, its file stat'ed now.
    pub fn get(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.index.ticket(slug, id)
    }

    /// The board's tickets now (`listTickets`).
    pub fn list(&self, slug: &str) -> Arc<crate::index::store::BoardList> {
        self.index.list(slug)
    }

    // ---- Store (store.ts) ----

    /// `entryOrder`: where a ticket lands when it enters a column: on top, except Ready, which is a FIFO run queue.
    pub fn entry_order(&self, slug: &str, status: &str) -> f64 {
        let list = self.index.list(slug);
        let column = |i: usize| {
            let t = list.at(i);
            (t.status == status).then_some(t.order)
        };
        let orders: Vec<f64> = if status == "done" {
            (0..list.tickets.len()).filter_map(column).collect()
        } else {
            list.open().iter().copied().filter_map(column).collect()
        };
        if status == "ready" {
            let mut max = f64::NEG_INFINITY;
            for o in orders {
                if o > max {
                    max = o;
                }
            }
            if max == f64::NEG_INFINITY { 1.0 } else { max + 1.0 }
        } else {
            let mut min = f64::INFINITY;
            for o in orders {
                if o < min {
                    min = o;
                }
            }
            if min == f64::INFINITY { 1.0 } else { min - 1.0 }
        }
    }

    /// Puts the written ticket in the listing. `body_after`: the key `body` follows in Bun's in-memory object (its
    /// answers keep that order until the file is read again): "updatedAt" for a new ticket (the object literal of
    /// `createTicket`), else the last key the file had before the change (`{...parsed, ...patch}`).
    fn installed(&self, slug: &str, id: &str, t: &Ticket, body_after: Option<&str>) -> Arc<Tk> {
        let json = match body_after {
            None => obj(t),
            Some(after) => {
                let mut m = Map::new();
                let mut placed = false;
                for (k, v) in &t.meta {
                    m.insert(k.clone(), v.clone());
                    if k == after {
                        m.insert("body".into(), Value::String(t.body.clone()));
                        placed = true;
                    }
                }
                if !placed {
                    m.insert("body".into(), Value::String(t.body.clone()));
                }
                m
            }
        };
        let tk = Arc::new(Tk::from_json(json, false));
        self.index.saved(slug, id, Some(tk.clone()));
        tk
    }

    /// `Store.createTicket` (the board's lock held).
    fn store_create(&self, slug: &str, input: NewTicket, id: String, reserved: bool) -> Result<Arc<Tk>, Refusal> {
        let at = iso(created_ms());
        // Other writers must not adopt a directory staging a chat log.
        let occupied = if reserved { self.ticket_file(slug, &id) } else { self.ticket_dir(slug, &id) };
        if occupied.try_exists().map_err(|e| (500, e.to_string()))? {
            return Err((409, "Ticket number already in use. Try again.".into()));
        }
        let order = self.entry_order(slug, &input.status);
        let t = tfile::new_ticket(input, &id, order, &at);
        let file = self.ticket_file(slug, &id);
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| (500, e.to_string()))?;
        }
        tfile::write(&file, &t).map_err(|e| (500, e.to_string()))?;
        Ok(self.installed(slug, &id, &t, Some("updatedAt")))
    }

    /// `Store.updateTicket` (the board's lock held): the file read now, the patch merged, written back.
    fn store_update(&self, slug: &str, id: &str, patch: &Map<String, Value>, keep_updated_at: bool) -> Result<Arc<Tk>, Refusal> {
        self.store_update_with(slug, id, keep_updated_at, |_| Ok(patch.clone()))
    }

    fn store_update_with(
        &self,
        slug: &str,
        id: &str,
        keep_updated_at: bool,
        make: impl FnOnce(&Map<String, Value>) -> Result<Map<String, Value>, Refusal>,
    ) -> Result<Arc<Tk>, Refusal> {
        self.store_update_file(slug, id, keep_updated_at, |t| make(&t.meta))
    }

    /// `Store.updateTicket` with the patch worked out from the ticket as its file is now (the board's lock held), so a
    /// read-modify-write of a field (a card map, a plan) can't lose a change made in between.
    fn store_update_file(
        &self,
        slug: &str,
        id: &str,
        keep_updated_at: bool,
        make: impl FnOnce(&Ticket) -> Result<Map<String, Value>, Refusal>,
    ) -> Result<Arc<Tk>, Refusal> {
        let file = self.ticket_file(slug, id);
        let current = match tfile::read(&file) {
            Ok(Some(Ok(t))) => t,
            Ok(Some(Err(e))) => return Err((500, e.to_string())),
            Ok(None) => return Err((404, format!("ticket {id} not found"))),
            Err(e) => return Err((500, e.to_string())),
        };
        let mut patch = make(&current)?;
        // A stop can write the requested column before update() resumes. Record
        // the return here, in the same write, so legacy build repair leaves it alone.
        if truthy(current.meta.get("main"))
            && matches!(current.meta.get("status").and_then(Value::as_str), Some("ready" | "in_progress"))
            && matches!(patch.get("status").and_then(Value::as_str), Some("planning" | "backlog"))
            && !truthy(current.meta.get("reopenedFrom")) && !patch.contains_key("reopenedFrom")
        {
            patch.insert("reopenedFrom".into(), json!({
                "status": current.meta.get("status"), "outcome": current.meta.get("outcome")
            }));
        }
        // Put under another ticket: Look around's permission never comes along (`look_mark`).
        let link = |m: &Map<String, Value>, k: &str| m.get(k).and_then(Value::as_str).filter(|p| !p.is_empty()).map(str::to_string);
        if ["partOf", "parentId"].iter().any(|k| link(&patch, k).is_some_and(|p| ["partOf", "parentId"].iter().all(|o| link(&current.meta, o).as_ref() != Some(&p)))) {
            patch.insert(crate::team::look::OUT.into(), true.into());
        }
        // The user's hold on Review (`USER_HELD_REVIEW`) ends when the card moves to Done, Backlog or Planning, whoever
        // moves it. A run of its own chat (Ready, In progress, then back to Review) keeps it: the user follows up there.
        let held = crate::git::pr::USER_HELD_REVIEW;
        if patch.get("status").and_then(Value::as_str).is_some_and(|st| !matches!(st, "review" | "ready" | "in_progress"))
            && !patch.contains_key(held)
            && truthy(current.meta.get(held))
        {
            patch.insert(held.into(), Value::Null);
        }
        // New text only, as in store_create; text already on disk is left as it is.
        for k in ["title", "body"] {
            if let Some(Value::String(t)) = patch.get(k) {
                let masked = self.mask_ticket_text(slug, t);
                if masked != *t {
                    patch.insert(k.into(), Value::String(masked));
                }
            }
        }
        if truthy(current.meta.get("startRequested"))
            && (["status", "title"].iter().any(|k| patch.contains_key(*k) && patch.get(*k) != current.meta.get(*k))
                || patch.get("body").is_some_and(|v| v.as_str() != Some(&current.body)))
        {
            patch.insert("startRequested".into(), Value::Null);
        }
        let next = tfile::apply_patch(&current, &patch, &now(), keep_updated_at, |st| self.entry_order(slug, st));
        self.disk(&file).and_then(|()| tfile::write(&file, &next)).map_err(|e| (500, e.to_string()))?;
        let last = current.meta.keys().next_back().cloned();
        Ok(self.installed(slug, id, &next, Some(last.as_deref().unwrap_or("updatedAt"))))
    }

    /// `Store.deleteTicket` (the board's lock held). A folder that can't be removed is an error, as Bun's `rmSync`
    /// throws: the ticket stays in the listing.
    fn store_delete(&self, slug: &str, id: &str) -> Result<(), Refusal> {
        if [slug, id].iter().any(|x| x.is_empty() || *x == "." || *x == ".." || x.contains('/')) {
            return Err(bad(format!("ticket {id} not found")));
        }
        let dir = self.ticket_dir(slug, id);
        if let Err(e) = std::fs::remove_dir_all(&dir)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            // Some files may be gone already: the listing shows what the folder holds now.
            self.index.refresh(slug);
            return Err((500, format!("can't remove {}: {e}", dir.display())));
        }
        self.index.saved(slug, id, None);
        Ok(())
    }

    /// `Store.addComment`: a saved key never lands in the ticket's files. Returns the comment.
    pub fn store_comment(&self, slug: &str, id: &str, author: &str, text: &str, from: Option<&str>) -> Result<Value, Refusal> {
        let mut c = json!({ "id": new_id(), "author": author, "text": (self.mask.read().clone())(text), "at": now() });
        if let Some(f) = from.filter(|f| !f.is_empty()) {
            c["from"] = Value::from(f);
        }
        let file = self.ticket_dir(slug, id).join("comments.jsonl");
        let line = format!("{}\n", serde_json::to_string(&c).unwrap_or_default());
        use std::io::Write;
        self.disk(&file).map_err(|e| (500, e.to_string()))?;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&file).map_err(|e| (500, e.to_string()))?;
        f.write_all(line.as_bytes()).map_err(|e| (500, e.to_string()))?;
        Ok(c)
    }

    /// `Store.listComments`.
    pub fn comments(&self, slug: &str, id: &str) -> Vec<Value> {
        let file = self.ticket_dir(slug, id).join("comments.jsonl");
        let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
        text.lines().filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    // ---- Board ----

    /// `emitTicket`.
    pub fn emit(&self, slug: &str, t: &Tk) {
        self.bus.emit_json(json!({ "type": "ticket.updated", "profile": slug, "ticket": Value::Object(t.json.clone()) }));
        crate::git::overlap::ticket_written(slug, &t.id, &t.status);
        for f in self.written.read().iter() {
            f(slug, &t.id);
        }
    }

    fn emit_deleted(&self, slug: &str, id: &str) {
        self.bus.emit_json(json!({ "type": "ticket.deleted", "profile": slug, "id": id }));
    }

    /// `Board.patch`: written and sent. A new activity line is stamped (`lastActivityAt`).
    pub fn patch(&self, slug: &str, id: &str, mut patch: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        if patch.contains_key("lastActivity") && !patch.contains_key("lastActivityAt") {
            let at = if truthy(patch.get("lastActivity")) { Value::from(now()) } else { Value::Null };
            patch.insert("lastActivityAt".into(), at);
        }
        let lock = self.lock(slug);
        let _g = lock.lock();
        let t = self.store_update(slug, id, &patch, false)?;
        self.emit(slug, &t);
        Ok(t)
    }

    /// A change worked out from the ticket's file under the board's lock (`make` gets its front matter), then sent.
    pub fn update_with(&self, slug: &str, id: &str, make: impl FnOnce(&Map<String, Value>) -> Result<Map<String, Value>, Refusal>) -> Result<Arc<Tk>, Refusal> {
        let lock = self.lock(slug);
        let _g = lock.lock();
        let t = self.store_update_with(slug, id, false, make)?;
        self.emit(slug, &t);
        Ok(t)
    }

    /// As `update_with`, with the whole file (front matter and description) as it is now. An empty patch writes nothing.
    pub fn update_with_file(&self, slug: &str, id: &str, make: impl FnOnce(&Ticket) -> Result<Map<String, Value>, Refusal>) -> Result<Option<Arc<Tk>>, Refusal> {
        let lock = self.lock(slug);
        let _g = lock.lock();
        let mut empty = false;
        let t = self.store_update_file(slug, id, false, |cur| {
            let p = make(cur)?;
            empty = p.is_empty();
            // Nothing to change: stop before the write (the error never leaves this function).
            if empty { Err((204, String::new())) } else { Ok(p) }
        });
        match t {
            Err(_) if empty => Ok(None),
            Err(e) => Err(e),
            Ok(t) => {
                self.emit(slug, &t);
                Ok(Some(t))
            }
        }
    }

    /// `field[key] = value` on the ticket (a card's answer), merged under the board's lock and sent.
    pub fn set_entry(&self, slug: &str, id: &str, field: &str, key: &str, value: Value) -> Result<Arc<Tk>, Refusal> {
        self.update_with(slug, id, |meta| {
            let mut map = meta.get(field).and_then(Value::as_object).cloned().unwrap_or_default();
            map.insert(key.to_string(), value);
            let mut p = Map::new();
            p.insert(field.into(), Value::Object(map));
            Ok(p)
        })
    }

    /// A store write without a `ticket.updated` (the card routes send one themselves, as Bun's `emitTicket`).
    pub fn update_quiet(&self, slug: &str, id: &str, patch: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        let lock = self.lock(slug);
        let _g = lock.lock();
        self.store_update(slug, id, &patch, false)
    }

    /// As `update_quiet`, for a note of the board's own: the ticket's "last changed" stays, and with it its place in lists.
    pub fn update_unseen(&self, slug: &str, id: &str, patch: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        let lock = self.lock(slug);
        let _g = lock.lock();
        self.store_update(slug, id, &patch, true)
    }

    /// `Board.addComment` (`from`: another ticket's run left it, shown as Claude's) and the ticket's view sent.
    pub fn add_comment(&self, slug: &str, id: &str, text: &str, from: Option<&str>) -> Result<Value, Refusal> {
        let c = self.store_comment(slug, id, if from.is_some() { "ai" } else { "user" }, text, from)?;
        if let Some(t) = self.get(slug, id) {
            self.emit(slug, &t);
        }
        Ok(c)
    }

    /// `Store.addComment(slug, id, "ai", text)` where Bun writes a board note (no event of its own).
    pub fn note(&self, slug: &str, id: &str, text: &str) {
        if let Err((_, e)) = self.store_comment(slug, id, "ai", text, None) {
            eprintln!("[board] can't write a comment on {slug}/{id}: {e}");
        }
    }

    /// Writes down what a run or chat of this board changed outside a ticket's own history (a deletion, a board setting,
    /// a teammate, the memory): a note on its own ticket. A quick chat has no ticket, so its line goes to the board's
    /// `ai-changes.jsonl`. `what` is a sentence without its full stop. Nothing for the user.
    pub fn log_change(&self, live: Option<&crate::runloop::live_pass::Live>, what: &str) {
        let Some(l) = live else { return };
        if let Some(id) = l.ticket() {
            let who = if l.beside() { format!(" ({})", l.by()) } else { String::new() };
            return self.note(&l.board, id, &format!("{what}{who}."));
        }
        if let Err(e) = self.append_change(Some(&l.board), l, what, &[]) {
            eprintln!("[board] can't write the changes file of {}: {e}", l.board);
        }
    }

    /// One line in a board's `ai-changes.jsonl` (None: the data folder's own, which outlasts every board), with the
    /// saved keys left out as in a comment.
    fn append_change(&self, board: Option<&str>, l: &crate::runloop::live_pass::Live, what: &str, deleted: &[(String, String)]) -> std::io::Result<()> {
        let mut line = json!({ "at": now(), "by": l.by(), "what": self.masked(what) });
        if board.is_none() {
            line["board"] = l.board.clone().into();
        }
        if !deleted.is_empty() {
            line["deleted"] = deleted.iter().map(|(id, title)| json!({ "id": id, "title": self.masked(title) })).collect();
        }
        let dir = board.map_or_else(|| self.root.clone(), |b| self.root.join("profiles").join(b));
        ckanban_core::jsonl::append(&dir.join("ai-changes.jsonl"), &line)
    }

    /// `text` with the saved keys of this Mac left out, as comments are written.
    pub fn masked(&self, text: &str) -> String {
        let mask = self.mask.read().clone();
        mask(text)
    }

    /// Writes down what an AI is about to delete, before anything goes, where it outlasts the deletion: a note on the
    /// caller's own ticket; the board's `ai-changes.jsonl` when that ticket goes too (or a quick chat asks); the data
    /// folder's own when the whole board goes (`whole`), with every title. The next place when one can't be written;
    /// Err: none could, so nothing may be deleted.
    pub fn log_deletion(&self, l: &crate::runloop::live_pass::Live, slug: &str, whole: bool, what: &str, gone: &[(String, String)]) -> Result<(), Refusal> {
        let own_board_goes = whole && l.board == slug;
        let own_goes = own_board_goes || (l.board == slug && l.ticket().is_some_and(|id| gone.iter().any(|(g, _)| g == id)));
        let root = || self.append_change(None, l, what, if whole { gone } else { &[] });
        if whole {
            root().map_err(no_record)?;
            if !own_board_goes {
                self.log_change(Some(l), what);
            }
            return Ok(());
        }
        if let Some(id) = l.ticket().filter(|_| !own_goes) {
            let who = if l.beside() { format!(" ({})", l.by()) } else { String::new() };
            if self.store_comment(&l.board, id, "ai", &format!("{what}{who}."), None).is_ok() {
                return Ok(());
            }
        }
        self.append_change(Some(&l.board), l, what, &[]).or_else(|_| root()).map_err(no_record)
    }

    /// `Board.createTicket`. `input` holds `createTicket`'s fields by Bun's names.
    pub fn create(&self, slug: &str, input: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        let automatic = !truthy(input.get("tool")) && !truthy(input.get("provider")) && !truthy(input.get(EXTRA_FIELDS).and_then(|v| v.get("teammate")));
        let _naming = self.team().filter(|_| automatic).map(|t| t.naming());
        self.create_under_naming(slug, input)
    }

    /// Schedules take Team::naming before the fire lock. Never take it again under that lock.
    pub fn create_under_naming(&self, slug: &str, input: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        let mut input = input;
        if let Some(w) = self.team().map(|t| t.who(slug)).filter(|w| w.personal)
            && !truthy(input.get("scheduleId"))
            && !truthy(input.get(EXTRA_FIELDS).and_then(|v| v.get("teammate")))
        {
            let id = match input.get("provider").and_then(Value::as_str) {
                Some(_) => None,
                None => w.starter(),
            }
            .ok_or_else(|| (409, "Choose a saved teammate".into()))?;
            let mut seat = self.hooks().seat_fields(slug, id)?;
            seat.retain(|_, v| !v.is_null());
            super::task_who::put_seat(&mut input, seat);
        }
        if !truthy(input.get("tool")) && !truthy(input.get("provider")) && !truthy(input.get(EXTRA_FIELDS).and_then(|v| v.get("teammate")))
            && let Some(team) = self.team()
            && let Some(name) = team.who(slug).starter()
        {
            let seat = self.hooks().seat_fields(slug, name)?;
            for (k, v) in seat.into_iter().filter(|(_, v)| !v.is_null()) {
                if super::task_who::EXTRA.contains(&k.as_str()) {
                    input.entry(EXTRA_FIELDS).or_insert_with(|| json!({}))[k] = v;
                } else if !truthy(input.get(&k)) {
                    input.insert(k, v);
                }
            }
        }
        self.create_with(slug, input, true).map(|(t, _)| t)
    }

    /// `store.createTicket`: written and sent, with no start of work after it (no dispatch, Planning interview or
    /// plan pass); Branch and Fork fill the ticket in before anything may run on it.
    pub fn create_quiet(&self, slug: &str, input: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        self.create_with(slug, input, false).map(|(t, _)| t)
    }

    /// The flag tells the route to skip creation side effects on a replay.
    pub(super) fn create_with(&self, slug: &str, input: Map<String, Value>, after: bool) -> Result<(Arc<Tk>, bool), Refusal> {
        self.insert_ticket(slug, input, after, None)
    }

    /// The chat has already recorded this id for recovery. Its provider and seat are explicit.
    pub fn create_from_chat(&self, slug: &str, id: &str, input: Map<String, Value>) -> Result<Arc<Tk>, Refusal> {
        if !ckanban_core::layout::is_ticket_id(id) {
            return Err(bad("Invalid ticket id"));
        }
        self.insert_ticket(slug, input, true, Some(id)).map(|(t, _)| t)
    }

    fn insert_ticket(&self, slug: &str, mut input: Map<String, Value>, after: bool, reserved: Option<&str>) -> Result<(Arc<Tk>, bool), Refusal> {
        if input.get("status").and_then(Value::as_str) == Some("in_progress") {
            input.insert("status".into(), "ready".into());
        }
        self.hooks().place_in_feature(slug, &mut input).map_err(bad)?;
        let s = |k: &str| input.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let title = input.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        let list = |k: &str| match input.get(k) {
            Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            _ => Vec::new(),
        };
        let status = s("status").unwrap_or_else(|| "backlog".into());
        let mut nt = NewTicket {
            title,
            body: input.get("body").and_then(Value::as_str).unwrap_or("").to_string(),
            status: status.clone(),
            mode: s("mode"),
            schedule_id: s("scheduleId"),
            job_id: s("jobId"),
            source: input.get("source").cloned(),
            parent_id: s("parentId"),
            plan_key: s("planKey"),
            proposed_as: s("proposedAs"),
            made_from: s("madeFrom"),
            depends_on: list("dependsOn"),
            needs: normalize_needs(input.get("needs")),
            tags: normalize_tags(input.get("tags")),
            part_of: s("partOf"),
            part_of_via: s("partOfVia"),
            model: s("model"),
            raised_by: input.get("raisedBy").cloned(),
            kind: s("kind"),
            effort: s("effort"),
            provider: s("provider"),
            main: truthy(input.get("main")),
            waits_for_start: truthy(input.get("waitsForStart")),
            tool: truthy(input.get("tool")),
            start_from: s("startFrom"),
            // Only a caller that checked them sets these (a schedule's saved pick): the user's own route checks its own.
            chrome: s("chrome"),
            browsers: input.get("browsers").filter(|b| b.is_array()).cloned(),
            remote_agent: s("remoteAgent"),
            // Only in-process callers set this key (a schedule's fire); the ticket routes build their own input.
            extra: input.get(EXTRA_FIELDS).and_then(Value::as_object).cloned(),
        };
        // A key pasted into a ticket is never written to ticket.md: runs get it from their environment.
        nt.title = self.mask_ticket_text(slug, &nt.title);
        nt.body = self.mask_ticket_text(slug, &nt.body);
        // Check the unsaved ticket before taking the board lock. Only a refusal
        // needs to read the teammate's settings, using the server's own extra fields.
        let id = reserved.map(str::to_owned).unwrap_or_else(|| new_ticket_id(now_ms()));
        if nt.status == "ready" && !nt.tool {
            let source = super::start::source(nt.extra.as_ref(), nt.schedule_id.as_deref());
            if let Err(why) = super::start::design_for_new(source, &nt.title, &nt.body, &self.ticket_dir(slug, &id).join("outputs/mockups")) {
                let mark = nt.extra.as_ref().and_then(|m| m.get("startedBy")).and_then(|by| by.get(crate::team::look::MARK));
                if mark.and_then(|m| crate::team::look::permits(self.root(), slug, m)).is_none() {
                    return Err(bad(why));
                }
            }
        }
        let parent_id = nt.parent_id.clone();
        let check_replay = nt.tool && nt.schedule_id.is_none() && nt.job_id.is_none()
            && nt.source.as_ref().and_then(|s| s.get("loopId")).is_none();
        if check_replay {
            // Warm the index before taking the lock. Every write updates it under that same lock.
            self.list(slug);
        }
        let t = {
            let lock = self.lock(slug);
            let _g = lock.lock();
            // Something still going when its board was deleted (an automation's check, a job) must not bring the folder
            // back. The deletion takes profile.json away under this same lock (`close_board`).
            if !self.board_there(slug) {
                return Err((404, format!("board {slug} not found")));
            }
            // Deletion may have finished its unlink pass since place_in_feature.
            if let Some(parent) = nt.part_of.as_deref()
                && !self.ticket_file(slug, parent).is_file()
            {
                return Err((409, "The feature no longer exists. Choose another feature.".into()));
            }
            if nt.tool || (nt.part_of.is_some() && (nt.kind.as_deref().is_some_and(|k| k != "group") || nt.status == "ready")) {
                self.check_task(slug, nt.parent_id.as_deref().or(nt.part_of.as_deref()), nt.kind.as_deref()).map_err(bad)?;
            }
            // Check and insert under the same board lock. Scheduled runs repeat on
            // purpose. For an unkeyed task require the same brief and dependencies.
            if check_replay && let Some(parent) = parent_id.as_deref()
            {
                let list = self.index.peek(slug).ok_or_else(|| (409, "The board is reloading. Retry this task.".to_string()))?;
                let picks = input.get(PICKED).and_then(Value::as_object);
                let same_picks = |t: &Tk| picks.is_none_or(|p| p.iter().all(|(k, v)| t.s(k) == v.as_str()));
                let existing = list.direct_tasks(parent).find(|t| {
                    t.tool && !crate::families::plan::loop_task(t) && !t.is("jobId") && match &nt.plan_key {
                        Some(key) => t.s("planKey") == Some(key.as_str()),
                        None => !t.is("planKey") && t.kind == nt.kind && t.title.trim() == nt.title.trim()
                            && t.body.trim() == nt.body.trim() && depends_on(t) == nt.depends_on && same_picks(t),
                    }
                });
                if let Some(t) = existing {
                    if !same_picks(t) {
                        let key = nt.plan_key.as_deref().unwrap_or("");
                        return Err((409, format!("The key \"{key}\" already belongs to {}, which runs on another model or effort. Use another key for a new task.", t.id)));
                    }
                    return Ok((t.clone(), true));
                }
            }
            let t = self.store_create(slug, nt, id, reserved.is_some())?;
            self.emit(slug, &t);
            t
        };
        // The parent's card shows its family (its task counts).
        if let Some(p) = parent_id.as_deref().and_then(|p| self.get(slug, p)) {
            self.emit(slug, &p);
        }
        if after {
            self.hooks().after_create(slug, &t.id, &status, parent_id.is_some());
        }
        Ok((self.get(slug, &t.id).unwrap_or(t), false))
    }

    /// `markStartedBy`: who started the ticket's latest run (None: the user).
    pub fn mark_started_by(&self, slug: &str, id: &str, by: Option<Value>) {
        let Some(t) = self.get(slug, id) else { return };
        if !truthy(t.get("startedBy")) && by.is_none() {
            return;
        }
        // The user writes in work that Look around started: it stays Look around's. In work it only continued, and when
        // the user moves the card to start it themselves (`update_guarded`), its permission ends.
        use crate::team::look;
        let ended = super::look::look_over(&t);
        let user = by.is_none();
        let by = by.or_else(|| {
            let mark = t.get("startedBy")?.get(look::MARK).filter(|m| m.is_object())?;
            Some(json!({ look::MARK: if mark["how"] == "started" { mark } else { &ended["startedBy"][look::MARK] } }))
        });
        let mut p = Map::new();
        // Somebody else than the user or a ticket with the same permission: a round that waits has lost its own too.
        if !user && by.as_ref().is_none_or(|b| b[look::MARK].is_null() || b[look::MARK][look::OVER] == true)
            && let Some(m) = ended.get(look::ROUND)
        {
            p.insert(look::ROUND.into(), m.clone());
        }
        p.insert("startedBy".into(), by.unwrap_or(Value::Null));
        if let Err((_, e)) = self.patch(slug, id, p) {
            eprintln!("[board] startedBy on {slug}/{id}: {e}");
        }
    }

    /// Another AI can't be saved while the ticket works (the other settings can: they count from the next reply). Its new
    /// chat starts from a summary of the finished work, which isn't there yet. Hold the start guard through the write.
    fn check_working_ai(&self, slug: &str, t: &Tk, next: &Value) -> Result<(), Refusal> {
        if !self.runs.is_running(slug, &t.id) {
            return Ok(());
        }
        let profile = ckanban_core::DataDir::new(self.root.clone()).work_profile(slug).map(|p| p.record.0);
        let now = self.provider_of(slug, t, profile.as_ref());
        let next = next.as_str().map(str::to_string).unwrap_or_else(|| self.inherited_provider(slug, t, profile.as_ref()));
        if now == next { Ok(()) } else { Err((409, working_ai_text(&now, &next))) }
    }

    pub fn save_chat_start(&self, slug: &str, t: &Tk) -> Result<Value, Refusal> {
        let token = Value::String(format!("{}{}", new_id(), plan_revision(t)));
        self.update_with_file(slug, &t.id, |file| {
            if file.body != t.body || file.meta.get("title") != t.get("title") || file.meta.get("status") != t.get("status") {
                return Err(bad("The plan changed. Check this ticket before starting work."));
            }
            Ok(Map::from_iter([("startRequested".into(), token.clone()), ("oneSessionAsked".into(), Value::Null)]))
        })?;
        Ok(token)
    }

    pub fn start_from_chat(&self, slug: &str, id: &str, token: &Value) -> Result<Arc<Tk>, Refusal> {
        self.update_guarded(slug, id, &Map::from_iter([("status".into(), "ready".into())]), false, Some(token), None)
    }

    /// `Board.updateTicket`: the user's or a run's change to a ticket. `patch` holds Bun's patch fields (`title`,
    /// `body`, `status`, `order`, `mode`, `notice`, `dependsOn`, `needs`, `tags`, `suggestedTags`,
    /// `model`, `effort`, `provider`, `ultracode`, `chrome`, `browsers`, `expectedBody`, `parentId: null`, `pinned`).
    /// A Conflict is 409, other refusals 400.
    pub fn update(&self, slug: &str, id: &str, patch: &Map<String, Value>, by_user: bool) -> Result<Arc<Tk>, Refusal> {
        self.update_guarded(slug, id, patch, by_user, None, None)
    }

    pub(super) fn update_guarded(&self, slug: &str, id: &str, patch: &Map<String, Value>, by_user: bool, request: Option<&Value>, started_by: Option<&Option<Value>>) -> Result<Arc<Tk>, Refusal> {
        if !matches!(patch.get("status").and_then(Value::as_str), Some("ready" | "in_progress")) {
            return self.apply_update(slug, id, patch, by_user, request, started_by);
        }
        let key = (slug.to_owned(), id.to_owned());
        if !self.starting.lock().insert(key.clone()) {
            return Err((409, "Start work is already being processed.".into()));
        }
        // The same start may have gone through since the request was looked at.
        let moved_on = patch.get(super::start::SAW).is_some() && self.get(slug, id).is_some_and(|t| super::start::repeated(patch.get(super::start::SAW), patch.get("status"), &t.status));
        let result = if moved_on {
            let rest: Map<String, Value> = patch.iter().filter(|(k, _)| !super::start::START_FIELDS.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect();
            self.apply_update(slug, id, &rest, by_user, request, None)
        } else {
            self.apply_update(slug, id, patch, by_user, request, started_by)
        };
        self.starting.lock().remove(&key);
        result
    }

    fn apply_update(&self, slug: &str, id: &str, patch: &Map<String, Value>, by_user: bool, request: Option<&Value>, started_by: Option<&Option<Value>>) -> Result<Arc<Tk>, Refusal> {
        let mut current = self.get(slug, id).ok_or_else(|| bad(format!("ticket {id} not found")))?;
        if let Some(token) = request {
            let planning = matches!(current.status.as_str(), "planning" | "backlog");
            let valid = if planning {
                current.get("startRequested") == Some(token)
                    && token.as_str().is_some_and(|v| v.ends_with(&plan_revision(&current)))
            } else {
                token.is_null()
            };
            if !valid {
                return Err(bad("The start request changed. Check the plan and ask to start again."));
            }
        }
        if let (Some(Value::String(body)), Some(Value::String(expected))) = (patch.get("body"), patch.get("expectedBody")) {
            // The file keeps the text with saved keys left out: an editor that still holds the pasted key matches too.
            // The new text there already is the same save sent again (its answer got lost): nothing to refuse.
            let there = |text: &str| *text == current.body || self.mask_ticket_text(slug, text) == current.body;
            if !there(expected) && !there(body) {
                return Err((409, "description changed since you started editing (your teammate may have updated it); reload and retry".into()));
            }
        }
        let mut clean = Map::new();
        if let Some(Value::String(title)) = patch.get("title") {
            clean.insert("title".into(), title.clone().into());
        }
        for k in ["body", "order", "mode", "notice", "model", "effort", "provider", "ultracode", "chrome", "browsers"] {
            if let Some(v) = patch.get(k) {
                clean.insert(k.into(), v.clone());
            }
        }
        for k in super::task_who::EXTRA {
            if let Some(v) = patch.get(k) {
                clean.insert(k.into(), v.clone());
            }
        }
        // A new model: the "model gone" note was about the old one (the next run checks again).
        if patch.get("model").is_some_and(|m| current.get("model") != Some(m)) && current.get("modelGone").is_some_and(|g| !g.is_null()) {
            clean.insert("modelGone".into(), Value::Null);
        }
        if patch.contains_key("needs") {
            clean.insert("needs".into(), json!(normalize_needs(patch.get("needs"))));
        }
        if let Some(v) = patch.get("skipDoneCheck") {
            clean.insert("skipDoneCheck".into(), if truthy(Some(v)) { Value::Bool(true) } else { Value::Null });
        }
        // Tracking only: on keeps what is there (turning it on again doesn't hide a follow-up's request), off clears it.
        // `{by: "run"}`: not the user turned it on, so what is open keeps asking. `{again: true}`: the user picked it on a
        // ticket that asks them something, so they let that go.
        if let Some(v) = patch.get("tracking") {
            if truthy(Some(v)) {
                let by_run = v.get("by").and_then(Value::as_str) == Some("run");
                let again = v.get("again") == Some(&Value::Bool(true));
                if !crate::index::attention::tracking_on(&current) || crate::index::attention::tracking_break(&current).is_some() || again {
                    let mut on = json!({ "on": true, "since": now() });
                    if by_run {
                        on["by"] = "run".into();
                    }
                    clean.insert("tracking".into(), on);
                    // The user lets the question from before its last check go.
                    if !by_run && current.status == "planning" && current.is(crate::families::plan::ASKED_IN_WORDS) {
                        clean.insert(crate::families::plan::ASKED_IN_WORDS.into(), Value::Null);
                    }
                }
            } else if current.get("tracking").is_some_and(|x| !x.is_null()) {
                clean.insert("tracking".into(), Value::Null);
            }
        }
        if let Some(v) = patch.get("pinned") {
            clean.insert("pinnedAt".into(), if truthy(Some(v)) { now().into() } else { Value::Null });
        }
        let cleared_parent = patch.get("parentId") == Some(&Value::Null) && current.parent_id.is_some();
        if cleared_parent {
            let list = self.list(slug);
            if let Some(why) = release_refusal(&list, &current) {
                return Err(bad(why));
            }
            clean.insert("parentId".into(), Value::Null);
            clean.insert("planKey".into(), Value::Null);
            clean.insert("dependsOn".into(), json!([]));
            // Let go from its plan, a task becomes its own work, as unlinking it does (`own_work_patch`): its task mark
            // goes, it gets its own card, and a task that has tasks of its own becomes a main ticket. Unless it still
            // hangs on a feature by `partOf`, where it stays a task of that feature.
            if current.tool && current.part_of.is_none() {
                clean.insert("tool".into(), Value::Null);
                if current.get("showOnBoard").is_some_and(|v| !v.is_null()) {
                    clean.insert("showOnBoard".into(), Value::Null);
                }
                if !current.main && children_of(&list, id).iter().any(|c| c.tool) {
                    clean.insert("main".into(), Value::Bool(true));
                }
            }
        }
        if let Some(deps) = patch.get("dependsOn").filter(|_| !cleared_parent) {
            clean.insert("dependsOn".into(), deps.clone());
            if let Some(planner) = current.parent_id.clone() {
                let list = self.list(slug);
                let mut siblings: Vec<Arc<Tk>> = children_of(&list, &planner).into_iter().cloned().collect();
                for s in siblings.iter_mut() {
                    if s.id == id {
                        let mut j = s.json.clone();
                        j.insert("dependsOn".into(), deps.clone());
                        *s = Arc::new(Tk::from_json(j, false));
                    }
                }
                if let Some(me) = siblings.iter().find(|s| s.id == id) {
                    let missing = resolve_deps(me, &siblings).1;
                    if !missing.is_empty() {
                        let names: Vec<String> = missing.iter().map(|m| format!("\"{m}\"")).collect();
                        return Err(bad(format!("unknown dependency {}: use a sibling's ticket id or key", names.join(", "))));
                    }
                }
                if let Some(cycle) = find_cycle(&siblings) {
                    return Err(bad(format!("dependency cycle: {}", cycle.join(" → "))));
                }
            }
        }
        let mut status = patch.get("status").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let starting = matches!(status.as_deref(), Some("ready" | "in_progress"));
        let from_plan = starting && matches!(current.status.as_str(), "planning" | "backlog") && !current.tool;
        if starting {
            if current.status == "in_progress" && status.as_deref() == Some("ready") && (current.main || current.is("oneSessionStart")) {
                return Ok(current);
            }
            // The plan as this change saves it: the design may come with the start.
            let mut plan = current.clone();
            if from_plan {
                if let Some(title) = clean.get("title").and_then(Value::as_str) {
                    Arc::make_mut(&mut plan).title = title.into();
                }
                if let Some(body) = clean.get("body").and_then(Value::as_str) {
                    Arc::make_mut(&mut plan).body = body.into();
                }
            }
            super::start::preview_starter(&mut plan, started_by);
            self.check_start(slug, &plan).map_err(bad)?;
            if from_plan {
                status = Some("ready".into());
            }
        }
        if status.is_some() && current.is("startRequested") {
            clean.insert("startRequested".into(), Value::Null);
            clean.insert("interrupted".into(), Value::Null);
        }
        // No run starts between this look and the write of Done. Held across no wait: with a run going it is refused.
        let idle = super::start::done_when_idle(patch).then(|| self.runs.start_guard());
        if idle.is_some() && self.runs.is_running(slug, id) {
            drop(idle);
            return Err(self.started_again(slug, &current));
        }
        // A reply waiting for a slot stays put when reordered; moved elsewhere, it stops waiting.
        if current.slot_wait.is_some() && status.as_deref() == Some("in_progress") {
            status = None;
        }
        if status.as_deref() == Some("in_progress") && !self.runs.is_running(slug, id) {
            status = Some("ready".into());
        }
        if current.slot_wait.is_some() && status.is_some() {
            current = self.cancel_slot_wait(slug, id)?;
        }
        let was_running = self.runs.is_running(slug, id);
        let settings = RUN_SETTINGS.iter().any(|k| clean.contains_key(*k));
        if was_running && request.is_some() {
            return Err(bad("A new reply is already running."));
        }
        if was_running && status.as_deref().is_some_and(|s| s != "in_progress") {
            let hooks = self.hooks();
            // Do not publish Ready until the session choice and fresh chat are in place.
            block(hooks.stop_run(slug, id, if from_plan { Some(&current.status) } else { status.as_deref() }));
            current = self.get(slug, id).ok_or_else(|| bad(format!("ticket {id} not found")))?;
        }
        if let Some(st) = status.as_deref().filter(|s| *s != current.status) {
            clean.insert("status".into(), st.into());
        }
        let new_status = clean.get("status").and_then(Value::as_str).map(str::to_string);
        if new_status.is_some() {
            // Moved by hand: the user takes it from here (no automatic continue, no auto huddle wait). Only their own
            // move ends a snooze.
            for k in ["limit", "autoHuddle", "snooze"] {
                if truthy(current.get(k)) && (by_user || k != "snooze") {
                    clean.insert(k.into(), Value::Null);
                }
            }
            // A message waiting for the resting teammate goes with the work when it starts now; else the user sends it.
            if new_status.as_deref() != Some("ready")
                && let Some(q) = crate::index::desk::set_state(&current.json, crate::index::desk::HELD, "unsent")
            {
                clean.insert("queued".into(), q);
            }
            clean.extend(crate::index::desk::leave_online(&current.json));
            if truthy(current.get("waitsForStart")) {
                clean.insert("waitsForStart".into(), Value::Bool(false));
            }
            // A main ticket woken from Done and then moved by hand (or by its own chat) stays where it was put.
            if truthy(current.get(crate::families::plan::WOKE_FROM_DONE)) {
                clean.insert(crate::families::plan::WOKE_FROM_DONE.into(), Value::Null);
            }
        }
        if by_user && new_status.is_some() && truthy(current.get(crate::index::desk::UNDO)) {
            clean.insert(crate::index::desk::UNDO.into(), Value::Null);
        }
        // The user moved it into Review by hand: a merged PR no longer closes it (`holds_review`).
        if by_user && new_status.as_deref() == Some("review") {
            clean.insert(crate::git::pr::USER_HELD_REVIEW.into(), Value::Bool(true));
        }
        // Planning to work: the work may start in a fresh chat; decided before the status is written, so the first work
        // run already uses the new session. Every move (the UI, a drag, the CLI, move_ticket, a chat's own move) comes here.
        let one_session = patch.get("oneSession") == Some(&Value::Bool(true));
        if new_status.as_deref() == Some("ready") && matches!(current.status.as_str(), "planning" | "backlog") {
            // Started as one session (a proposal card's choice): the main ticket becomes plain first, so the work run
            // is a plain one. Refused (it has tasks, isn't a main ticket): it stays as it is and its chat says why.
            if one_session && let Err(e) = self.hooks().one_session(slug, id) {
                self.note(slug, id, &format!("Couldn't run it as one session: {e}"));
            }
            self.hooks().fresh_for_work(slug, id, patch.get("freshChat").and_then(Value::as_bool));
        } else if one_session {
            self.note(slug, id, ONE_SESSION_NOT_STARTING);
        }
        let shaping = matches!(new_status.as_deref(), Some("planning" | "backlog"));
        if shaping && matches!(current.status.as_str(), "review" | "done") {
            let outcome = current.get("outcome").cloned().unwrap_or(Value::Null);
            clean.insert("reopenedFrom".into(), json!({ "status": current.status, "outcome": outcome }));
        } else if new_status.is_some() && !shaping && truthy(current.get("reopenedFrom")) {
            clean.insert("reopenedFrom".into(), Value::Null);
        }
        {
            let _guard = (settings || new_status.is_some()).then(|| self.runs.start_guard());
            if new_status.is_some() && let Some(by) = started_by {
                // Moved to start by the user: what Look around let it do is over, and the ticket is told so.
                let ended = || super::look::look_over(&current).get("startedBy").map(|b| json!({ crate::team::look::MARK: b[crate::team::look::MARK] }));
                clean.insert("startedBy".into(), by.clone().or_else(ended).unwrap_or(Value::Null));
            }
            if settings {
                // A run that starts meanwhile writes who works there (`teammate`, `conversationProvider`) into fields
                // that were empty: the same desk, so no change. Never set and saved as null are the same choice: another
                // save that only wrote the nulls changed nothing.
                let set = |t: &Tk, k: &str| t.get(k).filter(|v| !v.is_null()).cloned();
                let moved = |t: &Tk| {
                    RUN_SETTINGS.iter().any(|k| set(t, k) != set(&current, k))
                        || ["teammate", "conversationProvider"].iter().any(|k| set(t, k) != set(&current, k) && (current.is(k) || !self.runs.is_running(slug, id)))
                };
                let Some(now) = self.get(slug, id).filter(|t| !moved(t)) else {
                    return Err((409, "The ticket changed. Reload it before changing settings.".into()));
                };
                if let Some(next) = clean.get("provider") {
                    self.check_working_ai(slug, &now, next)?;
                }
            }
            let check_plan = from_plan || request.is_some();
            let edit_tags = ["tags", "addTags", "suggestedTags"].iter().any(|k| patch.contains_key(*k));
            // A link ticket's name: the teammate gives it one until the user does. Its own change keeps the user's name.
            let edits_link = super::from_link::on(&current.json) && (clean.contains_key("title") || clean.contains_key("body"));
            if check_plan || edit_tags || edits_link {
                self.update_with_file(slug, id, |file| {
                    if check_plan && (request.is_some_and(|token| file.meta.get("startRequested").unwrap_or(&Value::Null) != token)
                        || file.body != current.body || file.meta.get("title") != current.get("title") || file.meta.get("status") != current.get("status")) {
                        return Err((409, "The plan changed. Check this ticket before starting work.".into()));
                    }
                    if edits_link && by_user {
                        if let Some(link) = super::from_link::by_user(&file.meta, &clean, &now()) {
                            clean.insert(super::from_link::FIELD.into(), link);
                        }
                    } else if edits_link {
                        if !super::from_link::may_rename(&file.meta, patch.get(TITLE_ASKED).and_then(Value::as_str)) {
                            clean.remove("title");
                        } else if let Some(link) = clean.get("title").and_then(Value::as_str).and_then(|x| super::from_link::named(&file.meta, x)) {
                            clean.insert(super::from_link::FIELD.into(), link);
                        }
                    }
                    if edit_tags {
                        // Both the union and suggestion removal depend on the latest locked file.
                        let mut tags = normalize_tags(patch.get("tags").or_else(|| file.meta.get("tags")));
                        if let Some(extra) = patch.get("addTags") {
                            tags.extend(normalize_tags(Some(extra)));
                            tags = normalize_tags(Some(&json!(tags)));
                        }
                        let from = patch.get("suggestedTags").or_else(|| file.meta.get("suggestedTags"));
                        let kept: Vec<_> = normalize_tags(from).into_iter().filter(|s| !tags.contains(s)).collect();
                        clean.insert("suggestedTags".into(), json!(kept));
                        if patch.contains_key("tags") || patch.contains_key("addTags") {
                            clean.insert("tags".into(), json!(tags));
                        }
                    }
                    Ok(clean)
                })?;
            } else {
                self.patch(slug, id, clean)?;
            }
        }
        drop(idle);
        let hooks = self.hooks();
        block(hooks.after_update(slug, id, new_status.as_deref(), by_user, was_running));
        self.get(slug, id).ok_or_else(|| bad(format!("ticket {id} not found")))
    }

    /// The refusal of a Done from a page that didn't know of the run going now (`start::done_when_idle`).
    fn started_again(&self, slug: &str, t: &Tk) -> Refusal {
        eprintln!("[board] {slug}/{}: Mark done from an old page refused, its work started again", t.id);
        let profile = ckanban_core::DataDir::new(self.root.clone()).work_profile(slug).map(|p| p.record.0);
        let who = self.team().map(|team| team.who(slug));
        let name = who.as_ref().and_then(|w| self.at_desk(slug, t, profile.as_ref(), w).map(|s| super::run_choice::mention(w, &s.name)));
        let name = name.unwrap_or_else(|| crate::provider::provider_name(&self.provider_of(slug, t, profile.as_ref())).to_string());
        (409, format!("{name} started working again. Stop it first, or wait until it's finished."))
    }

    /// `cancelSlotWait`: back where it was before it waited for a slot; its queued messages wait for the user.
    pub fn cancel_slot_wait(&self, slug: &str, id: &str) -> Result<Arc<Tk>, Refusal> {
        self.update_with(slug, id, |t| Ok(slot_wait_patch(t)))
    }

    /// `toolTickets`: a main ticket's own tool tickets (from its feature rows; not a sub-feature's).
    pub fn tool_tickets(&self, slug: &str, main_id: &str) -> Vec<Arc<Tk>> {
        let list = self.list(slug);
        feature_rows(&list, main_id).into_iter().map(|r| list.tickets[r.idx].clone()).filter(|t| t.id != main_id && t.tool).collect()
    }

    /// The main ticket above `t` (`mainOf`).
    pub fn main_of(&self, slug: &str, t: &Tk) -> Option<Arc<Tk>> {
        let list = self.list(slug);
        main_of(&list, t).map(|i| list.tickets[i].clone())
    }

    /// Which AI works ticket `t` (`provider` ids): the AI of the conversation it already has (it can't change), else
    /// its own `provider`, else what it inherits (`inherited_provider`). Reads one ticket list (the index), no files.
    pub fn provider_of(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> String {
        if let Some(p) = crate::index::desk::existing_agent(t) {
            return p.to_string();
        }
        if t.s("teammate").is_some_and(crate::team::memory::personal_id)
            && let Some(w) = self.team().map(|team| team.who(slug))
            && let Some(row) = crate::index::desk::personal_agent(t, &w)
            && let Some(ai) = self.runs_on(row)
        {
            return ai.into();
        }
        match t.s("provider").filter(|p| crate::provider::known_provider(p) && !crate::provider::in_use::removed(p)) {
            Some(own) => own.to_string(),
            None => {
                if let Some(w) = self.team().map(|t| t.who(slug)).filter(|w| w.personal)
                    && let Some(r) = self.at_desk(slug, t, profile, &w).and_then(|s| s.row)
                    // An unpinned historical desk used the snapshot default's
                    // provider. A later profile edit only changes new tickets.
                    && let Some(p) = t.s("teammate").is_none().then(|| {
                        w.snapshot_default().filter(|old| w.owner_row(old) == Some(r)).and_then(|old| self.runs_on(old))
                    }).flatten().or_else(|| self.runs_on(r))
                {
                    return p.into();
                }
                self.inherited_provider(slug, t, profile)
            }
        }
    }

    /// The AI a ticket nobody picked one for gets on a board without a default teammate, when Claude isn't set up on this
    /// Mac and another AI is: the first that can run, else the first that is set up. None: as ever (Claude).
    pub fn ai_before_setup(&self, slug: &str, profile: Option<&Map<String, Value>>) -> Option<String> {
        use crate::provider::choice::first_can_run;
        let team = self.team()?;
        if profile.and_then(|p| p.get("provider")).and_then(Value::as_str).is_some_and(crate::provider::known_provider) {
            return None;
        }
        let who = team.who(slug);
        if who.personal || who.is_waiting() || who.default().is_some() {
            return None;
        }
        let ais = team.ais();
        if ais.iter().any(|a| a.id == crate::provider::CLAUDE && a.ready) {
            return None;
        }
        first_can_run(&ais).or_else(|| ais.iter().find(|a| a.ready).map(|a| a.id)).map(str::to_string)
    }

    /// `index::desk::picked` for one ticket: the AI it is on or picked; None when it only follows the board.
    pub fn picked_provider(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> Option<String> {
        crate::index::desk::picked(&self.list(slug), t, profile).map(str::to_string)
    }

    pub(super) fn runs_on(&self, row: &Map<String, Value>) -> Option<&'static str> {
        match self.team() {
            Some(t) => t.ai_for(row),
            None => row.get("provider").and_then(Value::as_str).and_then(crate::provider::choice::ai_id),
        }
    }

    /// Who sits at ticket `t`'s desk (`index::desk::at_desk`). None: the board has no teammates yet (a new data folder).
    /// Reads the ticket list in memory; `who` is `Team::who(slug)`, taken once for a whole list.
    pub fn at_desk<'a>(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>, who: &'a crate::team::who::Who) -> Option<crate::team::who::Seat<'a>> {
        crate::index::desk::at_desk(&self.list(slug), t, profile, who, &|r| self.runs_on(r))
    }

    /// The AI ticket `t` gets without its own `provider` (`provider::resolve_provider`'s later layers): its kind's
    /// "Who does tasks" row (tool tickets), else its main ticket's, else the board's (`profile`), else Claude.
    pub fn inherited_provider(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> String {
        let row = if t.tool { super::norm::kind_provider(t.s("kind"), profile.and_then(|p| p.get("taskModels"))) } else { None };
        let main = if row.is_none() { self.main_of(slug, t).filter(|m| m.id != t.id) } else { None };
        let main_ai = main.as_ref().map(|m| self.provider_of(slug, m, profile));
        let board = profile.and_then(|p| p.get("provider")).and_then(Value::as_str);
        crate::provider::resolve_provider(None, row, main_ai.as_deref(), board).to_string()
    }

    /// `Board.deleteTicket`: a main ticket takes its tool tickets with it, deepest first; refused while a merge runs.
    pub fn delete(&self, slug: &str, id: &str) -> Result<(), Refusal> {
        let hooks = self.hooks();
        if let Some(t0) = self.get(slug, id) {
            if t0.main {
                if hooks.merging(slug, id) {
                    return Err((409, "Wait a moment: a merge is running".into()));
                }
                for o in self.tool_tickets(slug, id).into_iter().rev() {
                    if self.get(slug, &o.id).is_some() {
                        self.delete_one(slug, &o.id)?;
                    }
                }
            } else if t0.tool {
                if let Some(main) = self.main_of(slug, &t0) {
                    if hooks.merging(slug, &main.id) {
                        return Err((409, "Wait a moment: a merge is running".into()));
                    }
                }
            }
        }
        self.delete_one(slug, id)
    }

    /// `deleteOne`: its run stopped, its copies and pasted files removed, its folder gone; its family stays, unlinked.
    pub fn delete_one(&self, slug: &str, id: &str) -> Result<(), Refusal> {
        let hooks = self.hooks();
        if self.runs.is_running(slug, id) {
            block(hooks.stop_run(slug, id, None));
        }
        if let Some(t) = self.get(slug, id) {
            block(hooks.remove_copies(slug, &t.json));
            // Files another ticket or a chat still refers to stay (a question form can show another ticket's photo).
            let projects = crate::provider::claude::history::files::projects_dir(None);
            super::shared_files::delete_unshared(&self.index, slug, id, self.attachments_of(slug, &t), &projects);
        }
        {
            let lock = self.lock(slug);
            let _g = lock.lock();
            self.store_delete(slug, id)?;
        }
        self.emit_deleted(slug, id);
        hooks.after_delete(slug, id);
        for o in self.list(slug).tickets.iter() {
            let mut p = Map::new();
            if o.json.get("partOf").and_then(Value::as_str) == Some(id) {
                p.insert("partOf".into(), Value::Null);
                p.insert("partOfVia".into(), Value::Null);
            }
            if o.get("parentSuggestion").and_then(|s| s.get("id")).and_then(Value::as_str) == Some(id) {
                p.insert("parentSuggestion".into(), Value::Null);
            }
            if !p.is_empty() {
                let _ = self.patch(slug, &o.id, p);
            }
        }
        Ok(())
    }

    /// `attachmentsOf`: pasted files its description, comments, waiting messages and chat refer to.
    pub fn attachments_of(&self, slug: &str, t: &Tk) -> Vec<String> {
        let mut texts: Vec<String> = vec![t.body.clone()];
        texts.extend(self.comments(slug, &t.id).iter().filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string)));
        if let Some(Value::Array(q)) = t.get("queued") {
            texts.extend(q.iter().filter_map(|m| m.get("text").and_then(Value::as_str).map(str::to_string)));
        }
        if let Some(sid) = t.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            if let Some(f) = crate::provider::transcript(crate::provider::conversation_provider(&t.json).unwrap_or(crate::provider::CLAUDE), sid)
                && let Ok(text) = std::fs::read_to_string(f)
            {
                texts.push(text);
            }
        }
        super::files::referenced_attachments(&texts)
    }

    /// Short explanation for the dialog and the existing refusal for a move.
    pub(super) fn check_move(&self, slug: &str, t: &Tk) -> Result<(), (&'static str, &'static str)> {
        let id = t.id.as_str();
        if t.status != "backlog" {
            let reason = "Only tickets in Backlog can move to another board.";
            return Err((reason, reason));
        }
        if self.runs.is_running(slug, id) {
            let reason = "A teammate is working on this ticket. Stop it first.";
            return Err((reason, reason));
        }
        if truthy(t.get("worktree")) || truthy(t.get("branch")) {
            return Err((
                "This ticket has work in a copy of the folder.",
                "This ticket has work in a copy of the folder. Delete the ticket or finish it instead of moving it.",
            ));
        }
        let deps = |o: &Tk| match o.get("dependsOn") {
            Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>(),
            _ => Vec::new(),
        };
        let plan_key = t.get("planKey").and_then(Value::as_str).filter(|k| !k.is_empty()).map(str::to_string);
        let linked = t.parent_id.is_some()
            || !deps(t).is_empty()
            || ["branchedFrom", "madeFrom", "plan"].iter().any(|k| truthy(t.get(k)))
            || self.list(slug).tickets.iter().any(|o| {
                o.id != id
                    && (o.parent_id.as_deref() == Some(id)
                        || o.get("branchedFrom").and_then(Value::as_str) == Some(id)
                        || o.get("madeFrom").and_then(Value::as_str) == Some(id)
                        || deps(o).iter().any(|d| d == id || plan_key.as_deref() == Some(d.as_str())))
            });
        if linked {
            return Err((
                "This ticket is linked to other tickets. Remove the links first.",
                "Can't move: this ticket is linked to other tickets. Remove the links first.",
            ));
        }
        Ok(())
    }

    /// `Board.moveTicket`: a fresh Backlog ticket on `target` with the same title, description, tags and start
    /// (`mode`, `fromLink`), then the original goes; its teammate stays behind. Refused while it is linked to other
    /// tickets or has work in a copy of the folder.
    pub fn move_to(&self, slug: &str, id: &str, target: &str) -> Result<Arc<Tk>, Refusal> {
        let t = self.get(slug, id).ok_or_else(|| bad(format!("ticket {id} not found")))?;
        if ckanban_core::DataDir::new(&self.root).profile(target).is_none() {
            return Err((404, format!("board {target} not found")));
        }
        if target == slug {
            return Err(bad("The ticket is already on that board."));
        }
        self.check_move(slug, &t).map_err(|(_, message)| bad(message))?;
        let mut input = Map::new();
        input.insert("title".into(), t.title.clone().into());
        input.insert("body".into(), t.body.clone().into());
        input.insert("status".into(), "backlog".into());
        if let Some(tags) = t.get("tags") {
            input.insert("tags".into(), tags.clone());
        }
        // How it starts: Ask first or Just do it, and that a link or a picture is looked at first.
        if let Some(mode) = t.get("mode") {
            input.insert("mode".into(), mode.clone());
        }
        // The chat stays behind, so a step picked in it doesn't count there.
        let link = super::from_link::set_asked(&t.json, false).or_else(|| t.get(super::from_link::FIELD).cloned());
        if let Some(link) = link.filter(Value::is_object) {
            input.insert(EXTRA_FIELDS.into(), json!({ (super::from_link::FIELD): link }));
        }
        // Create first, delete second: a failure in between leaves the original in place.
        let copy = self.create(target, input)?;
        let gone = {
            let lock = self.lock(slug);
            let _g = lock.lock();
            self.store_delete(slug, id)
        };
        if let Err(e) = gone {
            // The original stays: the copy goes again, so the ticket is on one board only.
            let lock = self.lock(target);
            let _g = lock.lock();
            if self.store_delete(target, &copy.id).is_ok() {
                self.emit_deleted(target, &copy.id);
            }
            return Err(e);
        }
        self.emit_deleted(slug, id);
        self.hooks().after_delete(slug, id);
        Ok(copy)
    }

    /// A board is there as long as its profile.json is.
    fn board_there(&self, slug: &str) -> bool {
        ckanban_core::DataDir::new(self.root.clone()).profile_file(slug).is_file()
    }

    /// The first step of a board's deletion: from here on it takes no new ticket (`insert_ticket`). One that was being
    /// written is finished before this returns, so the deletion of the folder after it takes that one too.
    pub fn close_board(&self, slug: &str) -> std::io::Result<()> {
        let lock = self.lock(slug);
        let _g = lock.lock();
        std::fs::remove_file(ckanban_core::DataDir::new(self.root.clone()).profile_file(slug))
    }

    /// The board's tickets on disk are gone (its folder was deleted): its listing goes too.
    pub fn forget_board(&self, slug: &str) {
        self.index.forget(slug);
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

fn no_record(e: std::io::Error) -> Refusal {
    (500, format!("Nothing was deleted: the board couldn't write down what goes ({e})"))
}

/// Runs an async hook from a blocking thread (the routes run on the blocking pool).
/// Never from an async task: there it would stop the runtime's thread (Tokio refuses with a panic).
pub fn block<T>(f: impl std::future::Future<Output = T>) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => h.block_on(f),
        Err(_) => tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime for a hook").block_on(f),
    }
}

/// `childrenOf`: a planner's children, oldest first.
/// Why the ticket can't leave its plan now (a sibling depends on it), or None. `update` checks it before clearing
/// `parentId`; a caller that writes something else first (`set_part_of`) checks it before that write.
pub fn release_refusal(list: &crate::index::store::BoardList, me: &Arc<Tk>) -> Option<String> {
    let planner = me.parent_id.as_deref()?;
    let users: Vec<&Arc<Tk>> =
        children_of(list, planner).into_iter().filter(|s| s.id != me.id && !resolve_deps(s, &[(*s).clone(), me.clone()]).0.is_empty()).collect();
    if users.is_empty() {
        return None;
    }
    let names: Vec<String> = users.iter().map(|u| format!("\"{}\"", u.title)).collect();
    let verb = if users.len() == 1 { "depends" } else { "depend" };
    Some(format!("{} {verb} on this ticket; change their dependsOn first", names.join(", ")))
}

pub fn children_of<'a>(list: &'a crate::index::store::BoardList, planner: &str) -> Vec<&'a Arc<Tk>> {
    let mut out: Vec<&Arc<Tk>> = list.direct_tasks(planner).collect();
    out.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.order.partial_cmp(&b.order).unwrap_or(std::cmp::Ordering::Equal)));
    out
}

fn depends_on(t: &Tk) -> Vec<String> {
    match t.get("dependsOn") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

/// `resolveDeps`: (the siblings a ticket depends on, the references that match none).
pub fn resolve_deps(t: &Tk, siblings: &[Arc<Tk>]) -> (Vec<Arc<Tk>>, Vec<String>) {
    let mut deps = Vec::new();
    let mut missing = Vec::new();
    for r in depends_on(t) {
        let found = siblings.iter().find(|s| {
            s.id != t.id && (s.id == r || s.get("planKey").and_then(Value::as_str).is_some_and(|k| !k.is_empty() && k == r))
        });
        match found {
            Some(d) => deps.push(d.clone()),
            None => missing.push(r),
        }
    }
    (deps, missing)
}

/// `findCycle`: titles along a dependency cycle among the children, or None.
pub fn find_cycle(children: &[Arc<Tk>]) -> Option<Vec<String>> {
    #[derive(PartialEq)]
    enum S {
        Visiting,
        Done,
    }
    fn visit(t: &Arc<Tk>, children: &[Arc<Tk>], state: &mut HashMap<String, S>, stack: &mut Vec<Arc<Tk>>) -> Option<Vec<String>> {
        match state.get(&t.id) {
            Some(S::Done) => return None,
            Some(S::Visiting) => {
                let at = stack.iter().position(|x| Arc::ptr_eq(x, t) || x.id == t.id).unwrap_or(0);
                let mut out: Vec<String> = stack[at..].iter().map(|x| x.title.clone()).collect();
                out.push(t.title.clone());
                return Some(out);
            }
            None => {}
        }
        state.insert(t.id.clone(), S::Visiting);
        stack.push(t.clone());
        for d in resolve_deps(t, children).0 {
            if let Some(c) = visit(&d, children, state, stack) {
                return Some(c);
            }
        }
        stack.pop();
        state.insert(t.id.clone(), S::Done);
        None
    }
    let mut state = HashMap::new();
    let mut stack = Vec::new();
    for c in children {
        if let Some(cycle) = visit(c, children, &mut state, &mut stack) {
            return Some(cycle);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::StandIn;

    fn board() -> (tempfile::TempDir, Arc<Tickets>) {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::write(d.path().join("profiles/b/profile.json"), "{\"name\":\"B\",\"slug\":\"b\",\"path\":\"/tmp\",\"createdAt\":\"x\"}\n").unwrap();
        let index = Index::new(d.path());
        let t = Tickets::new(index, Arc::new(Bus::new()), Arc::new(StandIn), Arc::new(|s: &str| s.replace("sk-secret-1", "***")));
        (d, t)
    }

    /// Something still going (an automation's check, a job) makes its ticket after the board was deleted.
    #[test]
    fn a_ticket_for_a_deleted_board_is_refused_and_brings_nothing_back() {
        let (d, tickets) = board();
        tickets.create("b", input("While it is there", "backlog")).unwrap();
        std::fs::remove_dir_all(d.path().join("profiles/b")).unwrap();
        tickets.forget_board("b");
        for made in [tickets.create("b", input("Late", "ready")), tickets.create_quiet("b", input("Late", "backlog")), tickets.create_from_chat("b", "t_20261226_aaaa", input("Late", "backlog"))] {
            assert_eq!(made.unwrap_err(), (404, "board b not found".to_string()));
        }
        assert!(!d.path().join("profiles/b").exists());
        // A new board of that name takes tickets again.
        std::fs::create_dir_all(d.path().join("profiles/b")).unwrap();
        std::fs::write(d.path().join("profiles/b/profile.json"), "{\"name\":\"B\",\"slug\":\"b\",\"path\":\"/tmp\",\"createdAt\":\"y\"}\n").unwrap();
        tickets.create("b", input("First", "backlog")).unwrap();
        assert_eq!(tickets.list("b").tickets.len(), 1);
    }

    fn input(title: &str, status: &str) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("title".into(), title.into());
        m.insert("status".into(), status.into());
        m
    }

    const RULE: &str = "For a new feature, a redesign, or removing something, make a ticket in Planning with a mockup or short plan, and ask me there.";

    #[test]
    fn standing_rules_at_start_and_retry() {
        let (_d, tickets) = board();
        let mut request = input("Morning check", "ready");
        request.insert("body".into(), RULE.into());
        for over in [false, true] {
            request.insert(EXTRA_FIELDS.into(), json!({"lookRound": {"over": over}}));
            let mut t = (*tickets.create("b", request.clone()).unwrap()).clone();
            tickets.check_start("b", &t).unwrap();
            t.status = "done".into();
            tickets.check_start_asked("b", &t).unwrap();
            t.body = "Screen changes: yes\n## Target design\nmissing.html".into();
            tickets.check_design("b", &t).unwrap();
        }
        request.remove(EXTRA_FIELDS);
        request.insert("scheduleId".into(), "morning".into());
        let mut t = (*tickets.create("b", request).unwrap()).clone();
        tickets.check_start("b", &t).unwrap();
        t.status = "done".into();
        tickets.check_start_asked("b", &t).unwrap();
        for body in ["Screen changes: yes", "## Target design\nmissing.html"] {
            t.body = body.into();
            assert!(tickets.check_design("b", &t).is_err());
        }
    }

    #[test]
    fn only_live_look_work_can_settle_designs_during_the_run() {
        use crate::team::look;
        let (d, tickets) = board();
        let bot = "a".repeat(32);
        let dir = look::dir(d.path(), &bot);
        std::fs::create_dir_all(&dir).unwrap();
        let index = json!({"version":1,"revision":1,"enabled":true,"upgraded":true,
            "bots":[{"id":bot,"profile":{"name":"pip","label":"Pip","does":"","agent":{"provider":"claude"}},"origin":"claude"}]});
        std::fs::write(dir.parent().unwrap().join("index.json"), index.to_string()).unwrap();
        let backup = dir.parent().unwrap().join("backup");
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("scope.json"), r#"{"rows":[],"settings":{},"overrides":{}}"#).unwrap();
        let settings = |enabled: bool, since: &str| {
            let v = json!({"v":look::VERSION,"look":{"enabled":enabled,"mode":"act","since":since,"where":"all"}});
            std::fs::write(dir.join("routines.json"), v.to_string()).unwrap();
        };
        let mut request = input("Redesign the basket", "ready");
        request.insert("body".into(), "Screen changes: yes".into());
        request.insert(EXTRA_FIELDS.into(), json!({"startedBy":{"look":{"bot":bot,"since":"one"}}}));
        settings(true, "one");
        let mut t = tickets.create("b", request.clone()).unwrap();
        tickets.check_start("b", &t).unwrap();
        Arc::make_mut(&mut t).status = "done".into();
        tickets.check_start_asked("b", &t).unwrap();
        for (on, since) in [(false, "one"), (true, "two")] {
            settings(on, since);
            assert!(tickets.create("b", request.clone()).is_err());
            assert!(tickets.check_start_asked("b", &t).is_err());
        }
        settings(true, "one");
        Arc::make_mut(&mut t).json["startedBy"]["look"]["over"] = true.into();
        assert!(tickets.check_start_asked("b", &t).is_err());
    }

    #[test]
    fn invalid_look_marks_and_one_time_jobs_still_need_designs() {
        let (_d, tickets) = board();
        for extra in [json!({"startedBy":{"look":{}}}), json!({"lookRound":true}), json!({"jobId":"once"})] {
            let mut request = input("Morning check", "ready");
            request.insert("body".into(), RULE.into());
            request.insert(EXTRA_FIELDS.into(), extra);
            assert!(tickets.create("b", request.clone()).unwrap_err().1.contains("reads as a screen change"));
            request.insert("status".into(), "backlog".into());
            let t = tickets.create("b", request).unwrap();
            assert!(tickets.check_start("b", &t).unwrap_err().contains("reads as a screen change"));
        }
    }

    #[test]
    fn conversion_parent_deleted_after_validation() {
        let (_d, tickets) = board();
        let parent = tickets.create("b", input("Feature", "backlog")).unwrap();
        struct DeleteAfterCheck(std::sync::Weak<Tickets>);
        impl BoardHooks for DeleteAfterCheck {
            fn place_in_feature(&self, slug: &str, input: &mut Map<String, Value>) -> Result<(), String> {
                let tickets = self.0.upgrade().unwrap();
                let id = input["partOf"].as_str().unwrap();
                assert!(tickets.get(slug, id).is_some());
                tickets.delete(slug, id).unwrap();
                Ok(())
            }
        }
        tickets.set_hooks(Arc::new(DeleteAfterCheck(Arc::downgrade(&tickets))));
        let mut child = input("Chat", "backlog");
        child.insert("partOf".into(), json!(parent.id));
        assert!(tickets.create("b", child).is_err());
        assert!(tickets.list("b").tickets.is_empty());
    }

    #[test]
    fn design_only_approval_cannot_start_a_build() {
        let (_d, tickets) = board();
        struct Links;
        impl BoardHooks for Links {
            fn place_in_feature(&self, _: &str, _: &mut Map<String, Value>) -> Result<(), String> { Ok(()) }
        }
        tickets.set_hooks(Arc::new(Links));
        let main = tickets.create("b", json!({"title":"Improve UI","main":true,"status":"planning","body":"Go ahead with the design"}).as_object().unwrap().clone()).unwrap();
        let refused = tickets.create("b", input("New screen", "ready")).unwrap_err().1;
        assert!(refused.starts_with("No ticket was created: ") && refused.contains("Target design"), "{refused}");
        assert_eq!(tickets.list("b").tickets.len(), 1);
        let task = |kind: &str| tickets.create("b", json!({"title":"Task","tool":true,"parentId":main.id,"kind":kind}).as_object().unwrap().clone());
        assert!(task("build").is_err());
        assert!(task("explore").is_ok());
        assert!(task("review").is_ok());
        for kind in ["test", "fix", "round", "group", "with_you"] {
            assert!(task(kind).is_err(), "{kind}");
        }
        let start = json!({"status":"ready"}).as_object().unwrap().clone();
        assert!(tickets.update("b", &main.id, &start, true).unwrap_err().1.contains("Target design"));
        assert_eq!(tickets.get("b", &main.id).unwrap().status, "planning");
        tickets.patch("b", &main.id, json!({"body":"## Target design\nUser skipped mockups\nAgreed design: blue tabs"}).as_object().unwrap().clone()).unwrap();
        assert!(task("build").is_err());
        assert_eq!(tickets.update("b", &main.id, &start, true).unwrap().status, "ready");
        assert!(task("build").is_err());
        tickets.patch("b", &main.id, json!({"status":"in_progress"}).as_object().unwrap().clone()).unwrap();
        assert!(task("build").is_ok());
    }

    #[test]
    fn a_step_sits_with_its_main_ticket_s_teammate() {
        let (d, t) = board();
        let row = |v: Value| v.as_object().cloned().unwrap();
        let who = crate::team::who::Who::new(
            vec![
                row(serde_json::json!({ "name": "claude", "provider": "claude", "aiOf": "claude", "source": "global" })),
                row(serde_json::json!({ "name": "codex", "provider": "codex", "aiOf": "codex", "source": "global" })),
                row(serde_json::json!({ "name": "critic", "provider": "claude", "source": "global" })),
                // Saved by an older version, without an AI.
                row(serde_json::json!({ "name": "oldie", "source": "global" })),
            ],
            None,
            None,
        );
        let mut n = 0;
        let mut seat = |main: &str, more: &str| {
            n += 2;
            let file = |id: i32, head: String| {
                let dir = d.path().join(format!("profiles/b/tickets/t_{id}"));
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join("ticket.md"), format!("---\nid: t_{id}\ntitle: T\nstatus: backlog\norder: {id}\n{head}---\nx")).unwrap();
            };
            file(n, format!("main: true\nteammate: {main}\n"));
            file(n + 1, format!("partOf: t_{n}\n{more}"));
            let s = t.get("b", &format!("t_{}", n + 1)).unwrap();
            t.at_desk("b", &s, None, &who).unwrap().name
        };
        assert_eq!((seat("critic", ""), seat("oldie", "")), ("critic".into(), "oldie".into()));
        assert_eq!((seat("critic", "provider: codex\n"), seat("critic", "teammate: claude\n")), ("codex".into(), "claude".into()));
    }

    #[test]
    fn create_update_delete_keep_the_listing_and_files_in_step() {
        let (_d, t) = board();
        let a = t.create("b", input("⭐ A", "backlog")).unwrap();
        let b = t.create("b", input("B", "backlog")).unwrap();
        let r1 = t.create("b", input("R1", "ready")).unwrap();
        let r2 = t.create("b", input("R2", "in_progress")).unwrap();
        assert_eq!((a.title.as_str(), a.get("important")), ("⭐ A", None));
        // Backlog: each new card on top; Ready: a queue (In progress queues there too).
        assert!(b.order < a.order);
        assert_eq!((r2.status.as_str(), r2.order), ("ready", r1.order + 1.0));
        let list = t.list("b");
        assert_eq!(list.tickets.len(), 4);
        assert!(t.ticket_file("b", &a.id).exists());

        let mut p = Map::new();
        p.insert("status".into(), "done".into());
        p.insert("pinned".into(), true.into());
        let done = t.update("b", &a.id, &p, true).unwrap();
        assert_eq!(done.status, "done");
        assert!(done.get("doneAt").is_some_and(Value::is_string));
        assert_eq!(done.get("pinnedAt"), Some(&Value::Null));
        let mut p = Map::new();
        p.insert("status".into(), "backlog".into());
        let back = t.update("b", &a.id, &p, true).unwrap();
        assert_eq!(back.get("reopenedFrom"), Some(&serde_json::json!({ "status": "done", "outcome": null })));
        // The file says the same as the listing.
        let file = tfile::read(&t.ticket_file("b", &a.id)).unwrap().unwrap().unwrap();
        assert_eq!(file.to_json()["reopenedFrom"], back.json["reopenedFrom"]);

        let mut p = Map::new();
        p.insert("body".into(), "x".into());
        p.insert("expectedBody".into(), "not it".into());
        assert_eq!(t.update("b", &a.id, &p, true).unwrap_err().0, 409);
        // The same save again (its answer got lost) is saved already, also with a saved key the file leaves out.
        t.set_ticket_mask(Arc::new(|_: &str, s: &str| s.replace("sk-secret-1", "***")));
        for text in ["A new plan", "Uses sk-secret-1"] {
            let was = t.get("b", &a.id).unwrap().body.clone();
            let p = Map::from_iter([("body".to_string(), Value::from(text)), ("expectedBody".to_string(), was.into())]);
            for _ in 0..2 {
                assert_eq!(t.update("b", &a.id, &p, true).map(|_| ()), Ok(()), "{text}");
            }
        }
        assert_eq!(t.get("b", &a.id).unwrap().body, "Uses ***");

        t.delete("b", &b.id).unwrap();
        assert!(!t.ticket_dir("b", &b.id).exists());
        assert!(t.list("b").get(&b.id).is_none());
    }

    /// Two of the same start at once: the second looks at the ticket again once it may start.
    #[test]
    fn a_start_that_waited_for_the_same_one_changes_nothing() {
        let (_d, t) = board();
        let a = t.create("b", input("A", "backlog")).unwrap();
        t.patch("b", &a.id, Map::from_iter([("status".to_string(), "review".into())])).unwrap();
        let start = |saw: &str| Map::from_iter([("status".to_string(), Value::from("ready")), ("sawStatus".to_string(), saw.into()), ("title".to_string(), "Renamed".into())]);
        let after = t.update("b", &a.id, &start("backlog"), true).unwrap();
        assert_eq!((after.status.as_str(), after.title.as_str(), after.get("sawStatus")), ("review", "Renamed", None));
        assert_eq!(t.update("b", &a.id, &start("review"), true).unwrap().status, "ready");
    }

    /// Runs of a board: `now`, one goes; `on_lock`, one starts right before the start lock is given.
    #[derive(Default)]
    struct Runs {
        now: std::sync::atomic::AtomicBool,
        on_lock: bool,
        lock: parking_lot::ReentrantMutex<()>,
    }
    impl RunControl for Runs {
        fn start_guard(&self) -> Option<parking_lot::ReentrantMutexGuard<'_, ()>> {
            if self.on_lock {
                self.now.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            Some(self.lock.lock())
        }
        fn is_running(&self, _: &str, _: &str) -> bool {
            self.now.load(std::sync::atomic::Ordering::SeqCst)
        }
        fn running_key(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn holds_slot(&self, _: &str, _: &str) -> bool {
            false
        }
        fn start(&self, _: &str, _: &str) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn stop(&self, _: &str, _: &str) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn chat(&self, _: &str, _: &str, _: &str) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn active_work(&self) -> Vec<String> {
            Vec::new()
        }
        fn busy_boards(&self) -> Vec<String> {
            Vec::new()
        }
        fn running_tickets(&self) -> Vec<(String, String)> {
            Vec::new()
        }
    }
    /// Counts the runs a write stops.
    #[derive(Default)]
    struct Stops(std::sync::atomic::AtomicUsize);
    impl BoardHooks for Stops {
        fn stop_run(&self, _: &str, _: &str, _: Option<&str>) -> futures_util::future::BoxFuture<'_, ()> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {})
        }
    }

    /// Done pressed on a page that still showed Need me with nobody at work: the run that goes now isn't cut off.
    #[test]
    fn done_from_an_old_page_leaves_work_that_started_again() {
        for (on_lock, body, refused) in [
            (false, json!({ "status": "done", "sawStatus": "review" }), true),
            // The run starts between the press and the lock.
            (true, json!({ "status": "done", "sawStatus": "review" }), true),
            (false, json!({ "status": "done" }), false),
            (false, json!({ "status": "done", "sawStatus": "in_progress" }), false),
            (false, json!({ "status": "planning", "sawStatus": "review" }), false),
        ] {
            // The ticket was closed already when a follow-up woke it, or still waits in Need me.
            for status in ["review", "done"] {
                let d = tempfile::tempdir().unwrap();
                std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
                std::fs::write(d.path().join("profiles/b/profile.json"), r#"{"name":"B","slug":"b","path":"/tmp","createdAt":"x"}"#).unwrap();
                let runs = Arc::new(Runs { on_lock, ..Default::default() });
                let t = Tickets::new(Index::new(d.path()), Arc::new(Bus::new()), runs.clone(), Arc::new(|s: &str| s.to_string()));
                let stops = Arc::new(Stops::default());
                t.set_hooks(stops.clone());
                let a = t.create("b", input("A", status)).unwrap();
                runs.now.store(!on_lock, std::sync::atomic::Ordering::SeqCst);
                let got = t.update("b", &a.id, body.as_object().unwrap(), true);
                let stopped = stops.0.load(std::sync::atomic::Ordering::SeqCst);
                if refused {
                    let (code, why) = got.err().unwrap_or_else(|| panic!("{body} on {status} went through"));
                    assert_eq!((code, why.as_str()), (409, "Claude started working again. Stop it first, or wait until it's finished."));
                    assert_eq!((stopped, t.get("b", &a.id).unwrap().status.as_str()), (0, status));
                } else {
                    assert_eq!((got.unwrap().status.as_str(), stopped), (body["status"].as_str().unwrap(), 1), "{body} on {status}");
                }
            }
        }
        // Nobody at work: Done, and nothing of the page's field is kept.
        let (_d, t) = board();
        let a = t.create("b", input("A", "review")).unwrap();
        let after = t.update("b", &a.id, json!({ "status": "done", "sawStatus": "review" }).as_object().unwrap(), true).unwrap();
        assert_eq!((after.status.as_str(), after.get("sawStatus")), ("done", None));
    }

    #[test]
    fn tickets_made_at_once_keep_their_order() {
        let (_d, t) = board();
        let made: Vec<_> = (0..50).map(|i| t.create("b", input(&format!("T{i}"), "backlog")).unwrap()).collect();
        for w in made.windows(2) {
            assert!(w[0].created_at < w[1].created_at, "{} then {}", w[0].created_at, w[1].created_at);
        }
    }

    #[test]
    fn comments_are_masked_as_they_are_written() {
        let (_d, t) = board();
        let a = t.create("b", input("A", "backlog")).unwrap();
        let c = t.add_comment("b", &a.id, "key sk-secret-1 here", None).unwrap();
        assert_eq!((c["author"].as_str(), c["text"].as_str()), (Some("user"), Some("key *** here")));
        let n = t.add_comment("b", &a.id, "from a run", Some("t_x")).unwrap();
        assert_eq!((n["author"].as_str(), n["from"].as_str()), (Some("ai"), Some("t_x")));
        let all = t.comments("b", &a.id);
        assert_eq!(all.len(), 2);
        let raw = std::fs::read_to_string(t.ticket_dir("b", &a.id).join("comments.jsonl")).unwrap();
        assert!(!raw.contains("sk-secret-1"));
        assert!(raw.starts_with("{\"id\":"));
    }

    #[test]
    fn move_check_uses_the_whole_board_and_refreshes_after_edits() {
        let (_d, t) = board();
        let a = t.create("b", input("A", "backlog")).unwrap();
        let other = t.create("b", input("Off page", "backlog")).unwrap();
        let patch = |id: &str, v: Value| t.patch("b", id, v.as_object().unwrap().clone()).unwrap();
        let a = patch(&a.id, json!({"partOf":"feature", "planKey":"step"}));
        assert!(t.check_move("b", &a).is_ok());
        for (field, value) in [
            ("parentId", json!(a.id)), ("branchedFrom", json!(a.id)), ("madeFrom", json!(a.id)),
            ("dependsOn", json!([a.id])), ("dependsOn", json!(["step"])),
        ] {
            let linked = patch(&other.id, json!({(field): value}));
            for ticket in [&a, &linked] {
                assert!(t.check_move("b", ticket).unwrap_err().0.contains("linked"), "{field}");
            }
            patch(&other.id, json!({(field): null}));
            assert!(t.check_move("b", &a).is_ok());
        }
        for field in ["branch", "worktree"] {
            let copy = patch(&other.id, json!({(field): "copy"}));
            assert!(t.check_move("b", &copy).unwrap_err().0.contains("folder"));
            patch(&other.id, json!({(field): null}));
        }
    }

    #[test]
    fn moves_only_a_free_backlog_ticket() {
        let (d, t) = board();
        std::fs::create_dir_all(d.path().join("profiles/o")).unwrap();
        std::fs::write(d.path().join("profiles/o/profile.json"), "{\"name\":\"O\",\"slug\":\"o\",\"path\":\"/tmp\",\"createdAt\":\"x\"}\n").unwrap();
        let a = t.create("b", input("A", "backlog")).unwrap();
        let r = t.create("b", input("R", "review")).unwrap();
        assert_eq!(t.move_to("b", &r.id, "o").unwrap_err().1, "Only tickets in Backlog can move to another board.");
        let moved = t.move_to("b", &a.id, "o").unwrap();
        assert_eq!(moved.title, "A");
        assert!(t.get("b", &a.id).is_none());
        assert!(t.get("o", &moved.id).is_some());
    }

    #[test]
    fn a_moved_ticket_starts_the_way_it_would_have() {
        use super::super::from_link;
        let (d, t) = board();
        std::fs::create_dir_all(d.path().join("profiles/o")).unwrap();
        std::fs::write(d.path().join("profiles/o/profile.json"), "{\"name\":\"O\",\"slug\":\"o\",\"path\":\"/tmp\",\"createdAt\":\"x\"}\n").unwrap();
        let moved = |mode: &str, body: &str, link: Option<Value>| {
            let mut i = input("A", "backlog");
            i.insert("mode".into(), mode.into());
            i.insert("body".into(), body.into());
            if let Some(l) = link {
                i.insert(EXTRA_FIELDS.into(), json!({ (from_link::FIELD): l }));
            }
            let a = t.create("b", i).unwrap();
            let id = t.move_to("b", &a.id, "o").unwrap().id.clone();
            // As its file says it.
            tfile::read(&t.ticket_file("o", &id)).unwrap().unwrap().unwrap().meta
        };
        let plain = moved("interview", "Which colour?", None);
        assert_eq!((plain.get("mode"), plain.get(from_link::FIELD)), (Some(&json!("interview")), None));
        assert_eq!(moved("auto", "Paint it red", None).get("mode"), Some(&json!("auto")));

        let img = format!("![image](/api/attachments/{}.png)", "a".repeat(32));
        let picture = from_link::picture(&img).unwrap();
        let m = moved("interview", &img, Some(picture.clone()));
        assert_eq!((&m["mode"], &m[from_link::FIELD]), (&json!("interview"), &picture));
        assert!(from_link::start_refusal(&m, &img, false).is_some());

        let url = "https://a.b/c";
        let mut link = from_link::field(&json!(url), "b link", url).unwrap();
        let bare = link.clone();
        // Its chat stays behind, and the pick made in it too.
        link["asked"] = true.into();
        let m = moved("interview", url, Some(link));
        assert_eq!((&m["mode"], &m[from_link::FIELD]), (&json!("interview"), &bare));
        assert!(from_link::start_refusal(&m, url, from_link::asked(&m)).is_some());
    }

    #[test]
    fn card_answers_at_once_all_stay() {
        let (_d, t) = board();
        let a = t.create("b", input("A", "backlog")).unwrap();
        std::thread::scope(|sc| {
            for w in 0..4 {
                let (t, id) = (t.clone(), a.id.clone());
                sc.spawn(move || {
                    for i in 0..40 {
                        t.set_entry("b", &id, "squadCards", &format!("c{w}_{i}"), serde_json::json!({ "state": "dismissed" })).unwrap();
                    }
                });
            }
        });
        let n = |tk: &Tk| tk.get("squadCards").and_then(Value::as_object).map_or(0, |m| m.len());
        assert_eq!(n(&t.get("b", &a.id).unwrap()), 160);
        let file = tfile::read(&t.ticket_file("b", &a.id)).unwrap().unwrap().unwrap();
        assert_eq!(file.meta["squadCards"].as_object().unwrap().len(), 160);
    }

    #[test]
    fn a_folder_that_cant_be_removed_keeps_the_ticket() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, t) = board();
        let a = t.create("b", input("A", "backlog")).unwrap();
        let dir = t.ticket_dir("b", &a.id);
        std::fs::write(dir.join("comments.jsonl"), "").unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let r = t.delete("b", &a.id);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(r.unwrap_err().0, 500);
        assert!(t.list("b").get(&a.id).is_some());
        assert!(t.get("b", &a.id).is_some());
    }

    /// Records each `fresh_for_work` call (ticket, choice, its status then) and writes a new session id like the run
    /// loop's fresh start does.
    struct FreshSpy {
        calls: Mutex<Vec<(String, Option<bool>, String)>>,
        tickets: std::sync::OnceLock<std::sync::Weak<Tickets>>,
    }
    impl BoardHooks for FreshSpy {
        fn fresh_for_work(&self, slug: &str, id: &str, choice: Option<bool>) {
            let t = self.tickets.get().and_then(|w| w.upgrade()).unwrap();
            let status = t.get(slug, id).unwrap().status.clone();
            self.calls.lock().push((id.to_string(), choice, status));
            if choice != Some(false) {
                t.patch(slug, id, json!({ "sessionId": "new", "freshSession": true }).as_object().unwrap().clone()).unwrap();
            }
        }
    }

    #[test]
    fn simultaneous_starts_prepare_only_one_work_chat() {
        let (_d, t) = board();
        let spy = Arc::new(FreshSpy { calls: Mutex::new(vec![]), tickets: Default::default() });
        spy.tickets.set(Arc::downgrade(&t)).ok();
        t.set_hooks(spy.clone());
        let main = t.create("b", input("Start", "planning")).unwrap();
        let gate = std::sync::Barrier::new(2);
        let start = || {
            gate.wait();
            let result = t.update("b", &main.id, json!({"status":"ready"}).as_object().unwrap(), true);
            if let Err((code, message)) = result {
                assert_eq!(code, 409, "{message}");
                assert!(message.contains("already being processed"));
            }
        };
        std::thread::scope(|scope| {
            scope.spawn(start);
            start();
        });
        assert_eq!(spy.calls.lock().len(), 1);
        assert_eq!(t.get("b", &main.id).unwrap().status, "ready");
    }

    #[test]
    fn every_move_from_planning_to_ready_asks_for_a_fresh_work_chat_first() {
        let (_d, t) = board();
        let spy = Arc::new(FreshSpy { calls: Mutex::new(vec![]), tickets: Default::default() });
        spy.tickets.set(Arc::downgrade(&t)).ok();
        t.set_hooks(spy.clone());
        let status = |s: &str| json!({ "status": s }).as_object().unwrap().clone();
        let with = |s: &str, fresh: bool| json!({ "status": s, "freshChat": fresh, "title": "Applied" }).as_object().unwrap().clone();
        let a = t.create("b", input("Drag", "planning")).unwrap();
        let b = t.create("b", input("Apply ticked", "planning")).unwrap();
        let c = t.create("b", input("Apply unticked", "planning")).unwrap();
        let d = t.create("b", input("From a run", "backlog")).unwrap();
        let e = t.create("b", input("Not to work", "planning")).unwrap();
        let f = t.create("b", input("Already working", "review")).unwrap();
        // A drag, the phone's move menu (the user's PATCH {status}): no choice, the size decides.
        let moved = t.update("b", &a.id, &status("ready"), true).unwrap();
        // "Apply & start work" with the box ticked and unticked: the choice goes along.
        t.update("b", &b.id, &with("ready", true), true).unwrap();
        let unticked = t.update("b", &c.id, &with("ready", false), true).unwrap();
        // The CLI and move_ticket (a run's PATCH, by_user false), from Backlog too.
        t.update("b", &d.id, &status("ready"), false).unwrap();
        // Other moves don't ask.
        t.update("b", &e.id, &status("backlog"), true).unwrap();
        t.update("b", &f.id, &status("ready"), true).unwrap();
        t.update("b", &b.id, &status("ready"), true).unwrap();
        let calls = spy.calls.lock().clone();
        let p = "planning".to_string();
        assert_eq!(
            calls,
            vec![(a.id.clone(), None, p.clone()), (b.id.clone(), Some(true), p.clone()), (c.id.clone(), Some(false), p), (d.id.clone(), None, "backlog".into())]
        );
        // The fresh start lands before the move, and both stay; the choice itself isn't stored.
        assert_eq!((moved.status.as_str(), moved.get("sessionId"), moved.get("freshSession")), ("ready", Some(&json!("new")), Some(&json!(true))));
        assert_eq!((unticked.status.as_str(), unticked.title.as_str(), unticked.get("freshChat")), ("ready", "Applied", None));
        assert_eq!(unticked.get("sessionId").and_then(Value::as_str) == Some("new"), false);
    }

    #[test]
    fn a_one_session_start_that_does_not_start_the_work_says_so() {
        let (_d, t) = board();
        let notes = |id: &str| -> Vec<String> { t.comments("b", id).iter().filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string)).collect() };
        let start = json!({ "status": "ready", "oneSession": true }).as_object().unwrap().clone();
        // Already past Planning: nothing switches, and the chat says why.
        let r = t.create("b", input("In review", "review")).unwrap();
        let moved = t.update("b", &r.id, &start, true).unwrap();
        assert_eq!(moved.status, "ready");
        assert_eq!(notes(&r.id), vec![ONE_SESSION_NOT_STARTING.to_string()]);
        assert!(moved.get("oneSession").is_none());
        // From Planning the switch is asked for even on a plain ticket, so its refusal shows too.
        let p = t.create("b", input("Plain", "planning")).unwrap();
        t.update("b", &p.id, &start, true).unwrap();
        assert!(notes(&p.id).iter().any(|n| n.starts_with("Couldn't run it as one session:")), "{:?}", notes(&p.id));
    }

    #[test]
    fn cycles_and_dependencies() {
        let mk = |id: &str, title: &str, deps: &[&str]| Arc::new(Tk::from_json(serde_json::json!({ "id": id, "title": title, "dependsOn": deps }).as_object().unwrap().clone(), false));
        let kids = vec![mk("a", "A", &["b"]), mk("b", "B", &["a"]), mk("c", "C", &["zz"])];
        assert_eq!(find_cycle(&kids), Some(vec!["A".to_string(), "B".to_string(), "A".to_string()]));
        assert_eq!(resolve_deps(&kids[2], &kids).1, vec!["zz".to_string()]);
    }
}

/// `cancelSlotWait`'s change, from the ticket as it is: back to where it was before it waited for a slot, its queued
/// messages waiting for the user.
fn slot_wait_patch(t: &Map<String, Value>) -> Map<String, Value> {
    let from = t.get("slotWait").and_then(|s| s.get("from")).filter(|f| f.is_object());
    let (status, outcome) = match from {
        Some(f) => (f.get("status").cloned().unwrap_or(Value::Null), f.get("outcome").cloned().unwrap_or(Value::Null)),
        None => (Value::from("review"), t.get("outcome").cloned().unwrap_or(Value::Null)),
    };
    let queued: Vec<Value> = match t.get("queued") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|m| {
                let mut m = m.clone();
                if m.get("state").and_then(Value::as_str) .is_some_and(|s| s == "queued" || s == crate::index::desk::HELD) {
                    m["state"] = "unsent".into();
                }
                m
            })
            .collect(),
        _ => Vec::new(),
    };
    let mut p = Map::new();
    p.insert("status".into(), status);
    p.insert("outcome".into(), outcome);
    p.insert("slotWait".into(), Value::Null);
    p.insert("lastActivity".into(), Value::Null);
    p.insert("queued".into(), Value::Array(queued));
    // As `Board.patch` adds it, last.
    p.insert("lastActivityAt".into(), Value::Null);
    p
}

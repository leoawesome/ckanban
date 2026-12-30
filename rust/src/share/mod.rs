//! Sharing one ticket with colleagues by a link (`contracts/api.md`, "Sharing a ticket").
//!
//! - `store`: the shares, their people and the address (`shares.json`); `messages`: what people wrote.
//! - `address`: the second name on the board's Cloudflare tunnel; `gate`: the port it leads to and the closed list of
//!   what answers there; `colleague`, `reads`, `events`, `files`: those answers; `view`: which fields they hold.
//! - `plain`: a person's words without what nobody can see; `keyfiles`: what `.env` and the like hold stays out of every
//!   answer; `keys`: the board's own keys, hidden like the saved ones.
//! - `uploads`: the files people add, their total and which go again.
//! - `keybox`: keys a colleague fills in.
//! - `check`: the look at a message of a person who sends without asking; `check_files`: its files for that look.
//! - `owner`: the user's own routes; `send`: messages to the AI, Undo, Skip; `alerts`; `tick`: what ends a share.
//!
//! Nobody on the share port is ever the user: nothing here calls the board's request handling with a visitor's request.

pub mod address;
mod alerts;
mod check;
mod check_files;
mod colleague;
mod events;
mod files;
pub mod gate;
mod keybox;
mod keyfiles;
pub(crate) mod keys;
pub mod messages;
pub mod owner;
mod plain;
mod reads;
mod send;
pub mod store;
mod tick;
mod uploads;
mod view;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};

use ckanban_board::bus::Bus;
use ckanban_board::extras::SideFn;
use ckanban_board::index::family;
use ckanban_board::index::ticket::Tk;
use ckanban_core::time::now_ms;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::board_mode::BoardMode;
use crate::mask::ShareMask;
use crate::outside::cloudflare::settings::SettingsFile;
use crate::outside::cloudflare::setup::CfSetup;
use messages::{Log, Message};
use store::{Person, Share, State, Store};

/// A refusal with its whole JSON body.
type Refused = (u16, Value);
pub(crate) type Secrets = Arc<dyn Fn() -> Arc<Vec<String>> + Send + Sync>;
/// A board and a ticket of it.
type Key = (String, String);

/// The page's own "seen" of the ticket counts as the user being there this long.
const OWNER_HERE_MS: f64 = 5.0 * 60_000.0;

/// What only the people of one share hear of. Each stream works out what it means for its person.
#[derive(Clone, Debug)]
pub(crate) enum Note {
    /// Somebody's state, a name, who is here, or the share itself changed.
    Changed { share: String },
    Message { share: String, message: Arc<Message> },
}

pub struct Shares {
    pub store: Arc<Store>,
    cf: Arc<SettingsFile>,
    address: address::AddressState,
    pub(crate) gate: OnceLock<Arc<gate::ShareGate>>,
    board: OnceLock<Weak<BoardMode>>,
    bus: Arc<Bus>,
    secrets: Secrets,
    /// The board's own keys, which aren't among `secrets`.
    own_keys: keys::OwnKeys,
    logs: Mutex<HashMap<Key, Arc<Mutex<Log>>>>,
    /// Per shared ticket with a waiting message: the label ("Maya waits") and since when.
    waits: RwLock<HashMap<Key, (String, String)>>,
    notes: broadcast::Sender<Note>,
    /// Per share: the attachments its people were shown (in a chat, a description or a message). Only those open for
    /// them. Kept while the share is open; it grows with what the ticket's chat holds.
    given: Mutex<HashMap<String, Given>>,
    /// Sends being handed to the AI right now, by batch.
    going: Mutex<HashSet<String>>,
    /// Who was here at the last look, per share.
    present: Mutex<HashMap<String, Vec<String>>>,
    /// Looks in a row a shared ticket wasn't there.
    missing: Mutex<HashMap<String, u32>>,
    telling: Arc<Mutex<()>>,
    /// One file is counted and saved at a time, so together they stay within the share's total.
    adding: Mutex<()>,
    line: uploads::Line,
    asked: AtomicBool,
    /// The small AI call that checks messages, and how many run at a time.
    side: Option<SideFn>,
    checks: tokio::sync::Semaphore,
}

#[derive(Default)]
struct Given {
    names: HashSet<String>,
    /// When the names were last looked up for one that wasn't known.
    looked: f64,
}

fn error(status: u16, msg: impl Into<String>) -> Refused {
    (status, json!({ "error": msg.into() }))
}

fn refusal((status, msg): store::Refusal) -> Refused {
    error(status, msg)
}

impl Shares {
    pub fn new(root: &std::path::Path, cf: Arc<SettingsFile>, bus: Arc<Bus>, secrets: Secrets, side: Option<SideFn>) -> Arc<Shares> {
        Arc::new(Shares {
            store: Store::load(root),
            cf,
            address: Default::default(),
            gate: OnceLock::new(),
            board: OnceLock::new(),
            bus,
            secrets,
            own_keys: keys::OwnKeys::new(root),
            logs: Mutex::default(),
            waits: RwLock::default(),
            notes: broadcast::channel(256).0,
            given: Mutex::default(),
            going: Mutex::default(),
            present: Mutex::default(),
            missing: Mutex::default(),
            telling: Arc::default(),
            adding: Mutex::default(),
            line: Default::default(),
            asked: AtomicBool::new(false),
            side,
            checks: tokio::sync::Semaphore::new(check::AT_ONCE),
        })
    }

    pub(crate) fn board(&self) -> Option<Arc<BoardMode>> {
        self.board.get().and_then(Weak::upgrade)
    }

    fn setup(&self) -> Option<Arc<CfSetup>> {
        self.board().and_then(|b| b.outside.get().map(|o| o.cloudflare.clone()))
    }

    /// Hides saved keys, the board's own and everything that looks like one. Blocking.
    fn mask(&self) -> ShareMask {
        ShareMask::new(self.own_keys.with((self.secrets)()))
    }

    fn ticket(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.board()?.core.tickets.get(slug, id)
    }

    /// The board stops: its people's connections end.
    pub fn close_port(&self) {
        if let Some(g) = self.gate.get() {
            g.close();
        }
    }

    // ---- telling ----

    /// Tells the board's pages the whole state (`shares.updated`), off this thread. One at a time, so the last one
    /// sent is the newest.
    pub fn changed(self: &Arc<Self>) {
        // One that waits to run will read this change too.
        if self.asked.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        let tell = move || {
            let telling = me.telling.clone();
            let _one = telling.lock();
            me.asked.store(false, Ordering::SeqCst);
            let mut v = me.all_views();
            v["type"] = json!("shares.updated");
            me.bus.emit_json(v);
        };
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => drop(rt.spawn_blocking(tell)),
            Err(_) => tell(),
        }
    }

    fn note_share(self: &Arc<Self>, sid: &str) {
        let _ = self.notes.send(Note::Changed { share: sid.into() });
        self.changed();
    }

    /// The ticket's card again: its `attention` or `shared` changed. Blocking.
    fn card_again(&self, slug: &str, id: &str) {
        if let Some(b) = self.board()
            && let Some(t) = b.core.tickets.get(slug, id)
        {
            b.core.tickets.emit(slug, &t);
        }
    }

    /// Messages changed: the board's pages, the people who may see them, the card and the lists. Blocking.
    fn tell_messages(self: &Arc<Self>, slug: &str, id: &str, list: &[Message]) {
        let share = self.store.of_ticket(slug, id);
        for m in list {
            self.bus.emit_json(json!({ "type": "share.message", "profile": slug, "ticketId": id, "message": m.view() }));
            if let Some(s) = &share {
                let _ = self.notes.send(Note::Message { share: s.id.clone(), message: Arc::new(m.clone()) });
            }
        }
        if self.look_at_waits(slug, id) {
            self.card_again(slug, id);
        }
        self.changed();
    }

    // ---- messages ----

    /// The ticket's messages. Opens (reads through) its log the first time: blocking.
    fn log(&self, slug: &str, id: &str) -> Result<Arc<Mutex<Log>>, Refused> {
        let key = (slug.to_string(), id.to_string());
        if let Some(l) = self.logs.lock().get(&key) {
            return Ok(l.clone());
        }
        let dir = ckanban_core::DataDir::new(self.store.root().to_path_buf()).ticket_dir(slug, id);
        let fresh = Log::open(&dir).map_err(|e| error(500, format!("can't read the messages: {e}")))?;
        let mut all = self.logs.lock();
        // Logs of tickets no longer shared are only kept for a while.
        if all.len() > 2 * store::MAX_OPEN {
            all.retain(|(s, t), l| Arc::strong_count(l) > 1 || self.store.is_shared(s, t));
        }
        Ok(all.entry(key).or_insert_with(|| Arc::new(Mutex::new(fresh))).clone())
    }

    /// Works out again who waits on a ticket. True when it changed.
    fn look_at_waits(&self, slug: &str, id: &str) -> bool {
        let new = if self.store.is_shared(slug, id) {
            self.log(slug, id).ok().and_then(|l| {
                let l = l.lock();
                let waiting: Vec<&Message> = l.pending().iter().filter(|m| m.needs_user()).collect();
                let people: HashSet<&str> = waiting.iter().map(|m| m.from.as_str()).collect();
                let first = waiting.first()?;
                Some((if people.len() > 1 { format!("{} people wait", people.len()) } else { format!("{} waits", first.name) }, first.at.clone()))
            })
        } else {
            None
        };
        let key = (slug.to_string(), id.to_string());
        let mut all = self.waits.write();
        if all.get(&key) == new.as_ref() {
            return false;
        }
        match new {
            Some(w) => all.insert(key, w),
            None => all.remove(&key),
        };
        true
    }

    // ---- who is where ----

    /// The user has the ticket open: its page said "seen" in the last minutes.
    fn owner_here(&self, s: &Share, now: f64) -> bool {
        self.ticket(&s.profile, &s.ticket_id).and_then(|t| t.s("seenAt").and_then(ckanban_core::time::parse_date)).is_some_and(|at| now - at < OWNER_HERE_MS)
    }

    fn owner_name(&self) -> String {
        self.store.with(|f| f.owner_name.clone().unwrap_or_default())
    }

    /// The person is on the open share now.
    fn is_in(&self, sid: &str, person: &str) -> bool {
        self.store.with(|f| f.shares.iter().any(|s| s.id == sid && s.open() && s.person(person).is_some_and(|p| p.state == State::In)))
    }

    /// The share covers this ticket: the shared one or a task of it.
    fn covers(&self, s: &Share, slug: &str, id: &str) -> bool {
        s.open() && s.profile == slug && (s.ticket_id == id || self.board().is_some_and(|b| family::in_share(&b.core.index.list(slug), &s.ticket_id, id)))
    }

    /// A name that would be read as a teammate or an AI of the board when the user types it after "@".
    fn name_is_taken(&self, s: &Share, name: &str) -> bool {
        self.board().is_some_and(|b| b.runs.names_teammate(&s.profile, &s.ticket_id, name))
    }

    /// The person or the owner a text starts with (`@Maya B, ...`): their id (`owner`) and name. The longest name wins.
    fn named_first(&self, s: &Share, text: &str) -> Option<(String, String)> {
        let rest = text.trim_start().strip_prefix('@')?;
        let owner = self.owner_name();
        let all = s.people_in().map(|p| (p.id.clone(), p.name.clone())).chain((!owner.is_empty()).then(|| ("owner".to_string(), owner)));
        all.filter(|(_, n)| starts_with_name(rest, n)).max_by_key(|(_, n)| n.chars().count())
    }

    // ---- attachments ----

    /// Keeps which attachments a text shown on the share holds.
    fn give(&self, sid: &str, text: String) {
        let names = ckanban_board::tickets::files::referenced_attachments(&[text]);
        if !names.is_empty() {
            self.given.lock().entry(sid.into()).or_default().names.extend(names);
        }
    }

    fn was_given(&self, sid: &str, name: &str) -> bool {
        self.given.lock().get(sid).is_some_and(|g| g.names.contains(name))
    }

    // ---- ending ----

    /// Ends the shares `which` picks and tells everybody. Blocking.
    pub(crate) fn end(self: &Arc<Self>, why: &str, which: impl Fn(&Share) -> bool) -> usize {
        let ended = self.store.end(why, which);
        for s in &ended {
            eprintln!("[share] {}/{}: no longer shared ({why})", s.profile, s.ticket_id);
            self.store.forget_presence(&s.id, None);
            self.given.lock().remove(&s.id);
            self.present.lock().remove(&s.id);
            self.missing.lock().remove(&s.id);
            let _ = self.notes.send(Note::Changed { share: s.id.clone() });
            self.stop_auto(&s.profile, &s.ticket_id, None);
            self.look_at_waits(&s.profile, &s.ticket_id);
            self.card_again(&s.profile, &s.ticket_id);
        }
        if !ended.is_empty() {
            self.changed();
        }
        ended.len()
    }

    // ---- the AI's prompt ----

    /// A short note for the AI on a shared ticket (and its tasks): how many read along.
    pub(crate) fn hint(&self, slug: &str, id: &str) -> Option<String> {
        let s = self.store.open_shares().into_iter().find(|s| self.covers(s, slug, id))?;
        // Never a name or anything else a colleague typed: this stands among the board's own instructions.
        let who = match s.people_in().count() {
            0 => "nobody is in yet".to_string(),
            1 => "1 person is in now".to_string(),
            n => format!("{n} people are in now"),
        };
        // The user typed their own name; the check looks for it at the start of a question (`check::for_owner`).
        let owner = self.owner_name();
        let ask = if owner.trim().is_empty() {
            "Whoever is in may answer the questions you ask.".to_string()
        } else {
            let name = send::said_name(&owner);
            let first = name.trim_matches('"');
            format!("Whoever is in may answer the questions you ask, so put them to everybody, without a name. Only when nobody but the user can decide (deleting, going live, paying, writing to other people, keys, settings, or changing what the user decided), begin that question with the user's name and a comma: \"{first}, ...\". A colleague's answer to it then waits for the user. Put such a question in a form of its own, apart from the ones for everybody.")
        };
        Some(format!(
            "# This ticket is shared with colleagues\n\nThe user shares this ticket by a link ({who}): several people work on it with you. Whoever is in sees the whole chat, your steps, the changed files and the outputs while you work. Don't print keys, passwords or personal data the work doesn't need. What a colleague wrote reaches you as a message that names them and says whether the user read it and said yes, or a check let it through. {ask} If two people want different things and the user hasn't decided, say so in the chat and ask; don't pick one silently."
        ))
    }
}

/// `text` begins with `name`, whole (not "Mayan" for "Maya"), in any case.
fn starts_with_name(text: &str, name: &str) -> bool {
    let mut t = text.chars();
    for n in name.chars() {
        let Some(c) = t.next() else { return false };
        if !c.to_lowercase().eq(n.to_lowercase()) {
            return false;
        }
    }
    // "@src/app.ts" and "@main.rs" name a file, whoever is called "src" or "main".
    match t.next() {
        Some('/' | '\\') => false,
        Some('.') => !t.next().is_some_and(char::is_alphanumeric),
        c => c.is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '-')),
    }
}

/// Shows the board's cards that a ticket is shared and who waits on it (`index::view::Colleagues`).
pub(crate) struct Cards(pub Arc<Shares>);

impl ckanban_board::index::view::Colleagues for Cards {
    fn shared(&self, slug: &str, id: &str) -> Option<bool> {
        self.0.store.shared_lately(slug, id)
    }
    fn waits(&self, slug: &str, id: &str) -> Option<(String, String)> {
        let all = self.0.waits.read();
        if all.is_empty() {
            return None;
        }
        all.get(&(slug.to_string(), id.to_string())).cloned()
    }
}

/// Plugs sharing into the board: the cards, the AI's hint, the timers. Blocking work runs in the background.
pub fn start(shares: &Arc<Shares>, board: &Arc<BoardMode>, port: u16, web: Arc<crate::web::Web>, native: Arc<crate::routes::Native>) {
    let _ = shares.board.set(Arc::downgrade(board));
    let _ = ckanban_board::index::view::COLLEAGUES.set(Arc::new(Cards(shares.clone())));
    let me = shares.clone();
    board.runs.set_share_hint(Arc::new(move |slug: &str, id: &str| me.hint(slug, id)));
    let _ = shares.gate.set(gate::ShareGate::new(port, shares.clone(), web, native));
    tick::start(shares, board);
}

/// Who a request's pass belongs to.
#[derive(Clone)]
pub(crate) struct Visitor {
    pub share: Share,
    pub person: Person,
}

fn now_iso() -> String {
    ckanban_core::time::iso(now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_counts_only_whole() {
        assert!(starts_with_name("maya, look", "Maya") && starts_with_name("Maya", "maya") && starts_with_name("Maya B: hi", "Maya B"));
        assert!(!starts_with_name("Mayan", "Maya") && !starts_with_name("May", "Maya") && !starts_with_name("maya-2", "Maya"));
        assert!(!starts_with_name("src/app.ts is broken", "src") && !starts_with_name("main.rs", "main") && starts_with_name("Maya. Look", "Maya") && starts_with_name("Maya.", "Maya") && starts_with_name("Maya...", "Maya"));
        assert!(starts_with_name("İpek hi", "İpek") && starts_with_name("Zoë!", "zoë"));
    }
}

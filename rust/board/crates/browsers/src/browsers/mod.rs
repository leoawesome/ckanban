//! R9: shared devices, board browsers, named Chromes and the terminal, ported from `src/browser/` (`devices.ts`,
//! `chromes.ts`, `board-browsers.ts`, `cdp.ts`, `sign-in-signs.ts`, `shell.ts`, `terminals.ts`) and their routes
//! (`src/api/browsers.ts`, the ticket's `/devices`, the board's `/shell` WebSocket). `Browsers` holds them all and is
//! the board's `api::DeviceInfo`.
//!
//! Bun's satellite never starts any of this in board mode (no board browsers' init or upkeep, no terminal watcher), and
//! the routes below are answered here, so `devices.json`, `browsers.json` and `board-browsers.json` have one writer.
//! Board browsers' Chromes are detached: the ones Bun started before the switch are adopted at start (`init`), and Bun
//! adopts Rust's after a switch back, from the same `board-browsers.json` and each Chrome's `DevToolsActivePort`.
//!
//! What this module needs from the board (a ticket's title and copy of the folder, a board's name, path and browser
//! picks) comes through `BoardLookup`: files read on demand (one ticket or board at a time). The terminal watcher's
//! list of linked tickets comes from the R1 index (`linked_from_index`, plugged in by the server).

pub mod board_browsers;
pub mod browser_setup;
pub mod cdp;
pub mod chromes;
pub mod devices;
pub mod history;
pub mod js;
pub mod no_apps;
pub mod last_pages;
pub mod keep_logins;
pub mod login_copy;
pub mod login_health;
pub mod own_chrome;
pub mod procs;
pub mod routes;
pub mod shell;
pub mod sign_in;
pub mod terminals;
pub mod web_pages;
pub mod web_tab;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use ckanban_core::DataDir;
use ckanban_core::datafile::read_json;
use serde_json::{Value, json};

use crate::api::{DeviceInfo, SessionInfo};
use crate::bus::Bus;
use crate::core::Core;
use board_browsers::{BoardBrowsers, BrowserDeps};
use chromes::Chromes;
use devices::Devices;
use shell::ShellManager;
use terminals::{Linked, TerminalWatcher};

/// How often the terminal watcher looks for terminals with a ticket's session (`TerminalWatcher.start`).
const TERMINAL_POLL: Duration = Duration::from_secs(3);

/// A run's browser picks held to its board's list (`Browsers::run_picks`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunPicks {
    pub picks: Vec<chromes::BrowserPick>,
    /// Every pick fell outside the board's list: the refusal, for the run's prompt and the card.
    pub refused: Option<String>,
}

/// What the browser routes read from the board: boards and single tickets, as Bun's JSON.
pub trait BoardLookup: Send + Sync {
    /// Every board's `profile.json`, oldest first (`listProfiles`).
    fn profiles(&self) -> Vec<Value>;
    fn profile(&self, slug: &str) -> Option<Value>;
    /// A ticket as the API sends it (`{...meta, body}`); a file that doesn't parse is Bun's placeholder.
    fn ticket(&self, slug: &str, id: &str) -> Option<Value>;
}

/// A board or ticket name that is one plain path segment (never `..`, a slash or empty).
pub fn safe_segment(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && !s.contains('/') && !s.contains('\\') && !s.contains('\0')
}

/// `BoardLookup` on the data folder's files, one board or ticket at a time.
pub struct FileLookup {
    dir: DataDir,
}

impl FileLookup {
    pub fn new(root: &Path) -> Self {
        FileLookup { dir: DataDir::new(root.to_path_buf()) }
    }
}

impl BoardLookup for FileLookup {
    fn profiles(&self) -> Vec<Value> {
        // A board is a folder under profiles/: a handful, read each time (small, fixed-size data).
        let Ok(rd) = std::fs::read_dir(self.dir.profiles_dir()) else { return Vec::new() };
        let mut out: Vec<Value> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter_map(|s| self.profile(&s)).collect();
        let created = |p: &Value| p.get("createdAt").and_then(Value::as_str).unwrap_or("").to_string();
        out.sort_by_key(created);
        out
    }

    fn profile(&self, slug: &str) -> Option<Value> {
        if !safe_segment(slug) {
            return None;
        }
        read_json(&self.dir.profile_file(slug)).ok().flatten()
    }

    fn ticket(&self, slug: &str, id: &str) -> Option<Value> {
        if !safe_segment(slug) || !safe_segment(id) {
            return None;
        }
        match ckanban_core::ticket::read(&self.dir.ticket_file(slug, id)) {
            Ok(Some(Ok(t))) => Some(t.to_json()),
            Ok(Some(Err(e))) => Some(ckanban_core::ticket::Ticket::corrupt(id, &e, &ckanban_core::time::iso(ckanban_core::time::now_ms())).to_json()),
            _ => None,
        }
    }
}

pub struct Browsers {
    pub root: PathBuf,
    pub devices: Arc<Devices>,
    pub chromes: Arc<Chromes>,
    pub board_browsers: Arc<BoardBrowsers>,
    pub shells: Arc<ShellManager>,
    pub terminals: Arc<TerminalWatcher>,
    pub lookup: Arc<dyn BoardLookup>,
    /// The user's own browsers, open on tickets now.
    pub web_tabs: web_tab::WebTabs,
    bus: Arc<OnceLock<Arc<Bus>>>,
}

fn emit(bus: &OnceLock<Arc<Bus>>, v: Value) {
    if let Some(b) = bus.get() {
        b.emit_json(v);
    }
}

/// What a trip is called where a browser's or device's user is named.
pub(crate) const VISIT: &str = "a visit from the Chat page";

/// `ticket.updated` with the ticket as its file has it (the event stream adds the view).
fn emit_ticket(bus: &OnceLock<Arc<Bus>>, lookup: &dyn BoardLookup, slug: &str, id: &str) {
    if bus.get().is_none() {
        return;
    }
    if let Some(t) = lookup.ticket(slug, id) {
        emit(bus, json!({ "type": "ticket.updated", "profile": slug, "ticket": t }));
    }
}

impl Browsers {
    pub fn new(root: &Path, lookup: Arc<dyn BoardLookup>, sessions: Arc<dyn SessionInfo>) -> Arc<Self> {
        Self::with_deps(root, lookup, sessions, BrowserDeps::real())
    }

    pub fn with_deps(root: &Path, lookup: Arc<dyn BoardLookup>, sessions: Arc<dyn SessionInfo>, deps: BrowserDeps) -> Arc<Self> {
        let bus: Arc<OnceLock<Arc<Bus>>> = Arc::new(OnceLock::new());
        let (b, l) = (bus.clone(), lookup.clone());
        // Who holds or waits changed: those tickets' cards and the Devices screen (`devicesChanged`).
        let devices = Arc::new(Devices::new(
            root,
            Arc::new(move |owners: &[String]| {
                for o in owners {
                    if let Some((slug, id)) = o.split_once('/') {
                        emit_ticket(&b, &*l, slug, id);
                    }
                }
                emit(&b, json!({ "type": "devices.updated" }));
            }),
        ));
        let b = bus.clone();
        let changed = Arc::new(move || emit(&b, json!({ "type": "browsers.updated" })));
        let chromes = Arc::new(Chromes::new(root, changed.clone()));
        let board_browsers = BoardBrowsers::new(root, changed, deps);
        // A one-at-a-time board browser is held through the device queue: the device named as the browser's id.
        // A huddle helper (it can't take_devices) uses its host ticket's turn, and takes it for the host when it is free
        // and nobody waits (never queues); that take ends with the helper's run (`release_lease`).
        let d = devices.clone();
        let weak = Arc::downgrade(&board_browsers);
        board_browsers.set_turn_check(Arc::new(move |key: &str, h: &board_browsers::Holder, id: &str| {
            if h.kind == "chat" {
                // Chat ids are independent of ticket ids. Never borrow a ticket's turn.
                if !d.try_take(&h.slug, &format!("chat:{}", h.id), id, key) {
                    return false;
                }
                // A stop can revoke the grant between the claim check and taking the turn.
                if !weak.upgrade().is_some_and(|bb| bb.has_grant(key)) {
                    d.release_helper(key);
                    return false;
                }
                true
            } else if h.kind == "trip" {
                // It has waited in line already (`claim`).
                d.holds(&h.slug, &format!("chat:{}", h.id), id)
            } else if h.kind == "huddle" {
                d.try_take(&h.slug, &h.id, id, key)
            } else if h.kind == "web" {
                // The user's own browser on a ticket stands in line for itself, never on its task's turn.
                d.holds(&h.slug, &web_tab::turn_id(&h.id), id)
            } else {
                d.holds(&h.slug, &h.id, id)
            }
        }));
        // A sign-in pause started or ended: the task's card and page show it (its view's `signInPause`).
        let (b, l) = (bus.clone(), lookup.clone());
        board_browsers.set_pause_hooks(board_browsers::PauseHooks {
            changed: Some(Arc::new(move |p: &board_browsers::Pause| emit_ticket(&b, &*l, &p.holder.slug, &p.holder.id))),
            ..Default::default()
        });
        // The Google sign-in switch's page in the window names the waiting tasks by title.
        let l = lookup.clone();
        board_browsers.set_title_of(Arc::new(move |slug: &str, id: &str| l.ticket(slug, id).and_then(|t| t.get("title").and_then(Value::as_str).map(str::to_string))));
        let (b, l) = (bus.clone(), lookup.clone());
        let terminals = TerminalWatcher::new(sessions, Arc::new(move |slug: &str, id: &str| emit_ticket(&b, &*l, slug, id)));
        let me = Arc::new(Browsers {
            root: root.to_path_buf(),
            devices,
            chromes,
            board_browsers,
            shells: Arc::new(ShellManager::default()),
            terminals,
            lookup,
            web_tabs: web_tab::WebTabs::default(),
            bus,
        });
        // Every grant and claim of a board browser stays inside the list of the run's board.
        let w = Arc::downgrade(&me);
        me.board_browsers.set_board_check(Arc::new(move |slug: &str, id: &str| {
            // No board: the user's own browser on no ticket (`web_tab`), the only one held for none.
            if slug.is_empty() { Ok(()) } else { w.upgrade().map_or(Ok(()), |b| b.check_board_browser(slug, id)) }
        }));
        me
    }

    /// A huddle helper's run ended: it lets go of its board browsers, and of the one-at-a-time browsers it took for its
    /// host ticket (the next task in line gets them).
    pub fn release_lease(&self, lease: &str) {
        self.board_browsers.release(lease);
        self.devices.release_helper(lease);
        // A trip's place in line and its turn are its own: they end with its run.
        if let Some((slug, id)) = lease.strip_prefix("trip:").and_then(|l| l.split_once('/')).and_then(|(s, r)| Some((s, r.split_once('/')?.0))) {
            self.devices.release_all(slug, &format!("chat:{id}"));
        }
    }

    /// A run's browser tools are about to use the browser (`BoardBrowsers::claim`). A trip from the Chat page waits here
    /// for a one-at-a-time browser, in the same line as the tickets: it can't use `take_devices`.
    pub async fn claim(&self, token: &str, id: &str) -> Result<u16, board_browsers::BrowserError> {
        let single = self.board_browsers.get(id).is_some_and(|b| b.sharing == board_browsers::Sharing::Single);
        if let Some(h) = self.board_browsers.granted(token, id).filter(|h| h.kind == "trip" && single) {
            let owner = format!("chat:{}", h.id);
            if !self.devices.holds(&h.slug, &owner, id) {
                self.check_board_browser(&h.slug, id).map_err(|m| board_browsers::err(403, m))?;
                // One at a time: with two in hand, two trips could wait for each other.
                for d in self.devices.held_by(&h.slug, &owner) {
                    self.board_browsers.drop_holds_of(&d, &format!("trip:{}/{}/", h.slug, h.id));
                    let _ = self.devices.release(&h.slug, &owner, Some(&json!([d])));
                }
                // On a task of its own: a run that stops drops this call, and the place it got or waits for must go too.
                let (devices, bb, slug, tok, name) = (self.devices.clone(), self.board_browsers.clone(), h.slug.clone(), token.to_string(), id.to_string());
                let taken = tokio::spawn(async move {
                    let r = devices.take(&slug, &owner, &json!([name]), devices::TAKE_WAIT_MS).await;
                    if bb.granted(&tok, &name).is_none() {
                        devices.release_all(&slug, &owner);
                    }
                    r
                });
                match taken.await.unwrap_or_else(|e| Err(devices::DeviceError { status: 500, message: e.to_string() })) {
                    Ok(devices::TakeResult::Got { .. }) => {}
                    Ok(devices::TakeResult::Waiting { .. }) => {
                        let name = self.board_browsers.get(id).map_or_else(|| id.to_string(), |b| b.name);
                        return Err(board_browsers::err(409, format!("\"{name}\" is for one task at a time, and another one still has it. You keep your place in line: call the same tool again now to go on waiting.")));
                    }
                    Err(e) => return Err(board_browsers::err(e.status, e.message)),
                }
            }
        }
        self.board_browsers.claim(token, id).await
    }

    /// The one-at-a-time browser a trip waits for: `{browser, by: {title, board, since}}`, None when it waits for none.
    /// From memory but for the holder's title.
    pub fn trip_waits(&self, slug: &str, id: &str) -> Option<Value> {
        let state = self.devices.ticket_state(slug, &format!("chat:{id}"))?;
        let name = state["waiting"]["names"][0].as_str()?;
        let by = self.devices.views().into_iter().find(|v| v.device.name == name).and_then(|v| v.using.first().map(|u| self.named_device_user(u)));
        Some(json!({
            "browser": self.board_browsers.get(name).map_or_else(|| name.to_string(), |b| b.name),
            "by": by.map(|b| json!({ "title": b.get("title"), "since": b.get("since") })),
        }))
    }

    /// The board's bus, once the core is built: events go out from then on.
    pub fn attach(&self, bus: Arc<Bus>) {
        let _ = self.bus.set(bus);
    }

    /// Start (Bun's daemon start, full mode): adopt the board browsers' folders and the Chromes still running (Bun's
    /// included), start the keep-running ones and the upkeep timer, then the terminal watcher. In the background, as
    /// Bun does; stopped with the core (board browsers are left running, shells end).
    pub fn start(self: &Arc<Self>, core: &Arc<Core>) {
        let bb = self.board_browsers.clone();
        tokio::spawn(async move {
            bb.init().await;
            bb.start();
        });
        self.terminals.start(TERMINAL_POLL);
        let me = self.clone();
        core.on_stop("browsers", move || {
            me.web_tabs.stop_all();
            me.terminals.stop();
            me.shells.kill_all();
            me.board_browsers.shutdown();
        });
    }

    /// The browsers a board may use (`chromes::allowed_browsers` on its saved list and today's board browsers): the
    /// hard limit every pick, run, claim and take on that board is held to. Reads the board's small profile.
    pub fn allowed(&self, slug: &str) -> chromes::AllowedBrowsers {
        chromes::allowed_browsers(self.lookup.profile(slug).as_ref(), &self.board_browsers.list_defaults())
    }

    /// A pick as the user sees it named: a board browser's name, a Chrome's name, or "Ask each time".
    pub fn pick_name(&self, p: &chromes::BrowserPick) -> String {
        let id = p.id.clone().unwrap_or_default();
        match p.kind.as_str() {
            "board" => self.board_browsers.get(&id).map(|b| b.name).unwrap_or_else(|| chromes::gone_name("board", &id)),
            "chrome" => self.chromes.get(&id).map(|b| Chromes::shown_name(&b)).unwrap_or_else(|| chromes::gone_name("chrome", &id)),
            "ask" => chromes::ASK_NAME.into(),
            _ => "Any board browser".into(),
        }
    }

    /// The refusal for a browser outside the board's list (`chromes::not_on_list`), naming the board and what it can use.
    pub fn not_on_list(&self, slug: &str, allowed: &chromes::AllowedBrowsers, picked: &str) -> String {
        let board = self.lookup.profile(slug).and_then(|p| p.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)).unwrap_or_else(|| slug.to_string());
        let names: Vec<String> = allowed.picks.iter().map(|p| self.pick_name(p)).collect();
        chromes::not_on_list(picked, &board, &names)
    }

    /// Why a run on this board has no browser although nothing it picked was refused: what the list allows, and
    /// where to change it.
    pub fn nothing_usable(&self, slug: &str) -> String {
        let allowed = self.allowed(slug);
        let board = self.lookup.profile(slug).and_then(|p| p.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)).unwrap_or_else(|| slug.to_string());
        let names: Vec<String> = allowed.picks.iter().map(|p| self.pick_name(p)).collect();
        let can = if names.is_empty() { "no browsers".to_string() } else { names.join(", ") };
        format!("nothing on the {board} board's browser list works for this run (it can use: {can}). Change the list in the Browsers window, under Browsers each board uses.")
    }

    /// A ticket's or schedule's picks to save on a board: Err(the refusal) for the first one outside its list.
    pub fn check_picks(&self, slug: &str, picks: &[chromes::BrowserPick]) -> Result<(), String> {
        let allowed = self.allowed(slug);
        match picks.iter().find(|p| !allowed.allows(p)) {
            Some(p) => Err(self.not_on_list(slug, &allowed, &self.pick_name(p))),
            None => Ok(()),
        }
    }

    /// A board browser (by id) a run on this board asks for: Err(the refusal) when it isn't on the board's list.
    pub fn check_board_browser(&self, slug: &str, id: &str) -> Result<(), String> {
        let allowed = self.allowed(slug);
        if allowed.has_board(id) {
            return Ok(());
        }
        let name = self.board_browsers.get(id).map(|b| b.name).unwrap_or_else(|| chromes::gone_name("board", id));
        Err(self.not_on_list(slug, &allowed, &name))
    }

    /// The browsers a ticket's runs get: its picks (its own, the nearest ticket above it, else the board's) held to
    /// the board's list. `refused`: every pick fell outside the list, so the run gets no browser and is told why.
    pub fn run_picks(&self, slug: &str, id: Option<&str>) -> RunPicks {
        self.run_picks_with(slug, id, None)
    }

    /// `run_picks` for a run at work: `own` holds the ticket's `browsers` and `chrome` as the run started with them
    /// (either may be missing: not set then), in place of what is saved now.
    pub fn run_picks_with(&self, slug: &str, id: Option<&str>, own: Option<&serde_json::Map<String, Value>>) -> RunPicks {
        let allowed = self.allowed(slug);
        let profile = self.lookup.profile(slug);
        let saved = id.and_then(|i| self.lookup.ticket(slug, i)).map(|mut t| {
            if let (Some(own), Some(o)) = (own, t.as_object_mut()) {
                for k in ["browsers", "chrome"] {
                    o.insert(k.into(), own.get(k).cloned().unwrap_or(Value::Null));
                }
            }
            t
        });
        let resolved = match saved {
            None => chromes::own_picks(profile.as_ref()),
            Some(t) => {
                // The walk only needs the tickets above this one: read them one by one (at most 64 hops).
                let mut chain = vec![t.clone()];
                let mut cur = t.clone();
                for _ in 0..64 {
                    let Some(up) = cur.get("parentId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string) else { break };
                    if chain.iter().any(|x| x.get("id").and_then(Value::as_str) == Some(&up)) {
                        break;
                    }
                    let Some(p) = self.lookup.ticket(slug, &up) else { break };
                    chain.push(p.clone());
                    cur = p;
                }
                chromes::resolve_browser_picks(&t, &chain, profile.as_ref())
            }
        };
        let (picks, dropped) = chromes::limit_picks(resolved, &allowed);
        let refused = match (picks.is_empty(), dropped.first()) {
            (true, Some(p)) => Some(self.not_on_list(slug, &allowed, &self.pick_name(p))),
            _ => None,
        };
        RunPicks { picks, refused }
    }

    /// `browsersView`: the named Chromes, the board's own browsers, and each board's choice.
    pub fn browsers_view(&self) -> Value {
        let mut m = self.chromes.view().to_json();
        let (mut own, chrome) = self.board_browsers.view();
        // Each holder's ticket title and board name, read by id (one small file each; a browser has few holders).
        for b in &mut own {
            let Some(hs) = b.get_mut("holders").and_then(Value::as_array_mut) else { continue };
            for h in hs.iter_mut() {
                let (Some(slug), Some(id)) = (h.get("slug").and_then(Value::as_str).map(str::to_string), h.get("id").and_then(Value::as_str).map(str::to_string)) else { continue };
                // To the page a trip is a chat like any other, with a name.
                let trip = h["kind"] == "trip";
                if trip {
                    h["kind"] = json!("chat");
                }
                let title = if trip { json!(VISIT) } else if h["kind"] == "chat" { Value::Null } else { self.lookup.ticket(&slug, &id).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null) };
                let board = self.lookup.profile(&slug).and_then(|p| p.get("name").cloned()).unwrap_or_else(|| json!(slug));
                if let Some(o) = h.as_object_mut() {
                    o.insert("title".into(), title);
                    o.insert("board".into(), board);
                }
            }
            // The window without AI's waiting tasks are the browser's holders: the same list, with titles.
            let named = b.get("holders").cloned();
            if let (Some(w), Some(named)) = (b.get_mut("plainWindow").and_then(|p| p.get_mut("waiting")), named) {
                *w = named;
            }
        }
        // A one-at-a-time browser's turn, from the device queue: who has it and how many tasks wait for it.
        let views = self.devices.views();
        for b in &mut own {
            let single = b.get("sharing").and_then(Value::as_str) == Some(board_browsers::Sharing::Single.word());
            let Some(id) = b.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
            let Some(o) = b.as_object_mut() else { continue };
            if !single {
                o.insert("turn".into(), Value::Null);
                continue;
            }
            let v = views.iter().find(|v| v.device.name == id);
            let used_by = v.and_then(|v| v.using.first()).map(|u| {
                let mut m = self.named_device_user(u);
                m.insert("board".into(), self.lookup.profile(&u.slug).and_then(|p| p.get("name").cloned()).unwrap_or_else(|| json!(u.slug)));
                Value::Object(m)
            });
            o.insert("turn".into(), json!({ "usedBy": used_by, "waiting": v.map_or(0, |v| v.waiting.len()) }));
        }
        m.insert("boardBrowsers".into(), Value::Array(own));
        m.insert("ownChrome".into(), json!(self.board_browsers.own_chrome()));
        m.insert("chrome".into(), chrome);
        let all = self.board_browsers.list_defaults();
        let boards: Vec<Value> = self
            .lookup
            .profiles()
            .iter()
            .map(|p| {
                let mut b = serde_json::Map::new();
                for k in ["slug", "name"] {
                    if let Some(v) = p.get(k) {
                        b.insert(k.into(), v.clone());
                    }
                }
                b.insert("chrome".into(), p.get("chrome").cloned().unwrap_or(Value::Null));
                let own = chromes::own_picks(Some(p));
                b.insert("browsers".into(), chromes::picks_json(&own));
                // What the board may use now (its list without removed board browsers; no list: the default board
                // browser), and the board browsers its list names that were removed since (shown as gone).
                b.insert("allowed".into(), chromes::picks_json(&Some(chromes::allowed_browsers(Some(p), &all).picks)));
                let missing: Vec<Value> = own.iter().flatten().filter(|x| x.kind == "board").filter_map(|x| x.id.clone()).filter(|i| !all.iter().any(|(b, _)| b == i)).map(Value::String).collect();
                b.insert("missing".into(), Value::Array(missing));
                Value::Object(b)
            })
            .collect();
        m.insert("boards".into(), Value::Array(boards));
        Value::Object(m)
    }

    fn named_device_user(&self, u: &devices::DeviceUser) -> serde_json::Map<String, Value> {
        let mut m = u.to_json();
        let title = if u.id.starts_with("chat:") {
            m.insert("kind".into(), json!("chat"));
            json!(if u.id.starts_with("chat:trip") { VISIT } else { "a quick chat" })
        } else if let Some(ticket) = web_tab::turn_ticket(&u.id) {
            m.insert("kind".into(), json!("web"));
            if u.slug.is_empty() { json!("your own page inside the app") } else { self.lookup.ticket(&u.slug, ticket).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null) }
        } else {
            self.lookup.ticket(&u.slug, &u.id).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null)
        };
        m.insert("title".into(), title);
        m
    }

    /// `deviceViews`: every device, who uses it and who waits, with each ticket's title and board name.
    pub fn device_views(&self) -> Value {
        let who = |u: &devices::DeviceUser| {
            let mut m = self.named_device_user(u);
            let board = self.lookup.profile(&u.slug).and_then(|p| p.get("name").cloned()).unwrap_or_else(|| json!(u.slug));
            m.insert("board".into(), board);
            Value::Object(m)
        };
        Value::Array(
            self.devices
                .views()
                .iter()
                .map(|v| {
                    let mut m = v.device.to_json();
                    m.insert("using".into(), Value::Array(v.using.iter().map(who).collect()));
                    m.insert("waiting".into(), Value::Array(v.waiting.iter().map(who).collect()));
                    Value::Object(m)
                })
                .collect(),
        )
    }

    /// The terminal watcher's linked tickets (board, ticket id, session id): R1's index plugs its listing in here.
    pub fn set_linked(&self, f: Linked) {
        self.terminals.set_linked(f);
    }
}

/// The terminal watcher's conversations from the board index (R1): every board's tickets with a session (Bun only
/// took those with a `workdir`, so a ticket's own "open in terminal" never showed). Called on a blocking thread every
/// few seconds; each board's lookup is built again only when its listing changed (a new `BoardList`), so a quiet
/// board costs a stat of its folder and nothing more.
pub fn linked_from_index(index: Arc<crate::index::Index>, lookup: Arc<dyn BoardLookup>) -> Linked {
    use parking_lot::Mutex;
    use std::collections::HashMap;
    type Cached = (Arc<crate::index::store::BoardList>, Arc<terminals::Convos>);
    let cache: Mutex<HashMap<String, Cached>> = Mutex::new(HashMap::new());
    Arc::new(move || {
        let mut out = Vec::new();
        let mut seen = Vec::new();
        for p in lookup.profiles() {
            let Some(slug) = p.get("slug").and_then(Value::as_str) else { continue };
            let list = index.list(slug);
            seen.push(slug.to_string());
            if let Some((l, c)) = cache.lock().get(slug)
                && Arc::ptr_eq(l, &list)
            {
                out.push(c.clone());
                continue;
            }
            let rows = list
                .tickets
                .iter()
                .filter_map(|t| {
                    let truthy = |k: &str| t.json.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
                    let session = truthy("sessionId")?;
                    let ai = crate::provider::terminal::session_ai(&t.json);
                    Some(terminals::Convo { slug: slug.to_string(), id: t.id.clone(), session: session.to_string(), ai: ai.to_string(), linked: truthy("workdir").is_some() })
                })
                .collect();
            let convos = Arc::new(terminals::Convos::new(rows));
            cache.lock().insert(slug.to_string(), (list, convos.clone()));
            out.push(convos);
        }
        cache.lock().retain(|k, _| seen.contains(k));
        out
    })
}

impl DeviceInfo for Browsers {
    fn terminal_open(&self, slug: &str, id: &str) -> bool {
        self.terminals.is_open(slug, id)
    }

    fn device_state(&self, slug: &str, id: &str) -> Option<Value> {
        self.devices.ticket_state(slug, id)
    }

    fn sign_in_pause(&self, slug: &str, id: &str) -> Option<Value> {
        self.board_browsers.sign_in_pause_view(slug, id)
    }

    /// A run ended: its devices are freed and its board browsers let go (Bun's `releaseAll` and `release(key)`).
    fn release_all(&self, slug: &str, id: &str) {
        self.devices.release_all(slug, id);
        self.board_browsers.release(&format!("{slug}/{id}"));
    }

    /// The browsers a ticket's runs may use: its own, the nearest ticket above it with some, else the board's, held
    /// to the board's list (`run_picks`). An empty list: nothing on the list fits.
    fn browser_picks(&self, slug: &str, id: Option<&str>) -> Option<Value> {
        Some(chromes::picks_json(&Some(self.run_picks(slug, id).picks)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use board_browsers::Holder;
    use devices::TakeResult;
    use parking_lot::Mutex;

    /// Boards with their saved browser lists (`profiles/<slug>/profile.json`).
    fn board_lists(root: &Path, boards: &[(&str, &str)]) {
        for (slug, list) in boards {
            let dir = root.join("profiles").join(slug);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("profile.json"), format!(r#"{{"slug":"{slug}","name":"{slug}","browsers":{list}}}"#)).unwrap();
        }
    }

    /// Boards and tickets in memory, for the browser-list tests.
    struct Mem {
        boards: Vec<Value>,
        tickets: Vec<(String, Value)>,
    }

    impl BoardLookup for Mem {
        fn profiles(&self) -> Vec<Value> {
            self.boards.clone()
        }
        fn profile(&self, slug: &str) -> Option<Value> {
            self.boards.iter().find(|b| b["slug"] == slug).cloned()
        }
        fn ticket(&self, slug: &str, id: &str) -> Option<Value> {
            self.tickets.iter().find(|(s, t)| s == slug && t["id"] == id).map(|(_, t)| t.clone())
        }
    }

    /// Two boards: "fatt" lists the WhatsApp browser and one of the user's Chromes; "kanban" has no list (the
    /// default board browser only). Every pick, grant, claim and take on "kanban" stays inside its list.
    #[tokio::test]
    async fn a_board_uses_only_the_browsers_on_its_list() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        let mem = Mem {
            boards: vec![
                json!({"slug": "fatt", "name": "Fatt Interior", "browsers": [{"kind": "board", "id": "biz-whatsapp"}, {"kind": "chrome", "id": "dev-1"}, {"kind": "board", "id": "gone"}]}),
                json!({"slug": "kanban", "name": "kanban"}),
            ],
            tickets: vec![
                ("kanban".into(), json!({"id": "m", "browsers": [{"kind": "board", "id": "biz-whatsapp"}]})),
                ("kanban".into(), json!({"id": "t", "parentId": "m"})),
                ("kanban".into(), json!({"id": "c", "browsers": [{"kind": "chrome", "id": "dev-1"}]})),
                ("kanban".into(), json!({"id": "a", "browsers": [{"kind": "any"}]})),
                ("fatt".into(), json!({"id": "f", "browsers": [{"kind": "ask"}]})),
            ],
        };
        let b = Browsers::with_deps(d.path(), Arc::new(mem), Arc::new(crate::api::StandIn), deps);
        b.board_browsers.init().await;
        b.chromes.listed(&[json!({"deviceId": "dev-1", "name": "Browser 1"})], None);
        b.chromes.rename("dev-1", "Rednote").unwrap();
        let all = b.board_browsers.list_defaults();
        let (default, _) = all.iter().find(|(_, d)| *d).cloned().expect("a default board browser");
        let default_name = b.board_browsers.get(&default).unwrap().name;
        assert_ne!(default, "biz-whatsapp");
        // The allowed sets: a list exactly (its removed browser left out); no list, the default alone.
        let fatt = b.allowed("fatt");
        assert!(fatt.has_board("biz-whatsapp") && fatt.has_chrome("dev-1") && !fatt.has_board("gone") && !fatt.has_board(&default));
        let kanban = b.allowed("kanban");
        assert_eq!(kanban.picks.len(), 1);
        assert!(kanban.has_board(&default) && !kanban.any_own_chrome());
        // Saving: a pick outside the list is refused with the words the user reads.
        let wa = chromes::BrowserPick { kind: "board".into(), id: Some("biz-whatsapp".into()), note: None };
        let want = format!("\"Biz WhatsApp\" isn't on the kanban board's browser list (it can use: {default_name}). Change the list in the Browsers window, under Browsers each board uses.");
        assert_eq!(b.check_picks("kanban", std::slice::from_ref(&wa)).unwrap_err(), want);
        assert!(b.check_picks("fatt", std::slice::from_ref(&wa)).is_ok());
        let own = chromes::BrowserPick { kind: "chrome".into(), id: Some("dev-1".into()), note: None };
        assert!(b.check_picks("kanban", std::slice::from_ref(&own)).unwrap_err().starts_with("\"Rednote\" isn't on the kanban board"));
        let ask = chromes::BrowserPick { kind: "ask".into(), id: None, note: None };
        assert!(b.check_picks("fatt", &[ask]).unwrap_err().contains("(it can use: Biz WhatsApp, Rednote)"));
        // A run: an inherited pick outside the list is dropped, and the run told why; "any" is the board's list.
        let rp = b.run_picks("kanban", Some("t"));
        assert!(rp.picks.is_empty());
        assert_eq!(rp.refused.as_deref(), Some(want.as_str()));
        assert_eq!(b.run_picks("kanban", Some("c")).picks, Vec::<chromes::BrowserPick>::new(), "own Chrome outside the list");
        assert_eq!(b.run_picks("kanban", Some("a")).picks, kanban.picks);
        assert_eq!(b.run_picks("kanban", Some("none")).picks, kanban.picks, "nothing picked: the board's list");
        assert!(b.run_picks("fatt", Some("f")).refused.is_some(), "Ask each time isn't on fatt's list");
        // Grant leaves it out, claim and take refuse it, for a run on kanban; fatt's run gets it.
        let k = b.board_browsers.grant("kanban/t", &["biz-whatsapp".to_string()], Holder { kind: "task", slug: "kanban".into(), id: "t".into() });
        assert_eq!(b.board_browsers.claim(&k, "biz-whatsapp").await.unwrap_err().status, 403);
        assert!(b.board_browsers.granted(&k, "biz-whatsapp").is_none());
        assert_eq!(b.check_board_browser("kanban", "biz-whatsapp").unwrap_err(), want);
        // A removed browser is named in words, as the UI shows it, never by its id.
        let gone = format!("\"Personal whatsapp (removed)\" isn't on the kanban board's browser list (it can use: {default_name}). Change the list in the Browsers window, under Browsers each board uses.");
        assert_eq!(b.check_board_browser("kanban", "personal-whatsapp").unwrap_err(), gone);
        let gone_pick = chromes::BrowserPick { kind: "board".into(), id: Some("personal-whatsapp".into()), note: None };
        assert_eq!(b.check_picks("kanban", &[gone_pick]).unwrap_err(), gone);
        let gone_chrome = chromes::BrowserPick { kind: "chrome".into(), id: Some("dev-gone".into()), note: None };
        assert!(b.check_picks("kanban", &[gone_chrome]).unwrap_err().starts_with("\"A removed Chrome\" isn't on"));
        let f = b.board_browsers.grant("fatt/f", &["biz-whatsapp".to_string()], Holder { kind: "task", slug: "fatt".into(), id: "f".into() });
        assert_eq!(b.board_browsers.granted(&f, "biz-whatsapp").map(|h| h.slug), Some("fatt".to_string()));
        // The Browsers window: each board's allowed set and its removed entries.
        let view = b.browsers_view();
        let fv = view["boards"].as_array().unwrap().iter().find(|x| x["slug"] == "fatt").unwrap().clone();
        assert_eq!(fv["missing"], json!(["gone"]));
        assert_eq!(fv["allowed"], json!([{"kind": "board", "id": "biz-whatsapp"}, {"kind": "chrome", "id": "dev-1"}]));
        let kv = view["boards"].as_array().unwrap().iter().find(|x| x["slug"] == "kanban").unwrap().clone();
        assert_eq!(kv["allowed"], json!([{"kind": "board", "id": default}]));
    }

    /// Every run end (done, failed, stopped or killed: the run loop's `after_run` and `drop_run` both call
    /// `release_all`) frees a one-at-a-time browser's turn and hold, and the next task in line gets it.
    #[tokio::test]
    async fn a_run_end_frees_a_one_at_a_time_browser_for_the_next_task() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        board_lists(d.path(), &[("b", r#"[{"kind":"board","id":"biz-whatsapp"}]"#)]);
        let b = Browsers::with_deps(d.path(), Arc::new(FileLookup::new(d.path())), Arc::new(crate::api::StandIn), deps);
        b.board_browsers.init().await;
        let id = "biz-whatsapp";
        let bb = &b.board_browsers;
        let holder = |t: &str| Holder { kind: "task", slug: "b".into(), id: t.into() };
        let (t1, t2) = (bb.grant("b/t1", &[id.to_string()], holder("t1")), bb.grant("b/t2", &[id.to_string()], holder("t2")));
        // The real wiring: the turn is the device queue's.
        assert_eq!(bb.claim(&t1, id).await.unwrap_err().status, 409);
        assert!(matches!(b.devices.take("b", "t1", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        bb.claim(&t1, id).await.unwrap();
        assert!(matches!(b.devices.take("b", "t2", &json!([id]), 0.0).await.unwrap(), TakeResult::Waiting { .. }));
        // The card data: who has it and how many wait.
        let view = b.browsers_view();
        let turn = &view["boardBrowsers"][0]["turn"];
        assert_eq!((turn["usedBy"]["id"].as_str(), turn["waiting"].as_u64()), (Some("t1"), Some(1)), "{turn}");
        // t1's run ends without letting go itself.
        b.release_all("b", "t1");
        assert!(!b.devices.holds("b", "t1", id));
        assert_eq!(bb.in_use(id), 0);
        assert_eq!(bb.claim(&t1, id).await.unwrap_err().status, 403, "its secret ended with the run");
        assert!(b.devices.holds("b", "t2", id), "the next in line has it");
        bb.claim(&t2, id).await.unwrap();
        let view = b.browsers_view();
        assert_eq!(view["boardBrowsers"][0]["turn"]["usedBy"]["id"], "t2");
        assert_eq!(view["boardBrowsers"][0]["turn"]["waiting"], 0);
    }

    /// A huddle helper (no take_devices) takes its host ticket's turn when the browser is free and nobody waits,
    /// is refused while another task has it, and frees the turn when its run ends.
    #[tokio::test]
    async fn chat_takes_only_a_free_turn_and_cannot_pause_a_ticket() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        board_lists(d.path(), &[("b", r#"[{"kind":"board","id":"biz-whatsapp"}]"#)]);
        let b = Browsers::with_deps(d.path(), Arc::new(FileLookup::new(d.path())), Arc::new(crate::api::StandIn), deps);
        b.board_browsers.init().await;
        let (id, bb) = ("biz-whatsapp", &b.board_browsers);
        let lease = "chat:b/t1/reply";
        let token = bb.grant(lease, &[id.to_string()], Holder { kind: "chat", slug: "b".into(), id: "t1".into() });
        assert!(matches!(b.devices.take("b", "t1", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        let busy = bb.claim(&token, id).await.unwrap_err();
        assert_eq!(busy.status, 409);
        assert!(!busy.message.contains("take_devices"));
        b.devices.release("b", "t1", None).unwrap();
        bb.claim(&token, id).await.unwrap();
        assert!(b.devices.holds("b", "chat:t1", id));
        assert_eq!(bb.ask_sign_in(&token, id, None, None, 0.0).await.unwrap_err().status, 403);
        assert!(!bb.sign_in_waits("b", "t1", None));
        assert!(matches!(b.devices.take("b", "t2", &json!([id]), 0.0).await.unwrap(), TakeResult::Waiting { .. }));
        b.release_lease(lease);
        assert!(b.devices.holds("b", "t2", id));
        assert_eq!(bb.in_use(id), 0);
        assert_eq!(bb.claim(&token, id).await.unwrap_err().status, 403);
    }

    #[tokio::test]
    async fn a_trip_waits_in_line_for_a_busy_browser_and_can_ask_for_a_sign_in() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        board_lists(d.path(), &[("b", r#"[{"kind":"board","id":"biz-whatsapp"}]"#)]);
        let b = Browsers::with_deps(d.path(), Arc::new(FileLookup::new(d.path())), Arc::new(crate::api::StandIn), deps);
        b.board_browsers.init().await;
        let (id, bb) = ("biz-whatsapp", &b.board_browsers);
        let lease = "trip:b/trip00000001/run";
        let token = bb.grant(lease, &[id.to_string()], Holder { kind: "trip", slug: "b".into(), id: "trip00000001".into() });
        assert!(matches!(b.devices.take("b", "t1", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        let waits = tokio::spawn({ let (b, token) = (b.clone(), token.clone()); async move { b.claim(&token, id).await } });
        while b.trip_waits("b", "trip00000001").is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(b.trip_waits("b", "trip00000001").unwrap()["by"]["since"].is_string());
        b.devices.release("b", "t1", None).unwrap();
        waits.await.unwrap().unwrap();
        assert!(b.trip_waits("b", "trip00000001").is_none() && b.devices.holds("b", "chat:trip00000001", id));
        assert_eq!(b.device_views()[0]["using"][0]["title"], VISIT);
        assert_eq!(b.browsers_view()["boardBrowsers"][0]["holders"][0]["title"], VISIT);
        // It asks as a ticket does, and the user's "I'm signed in" finds it.
        assert_eq!(bb.ask_sign_in(&token, id, Some("notion.so"), None, 0.0).await.unwrap()["state"], "waiting");
        assert!(bb.sign_in_waits("b", "trip00000001", None));
        bb.sign_in_done("b", "trip00000001", id).unwrap();
        // Its turn ends with its run, and one that is stopped in line leaves it.
        assert!(matches!(b.devices.take("b", "t2", &json!([id]), 0.0).await.unwrap(), TakeResult::Waiting { .. }));
        b.release_lease(lease);
        assert!(b.devices.holds("b", "t2", id) && bb.in_use(id) == 0);
        let token = bb.grant(lease, &[id.to_string()], Holder { kind: "trip", slug: "b".into(), id: "trip00000001".into() });
        let waits = tokio::spawn({ let (b, token) = (b.clone(), token.clone()); async move { b.claim(&token, id).await } });
        while b.trip_waits("b", "trip00000001").is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        b.release_lease(lease);
        assert!(waits.await.unwrap().is_err());
        assert!(b.trip_waits("b", "trip00000001").is_none());
        // Its run ended just before its turn came: the turn isn't kept for nobody.
        let token = bb.grant(lease, &[id.to_string()], Holder { kind: "trip", slug: "b".into(), id: "trip00000001".into() });
        let waits = tokio::spawn({ let (b, token) = (b.clone(), token.clone()); async move { b.claim(&token, id).await } });
        while b.trip_waits("b", "trip00000001").is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        waits.abort();
        bb.release(lease);
        b.devices.release("b", "t2", None).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while b.devices.holds("b", "chat:trip00000001", id) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the turn is free again");
    }

    #[tokio::test]
    async fn a_huddle_helper_takes_its_tasks_turn_when_free_and_frees_it_when_it_ends() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
        board_lists(d.path(), &[("b", r#"[{"kind":"board","id":"biz-whatsapp"}]"#)]);
        let b = Browsers::with_deps(d.path(), Arc::new(FileLookup::new(d.path())), Arc::new(crate::api::StandIn), deps);
        b.board_browsers.init().await;
        let (id, bb) = ("biz-whatsapp", &b.board_browsers);
        let helper = |host: &str| Holder { kind: "huddle", slug: "b".into(), id: host.into() };
        // Another task has it: the helper is refused and doesn't queue.
        assert!(matches!(b.devices.take("b", "other", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        let h = bb.grant("huddle:b/h1/qa", &[id.to_string()], helper("t1"));
        let e = bb.claim(&h, id).await.unwrap_err();
        assert_eq!(e.status, 409);
        assert!(e.message.contains("can't wait in line"), "{}", e.message);
        assert!(b.device_views()[0]["waiting"].as_array().unwrap().is_empty());
        // Free: the helper's first call takes the turn for its task.
        b.devices.release("b", "other", None).unwrap();
        bb.claim(&h, id).await.unwrap();
        assert!(b.devices.holds("b", "t1", id));
        // A second helper of the same task relies on it too: the first one's end keeps it.
        let h2 = bb.grant("huddle:b/h1/dev", &[id.to_string()], helper("t1"));
        bb.claim(&h2, id).await.unwrap();
        // A task waiting meanwhile gets it once the last helper's run ends.
        assert!(matches!(b.devices.take("b", "t2", &json!([id]), 0.0).await.unwrap(), TakeResult::Waiting { .. }));
        b.release_lease("huddle:b/h1/qa");
        assert!(b.devices.holds("b", "t1", id), "the other helper still uses it");
        b.release_lease("huddle:b/h1/dev");
        assert!(!b.devices.holds("b", "t1", id));
        assert_eq!(bb.in_use(id), 0);
        assert!(b.devices.holds("b", "t2", id));
        b.devices.release("b", "t2", None).unwrap();
        // The task's own run takes it over (take_devices finds it held): the helper's end no longer frees it.
        let h3 = bb.grant("huddle:b/h2/qa", &[id.to_string()], helper("t1"));
        bb.claim(&h3, id).await.unwrap();
        assert!(matches!(b.devices.take("b", "t1", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        b.release_lease("huddle:b/h2/qa");
        assert!(b.devices.holds("b", "t1", id), "the task's own turn stays mid-run");
        // A stale helper record never frees a later own take: the run's end freed it, the task took it again.
        let h4 = bb.grant("huddle:b/h3/qa", &[id.to_string()], helper("t1"));
        b.release_all("b", "t1");
        bb.claim(&h4, id).await.unwrap();
        b.release_all("b", "t1");
        assert!(matches!(b.devices.take("b", "t1", &json!([id]), 0.0).await.unwrap(), TakeResult::Got { .. }));
        b.release_lease("huddle:b/h3/qa");
        assert!(b.devices.holds("b", "t1", id));
    }
}

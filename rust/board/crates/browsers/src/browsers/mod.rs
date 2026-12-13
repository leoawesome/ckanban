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
pub mod js;
pub mod last_pages;
pub mod login_copy;
pub mod login_health;
pub mod own_chrome;
pub mod procs;
pub mod routes;
pub mod shell;
pub mod sign_in;
pub mod terminals;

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
    bus: Arc<OnceLock<Arc<Bus>>>,
}

fn emit(bus: &OnceLock<Arc<Bus>>, v: Value) {
    if let Some(b) = bus.get() {
        b.emit_json(v);
    }
}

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
        board_browsers.set_turn_check(Arc::new(move |key: &str, h: &board_browsers::Holder, id: &str| {
            if h.kind == "huddle" { d.try_take(&h.slug, &h.id, id, key) } else { d.holds(&h.slug, &h.id, id) }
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
        Arc::new(Browsers {
            root: root.to_path_buf(),
            devices,
            chromes,
            board_browsers,
            shells: Arc::new(ShellManager::default()),
            terminals,
            lookup,
            bus,
        })
    }

    /// A huddle helper's run ended: it lets go of its board browsers, and of the one-at-a-time browsers it took for its
    /// host ticket (the next task in line gets them).
    pub fn release_lease(&self, lease: &str) {
        self.board_browsers.release(lease);
        self.devices.release_helper(lease);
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
            me.terminals.stop();
            me.shells.kill_all();
            me.board_browsers.shutdown();
        });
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
                let title = self.lookup.ticket(&slug, &id).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null);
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
                let mut m = u.to_json();
                m.insert("title".into(), self.lookup.ticket(&u.slug, &u.id).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null));
                m.insert("board".into(), self.lookup.profile(&u.slug).and_then(|p| p.get("name").cloned()).unwrap_or_else(|| json!(u.slug)));
                Value::Object(m)
            });
            o.insert("turn".into(), json!({ "usedBy": used_by, "waiting": v.map_or(0, |v| v.waiting.len()) }));
        }
        m.insert("boardBrowsers".into(), Value::Array(own));
        m.insert("ownChrome".into(), json!(self.board_browsers.own_chrome()));
        m.insert("chrome".into(), chrome);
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
                b.insert("browsers".into(), chromes::picks_json(&chromes::own_picks(Some(p))));
                Value::Object(b)
            })
            .collect();
        m.insert("boards".into(), Value::Array(boards));
        Value::Object(m)
    }

    /// `deviceViews`: every device, who uses it and who waits, with each ticket's title and board name.
    pub fn device_views(&self) -> Value {
        let who = |u: &devices::DeviceUser| {
            let mut m = u.to_json();
            let title = self.lookup.ticket(&u.slug, &u.id).and_then(|t| t.get("title").cloned()).unwrap_or(Value::Null);
            m.insert("title".into(), title);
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

    /// The browsers a ticket's runs may use: its own, the nearest ticket above it with some, else the board's.
    fn browser_picks(&self, slug: &str, id: Option<&str>) -> Option<Value> {
        let profile = self.lookup.profile(slug);
        let picks = match id.and_then(|i| self.lookup.ticket(slug, i)) {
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
        picks.map(|p| chromes::picks_json(&Some(p)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use board_browsers::Holder;
    use devices::TakeResult;
    use parking_lot::Mutex;

    /// Every run end (done, failed, stopped or killed: the run loop's `after_run` and `drop_run` both call
    /// `release_all`) frees a one-at-a-time browser's turn and hold, and the next task in line gets it.
    #[tokio::test]
    async fn a_run_end_frees_a_one_at_a_time_browser_for_the_next_task() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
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
    async fn a_huddle_helper_takes_its_tasks_turn_when_free_and_frees_it_when_it_ends() {
        let d = tempfile::tempdir().unwrap();
        let deps = board_browsers::tests::running_deps(d.path(), Arc::new(Mutex::new(1_000_000.0)), Arc::new(Mutex::new(Vec::new())));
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

//! Dreaming: once a night an AI reads what is new on the switched-on boards and improves what the teammates know. Two
//! reviewers check every change first; what it may not change becomes a Backlog ticket. The contract is
//! `contracts/api.md`, "Dreaming"; how a night goes is in this folder's README.
//!
//! In the top crate because it needs them all: the memory (`extras`), teammates (`team`), schedules and automations
//! (`schedules`), alert rules (`helper`) and tickets.

pub mod ask;
pub mod change;
pub mod guard;
pub mod known;
pub mod lookup;
pub mod night;
pub mod policy;
pub mod project;
pub mod read;
pub mod routes;
pub mod store;
pub mod suggest;
pub mod things;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use parking_lot::Mutex;
use serde_json::{Value, json};

use ckanban_core::DataDir;
use ckanban_core::time::{self, iso};
use store::{Files, LISTS, board_of, day_state, list, s};

/// A refusal: HTTP status and one plain sentence.
pub type Fail = (u16, String);

/// What Dreaming works with. Each is the board's own service, so a change made here is the change the user would make.
pub struct Deps {
    pub core: Arc<crate::core::Core>,
    pub team: Arc<crate::team::Team>,
    pub extras: Arc<crate::extras::Extras>,
    pub schedules: Arc<crate::schedules::Schedules>,
    pub helper: Arc<crate::helper::Helper>,
    pub runs: Arc<crate::runloop::RunLoop>,
    /// The AI calls: each one answer, without any tool.
    pub side: crate::extras::SideFn,
    /// A text with every key hidden: the ones saved on this Mac, and whatever looks like one.
    pub mask: Arc<dyn Fn(&str) -> String + Send + Sync>,
    /// The same for project files and tickets an AI looks up: also the board's own keys, and keys as settings files
    /// write them. It hides too much rather than too little.
    pub mask_files: Arc<dyn Fn(&str) -> String + Send + Sync>,
}

/// The night that runs now.
#[derive(Clone)]
pub struct Running {
    pub at: String,
    pub date: String,
    pub step: &'static str,
}

pub struct Dreaming {
    pub d: Deps,
    pub files: Files,
    /// Around every read-change-write of a file here. Never held across an AI call.
    pub(crate) lock: Mutex<()>,
    /// Around one change, undo or redo: two at once would each write over the other's text.
    pub(crate) acting: Mutex<()>,
    /// Around one answer to a suggestion: two taps at once would make two cards.
    pub(crate) answering: Mutex<()>,
    /// The tickets the shown suggestions of each board sit on (`suggest.rs`).
    pub(crate) watched: Mutex<HashMap<String, HashSet<String>>>,
    /// Around finishing the journal: at the start of the board, and in a night.
    pub(crate) finishing: Mutex<()>,
    pub(crate) running: Mutex<Option<Running>>,
    /// The night that is due couldn't start at the last try.
    pub(crate) failed: AtomicBool,
}

/// Tests only: `CKANBAN_TEST_DREAM_STOP` names a file, and the board dies at the moment written in it, as in a power cut.
/// The file goes first, so the board that starts next goes on.
pub(crate) fn test_stop(at: &str) {
    if let Some(f) = std::env::var_os("CKANBAN_TEST_DREAM_STOP")
        && std::fs::read_to_string(&f).is_ok_and(|t| t == at)
    {
        let _ = std::fs::remove_file(&f);
        std::process::abort();
    }
}

impl Dreaming {
    pub fn new(d: Deps) -> Arc<Dreaming> {
        let files = Files::new(&d.core.root);
        Arc::new(Dreaming { d, files, lock: Mutex::new(()), acting: Mutex::new(()), answering: Mutex::new(()), watched: Mutex::default(), finishing: Mutex::new(()), running: Mutex::new(None), failed: AtomicBool::new(false) })
    }

    pub(crate) fn data(&self) -> DataDir {
        DataDir::new(self.d.core.root.clone())
    }

    /// `dreaming.updated`: the day that changed, None for the settings.
    pub(crate) fn emit(&self, date: Option<&str>) {
        self.d.core.bus.emit_json(json!({ "type": "dreaming.updated", "date": date }));
    }

    /// Every board of the user in their order ("Less used" ones last), as `(slug, name)`.
    pub(crate) fn boards(&self) -> Vec<(String, String)> {
        let mut l = self.data().user_boards().unwrap_or_default();
        l.sort_by_key(|p| p.record.get("lessUsed") == Some(&Value::Bool(true)));
        l.iter()
            .filter_map(|p| {
                let slug = p.slug()?.to_string();
                let name = p.record.str("name").filter(|n| !n.is_empty()).unwrap_or(&slug).to_string();
                Some((slug, name))
            })
            .collect()
    }

    /// `GET /api/dreaming` (blocking; opens no day).
    pub fn view(&self) -> Result<Value, Fail> {
        let set = self.files.settings().map_err(|e| (500, e))?;
        let boards: Vec<Value> = self.boards().into_iter().map(|(slug, name)| json!({ "on": set["boards"][&slug].is_string(), "suggest": set["suggest"][&slug].is_string(), "slug": slug, "name": name })).collect();
        let on = store::any_on(&set);
        let running = self.running.lock().as_ref().map(|r| json!({ "at": r.at, "step": r.step }));
        Ok(json!({
            "settings": { "at": set["at"], "boards": boards },
            "running": running,
            "nextAt": if on { set["nextAt"].clone() } else { Value::Null },
            "waiting": if on { self.waiting(&set) } else { None },
            "latest": self.files.dates().last(),
            "used": store::used(&set, time::now_ms()),
        }))
    }

    /// `PATCH /api/dreaming` (blocking). Nothing is saved unless all of it is good.
    pub fn change_settings(&self, body: &Value) -> Result<Value, Fail> {
        let at = match body.get("at") {
            None => None,
            Some(v) => Some(v.as_str().filter(|a| store::cron_of(a).is_some()).ok_or((400, "at must be a time like 05:40".to_string()))?),
        };
        let mut switches: Vec<(&str, &str, bool)> = Vec::new();
        for list in ["boards", "suggest"] {
            let Some(b) = body.get(list) else { continue };
            let b = b.as_object().ok_or((400, format!("{list} must be an object like {{\"my-board\": true}}")))?;
            for (slug, on) in b {
                switches.push((list, slug, on.as_bool().ok_or((400, format!("{list}.{slug} must be true or false")))?));
            }
            let known = self.boards();
            if let Some((_, slug, _)) = switches.iter().find(|(_, s, _)| !known.iter().any(|(k, _)| k == s)) {
                return Err((404, format!("board {slug} not found")));
            }
        }
        let suggest: Vec<String> = switches.iter().filter(|x| x.0 == "suggest").map(|x| x.1.to_string()).collect();
        let now = time::now_ms();
        {
            let _l = self.lock.lock();
            self.files
                .settings_change(|v| {
                    if let Some(at) = at {
                        v["at"] = at.into();
                    }
                    let was_on = store::any_on(v);
                    for (list, slug, on) in switches {
                        let b = v[list].as_object_mut().expect("settings() makes it");
                        if !on {
                            b.shift_remove(slug);
                        } else if !b.contains_key(slug) {
                            b.insert(slug.into(), iso(now).into());
                        }
                    }
                    let on = store::any_on(v);
                    // A night that is due stays due when only a board is switched.
                    if at.is_some() || !was_on || !on {
                        v["nextAt"] = if on { store::next_at(s(v, "at"), now).map(|t| iso(t).into()).unwrap_or(Value::Null) } else { Value::Null };
                    }
                })
                .map_err(|e| (500, e))?;
        }
        self.emit(None);
        for slug in suggest {
            self.d.core.bus.emit_json(json!({ "type": "suggestions.updated", "profile": slug }));
        }
        self.view()
    }

    /// `GET /api/dreaming/days/:date` (blocking): one day as the page shows it, None when nothing is kept for it.
    pub fn day_view(&self, date: &str) -> Result<Option<Value>, Fail> {
        let dates = self.files.dates();
        let date = if date == "latest" {
            match dates.last() {
                Some(d) => d.clone(),
                None => return Ok(None),
            }
        } else {
            date.to_string()
        };
        let Some(mut day) = self.files.day(&date).map_err(|e| (500, e))? else { return Ok(None) };
        let order: HashMap<String, (usize, String)> = self.boards().into_iter().enumerate().map(|(i, (s, n))| (s, (i, n))).collect();
        let mut boards: Vec<Value> = day["boards"].as_array_mut().map(std::mem::take).unwrap_or_default();
        boards.retain(|b| LISTS.iter().any(|k| !list(b, k).is_empty()));
        boards.sort_by_key(|b| b["slug"].as_str().map(|x| 1 + order.get(x).map(|o| o.0).unwrap_or(order.len())).unwrap_or(0));
        for b in &mut boards {
            if let Some((_, name)) = b["slug"].as_str().and_then(|x| order.get(x)) {
                b["name"] = name.clone().into();
            }
            for c in b["changes"].as_array_mut().into_iter().flatten() {
                *c = self.change_view(c);
            }
            for t in b["tickets"].as_array_mut().into_iter().flatten() {
                let now = self.d.core.index.ticket(s(t, "slug"), s(t, "ticketId"));
                t["status"] = now.map(|k| k.s("status").unwrap_or("backlog").into()).unwrap_or(Value::Null);
            }
        }
        let shown = |slug: &str| boards.iter().any(|b| b["slug"].as_str() == Some(slug));
        let quiet = list(&day, "read").iter().filter_map(Value::as_str).filter(|x| !shown(x)).count();
        let at = dates.iter().position(|d| *d == date);
        Ok(Some(json!({
            "date": date,
            "older": at.and_then(|i| i.checked_sub(1)).map(|i| &dates[i]),
            "newer": at.and_then(|i| dates.get(i + 1)),
            "state": day_state(list(&day, "nights")),
            "nights": list(&day, "nights"),
            "boards": boards,
            "quietBoards": quiet,
        })))
    }

    /// A saved change as the page gets it: without what Undo keeps, with whether Undo or Redo works now.
    pub(crate) fn change_view(&self, c: &Value) -> Value {
        let mut out = c.clone();
        if let Some(o) = out.as_object_mut() {
            o.shift_remove("how");
        }
        for x in out["sources"].as_array_mut().into_iter().flatten() {
            if x["ticketId"].as_str().is_some_and(|id| self.d.core.index.ticket(s(x, "slug"), id).is_none()) {
                x["ticketId"] = Value::Null;
            }
        }
        let (undone, stuck) = self.undo_state(c);
        out["undoneAt"] = undone;
        out["undo"] = stuck.is_none().into();
        out["stuck"] = stuck.into();
        out
    }

    /// Adds one thing to a board's part of a day. The same id twice (a night that went on after a stop) is once.
    pub(crate) fn add_to_day(&self, date: &str, slug: Option<&str>, key: &str, shared: bool, item: Value) -> Result<(), String> {
        let name = match slug {
            None => "Shared by all boards".to_string(),
            Some(x) => self.boards().into_iter().find(|b| b.0 == x).map_or(x.to_string(), |b| b.1),
        };
        let _l = self.lock.lock();
        self.files.day_change(date, |d| {
            let b = board_of(d, slug, &name);
            b["shared"] = shared.into();
            if let Some(l) = b[key].as_array_mut() {
                let same = |x: &Value| ["id", "ticketId"].iter().any(|k| item[*k].is_string() && x[*k] == item[*k]);
                match l.iter_mut().find(|x| same(x)) {
                    Some(x) => *x = item,
                    None => l.push(item),
                }
            }
        })
    }

    /// Changes what was offered before (`offers.json`; the caller holds the lock).
    pub(crate) fn offers_change(&self, f: impl FnOnce(&mut Vec<Value>)) -> Result<(), String> {
        let mut l = self.files.load("offers.json")?.as_array().cloned().unwrap_or_default();
        f(&mut l);
        keep_offers(&mut l);
        self.files.save("offers.json", &Value::Array(l))
    }
}

/// The last 500: ideas that were turned down go first, then what was made or offered. What the user undid, deleted or took
/// out goes last of all.
pub(crate) fn keep_offers(l: &mut Vec<Value>) {
    const KEPT: usize = 500;
    let mut over = l.len().saturating_sub(KEPT);
    let first: [fn(&Value) -> bool; 3] = [|o| s(o, "state") == "turned_down", |o| o["noAt"].is_null(), |_| true];
    for goes in first {
        l.retain(|o| {
            let drop = over > 0 && goes(o);
            over -= usize::from(drop);
            !drop
        });
    }
}

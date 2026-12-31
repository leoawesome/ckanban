//! `removal.rs` for teammates with a permanent ID, who are on every board: what names one, and taking it out of the
//! list (`gone.rs`). Settings name it by its ID, or by the name an older version saved; both count.
//!
//! The registry goes last in a deletion and first in an Undo, so a stop in between leaves a teammate that is still there.
//! Its instructions and face stay where they are under its ID, so the plan holds no rows and no memory.

use std::collections::HashSet;

use ckanban_core::datafile::{formats, write_json};
use serde_json::{Map, Value, json};

use super::ai_rows::{PROFILE_WRITES, read_object_strict};
use super::bots::Store;
use super::handed_on;
use super::jobs::{ALERTS, SMALL, ai_of_row, handle_of, job_refusal};
use super::jsv::Obj;
use super::layers::Level;
use super::people;
use super::presets;
use super::removal::{Holds, Takers, Target, board_job};
use super::seats;
use super::store::{Fail, Team, WRITES};
use super::who::{Who, read_global};

/// "Who does tasks" of all boards: a board without its own rows starts with these.
const DEFAULTS_FILE: &str = "team-defaults.json";
/// A pick of the plan that is one row of "Who does tasks": this with the kind of task.
pub(super) const TASK: &str = "task:";

fn name_of(p: &Obj) -> &str {
    p.get("name").and_then(Value::as_str).unwrap_or("")
}

fn failed(e: std::io::Error) -> Fail {
    Fail::new(500, e.to_string())
}

/// Whether the name `n` in a setting means `id`.
fn means(w: &Who, n: Option<&str>, id: &str) -> bool {
    n.is_some_and(|n| n == id || w.get(n).and_then(|r| w.owner_row(r)).is_some_and(|r| name_of(r) == id))
}

fn default_of(w: &Who) -> Option<&str> {
    w.board_override.as_deref().or(w.core_agent.as_deref())
}

impl Team {
    fn everywhere(&self) -> Who {
        self.personal_who(None).unwrap_or_default()
    }

    /// `delete_target`: by ID or handle, hidden ones too. It always goes from every board.
    pub(super) fn bot_target(&self, slug: &str, name: &str, scope: Option<&str>) -> Result<Target, Fail> {
        if !matches!(scope, None | Some("global" | "checked-global")) {
            return Err(Fail::new(400, "A teammate is deleted from all boards: scope must be global"));
        }
        let w = self.who(slug);
        if let Some(e) = &w.bot_error {
            return Err(Fail::new(409, e.clone()));
        }
        let name = name.trim().trim_start_matches('@');
        let bots = || w.rows.iter().chain(&w.archive).filter(|r| r.contains_key("botId"));
        let row = bots().find(|r| name_of(r) == name).or_else(|| bots().find(|r| handle_of(r) == name));
        let row = row.cloned().ok_or_else(|| Fail::new(404, if presets::assignment_id(name).len() == 32 { "This teammate isn't there any more.".into() } else { format!("There is no teammate @{name}.") }))?;
        Ok(Target {
            name: name_of(&row).to_string(),
            handle: handle_of(&row).to_string(),
            // What the window shows of it. Its AI or its rest changes nothing about deleting it.
            version: json!([handle_of(&row), people::label(&row)]),
            row,
            level: Level::Global,
            board: slug.to_string(),
            boards: self.boards(),
            reset: false,
            with_own: false,
            by_id: true,
        })
    }

    /// The kinds of task in this "Who does tasks" setting whose row names `id`.
    fn task_rows(&self, w: &Who, settings: Option<&Map<String, Value>>, id: &str) -> Vec<(String, Value)> {
        let rows = settings.and_then(|m| m.get("taskModels")).and_then(Value::as_object);
        rows.into_iter().flatten().filter(|(_, r)| means(w, r.get("teammate").and_then(Value::as_str), id)).map(|(k, r)| (k.clone(), r.clone())).collect()
    }

    fn task_defaults(&self) -> Result<Option<Map<String, Value>>, Fail> {
        read_object_strict(&self.dir.root.join(DEFAULTS_FILE)).map_err(|e| Fail::new(500, e))
    }

    pub(super) fn bot_holds(&self, t: &Target) -> Holds {
        let all = self.everywhere();
        let does = |slug: Option<&str>, job: &str| self.job_of(slug, job).is_some_and(|r| name_of(&r) == t.name);
        let is = |n: Option<&str>| n == Some(t.name.as_str());
        let tasks = |w: &Who, m: Option<&Map<String, Value>>| self.task_rows(w, m, &t.name).into_iter().map(|(k, _)| k).collect::<Vec<_>>();
        let mut h = Holds {
            default_everywhere: is(all.core_agent.as_deref()),
            alerts: does(None, ALERTS),
            small: does(None, SMALL),
            tasks: tasks(&all, self.task_defaults().ok().flatten().as_ref()),
            ..Default::default()
        };
        for b in &t.boards {
            let who = self.who(b);
            let p = self.profile_map(b);
            if is(default_of(&who)) {
                h.default_on.push(b.clone());
            }
            if does(Some(b), SMALL) && (!h.small || board_job(p.as_ref()).is_some()) {
                h.small_on.push(b.clone());
            }
            let kinds = tasks(&who, p.as_ref());
            if !kinds.is_empty() {
                h.tasks_on.push((b.clone(), kinds));
            }
            if who.rows.iter().all(|r| name_of(r) == t.name) {
                h.last_on.push(b.clone());
            }
        }
        h
    }

    pub(super) fn bot_takers(&self, t: &Target, slug: Option<&str>, job: Option<&str>) -> Vec<String> {
        let who = slug.map_or_else(|| std::sync::Arc::new(self.everywhere()), |b| self.who(b));
        let default = default_of(&who);
        let mut out: Vec<&Obj> = who.rows.iter().filter(|r| name_of(r) != t.name && job.is_none_or(|j| job_refusal(j, ai_of_row(r)).is_none())).collect();
        out.sort_by_key(|r| (default != Some(name_of(r)), handle_of(r).to_string()));
        out.into_iter().map(|r| name_of(r).to_string()).collect()
    }

    /// `rows`: a squad's seats without those of `t`; None when it has none.
    pub(super) fn without_bot(&self, t: &Target, board: Option<&str>, rows: &[Value]) -> Option<Vec<Value>> {
        let w = board.map_or_else(|| std::sync::Arc::new(self.everywhere()), |b| self.who(b));
        // Only an AI's own teammate is still found by an older name in a squad (`room.rs`).
        let old: HashSet<&str> = w.archive.iter().filter(|r| !r.contains_key("botId") && presets::ai_of(r).is_some() && w.owner_row(r).is_some_and(|o| name_of(o) == t.name)).map(name_of).collect();
        seats::without_bot(rows, &t.name, &old)
    }

    pub(super) fn plan_bot(&self, t: &Target, to: &Takers) -> Result<Value, Fail> {
        let h = self.holds(t);
        let mut picks = Vec::new();
        let global = read_global(&self.dir.root);
        let job = |k: &str| global.as_ref().and_then(|g| g.get("jobs")?.get(k)?.as_str()).filter(|s| !s.is_empty());
        for (k, mine, next) in [(ALERTS, h.alerts, &to.alerts), (SMALL, h.small, &to.small)] {
            if mine {
                picks.push(json!({ "board": null, "key": k, "was": job(k), "now": next }));
            }
        }
        let task = |w: &Who, board: Option<&str>, m: Option<&Map<String, Value>>, next: Option<&String>| -> Vec<Value> {
            let ai = next.and_then(|n| w.choice(n)).map(ai_of_row);
            let handed = |row: &Value| {
                let mut row = row.clone();
                row["teammate"] = json!(next);
                if row.get("provider").and_then(Value::as_str).is_some_and(|p| !p.is_empty()) {
                    row["provider"] = json!(ai);
                }
                row
            };
            self.task_rows(w, m, &t.name).into_iter().map(|(k, row)| json!({ "board": board, "key": format!("{TASK}{k}"), "now": if next.is_some() { handed(&row) } else { Value::Null }, "was": row })).collect()
        };
        picks.extend(task(&self.everywhere(), None, self.task_defaults()?.as_ref(), to.tasks.as_ref()));
        for b in &t.boards {
            let p = self.profile_map(b);
            if h.small_on.contains(b) {
                picks.push(json!({ "board": b, "key": SMALL, "was": board_job(p.as_ref()), "now": to.small_on.get(b) }));
            }
            picks.extend(task(&self.who(b), Some(b), p.as_ref(), to.tasks_on.get(b)));
        }
        let defaults = Store::new(&self.dir.root).defaults_of(&t.name, to.default.as_deref(), &t.boards).map_err(|e| Fail::new(409, e.to_string()))?;
        let row = Store::new(&self.dir.root).gone_row(&t.name).map_err(|e| Fail::new(409, e.to_string()))?;
        Ok(json!({ "picks": picks, "squads": self.squads_without(t), "rows": [], "memory": null, "bot": { "id": t.name, "handle": t.handle, "defaults": defaults, "row": row } }))
    }

    /// The registry's part of `apply_removal`. Called under `naming_closed`.
    pub(super) fn drop_bot(&self, bot: &Value) -> Result<(), Fail> {
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        Store::new(&self.dir.root).delete_bot(bot["id"].as_str().unwrap_or(""), &at, &bot["defaults"]).map_err(failed)?;
        self.kept_who.lock().clear();
        Ok(())
    }

    /// The registry's part of `restore_removal`: `at` of `plans` comes back. Called under `naming_closed`.
    pub(super) fn bring_back_bot(&self, plans: &mut [Value], at: usize) -> Result<(), Fail> {
        let (mine, later) = plans.split_at_mut(at + 1);
        let bot = &mine[at]["bot"];
        let held: Vec<Value> = bot["defaults"].as_array().into_iter().flatten().map(|x| handed_on::take_out(x, later.iter_mut().filter_map(|l| l.get_mut("bot")?.get_mut("defaults")))).collect();
        let store = Store::new(&self.dir.root);
        let id = bot["id"].as_str().unwrap_or("");
        if store.handle_taken(id, &bot["row"]).map_err(failed)? {
            return Err(Fail::new(409, "A new teammate has that name. Rename it before undoing."));
        }
        store.restore_bot(id, &bot["defaults"], &held, &self.boards(), &bot["row"]).map_err(failed)?;
        self.kept_who.lock().clear();
        Ok(())
    }

    /// The rows of all boards in `picks` (`put_picks`).
    pub(super) fn put_task_defaults(&self, f: impl FnOnce(&mut Map<String, Value>)) -> Result<(), Fail> {
        let _w = WRITES.lock();
        let _p = PROFILE_WRITES.lock();
        let Some(before) = self.task_defaults()? else { return Ok(()) };
        let mut next = before.clone();
        f(&mut next);
        if next == before {
            return Ok(());
        }
        write_json(&self.dir.root.join(DEFAULTS_FILE), &Value::Object(next), formats::PROFILE).map_err(failed)
    }

    /// Whether the plan `p` is of one with a permanent ID.
    pub(super) fn is_bot(p: &Value) -> bool {
        p["bot"].is_object()
    }

    pub(super) fn bot_name_taken(&self, p: &Value) -> bool {
        Store::new(&self.dir.root).handle_taken(p["bot"]["id"].as_str().unwrap_or(""), &p["bot"]["row"]).unwrap_or(false)
    }
}

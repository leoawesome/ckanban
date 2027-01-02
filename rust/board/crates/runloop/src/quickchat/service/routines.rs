//! Look around: its settings, "Only suggest" (a small call that lists ideas) and the view with its activity. "Decide
//! and do" runs as a quiet schedule of the teammate instead (`LookRounds`, in the schedules crate); `team::look` has
//! the permission both read.
//! The schedule tick and Run now enter through the same reservation.
//! Only the nonwaiting process lease spans a provider call. The state lock
//! covers short read/change/publish operations, including pause and dismissal.
mod sources;
use super::*;
use crate::quickchat::routes::RoutineActor;
use crate::tickets::rights::Who;
use crate::provider::routines::{Agent, Kind, Source, Worker};
use crate::team::bots::Store;
use crate::team::look::{self, Look};
use chrono::{Local, NaiveDateTime, TimeZone};
use std::{
    fs::{self, File},
    io::{Error, Result},
};
/// Saved files may still have a "memory" entry (Memory upkeep, until Dec 2026): it stays in the file and does nothing.
const JOBS: [&str; 1] = ["look"];
pub(super) struct Context {
    index: Arc<crate::index::Index>,
    ticking: AtomicBool,
}
fn bad(s: &str) -> Error {
    Error::other(s)
}
fn clock() -> NaiveDateTime {
    Local::now().naive_local()
}
/// The last due time as it is saved, and the next one for the page.
fn slot(l: &Look, now: NaiveDateTime) -> (String, Value) {
    let (last, next) = l.slots(now);
    // A skipped wall hour fires on the first tick after the jump.
    let next = next.and_then(|at| {
        (0..=120).find_map(|m| {
            Local
                .from_local_datetime(&(at + chrono::Duration::minutes(m)))
                .earliest()
        })
    });
    (last.map(look::slot_text).unwrap_or_default(), json!(next.map(|x| x.to_rfc3339())))
}
fn configure(j: &mut Value, v: &Value) -> Result<()> {
    let map = v
        .as_object()
        .ok_or_else(|| bad("Expected routine settings"))?;
    let acts = |j: &Value| j["enabled"] == true && j["mode"] == "act";
    let before = acts(j);
    for (key, val) in map {
        let one_of = |opts: &[&str]| opts.contains(&val.as_str().unwrap_or(""));
        match key.as_str() {
            "enabled" if val.is_boolean() => (),
            "cadence" if one_of(&["30m", "1h", "2h", "4h", "day"]) => (),
            "mode" if one_of(&["act", "suggest"]) => (),
            "when" if one_of(&["work", "all"]) => (),
            "where" if one_of(&["home", "all"]) => (),
            "instructions" if val.is_string() => {
                if val.as_str().unwrap_or("").chars().count() > look::INSTRUCTIONS_MAX {
                    return Err(bad(&format!("The instructions can be at most {} characters", look::INSTRUCTIONS_MAX)));
                }
            }
            _ => return Err(bad("Unknown routine setting")),
        }
        j[key] = val.clone();
    }
    // The permission counts from the moment Decide and do is switched on.
    if acts(j) && (!before || !j["since"].is_string()) {
        j["since"] = json!(iso(now_ms()));
    }
    Ok(())
}
pub(super) fn initial(v: Option<&Value>) -> Result<Value> {
    let mut x = json!({"v":look::VERSION,"revision":0,"look":{"enabled":false,"cadence":"1h","mode":"suggest","when":"work"},"boards":{},"ideas":[]});
    if let Some(v) = v {
        for (k, val) in v.as_object().ok_or_else(|| bad("Expected routines"))? {
            // An older page still sends the settings of Memory upkeep.
            if k == "memory" {
                continue;
            }
            if !JOBS.contains(&k.as_str()) {
                return Err(bad("Unknown routine"));
            }
            configure(&mut x[k], val)?;
        }
    }
    Ok(x)
}
/// "Decide and do" as the schedules run it (`schedules::look`), set by board mode.
pub trait LookRounds: Send + Sync {
    /// The settings changed: its schedule follows, and when the permission ended, work that runs on it is told.
    fn changed(&self, bot: &str);
    /// Starts a round now, also when nothing changed.
    fn run_now(&self, bot: &str, chain: Option<Value>) -> std::result::Result<(), String>;
    /// The round going on now: its board and ticket.
    fn running(&self, bot: &str) -> Option<(String, String)>;
}
struct State {
    path: PathBuf,
    _guard: File,
    v: Value,
}
fn file(p: PathBuf) -> Result<File> {
    File::options().create(true).append(true).open(p)
}
impl State {
    fn open(dir: &Path) -> Result<Self> {
        let guard = file(dir.join("routines.lock"))?;
        guard.lock()?;
        let path = dir.join("routines.json");
        let mut v = if path.try_exists()? {
            serde_json::from_reader(File::open(&path)?)?
        } else {
            initial(None)?
        };
        look::upgrade(&mut v);
        Ok(Self {
            path,
            _guard: guard,
            v,
        })
    }
    fn save(&self) -> Result<()> {
        atomic_write(&self.path, serde_json::to_vec(&self.v)?)
    }
    // The last batch (at most 20 inputs) is committed with the ideas. Fold it
    // into the point-lookup index before replacing it. Replay is idempotent
    // even if a crash interrupts the index writes or the next state save.
    fn index_processed(&self, dir: &Path) -> Result<()> {
        if let Some(batch) = self.v.get("processed") {
            let rows: Vec<(String, String, String)> = serde_json::from_value(batch.clone())?;
            for (board, source, revision) in rows {
                mark(dir, &board, &source, &revision)?;
            }
        }
        Ok(())
    }
    fn record(&mut self, slug: &str, k: &str, row: Value) {
        let h = &mut self.v["boards"][slug][k]["history"];
        let mut rows = h.take().as_array().cloned().unwrap_or_default();
        rows.insert(0, row);
        rows.truncate(20);
        *h = json!(rows);
    }
    fn interrupted_look(&self, running: &Value) -> Value {
        let mut row = json!({"at":running["at"],"count":0,
            "error":"Interrupted. Look around usage is unknown. The call may have run."});
        if row["at"].is_null() {
            row["at"] = json!(iso(now_ms()));
        }
        // Only the still-reserved attempt can claim this receipt. Saving
        // history also clears running, so a restart cannot count it twice.
        if running["attempt"].is_string()
            && let Ok(file) = File::open(self.path.with_file_name("seen").join("look-usage.json"))
            && let Ok(receipt) = serde_json::from_reader::<_, Value>(file)
            && receipt["attempt"] == running["attempt"]
            && receipt["usage"].is_object()
        {
            row["usage"] = receipt["usage"].clone();
            row["error"] = json!("Interrupted. Look around could not save its suggestions.");
        }
        row
    }
    fn recover(&mut self) -> Result<()> {
        let r = self.v["running"].take();
        if r.is_object() && r["board"].is_null() {
            return self.save();
        }
        if let (Some(k), Some(slug)) = (r["job"].as_str(), r["board"].as_str()) {
            if !JOBS.contains(&k) {
                return self.save();
            }
            let row = self.interrupted_look(&r);
            let mut kept = json!({"at":iso(now_ms()),"mode":"suggest","kind":"error","title":"Stopped in the middle","text":row["error"]});
            if let Some(cost) = row["usage"]["cost_usd"].as_f64() {
                kept["costUsd"] = json!(cost);
            }
            self.record(slug, k, row);
            self.save()?;
            // After the save: a second start in between can't add it twice.
            if let Some(dir) = self.path.parent() {
                look::log_in(dir, &kept);
            }
        }
        Ok(())
    }
}
fn number(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}
fn due(j: &Value, l: &Look, now: NaiveDateTime) -> bool {
    l.on && slot(l, now).0.as_str() > j["slot"].as_str().unwrap_or("")
}
impl QuickChats {
    fn routine_dir(&self, id: &str) -> PathBuf {
        self.dir.root.join("bots-v1/active").join(id)
    }
    /// The saved settings with the teammate's home board.
    fn look_of(&self, id: &str, j: &Value) -> Look {
        Look::from(j, self.home_board(id).map(|(slug, _)| slug))
    }
    /// The boards it looks at: its home board, or every board but the teammates' own.
    fn look_boards(&self, l: &Look) -> Result<Vec<String>> {
        Ok(self
            .dir
            .list_profiles()?
            .iter()
            .filter(|p| p.of_teammate().is_none())
            .filter_map(|p| p.slug())
            .filter(|s| l.covers(s))
            .map(str::to_owned)
            .collect())
    }
    pub fn set_look_rounds(&self, r: Arc<dyn LookRounds>) {
        let _ = self.look_rounds.set(r);
    }
    fn look_masked(&self, text: &str) -> String {
        self.mask_text.get().map_or_else(|| text.to_owned(), |m| m(text))
    }
    pub fn routine_timer(
        self: &Arc<Self>,
        index: Arc<crate::index::Index>,
    ) -> Arc<dyn Fn() + Send + Sync> {
        let _ = self.routine_context.set(Context {
            index,
            ticking: AtomicBool::new(false),
        });
        let me = self.clone();
        Arc::new(move || {
            if me
                .routine_context
                .get()
                .unwrap()
                .ticking
                .swap(true, Ordering::AcqRel)
            {
                return;
            }
            let m = me.clone();
            me.rt.spawn_blocking(move || {
                m.page_tick();
                if let Ok(roster) = Store::new(&m.dir.root).list(None) {
                    for b in roster.bots {
                        if let Err(e) = m.launch(&b.id, None) {
                            eprintln!("[bot routines] {e}")
                        }
                    }
                }
                m.routine_context
                    .get()
                    .unwrap()
                    .ticking
                    .store(false, Ordering::Release);
            });
        })
    }
    pub(super) fn routine_request(&self, slug: &str, id: &str, body: Value, name: &str, actor: Option<&RoutineActor>) -> Result<Value> {
        let dir = self.routine_dir(id);
        let job = body["job"].as_str().unwrap_or("");
        let action = body["action"].as_str().unwrap_or("view");
        if matches!(action, "run" | "set") && !JOBS.contains(&job) {
            return Err(bad("Choose look"));
        }
        if action == "changes" {
            let (rows, before) = look::changes(&self.dir.root, id, body["before"].as_u64())?;
            return Ok(json!({"rows":rows,"before":before}));
        }
        if action == "activity" {
            let page = look::activity(&self.dir.root, id, body["before"].as_u64(), body["top"].as_u64(), look::PAGE)?;
            return Ok(json!({"rows":page.rows,"before":page.before,"top":page.top}));
        }
        let note = |what: String| {
            if let Some(RoutineActor::Board { live, tickets }) = actor {
                tickets.log_change(Some(live), &what);
            }
        };
        if action == "run" {
            let l = look::of(&self.dir.root, id).filter(|l| l.on).ok_or_else(|| bad("Routine paused"))?;
            if let Some(why) = l.stuck() {
                return Err(bad(why));
            }
            if l.act {
                let rounds = self.look_rounds.get().ok_or_else(|| bad("The board is still starting. Try again in a moment."))?;
                let chain = if let Some(RoutineActor::Board { live, tickets }) = actor {
                    let who = Who { tickets, hooks: tickets.hooks() };
                    Some(who.round_start(live, id).map_err(|(_, why)| Error::new(std::io::ErrorKind::AlreadyExists, why))?)
                } else {
                    None
                };
                rounds.run_now(id, chain).map_err(|e| bad(&e))?;
            } else {
                self.launch(id, Some((slug, job)))?;
            }
            note(format!("Started Look around of @{name}"));
        }
        let config = self.resolve(id, slug)?;
        let mut state = State::open(&dir)?;
        let pending = pending_cards(&state.v, slug);
        let activity = self.activity(slug, &config, false, &pending);
        let lease = file(dir.join("routine.lease"))?;
        if state.v["running"].is_object() && lease.try_lock().is_ok() {
            state.recover()?;
        }
        drop(lease);
        let v = &mut state.v;
        let mut changed = false;
        let mut change_note = None;
        let mut warning = None;
        match action {
            "view" | "run" | "check" => (),
            "set" => {
                let rev = number(&v["revision"]);
                if body["revision"].as_f64() != Some(rev as f64) {
                    return Err(bad("Routine settings changed. Nothing was saved. View again before editing."));
                }
                if body["settings"]["where"] == "home" && self.home_board(id).is_none() {
                    return Err(bad("It has no home board. Choose All boards"));
                }
                let mut before = v[job].clone();
                let old = before["instructions"].as_str().unwrap_or("");
                // A masked key may sit next to a real divider, or come back from history.
                if actor.is_some()
                    && let Some(text) = body["settings"]["instructions"].as_str()
                    && text.contains("***")
                    && (self.look_masked(old) != old || text.matches("***").count() > old.matches("***").count())
                {
                    return Err(Error::new(std::io::ErrorKind::AlreadyExists,
                        "Nothing was saved. *** can stand for a saved key. The user can edit or put back this text in the Look around window. Use --- for a divider."));
                }
                // Older files omit defaults. Record values that can be put back with set.
                let l = self.look_of(id, &before);
                before["where"] = json!(if l.all_boards { "all" } else { "home" });
                before["mode"] = json!(if l.act { "act" } else { "suggest" });
                before["when"] = json!(if l.all_week { "all" } else { "work" });
                if before["instructions"].is_null() {
                    before["instructions"] = json!("");
                }
                configure(&mut v[job], &body["settings"])?;
                let mut fields = Map::new();
                for (key, after) in body["settings"].as_object().unwrap() {
                    if before[key] != *after {
                        fields.insert(key.clone(), json!({"before":before[key],"after":after}));
                    }
                }
                if ["enabled", "mode", "cadence", "when"].iter().any(|k| fields.contains_key(*k)) {
                    v[job]["slot"] = json!(slot(&self.look_of(id, &v[job]), clock()).0);
                }
                v["revision"] = json!(rev + 1);
                state.save()?;
                changed = true;
                if !fields.is_empty() {
                    let by = match actor {
                        Some(RoutineActor::Board { live, .. }) => format!("{} on {}", live.by(), live.board),
                        Some(RoutineActor::Outside) => "by an AI outside the board".to_string(),
                        None => String::new(),
                    };
                    let row = json!({"at":iso(now_ms()),"by":by,"revision":rev+1,"fields":fields});
                    if let Err(e) = ckanban_core::jsonl::append(&dir.join(look::CHANGES), &row) {
                        warning = Some(format!("Settings saved, but the change history could not be written: {e}"));
                    }
                    change_note = Some(format!("Changed Look around of @{name}: {}", fields.keys().cloned().collect::<Vec<_>>().join(", ")));
                }
            }
            "draft" | "dismiss" => {
                let ideas = v["ideas"]
                    .as_array_mut()
                    .ok_or_else(|| bad("Invalid suggestions"))?;
                let i = ideas
                    .iter()
                    .position(|a| a["board"] == slug && a["key"] == body["key"])
                    .ok_or_else(|| bad("Suggestion changed"))?;
                if action == "draft" {
                    if ideas[i]["suspended"] == true || !activity.current(&ideas[i], true) {
                        return Err(bad("Suggestion changed"));
                    }
                    return Ok(
                        json!({"profile":slug,"teammate":id,"title":ideas[i]["action"],"body":ideas[i]["reason"],"source":ideas[i]["source"],"reference":ideas[i]["reference"]}),
                    );
                }
                mark(
                    &dir,
                    slug,
                    ideas[i]["source"].as_str().unwrap_or(""),
                    "dismiss",
                )?;
                ideas.remove(i);
                state.save()?;
                change_note = Some(format!("Dismissed a Look around suggestion of @{name}"));
            }
            _ => return Err(bad("Unknown routine action")),
        }
        let v = &state.v;
        let suggestions = v["ideas"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["board"] == slug && a["suspended"] != true && activity.current(a, true))
            .map(|a| {
                let mut a = a.clone();
                let obj = a.as_object_mut().unwrap();
                obj.remove("scope");
                obj.remove("inputs");
                obj.remove("suspended");
                a
            })
            .collect::<Vec<_>>();
        let mut boards: Vec<&str> = v["ideas"].as_array().into_iter().flatten().filter_map(|a| a["board"].as_str()).filter(|b| *b != slug).collect();
        boards.sort_unstable();
        boards.dedup();
        let idea_boards = json!(boards);
        let mut out = json!({"revision":v["revision"],"suggestions":suggestions});
        for k in JOBS {
            let mut j = v[k].clone();
            let l = self.look_of(id, &j);
            j["next"] = if l.on && l.stuck().is_none() {
                slot(&l, clock()).1
            } else {
                Value::Null
            };
            j["problem"] = json!(l.stuck().filter(|_| l.on));
            j["where"] = json!(if l.all_boards { "all" } else { "home" });
            j["mode"] = json!(if l.act { "act" } else { "suggest" });
            j["when"] = json!(if l.all_week { "all" } else { "work" });
            j["instructions"] = json!(l.instructions);
            j.as_object_mut().unwrap().remove("since");
            j["running"] = json!(v["running"]["job"] == k);
            j["history"] = v["boards"][slug][k]["history"].clone();
            if k == "look"
                && let Some(history) = j["history"].as_array_mut()
            {
                for row in history {
                    if let Some(ids) = row["sources"].as_array_mut() {
                        ids.retain(|id| {
                            id.as_str()
                                .and_then(|s| s.strip_prefix("connection/"))
                                .is_none_or(|tail| {
                                    activity.scopes[tail.split('/').next().unwrap_or("")]
                                        .is_string()
                                })
                        });
                    }
                }
            }
            j["last"] = j["history"][0].clone();
            out[k] = j;
        }
        drop(state);
        if let Some(what) = change_note {
            note(what);
        }
        if let Some(message) = warning {
            out["warning"] = json!(message);
        }
        if changed && let Some(rounds) = self.look_rounds.get() {
            rounds.changed(id);
        }
        if let Some((board, ticket)) = self.look_rounds.get().and_then(|r| r.running(id)) {
            out["look"]["running"] = json!(true);
            out["look"]["round"] = json!({"board":board,"ticket":ticket});
        }
        let look::Page { rows: recent, before: more, .. } = look::activity(&self.dir.root, id, None, None, 3)?;
        out["recent"] = json!(recent);
        out["more"] = json!(more.is_some());
        out["home"] = json!(self.home_board(id).map(|(slug, p)| json!({"slug":slug,"name":home::name_of(&slug, &p)})));
        // Boards other than this one with ideas waiting; the page asks each for its own (at most 5 in all).
        out["ideaBoards"] = idea_boards;
        let roster = Store::new(&self.dir.root).list(Some(slug))?;
        out["access"] = self.access(slug, &roster.select(id)?.profile.agent);
        if action == "check" {
            let worker = self.worker(&config);
            for (name, kind) in [("look", Kind::Board), ("outside", Kind::Outside)] {
                out["modes"][name] = if config["error"].is_string() {
                    config["error"].clone()
                } else {
                    json!(
                        self.rt
                            .block_on(worker.available(kind))
                            .err()
                            .map(|e| format!("{e:?}"))
                    )
                };
            }
        }
        out["sources"] = activity.view(&out["look"]["last"]["details"]);
        Ok(out)
    }
    fn launch(&self, id: &str, manual: Option<(&str, &str)>) -> Result<()> {
        let dir = self.routine_dir(id);
        let lease = file(dir.join("routine.lease"))?;
        if lease.try_lock().is_err() {
            return if manual.is_some() {
                Err(bad("Teammate already running"))
            } else {
                Ok(())
            };
        }
        let mut state = State::open(&dir)?;
        state.recover()?;
        let now = clock();
        let set = self.look_of(id, &state.v["look"]);
        let selected = |k: &str| {
            !set.act && manual.map_or_else(|| due(&state.v[k], &set, now), |(_, j)| j == k && set.on)
        };
        if !JOBS.iter().any(|k| selected(k)) {
            return if manual.is_some() {
                Err(bad("Routine paused"))
            } else {
                Ok(())
            };
        }
        // Just switched from Decide and do: its last round goes first.
        if self.look_rounds.get().is_some_and(|r| r.running(id).is_some()) {
            return if manual.is_some() { Err(bad("It is looking around already")) } else { Ok(()) };
        }
        let rev = number(&state.v["revision"]);
        let mut jobs = JOBS.into_iter().filter(|k| selected(k)).collect::<Vec<_>>();
        drop(state);
        let mut boards = self.look_boards(&set)?;
        if let Some((slug, _)) = manual {
            boards.sort_by_key(|s| s != slug);
        }
        if boards.is_empty() {
            return if manual.is_some() { Err(bad("No board to look at")) } else { Ok(()) };
        }
        let me = self.me.upgrade().ok_or_else(|| bad("Stopping"))?;
        let id = id.to_owned();
        let manual = manual.is_some();
        let mut state = State::open(&dir)?;
        if number(&state.v["revision"]) != rev {
            return Err(bad("Routine settings changed"));
        }
        if !manual {
            let mut initialized = false;
            for k in JOBS {
                if state.v[k]["slot"].is_null() {
                    initialized = true;
                    state.v[k]["slot"] = json!(slot(&set, now).0);
                }
            }
            if initialized {
                state.save()?;
            }
            jobs.retain(|k| due(&state.v[k], &set, now));
            if jobs.is_empty() {
                return Ok(());
            }
        }
        state.v["running"] = json!({"job":jobs[0],"board":boards[0]});
        state.save()?;
        drop(state);
        self.rt.spawn_blocking(move || {
            let _lease = lease;
            if let Err(e) = me.process(&id, &boards, &jobs, rev, now, manual) {
                eprintln!("[bot routine] {e}")
            }
        });
        Ok(())
    }
    fn process(
        &self,
        id: &str,
        boards: &[String],
        jobs: &[&str],
        rev: u64,
        now: NaiveDateTime,
        manual: bool,
    ) -> Result<()> {
        let dir = self.routine_dir(id);
        for &k in jobs {
            let mut state = State::open(&dir)?;
            if number(&state.v["revision"]) != rev {
                break;
            }
            let set = self.look_of(id, &state.v[k]);
            let slot = slot(&set, now).0;
            if !manual && !due(&state.v[k], &set, now) {
                continue;
            }
            // Reserve before a provider call, even across restart.
            if slot.as_str() > state.v[k]["slot"].as_str().unwrap_or("") {
                state.v[k]["slot"] = json!(slot)
            }
            state.v["running"] = json!({"job":k,"board":boards[0]});
            state.save()?;
            drop(state);
            let mut round = Round::default();
            for slug in boards {
                let mut state = State::open(&dir)?;
                if number(&state.v["revision"]) != rev {
                    break;
                }
                state.v["running"] = json!({"job":k,"board":slug,"at":iso(now_ms()),"attempt":text::random_uuid()});
                state.save()?;
                drop(state);
                let mut row = json!({"at":iso(now_ms()),"manual":manual,"slot":slot});
                let result = self.batch(id, slug, k, rev, &mut row);
                round.add(&row, result.as_ref().err());
                if let Err(e) = result {
                    let mut state = State::open(&dir)?;
                    row["count"] = json!(0);
                    row["error"] = json!(e.to_string());
                    row["finished"] = json!(iso(now_ms()));
                    state.record(slug, k, row);
                    state.v["running"] = json!({"job":k});
                    state.save()?;
                }
            }
            look::log(&self.dir.root, id, &round.row(|t| self.look_masked(t)));
        }
        let mut state = State::open(&dir)?;
        state.v["running"] = Value::Null;
        state.save()
    }
    fn resolve(&self, id: &str, slug: &str) -> Result<Value> {
        let roster = Store::new(&self.dir.root).list(Some(slug))?;
        let bot = roster.select(id)?;
        let profile = self.profile(slug).ok_or_else(|| bad("Board changed"))?;
        let t = home::talk(bot);
        let team = self.team.get().ok_or_else(|| bad("Team unavailable"))?;
        let ais = team.ais();
        let (on, note) = run_on(
            t.ai,
            &saved_for(t.row.as_ref(), &ais),
            Some(&profile),
            &ais,
            &t.name,
        );
        let model = on.model.or_else(|| {
            ais.iter()
                .find(|a| a.id == t.ai)?
                .default_model()
                .map(|m| m.id.clone())
        });
        let effort = on.effort.or_else(|| {
            (t.ai == "claude")
                .then(|| s(&profile, "effort").map(str::to_owned))
                .flatten()
        });
        let work = team.work(t.ai);
        let unavailable =
            if bot.profile.agent.effort.is_some() && bot.profile.agent.effort != effort {
                Some("Pinned effort unavailable".to_owned())
            } else if note.is_some() {
                Some("Pinned model unavailable".to_owned())
            } else if !work.can {
                Some(work.why.unwrap_or_else(|| "Agent unavailable".into()))
            } else if self.ready(&t).is_err() {
                Some("Agent not ready".into())
            } else {
                None
            };
        Ok(
            json!({"bot":bot,"revision":roster.revision,"path":profile.get("path"),"model":model,"effort":effort,"ai":t.ai,"error":unavailable}),
        )
    }
    fn worker<'a>(&'a self, config: &'a Value) -> Worker<'a> {
        Worker {
            providers: &self.providers,
            agent: Agent {
                provider: config["ai"].as_str().unwrap_or(""),
                model: config["model"].as_str().unwrap_or(""),
                effort: config["effort"].as_str(),
            },
        }
    }
    fn batch(
        &self,
        id: &str,
        slug: &str,
        k: &str,
        rev: u64,
        row: &mut Value,
    ) -> Result<()> {
        let store = Store::new(&self.dir.root);
        let config = self.resolve(id, slug)?;
        let dir = self.routine_dir(id);
        let (pending, attempt) = {
            let state = State::open(&dir)?;
            state.index_processed(&dir)?;
            (pending_cards(&state.v, slug), state.v["running"]["attempt"].clone())
        };
        if let Some(e) = config["error"].as_str() {
            return Err(bad(e));
        }
        let mut activity = self.activity(slug, &config, true, &pending);
        if !activity.scopes.is_null()
            && (self.resolve(id, slug)? != config
                || self.activity(slug, &config, false, &pending).scopes != activity.scopes)
        {
            return Err(bad("Connection or Agent changed"));
        }
        row["details"] = json!(activity.details);
        // Check capacity against current evidence, including expiry on
        // other boards. Repeat under the publication lock after generation.
        let mut list = State::open(&dir)?.v["ideas"].as_array().unwrap().clone();
        prune(&mut list, slug, &activity);
        let mut sources = vec![];
        for x in activity.items.iter().filter(|_| list.len() < 5) {
            if !marker(&dir, slug, &x.id, "dismiss").try_exists()?
                && !marker(&dir, slug, &x.id, &x.revision).try_exists()?
            {
                sources.push(x.clone());
            }
        }
        sources.retain(|x| !x.text.trim().is_empty() && eligible(&x.text));
        // Free text can draw on any supplied review, regardless of the
        // cited card. Capture only connections actually sent in this call.
        let mut inputs = json!({});
        for x in &sources {
            if let Some(conn) = activity.refs[&x.id]["connection"].as_str() {
                inputs[conn] = activity.scopes[conn].clone();
            }
        }
        row["sources"] = json!(sources.iter().map(|x| &x.id).collect::<Vec<_>>());
        row["agent"] =
            json!({"provider":config["ai"],"model":config["model"],"effort":config["effort"]});
        let mut ideas = vec![];
        if !sources.is_empty() {
            let worker = self.worker(&config);
            // The bot lease allows just one outstanding call. Keep one
            // replaceable receipt outside the routines.json rename, with
            // no source text, answers or processed revisions. If the
            // receipt fails, still try to publish the normal history.
            let seen = dir.join("seen");
            fs::create_dir_all(&seen)?;
            let reply = self.rt.block_on(worker.look_around(slug, &sources));
            row["usage"] = json!(reply.usage);
            let receipt = json!({"attempt":attempt, "usage":&row["usage"]});
            let _ = atomic_write(&seen.join("look-usage.json"), serde_json::to_vec(&receipt)?);
            ideas = reply.result.map_err(|e| bad(&format!("{e:?}")))?;
        }
        if !sources.is_empty() {
            let fresh = self.activity(slug, &config, true, &pending);
            if fresh.scopes != activity.scopes {
                return Err(bad("Connection changed"));
            }
            // A failed or edited source cannot invalidate independent suggestions.
            sources.retain(|x| {
                fresh
                    .items
                    .iter()
                    .any(|y| x.id == y.id && x.revision == y.revision)
            });
            ideas.retain(|a| sources.iter().any(|x| x.id == a.source));
            activity = fresh;
            row["details"] = json!(activity.details);
        }
        let mut state = State::open(&dir)?;
        if number(&state.v["revision"]) != rev
            || state.v[k]["enabled"] != true
            || self.resolve(id, slug)? != config
            || self.shutting_down.load(Ordering::Acquire)
        {
            return Err(bad("Routine or Agent changed"));
        }
        let _profile = store.guard_revision(number(&config["revision"]))?;
        let preview = self.activity(slug, &config, false, &pending);
        if preview.scopes != activity.scopes {
            return Err(bad("Connection changed"));
        }
        let list = state.v["ideas"].as_array_mut().unwrap();
        prune(list, slug, &activity);
        list.retain(|a| a["board"] != slug || preview.current(a, true));
        let mut deferred = std::collections::HashSet::new();
        let mut titles = vec![];
        for idea in ideas {
            if list.len() >= 5 {
                deferred.insert(idea.source);
                continue;
            }
            if marker(&dir, slug, &idea.source, "dismiss").try_exists()? {
                continue;
            }
            let mut value = json!(idea);
            value["inputs"] = inputs.clone();
            value["reference"] = activity.refs[&idea.source].clone();
            if let Some(conn) = value["reference"]["connection"].as_str() {
                value["scope"] = activity.scopes[conn].clone();
            }
            if preview.current(&value, true)
                && !list
                    .iter()
                    .any(|a| a["board"] == slug && a["source"] == idea.source)
            {
                titles.push(value["action"].clone());
                list.push(value);
            }
        }
        state.v["processed"] = json!(
            sources
                .iter()
                .filter(|x| !deferred.contains(&x.id))
                .map(|x| (slug, &x.id, &x.revision))
                .collect::<Vec<_>>()
        );
        row["count"] = json!(titles.len());
        row["finished"] = json!(iso(now_ms()));
        state.record(slug, k, row.clone());
        state.v["running"] = json!({"job":k});
        state.save()?;
        row["ideas"] = json!(titles);
        Ok(())
    }
}
/// One round of Only suggest over its boards, as the one row it leaves in the activity.
#[derive(Default)]
struct Round {
    ideas: Vec<String>,
    errors: Vec<String>,
    asked: bool,
    cost: f64,
}
impl Round {
    fn add(&mut self, row: &Value, error: Option<&Error>) {
        self.ideas.extend(row["ideas"].as_array().into_iter().flatten().filter_map(|i| i.as_str().map(str::to_owned)));
        self.asked |= row["sources"].as_array().is_some_and(|s| !s.is_empty());
        self.cost += row["usage"]["cost_usd"].as_f64().unwrap_or(0.0);
        if let Some(e) = error.map(Error::to_string)
            && !self.errors.contains(&e)
        {
            self.errors.push(e);
        }
    }
    fn row(&self, mask: impl Fn(&str) -> String) -> Value {
        let (kind, title, text) = if !self.ideas.is_empty() {
            let n = self.ideas.len();
            ("suggested", format!("{n} {}", if n == 1 { "idea" } else { "ideas" }), self.ideas.join("; "))
        } else if !self.errors.is_empty() {
            ("error", "Couldn't look".into(), self.errors.join(". "))
        } else if self.asked {
            ("nothing", "Nothing to suggest".into(), String::new())
        } else {
            ("skipped", "Skipped".into(), "Nothing changed since the last round.".into())
        };
        let mut v = json!({"at":iso(now_ms()),"mode":"suggest","kind":kind,"title":title,"text":look::short(&mask(&text), 600)});
        if self.cost > 0.0 {
            v["costUsd"] = json!(self.cost);
        }
        v
    }
}
fn prune(list: &mut Vec<Value>, slug: &str, activity: &sources::Activity) {
    list.retain_mut(|a| {
        if a["reference"]["expiresAt"].as_i64().unwrap_or_default() <= now_ms() as i64 {
            return false;
        }
        if a["board"] != slug {
            return true;
        }
        if !activity.current(a, true) {
            return false;
        }
        // Hide a pending review during a failed read. Restore it only after
        // verifying its revision again, without another model call.
        let failed = a["reference"]["connection"].as_str().is_some_and(|conn| {
            activity
                .details
                .iter()
                .any(|d| d["kind"] == "connection" && d["id"] == conn && d["available"] == false)
        });
        a["suspended"] = json!(failed);
        failed || activity.current(a, false)
    });
}
fn pending_cards(state: &Value, slug: &str) -> Vec<String> {
    state["ideas"]
        .as_array()
        .into_iter()
        .flatten()
        .take(5)
        .filter(|a| a["board"] == slug)
        .filter_map(|a| a["reference"]["ticket"].as_str().map(str::to_owned))
        .collect()
}
fn marker(dir: &Path, slug: &str, id: &str, revision: &str) -> PathBuf {
    let key = crate::chat::sha256::hex(json!([slug, id, revision]).to_string().as_bytes());
    dir.join("seen").join(&key[..2]).join(key)
}
fn mark(dir: &Path, slug: &str, id: &str, revision: &str) -> Result<()> {
    let path = marker(dir, slug, id, revision);
    fs::create_dir_all(path.parent().unwrap())?;
    file(path)?;
    Ok(())
}
fn eligible(text: &str) -> bool {
    !text.contains(crate::team::notes::REPLIES_TAG)
        && !text.lines().any(|l| {
            let line = l.trim_start().to_ascii_lowercase();
            ["[private]", "[role]", "private:", "role:"]
                .iter()
                .any(|p| line.starts_with(p))
        })
}
fn outside(text: &str) -> bool {
    text.lines().any(|l| {
        l.trim_start().starts_with(['>', '"', '“'])
            || l.contains("://")
            || l.contains("```")
            || l.contains("[outside]")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(x: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(x, "%Y-%m-%d %H:%M").unwrap()
    }
    #[test]
    fn wall_slots_coalesce_sleep_and_ignore_repeats() {
        let mut j = json!({"enabled":true,"cadence":"4h","slot":"2026-03-06 20:00:00"});
        let l = Look::from(&j, None);
        assert!(!due(&j, &l, at("2026-03-09 07:59")));
        assert!(due(&j, &l, at("2026-03-09 08:00")));
        let wake = at("2026-03-09 17:20");
        assert_eq!(slot(&l, wake).0, "2026-03-09 16:00:00");
        j["slot"] = json!(slot(&l, wake).0);
        assert!(!due(&j, &l, wake));
        assert!(!due(&j, &l, at("2026-03-09 15:00")));
        assert!(due(&j, &l, at("2026-03-09 20:00")));
        assert!(!due(&j, &Look { on: false, ..l }, at("2026-03-09 20:00")));
    }
    #[test]
    fn a_new_teammate_is_off_and_the_permission_counts_from_switching_on() {
        let mut j = initial(None).unwrap()["look"].take();
        assert_eq!((&j["enabled"], &j["mode"]), (&json!(false), &json!("suggest")));
        configure(&mut j, &json!({"enabled":true})).unwrap();
        assert!(j["since"].is_null(), "only suggesting needs no permission");
        configure(&mut j, &json!({"mode":"act"})).unwrap();
        let since = j["since"].clone();
        assert!(since.is_string());
        j["since"] = json!("2026-01-01T00:00:00.000Z");
        configure(&mut j, &json!({"instructions":"Answer new reviews","cadence":"30m"})).unwrap();
        assert_eq!(j["since"], "2026-01-01T00:00:00.000Z", "an edit keeps it");
        configure(&mut j, &json!({"enabled":false})).unwrap();
        configure(&mut j, &json!({"enabled":true})).unwrap();
        assert_ne!(j["since"], "2026-01-01T00:00:00.000Z", "off and on again starts a new one");
        for wrong in [json!({"since":"x"}), json!({"mode":"all"}), json!({"cadence":"5m"}), json!({"instructions":"x".repeat(look::INSTRUCTIONS_MAX + 1)})] {
            assert!(configure(&mut j, &wrong).is_err());
        }
    }
    /// A stop in the middle of a look is in the history once; a run of the old memory upkeep leaves nothing.
    #[test]
    fn a_crash_is_recorded_once_and_only_one_run_at_a_time() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let id = &super::super::tests::test_bot(&Store::new(tmp.path()))?;
        let dir = tmp.path().join("bots-v1/active").join(id);
        let lease = file(dir.join("routine.lease"))?;
        lease.try_lock().unwrap();
        assert!(file(dir.join("routine.lease"))?.try_lock().is_err());
        let mut state = State::open(&dir)?;
        state.v["running"] = json!({"job":"look","board":"red","at":"2026-12-18T03:00:00.000Z","attempt":"a"});
        state.save()?;
        drop(state);
        let mut state = State::open(&dir)?;
        state.recover()?;
        state.recover()?;
        assert_eq!(state.v["boards"]["red"]["look"]["history"].as_array().unwrap().len(), 1);
        let rows = look::activity(tmp.path(), id, None, None, look::PAGE)?.rows;
        assert_eq!(rows.iter().map(|r| r["kind"].as_str().unwrap()).collect::<Vec<_>>(), ["error"], "in the activity once too");
        assert!(state.v["boards"]["blue"].is_null() && state.v["running"].is_null());
        state.v["running"] = json!({"job":"memory","board":"red","applying":3,"before":0});
        state.recover()?;
        assert!(state.v["running"].is_null() && state.v["boards"]["red"]["memory"].is_null());
        Ok(())
    }
    #[test]
    fn reject_private_and_mark_quoted_input() {
        assert!(!eligible("message\n[private] x"));
        assert!(!eligible("role: x"));
        assert!(!eligible("for runs with you"));
        assert!(outside("note\n> external"));
        assert!(outside("quoted https://example.org"));
    }
}

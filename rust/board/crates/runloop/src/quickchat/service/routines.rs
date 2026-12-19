//! The schedule tick and Run now enter through the same reservation.
//! Only the nonwaiting process lease spans a provider call. The state lock
//! covers short read/change/publish operations, including pause and dismissal.
mod sources;
use super::*;
use crate::provider::routines::{Agent, Kind, Notes, Source, Worker};
use crate::team::bots::Store;
use chrono::{Datelike, Local, NaiveDateTime, TimeZone};
use std::{
    fs::{self, File},
    io::{Error, Result},
};
const JOBS: [&str; 2] = ["look", "memory"];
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
fn times(c: &str, now: NaiveDateTime) -> (String, Value) {
    let mut last = String::new();
    for d in -7..=8 {
        let date = now.date() + chrono::Duration::days(d);
        let weekday = date.weekday().number_from_monday();
        let hours: &[u32] = match c {
            "daily" => &[3],
            "weekly" if weekday == 1 => &[3],
            "morning" if weekday <= 5 => &[8],
            "2h" if weekday <= 5 => &[8, 10, 12, 14, 16, 18, 20],
            "4h" if weekday <= 5 => &[8, 12, 16, 20],
            _ => &[],
        };
        for h in hours {
            let at = date.and_hms_opt(*h, 0, 0).unwrap();
            if at <= now {
                last = at.to_string()
            } else {
                // A skipped wall hour fires on the first tick after the jump.
                let next = (0..=120).find_map(|m| {
                    Local
                        .from_local_datetime(&(at + chrono::Duration::minutes(m)))
                        .earliest()
                });
                return (last, json!(next.map(|x| x.to_rfc3339())));
            }
        }
    }
    (last, Value::Null)
}
fn configure(j: &mut Value, k: &str, v: &Value) -> Result<()> {
    let opts: &[&str] = if k == "look" {
        &["4h", "2h", "morning"]
    } else {
        &["daily", "weekly"]
    };
    let map = v
        .as_object()
        .ok_or_else(|| bad("Expected routine settings"))?;
    for (key, val) in map {
        match key.as_str() {
            "enabled" if val.is_boolean() => (),
            "cadence" if opts.contains(&val.as_str().unwrap_or("")) => (),
            _ => return Err(bad("Unknown routine setting")),
        }
        j[key] = val.clone();
    }
    Ok(())
}
pub(super) fn initial(v: Option<&Value>) -> Result<Value> {
    let mut x = json!({"revision":0,"look":{"enabled":true,"cadence":"4h"},"memory":{"enabled":true,"cadence":"daily"},"boards":{},"ideas":[]});
    if let Some(v) = v {
        for (k, val) in v.as_object().ok_or_else(|| bad("Expected routines"))? {
            if !JOBS.contains(&k.as_str()) {
                return Err(bad("Unknown routine"));
            }
            configure(&mut x[k], k, val)?;
        }
    }
    Ok(x)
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
        let v = if path.try_exists()? {
            serde_json::from_reader(File::open(&path)?)?
        } else {
            initial(None)?
        };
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
    fn recover(&mut self, store: &Store, id: &str) -> Result<()> {
        let r = self.v["running"].take();
        if r.is_object() && r["board"].is_null() {
            return self.save();
        }
        if let (Some(k), Some(slug)) = (r["job"].as_str(), r["board"].as_str()) {
            // A published draft and its cursor must never be replayed after a crash.
            if let Some(cursor) = r.get("applying")
                && k == "memory"
                && store.page_history(id, crate::team::bots::Page::BoardMemory(slug), None)?["changes"]
                    .as_array().is_some_and(|rows| rows.iter().any(|change|
                        change["kind"] == "upkeep" && number(&change["revision"]) == number(&r["before"]).saturating_add(1)))
            {
                self.v["boards"][slug][k]["cursor"] = cursor.clone();
            }
            let row = if k == "look" {
                self.interrupted_look(&r)
            } else {
                let mut error =
                    "Interrupted. Check Memory history for any saved change.".to_owned();
                if let Some(warning) = r["warning"].as_str()
                    && r["applying"] == self.v["boards"][slug][k]["cursor"]
                {
                    error.push(' ');
                    error.push_str(warning);
                }
                json!({"at":iso(now_ms()),"error":error})
            };
            self.record(slug, k, row);
            self.save()?;
        }
        Ok(())
    }
}
fn number(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}
fn slot(j: &Value, now: NaiveDateTime) -> (String, Value) {
    times(j["cadence"].as_str().unwrap_or(""), now)
}
fn due(j: &Value, now: NaiveDateTime) -> bool {
    j["enabled"] == true && slot(j, now).0.as_str() > j["slot"].as_str().unwrap_or("")
}
impl QuickChats {
    fn routine_dir(&self, id: &str) -> PathBuf {
        self.dir.root.join("bots-v1/active").join(id)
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
    pub(super) fn routine_request(&self, slug: &str, id: &str, body: Value) -> Result<Value> {
        let dir = self.routine_dir(id);
        let job = body["job"].as_str().unwrap_or("");
        let action = body["action"].as_str().unwrap_or("view");
        if matches!(action, "run" | "set") && !JOBS.contains(&job) {
            return Err(bad("Choose look or memory"));
        }
        if action == "run" {
            self.launch(id, Some((slug, job)))?;
        }
        let config = self.resolve(id, slug)?;
        let mut state = State::open(&dir)?;
        let pending = pending_cards(&state.v, slug);
        let activity = self.activity(slug, &config, false, &pending);
        let lease = file(dir.join("routine.lease"))?;
        if state.v["running"].is_object() && lease.try_lock().is_ok() {
            state.recover(&Store::new(&self.dir.root), id)?;
        }
        drop(lease);
        let v = &mut state.v;
        match action {
            "view" | "run" | "check" => (),
            "set" => {
                let rev = number(&v["revision"]);
                if body["revision"].as_f64() != Some(rev as f64) {
                    return Err(bad("Routine settings changed"));
                }
                configure(&mut v[job], job, &body["settings"])?;
                v[job]["slot"] = json!(slot(&v[job], clock()).0);
                v["revision"] = json!(rev + 1);
                state.save()?;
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
        let mut out = json!({"revision":v["revision"],"suggestions":suggestions});
        for k in JOBS {
            let mut j = v[k].clone();
            j["next"] = if j["enabled"] == true {
                slot(&j, clock()).1
            } else {
                Value::Null
            };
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
        let roster = Store::new(&self.dir.root).list(Some(slug))?;
        out["access"] = self.access(slug, &roster.select(id)?.profile.agent);
        if action == "check" {
            let worker = self.worker(&config);
            for (name, kind, memory) in [
                ("look", Kind::Board, false),
                ("memory", Kind::OwnerChat, true),
                ("outside", Kind::Outside, false),
            ] {
                out["modes"][name] = if config["error"].is_string() {
                    config["error"].clone()
                } else {
                    json!(
                        self.rt
                            .block_on(worker.available(kind, memory))
                            .err()
                            .map(|e| format!("{e:?}"))
                    )
                };
            }
        }
        out["sources"] = activity.view(&out["look"]["last"]["details"]);
        out["hasChat"] = json!(
            self.get(slug, &format!("home{id}"))
                .is_some_and(|c| home::count(&c) > 0)
        );
        if out["hasChat"] == false {
            for k in JOBS {
                out[k]["next"] = Value::Null;
            }
        }
        Ok(out)
    }
    fn launch(&self, id: &str, manual: Option<(&str, &str)>) -> Result<()> {
        let dir = self.routine_dir(id);
        let lease = file(dir.join("routine.lease"))?;
        if lease.try_lock().is_err() {
            return if manual.is_some() {
                Err(bad("Bot already running"))
            } else {
                Ok(())
            };
        }
        let mut state = State::open(&dir)?;
        state.recover(&Store::new(&self.dir.root), id)?;
        let now = clock();
        let selected = |k: &str| {
            manual.map_or_else(
                || due(&state.v[k], now),
                |(_, j)| j == k && state.v[k]["enabled"] == true,
            )
        };
        if !JOBS.iter().any(|k| selected(k)) {
            return if manual.is_some() {
                Err(bad("Routine paused"))
            } else {
                Ok(())
            };
        }
        let rev = number(&state.v["revision"]);
        let mut jobs = JOBS.into_iter().filter(|k| selected(k)).collect::<Vec<_>>();
        drop(state);
        let mut boards = vec![];
        let mut first = now;
        for p in self.dir.list_profiles()? {
            if let Some(slug) = p.slug()
                && self
                    .get(slug, &format!("home{id}"))
                    .is_some_and(|c| home::count(&c) > 0)
            {
                if manual.is_none()
                    && let Ok(turn) = self.turn(slug, &format!("home{id}"), 1)
                    && let Some(ms) = turn["sourceMs"].as_f64()
                    && ms > 0.
                    && let Some(at) = Local.timestamp_millis_opt(ms as i64).single()
                {
                    first = first.min(at.naive_local())
                }
                boards.push(slug.to_owned())
            }
        }
        if let Some((slug, _)) = manual {
            if !boards.iter().any(|s| s == slug) {
                return Err(bad("Chat with this bot first"));
            }
            boards.sort_by_key(|s| s != slug);
        }
        if boards.is_empty() {
            return Ok(());
        }
        let me = self.me.upgrade().ok_or_else(|| bad("Stopping"))?;
        let id = id.to_owned();
        let manual = manual.is_some();
        if manual && jobs.contains(&"memory") && self.idle_bot(&id).is_none() {
            return Err(bad("Wait until idle"));
        }
        let mut state = State::open(&dir)?;
        if number(&state.v["revision"]) != rev {
            return Err(bad("Routine settings changed"));
        }
        if !manual {
            let mut initialized = false;
            for k in JOBS {
                if state.v[k]["slot"].is_null() {
                    initialized = true;
                    state.v[k]["slot"] = json!(slot(&state.v[k], first).0);
                }
            }
            if initialized {
                state.save()?;
            }
            jobs.retain(|k| {
                due(&state.v[k], now) && (*k != "memory" || self.idle_bot(&id).is_some())
            });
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
    fn idle_bot(&self, id: &str) -> Option<crate::team::bot_activity::Watch> {
        self.team.get()?.activity.idle(id)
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
            let watch = (k == "memory").then(|| self.idle_bot(id)).flatten();
            if k == "memory" && !manual && watch.is_none() {
                continue;
            }
            let mut state = State::open(&dir)?;
            if number(&state.v["revision"]) != rev {
                break;
            }
            let slot = slot(&state.v[k], now).0;
            if !manual && !due(&state.v[k], now) {
                continue;
            }
            // Reserve before a provider call, even across restart. Only an explicit
            // deferral under the same lease and settings can return this slot.
            let previous_slot = state.v[k]["slot"].clone();
            if slot.as_str() > previous_slot.as_str().unwrap_or("") {
                state.v[k]["slot"] = json!(slot)
            }
            state.v["running"] = json!({"job":k,"board":boards[0]});
            state.save()?;
            drop(state);
            for slug in boards {
                let mut state = State::open(&dir)?;
                if number(&state.v["revision"]) != rev {
                    break;
                }
                state.v["running"] = json!({"job":k,"board":slug,"at":iso(now_ms())});
                if k == "look" {
                    state.v["running"]["attempt"] = json!(text::random_uuid());
                }
                state.save()?;
                let prev = state.v["boards"][slug][k].clone();
                drop(state);
                let mut row = json!({"at":iso(now_ms()),"manual":manual,"slot":slot});
                let result = self.batch(id, slug, k, rev, &prev, &mut row, watch.as_ref());
                if let Err(e) = result {
                    let deferred = k == "memory" && e.kind() == std::io::ErrorKind::WouldBlock;
                    let mut state = State::open(&dir)?;
                    if deferred && number(&state.v["revision"]) == rev {
                        state.v[k]["slot"] = previous_slot.clone();
                    }
                    if k == "look" {
                        row["count"] = json!(0);
                    }
                    row["error"] = json!(e.to_string());
                    row["finished"] = json!(iso(now_ms()));
                    state.record(slug, k, row);
                    state.v["running"] = json!({"job":k});
                    state.save()?;
                    if deferred {
                        break;
                    }
                }
            }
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
        prev: &Value,
        row: &mut Value,
        watch: Option<&crate::team::bot_activity::Watch>,
    ) -> Result<()> {
        let store = Store::new(&self.dir.root);
        let config = self.resolve(id, slug)?;
        let snapshot = store.snapshot(id, slug)?;
        let memory = k == "memory";
        let mut cursor = number(&prev["cursor"]);
        let dir = self.routine_dir(id);
        let (pending, attempt) = if memory {
            (vec![], Value::Null)
        } else {
            let state = State::open(&dir)?;
            state.index_processed(&dir)?;
            (
                pending_cards(&state.v, slug),
                state.v["running"]["attempt"].clone(),
            )
        };
        let mut activity = sources::Activity::default();
        let mut sources = if memory {
            let home::HomeBatch {
                idle,
                cursor: n,
                sources,
                oversized,
            } = self.home_sources(slug, id, cursor)?;
            if !idle || watch.and_then(|w| w.publication()).is_none() {
                return Err(Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "Waiting until idle",
                ));
            }
            if !oversized.is_empty() {
                row["error"] = json!(format!(
                    "Skipped home messages over 40,000 characters ({}). The originals remain in chat.",
                    oversized.join(", ")
                ));
            }
            cursor = n;
            sources
        } else {
            if let Some(e) = config["error"].as_str() {
                return Err(bad(e));
            }
            activity = self.activity(slug, &config, true, &pending);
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
            let mut changed = vec![];
            for x in activity.items.iter().filter(|_| list.len() < 5) {
                if !marker(&dir, slug, &x.id, "dismiss").try_exists()?
                    && !marker(&dir, slug, &x.id, &x.revision).try_exists()?
                {
                    changed.push(x.clone());
                }
            }
            changed
        };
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
        let mut facts = vec![];
        let mut ideas = vec![];
        if !sources.is_empty() {
            if let Some(e) = config["error"].as_str() {
                return Err(bad(e));
            }
            let worker = self.worker(&config);
            if memory {
                let protected = store.protected(id, slug)?;
                let phrases = protected.iter().map(String::as_str).collect::<Vec<_>>();
                let doc = &snapshot.board_memory;
                let revision = doc.revision.to_string();
                let visible = doc
                    .text
                    .lines()
                    .filter(|line| eligible(line))
                    .collect::<Vec<_>>()
                    .join("\n");
                let notes = Notes {
                    board: slug,
                    revision: &revision,
                    text: &visible,
                    protected: &phrases,
                    outside: outside(&visible) || sources.iter().any(|x| outside(&x.text)),
                };
                let reply = self.rt.block_on(worker.memory(notes, &sources));
                row["usage"] = json!(reply.usage);
                facts = reply.result.map_err(|e| bad(&format!("{e:?}")))?.additions;
            } else {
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
        }
        if !memory && !sources.is_empty() {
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
        let _publication;
        if memory {
            let changed =
                || Error::new(std::io::ErrorKind::WouldBlock, "Activity or notes changed");
            _publication = watch.and_then(|w| w.publication()).ok_or_else(changed)?;
            if store.snapshot(id, slug)? != snapshot {
                return Err(changed());
            }
            if !facts.is_empty() {
                let oldest = sources
                    .iter()
                    .filter_map(|x| x.revision.parse::<u64>().ok())
                    .min()
                    .unwrap_or(0);
                let text = facts
                    .iter()
                    .map(|a| format!("- {}", a.fact))
                    .collect::<Vec<_>>()
                    .join("\n");
                state.v["running"]["before"] = json!(snapshot.board_memory.revision);
                state.v["running"]["applying"] = json!(cursor);
                if let Some(warning) = row.get("error") {
                    state.v["running"]["warning"] = warning.clone();
                }
                state.save()?;
                let doc = store.append_draft(id, slug, &snapshot, oldest, &text)?;
                row["target"] = json!(doc.revision);
            }
            row["count"] = json!(facts.len());
            state.v["boards"][slug][k]["cursor"] = json!(cursor);
        } else {
            let preview = self.activity(slug, &config, false, &pending);
            if preview.scopes != activity.scopes {
                return Err(bad("Connection changed"));
            }
            let list = state.v["ideas"].as_array_mut().unwrap();
            prune(list, slug, &activity);
            list.retain(|a| a["board"] != slug || preview.current(a, true));
            let mut deferred = std::collections::HashSet::new();
            let mut added = 0;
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
                    list.push(value);
                    added += 1;
                }
            }
            state.v["processed"] = json!(
                sources
                    .iter()
                    .filter(|x| !deferred.contains(&x.id))
                    .map(|x| (slug, &x.id, &x.revision))
                    .collect::<Vec<_>>()
            );
            row["count"] = json!(added);
        }
        row["finished"] = json!(iso(now_ms()));
        state.record(slug, k, row.clone());
        state.v["running"] = json!({"job":k});
        state.save()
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
        let mut j = initial(None).unwrap()["look"].take();
        j["slot"] = json!("2026-03-06 20:00:00");
        assert!(!due(&j, at("2026-03-09 07:59")));
        assert!(due(&j, at("2026-03-09 08:00")));
        let wake = at("2026-03-09 17:20");
        assert_eq!(slot(&j, wake).0, "2026-03-09 16:00:00");
        j["slot"] = json!(slot(&j, wake).0);
        assert!(!due(&j, wake));
        assert!(!due(&j, at("2026-03-09 15:00")));
        assert!(due(&j, at("2026-03-09 20:00")));
        j["enabled"] = json!(false);
        assert!(!due(&j, at("2026-03-09 20:00")));
        assert_eq!(times("2h", wake).0, "2026-03-09 16:00:00");
        assert_eq!(times("morning", wake).0, "2026-03-09 08:00:00");
        assert_eq!(times("weekly", wake).0, "2026-03-09 03:00:00");
        assert_eq!(
            times("daily", at("2026-03-08 04:00")).0,
            "2026-03-08 03:00:00"
        );
    }
    #[test]
    fn lease_and_crash_between_page_and_cursor() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::new(tmp.path());
        fs::create_dir_all(tmp.path().join("profiles/red"))?;
        fs::write(
            tmp.path().join("profiles/red/profile.json"),
            r#"{"slug":"red","name":"Red"}"#,
        )?;
        store.initialize()?;
        let id = &store.list(Some("red"))?.bots[0].id;
        let dir = tmp.path().join("bots-v1/active").join(id);
        let lease = file(dir.join("routine.lease"))?;
        lease.try_lock().unwrap();
        assert!(file(dir.join("routine.lease"))?.try_lock().is_err());
        let mut state = State::open(&dir)?;
        state.v["running"] = json!({"job":"memory","board":"red","applying":3,"before":0,"warning":"Skipped oversized message 2."});
        state.v["memory"]["slot"] = json!("2026-12-18 03:00:00");
        state.save()?;
        drop(state);
        let before = store.snapshot(id, "red")?;
        store.append_draft(id, "red", &before, before.cutoff + 1, "- Red only")?;
        drop(lease);
        let lease = file(dir.join("routine.lease"))?;
        lease.try_lock().unwrap();
        let mut state = State::open(&dir)?;
        state.recover(&store, id)?;
        assert_eq!(state.v["boards"]["red"]["memory"]["cursor"], 3);
        assert!(state.v["boards"]["blue"].is_null());
        assert!(!due(&state.v["memory"], at("2026-12-18 13:00")));
        assert!(
            state.v["boards"]["red"]["memory"]["history"][0]["error"]
                .as_str()
                .unwrap()
                .contains("Skipped oversized message 2.")
        );
        store.edit(
            id,
            crate::team::bots::Page::BoardMemory("red"),
            1,
            "".into(),
            true,
        )?;
        // An owner edit after a crash is not evidence of a published draft.
        state.v["running"] = json!({"job":"memory","board":"red","applying":4,"before":1});
        state.recover(&store, id)?;
        assert_eq!(state.v["boards"]["red"]["memory"]["cursor"], 3);
        assert!(
            store
                .protected(id, "red")?
                .contains(&"- Red only".to_owned())
        );
        assert!(
            !store
                .protected(id, "blue")?
                .contains(&"- Red only".to_owned())
        );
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

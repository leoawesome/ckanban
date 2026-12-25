//! `src/board/learner.ts`: reads corrected tickets once they settle in Review or Done, takes the lessons of meetings,
//! saves what comes back as a rule and what is true as a fact, cleans the memory up once a week and when the user asks
//! (`clean.rs`), and undoes any of it on the user's click. Every step holds one lock (`serial`), so the pile and the
//! memory are never written by two steps at once. Its own files: `learned/pile.json`, `scanned-at.json`; the memory and
//! `changes.json` are written through `team/memory.rs`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ckanban_core::datafile::{formats, render, to_text, Layout};
use ckanban_core::DataDir;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};

use super::clean::{self, Lines};
use super::learn::{self, ms, s, Learned, DAY, PILE_CAP, SHORTLIST, TIDY_DAYS};
use super::{lessons, noise, SideFn};
use crate::api::{RunControl, SessionInfo};
use crate::bus::Bus;
use crate::index::store::Index;
use crate::runs::retry::{is_limit_text, is_transient_text};
use crate::runs::side_call::{add_side_spend, SideCallInput, SideCallResult};
use crate::team::facts::{self, Fact};
use crate::team::memory::{self, RULES, RULES_CAP, RULE_MAX};
use crate::team::notes::{note_key, note_text, Lesson, Note, Scope, ALL_ROLES};
use crate::team::store::Fail;

pub const LEARN_MODEL: &str = "haiku";
/// The model that sorts lessons into ones about replies and ones about the work.
pub const SORT_MODEL: &str = "haiku";
/// How long after a failed sort call the same board is tried again.
const SORT_RETRY_DAYS: f64 = 1.0;
pub const CLEAN_MODEL: &str = "sonnet";
/// A saved line counts as new for this long, until the Memory page was opened.
const NEW_DAYS: f64 = 7.0;
/// Changes the Memory page lists.
const SHOWN_MAX: usize = 100;
/// Tickets whose learning call failed that one round of the hourly job takes.
const RETRY_AT_ONCE: usize = 3;
/// Lessons ready to be saved that one round of the hourly job takes.
const SAVE_AT_ONCE: usize = 3;
/// Failed tries after which a ticket's messages are given up, and a lesson that can't be saved is left alone until a new
/// correction matches it. For messages a usage limit, a passing network or service error, or nobody to do the job is no try.
const RETRY_TRIES: u64 = 5;
/// How long after a failure a ticket or a lesson is tried again at the earliest: the hourly job also runs a minute after each start.
const RETRY_GAP_MS: f64 = 30.0 * 60_000.0;
/// Why a lesson wasn't saved when the check gave no reason.
const REPEATS_WHY: &str = "Every run is already told this.";

/// `LearnError`: a refusal with its HTTP status.
#[derive(Debug, Clone, PartialEq)]
pub struct LearnError(pub u16, pub String);

fn err(status: u16, m: impl Into<String>) -> LearnError {
    LearnError(status, m.into())
}

/// What one learning call reads of a ticket, for marking it as read once the call answered.
#[derive(Clone)]
struct Reading {
    /// `<slug>/<id>`.
    k: String,
    /// The keys of the messages the call is shown.
    fresh: Vec<String>,
    /// All of the ticket's keys, once these are read.
    keys: Vec<String>,
    updated_at: String,
}

impl Reading {
    /// The messages count as read: `scanned` has them, and the ticket leaves the `retry` list.
    fn mark(&self, pile: &mut Value) {
        if !pile["scanned"].is_object() {
            pile["scanned"] = json!({});
        }
        pile["scanned"][&self.k] = json!(self.keys);
        forget_retry(pile, &self.k);
    }
}

/// Takes ticket `k` off the pile's `retry` list, the others in their order. False: it wasn't there.
fn forget_retry(pile: &mut Value, k: &str) -> bool {
    let Some(m) = pile.get_mut("retry").and_then(Value::as_object_mut) else { return false };
    let had = m.shift_remove(k).is_some();
    if m.is_empty()
        && let Some(p) = pile.as_object_mut()
    {
        p.shift_remove("retry");
    }
    had
}

/// Whether `retry` entry `e` already waits with all of these messages.
fn waits_with(e: &Value, keys: &[String]) -> bool {
    let has = e.get("keys").and_then(Value::as_array);
    keys.iter().all(|k| has.is_some_and(|a| a.iter().any(|x| x.as_str() == Some(k))))
}

fn learnable(status: &str) -> bool {
    status == "review" || status == "done"
}

pub struct LearnerOptions {
    pub side: SideFn,
    pub sessions: Arc<dyn SessionInfo>,
    pub runs: Arc<dyn RunControl>,
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
    pub new_id: Arc<dyn Fn() -> String + Send + Sync>,
    /// How long a ticket stays in Review or Done before it is read. Default 2 minutes.
    pub settle_ms: u64,
    /// How often a due tidy pass is checked; 0: never on its own. Default hourly.
    pub tidy_check_ms: u64,
    // Claude-only: the user's Claude Code instructions; another provider has its own file.
    /// The user's own instructions every run reads (`~/.claude/CLAUDE.md`); a lesson that only repeats them isn't saved.
    pub user_rules: Option<PathBuf>,
    /// Who does a board's clean-up (its @handle), for the Memory page; None without teammates.
    pub cleaner: Arc<dyn Fn(&str) -> Option<String> + Send + Sync>,
    /// Whether a board's learning call has to wait: nobody can do it now, or the AI it goes to is at its usage limit.
    /// Asked after a failed call. Blocking.
    pub held: Arc<dyn Fn(&str) -> bool + Send + Sync>,
}

/// A clean-up the user started from the Memory page.
#[derive(Clone, Debug, Default)]
struct ByHand {
    running: bool,
    error: Option<String>,
}

/// A random number (no `rand` crate here: the hasher's random keys and the clock).
fn random() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    h.finish()
}

/// Bun's ids: the time in base 36 and four random base-36 characters.
pub fn new_id() -> String {
    fn b36(mut n: u64) -> String {
        let d = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let mut out = Vec::new();
        loop {
            out.push(d[(n % 36) as usize]);
            n /= 36;
            if n == 0 {
                break;
            }
        }
        out.reverse();
        String::from_utf8(out).expect("ascii")
    }
    let r: u64 = random() % 36u64.pow(4);
    let tail = format!("{:0>4}", b36(r));
    format!("{}{}", b36(ckanban_core::time::now_ms() as u64), tail)
}

pub struct Learner {
    dir: DataDir,
    index: Arc<Index>,
    bus: Arc<Bus>,
    o: LearnerOptions,
    serial: tokio::sync::Mutex<()>,
    /// When the user last looked at a board's changes, until the pile has it: a clean-up may hold `serial` for minutes,
    /// and no click waits for that.
    seen: Mutex<HashMap<String, String>>,
    timers: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    /// `scanned-at.json`, read once; and whether a write is due.
    scanned: Mutex<(Option<Map<String, Value>>, bool)>,
    jobs: Mutex<Vec<tokio::task::AbortHandle>>,
    /// By board.
    by_hand: Mutex<HashMap<String, ByHand>>,
}

fn iso(ms: f64) -> String {
    ckanban_core::time::iso(ms)
}

impl Learner {
    pub fn new(root: &Path, index: Arc<Index>, bus: Arc<Bus>, o: LearnerOptions) -> Arc<Learner> {
        Arc::new(Learner {
            dir: DataDir::new(root),
            index,
            bus,
            o,
            serial: tokio::sync::Mutex::new(()),
            seen: Mutex::new(HashMap::new()),
            timers: Mutex::new(HashMap::new()),
            scanned: Mutex::new((None, false)),
            jobs: Mutex::new(Vec::new()),
            by_hand: Mutex::new(HashMap::new()),
        })
    }

    fn now(&self) -> f64 {
        (self.o.now)()
    }

    // ---- Files ----

    fn learned_dir(&self) -> PathBuf {
        self.dir.root.join("learned")
    }
    fn pile_file(&self) -> PathBuf {
        self.learned_dir().join("pile.json")
    }
    fn scanned_file(&self) -> PathBuf {
        self.learned_dir().join("scanned-at.json")
    }

    fn write_pretty(&self, file: &Path, v: &Value) {
        let _ = std::fs::create_dir_all(self.learned_dir());
        if let Err(e) = ckanban_core::atomic::atomic_write(file, format!("{}\n", to_text(v, Layout::Indent(2)))) {
            eprintln!("learner: can't write {}: {e}", file.display());
        }
    }

    pub fn read_pile(&self) -> Value {
        let v = std::fs::read_to_string(self.pile_file()).ok().and_then(|t| crate::runs::js::parse(&t));
        learn::pile_of(v)
    }

    fn write_pile(&self, p: &Value) {
        self.write_pretty(&self.pile_file(), p);
    }

    pub fn changes(&self) -> Vec<Value> {
        memory::changes(&self.dir)
    }

    /// The board's learned rules, newest first.
    pub fn rules(&self, slug: &str) -> Vec<Note> {
        memory::lines(&self.dir, slug, RULES, Scope::Repo)
    }

    /// The rules a run on the board gets, as the learning call sees them (`r1`..): the board's, then those for all boards.
    fn saved_rules(&self, slug: &str) -> Vec<(Scope, Note)> {
        let all = |scope: Scope| memory::lines(&self.dir, slug, ALL_ROLES, scope).into_iter().map(move |n| (scope, n));
        all(Scope::Repo).chain(all(Scope::General)).collect()
    }

    /// The board's project folder.
    fn project(&self, slug: &str) -> Option<PathBuf> {
        self.dir.profile(slug).and_then(|p| p.record.str("path").map(PathBuf::from)).filter(|p| !p.as_os_str().is_empty())
    }

    /// The project's own lessons (the "## Lessons" bullets of its AGENTS.md or CLAUDE.md); the board's rules go to the learning call as SAVED.
    fn existing_rules(&self, slug: &str) -> Vec<String> {
        self.project(slug).map(|p| lessons::project_rules(&p)).unwrap_or_default()
    }

    /// What every run on the board reads anyway (the board's instructions, the project's AGENTS.md and CLAUDE.md, the user's own),
    /// read fresh each time: they change. Blocking.
    fn already(&self, slug: &str) -> String {
        let project = self.project(slug).map(|p| lessons::project_texts(&p)).unwrap_or_default();
        learn::already_text(&project, self.user_text().as_deref())
    }

    fn user_text(&self) -> Option<String> {
        self.o.user_rules.as_ref().and_then(|p| std::fs::read_to_string(p).ok())
    }

    /// One side call for lessons. An answer with a lesson over the limit is refused: the call is made once more with the
    /// limit named. What is still too long then is left out by the parser, so the saved line stays. The answer has the
    /// cost of both calls.
    async fn ask(&self, i: SideCallInput) -> SideCallResult {
        let first = (self.o.side)(i.clone()).await;
        let SideCallResult::Ok { text, cost_usd, model, by } = &first else { return first };
        let long = learn::over_limit(text);
        if long.is_empty() {
            return first;
        }
        let prompt = format!("{}\n\n{}", i.prompt, learn::too_long_note(&long));
        match (self.o.side)(SideCallInput { prompt, ..i }).await {
            SideCallResult::Ok { text: t, cost_usd: c, model: m, by } if learn::json_object(&t).is_some() => SideCallResult::Ok { text: t, cost_usd: cost_usd + c, model: m, by },
            SideCallResult::Ok { cost_usd: c, .. } => SideCallResult::Ok { text: text.clone(), cost_usd: cost_usd + c, model: model.clone(), by: by.clone() },
            SideCallResult::Err { error, cost_usd: c } => {
                eprintln!("asking again for a shorter lesson: {error}");
                SideCallResult::Ok { text: text.clone(), cost_usd: cost_usd + c.unwrap_or(0.0), model: model.clone(), by: by.clone() }
            }
        }
    }

    /// A rules file changed through `f` in what nobody sees (a date, a mark): not a change to list or undo.
    fn touch(&self, slug: &str, scope: Scope, f: impl FnOnce(Vec<Note>) -> Vec<Note>) -> Result<(), String> {
        let _l = memory::lock();
        let file = memory::file(&self.dir, slug, ALL_ROLES, scope);
        let was = memory::read(&file).map_err(|e| format!("can't read {}: {e}", file.display()))?.as_deref().map(memory::every_line).unwrap_or_default();
        let now = f(was.clone());
        if now == was {
            return Ok(());
        }
        ckanban_core::atomic::atomic_write(&file, memory::to_text(ALL_ROLES, scope, &now)).map_err(|e| format!("can't write {}: {e}", file.display()))
    }

    /// The start of a change's entry in the log: its id and time are the learner's own.
    fn about(&self, kind: &str, text: &str, old: &[String]) -> Value {
        json!({ "id": (self.o.new_id)(), "at": iso(self.now()), "kind": kind, "text": text, "old": old })
    }

    /// The day, where the board runs (not in UTC): a line's date.
    fn today(&self) -> String {
        ckanban_core::time::day_key(self.now())
    }

    fn emit(&self, slug: Option<&str>) {
        self.bus.emit_json(json!({ "type": "learned.updated", "profile": slug }));
    }

    // ---- Watching tickets ----

    /// `start`: tickets that settled while the board was down, then each ticket that settles, and the weekly clean-up.
    /// Call from the runtime; the hooks stop with `stop`.
    pub fn start(self: &Arc<Self>) {
        let me = self.clone();
        let handle = tokio::spawn(async move {
            let m = me.clone();
            let due = tokio::task::spawn_blocking(move || m.settled_while_down()).await.unwrap_or_default();
            for (slug, id) in due {
                me.schedule(&slug, &id);
            }
        });
        self.jobs.lock().push(handle.abort_handle());
        let me = Arc::downgrade(self);
        let rt = tokio::runtime::Handle::current();
        self.bus.on(move |e| {
            if e.ty != "ticket.updated" {
                return;
            }
            let Some(me) = me.upgrade() else { return };
            let slug = s(&e.body, "profile").to_string();
            let t = &e.body["ticket"];
            let _g = rt.enter();
            if learnable(s(t, "status")) {
                me.schedule(&slug, s(t, "id"));
            }
            if let Some(m) = t.get("madeFrom").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                me.schedule(&slug, m);
            }
        });
        let every = self.o.tidy_check_ms;
        if every > 0 {
            let me = Arc::downgrade(self);
            let tick = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(60_000)).await;
                loop {
                    let Some(l) = me.upgrade() else { return };
                    l.retry_failed().await;
                    l.clean_if_due().await;
                    l.trim_rules().await;
                    l.sort_rules().await;
                    drop(l);
                    tokio::time::sleep(Duration::from_millis(every)).await;
                }
            });
            self.jobs.lock().push(tick.abort_handle());
        }
    }

    /// Hourly: lessons that are ready but weren't saved are saved, then tickets whose learning call failed are read
    /// again. A few of each a round, the one that waited longest first.
    pub async fn retry_failed(self: &Arc<Self>) {
        self.save_ready().await;
        let due = {
            let _g = self.serial.lock().await;
            let me = self.clone();
            tokio::task::spawn_blocking(move || me.due_retries()).await.unwrap_or_default()
        };
        for (slug, id) in due {
            if let Err(e) = self.scan(&slug, &id, true).await {
                eprintln!("learning from {slug}/{id} failed: {e}");
            }
        }
    }

    /// Lessons that are ready and still wait: the board stopped, or saving failed, after their messages were marked as
    /// read. The lock is taken per lesson, so the user's clicks get in between.
    async fn save_ready(self: &Arc<Self>) {
        let mut done: Vec<String> = Vec::new();
        while done.len() < SAVE_AT_ONCE {
            let _g = self.serial.lock().await;
            let (me, skip) = (self.clone(), done.clone());
            let next = tokio::task::spawn_blocking(move || me.next_ready(&skip)).await.unwrap_or_default();
            let Some((slug, ticket, id)) = next else { return };
            self.save_unless_repeat(&slug, &ticket, std::slice::from_ref(&id)).await;
            done.push(id);
        }
    }

    /// The next ready lesson, as (board, ticket of its last correction, id): one that wasn't tried yet first, then the
    /// one whose last try is oldest. Not one in `skip`, given up, tried just now, or of a board that is gone.
    fn next_ready(&self, skip: &[String]) -> Option<(String, String, String)> {
        let pile = self.read_pile();
        let failed = |c: &Value| c.get("saveFailed").cloned().unwrap_or(Value::Null);
        let mut ready: Vec<&Value> = learn::candidates(&pile)
            .iter()
            .filter(|c| s(c, "kind") == "ticket" && learn::should_promote(c) && !skip.iter().any(|x| x == s(c, "id")))
            .filter(|c| {
                let f = failed(c);
                f["tries"].as_u64().unwrap_or(0) < RETRY_TRIES && (s(&f, "at").is_empty() || self.now() - ms(s(&f, "at")) >= RETRY_GAP_MS)
            })
            .collect();
        ready.sort_by_key(|c| s(&failed(c), "at").to_string());
        ready.into_iter().find_map(|c| {
            let slug = s(&c["dest"], "slug");
            self.dir.profile(slug)?;
            let ticket = c["sources"].as_array().and_then(|a| a.last()).map_or("", |x| s(x, "id"));
            Some((slug.to_string(), ticket.to_string(), s(c, "id").to_string()))
        })
    }

    /// What the log says about candidate `id`, when the board stopped after saving it and before the pile was written: its state
    /// and the change's id. The log is written before the memory, so an entry counts only when the lesson `text` is in the
    /// memory, or a later change found it there (it was reworded or taken away since). None: it isn't saved yet.
    fn saved_before(&self, changes: &[Value], slug: &str, id: &str, text: &str) -> Option<(&'static str, Value)> {
        let at = changes.iter().rposition(|c| s(c, "candidateId") == id && s(c, "kind") == "saved")?;
        let change = changes[at]["id"].clone();
        if ckanban_core::jsnum::truthy(changes[at].get("undoneAt")) {
            return Some(("undone", change));
        }
        let key = note_key(text);
        let there = [Scope::Repo, Scope::General].into_iter().any(|scope| {
            memory::lines(&self.dir, slug, ALL_ROLES, scope).iter().any(|n| note_key(&n.text) == key)
                || facts::read(&facts::file(&self.dir, slug, scope)).unwrap_or_default().iter().any(|f| note_key(&f.text) == key)
        });
        let was_there = || {
            changes[at + 1..].iter().filter_map(|c| c["edits"].as_array()).flatten().any(|e| match &e["before"] {
                Value::String(md) => memory::every_line(md).iter().any(|n| note_key(&n.text) == key),
                Value::Array(facts) => facts.iter().any(|f| note_key(s(f, "text")) == key),
                _ => false,
            })
        };
        (there || was_there()).then_some(("saved", change))
    }

    /// The first tickets on the `retry` list that can be read now; ones that are gone leave it. It stops at
    /// `RETRY_AT_ONCE`, so of a long list only the first few tickets are looked up. The caller holds `serial`.
    fn due_retries(&self) -> Vec<(String, String)> {
        let mut pile = self.read_pile();
        let (mut out, mut gone) = (Vec::new(), Vec::new());
        for (k, e) in pile.get("retry").and_then(Value::as_object).into_iter().flatten() {
            if out.len() == RETRY_AT_ONCE {
                break;
            }
            if self.now() - ms(s(e, "at")) < RETRY_GAP_MS {
                continue;
            }
            match k.split_once('/').and_then(|(slug, id)| Some((slug, id, self.index.ticket(slug, id)?))) {
                None => gone.push(k.clone()),
                Some((slug, id, t)) if learnable(&t.status) && !self.o.runs.is_running(slug, id) => out.push((slug.to_string(), id.to_string())),
                // Back at work: it is read when it has settled again.
                Some(_) => {}
            }
        }
        if !gone.is_empty() {
            for k in &gone {
                forget_retry(&mut pile, k);
            }
            self.write_pile(&pile);
        }
        out
    }

    /// A learning call failed: the messages stay unread and the ticket goes to the end of the `retry` list. After
    /// `RETRY_TRIES` errors that aren't a limit, an outage or a missing teammate they count as read. Blocking; the caller holds `serial`.
    fn call_failed(self: &Arc<Self>, slug: &str, r: &Reading, error: &str) {
        let held = is_limit_text(error) || is_transient_text(error) || (self.o.held)(slug);
        let mut pile = self.read_pile();
        let was = pile.get("retry").and_then(|m| m.get(&r.k)).cloned();
        // Tries count for the same messages: a new one starts them again.
        let same = was.as_ref().is_some_and(|e| waits_with(e, &r.fresh));
        let tries = was.filter(|_| same).and_then(|e| e["tries"].as_u64()).unwrap_or(0) + u64::from(!held);
        if tries >= RETRY_TRIES {
            r.mark(&mut pile);
            self.write_pile(&pile);
            self.note_scanned(&r.k, &r.updated_at);
            eprintln!("learning from {}: {error} (gave up after {tries} tries, {} messages left unlearned)", r.k, r.fresh.len());
            return;
        }
        forget_retry(&mut pile, &r.k);
        if !pile.get("retry").is_some_and(Value::is_object) {
            pile["retry"] = json!({});
        }
        pile["retry"][&r.k] = json!({ "tries": tries, "at": iso(self.now()), "keys": r.fresh });
        self.write_pile(&pile);
        // A wait can last for days: said once.
        if !held || !same {
            eprintln!("learning from {}: {error} (tried again later)", r.k);
        }
    }

    fn settled_while_down(&self) -> Vec<(String, String)> {
        let mut pile = self.read_pile();
        if s(&pile, "since").is_empty() {
            pile["since"] = Value::String(iso(self.now()));
            self.write_pile(&pile);
        }
        let since = s(&self.read_pile(), "since").to_string();
        let scanned = self.scanned_at();
        // A failed call's ticket is the hourly job's.
        let retry = pile.get("retry").and_then(Value::as_object);
        let mut out = Vec::new();
        for p in self.dir.list_profiles().unwrap_or_default() {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            for t in self.index.list(&slug).tickets.iter() {
                let k = format!("{slug}/{}", t.id);
                if learnable(&t.status) && t.updated_at.as_str() >= since.as_str() && scanned.get(&k).and_then(Value::as_str) != Some(t.updated_at.as_str()) && !retry.is_some_and(|r| r.contains_key(&k)) {
                    out.push((slug.clone(), t.id.clone()));
                }
            }
        }
        out
    }

    /// Stops the timers and writes `scanned-at.json` if a write is due.
    pub fn stop(&self) {
        for (_, h) in self.timers.lock().drain() {
            h.abort();
        }
        for h in self.jobs.lock().drain(..) {
            h.abort();
        }
        self.flush_scanned();
    }

    fn scanned_at(&self) -> Map<String, Value> {
        let mut g = self.scanned.lock();
        if g.0.is_none() {
            let v = std::fs::read_to_string(self.scanned_file()).ok().and_then(|t| crate::runs::js::parse(&t));
            g.0 = Some(match v {
                Some(Value::Object(m)) => m,
                _ => Map::new(),
            });
        }
        g.0.clone().unwrap_or_default()
    }

    fn note_scanned(self: &Arc<Self>, k: &str, updated_at: &str) {
        self.scanned_at();
        let mut g = self.scanned.lock();
        let all = g.0.get_or_insert_with(Map::new);
        if all.get(k).and_then(Value::as_str) == Some(updated_at) {
            return;
        }
        all.insert(k.into(), Value::String(updated_at.into()));
        if g.1 {
            return;
        }
        g.1 = true;
        let me = Arc::downgrade(self);
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                tokio::time::sleep(Duration::from_millis(2_000)).await;
                if let Some(me) = me.upgrade() {
                    let _ = tokio::task::spawn_blocking(move || me.flush_scanned()).await;
                }
            });
        }
    }

    fn flush_scanned(&self) {
        let mut g = self.scanned.lock();
        if !g.1 {
            return;
        }
        g.1 = false;
        let Some(m) = g.0.clone() else { return };
        drop(g);
        let _ = std::fs::create_dir_all(self.learned_dir());
        let _ = ckanban_core::atomic::atomic_write(&self.scanned_file(), render(&Value::Object(m), formats::LEARNED_SCANNED_AT));
    }

    fn schedule(self: &Arc<Self>, slug: &str, id: &str) {
        let k = format!("{slug}/{id}");
        let me = self.clone();
        let (s2, i2, k2) = (slug.to_string(), id.to_string(), k.clone());
        let settle = self.o.settle_ms;
        let task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(settle)).await;
            me.timers.lock().remove(&k2);
            if let Err(e) = me.scan_ticket(&s2, &i2).await {
                eprintln!("learning from {k2} failed: {e}");
            }
        });
        if let Some(old) = self.timers.lock().insert(k, task.abort_handle()) {
            old.abort();
        }
    }

    /// `scanTicket`: a settled ticket's new messages (each read once) go through one cheap call, unless none of them can
    /// be a correction (`noise.rs`). A correction goes into the pile; one that came back or that the user made a
    /// standing rule is saved, unless it only repeats what every run reads anyway; one that matches a saved rule only
    /// dates that rule. Something true that fits this project only becomes a fact at once. Nothing is saved without the
    /// user's own words for it. The messages count as read once the call answered, also with nothing to learn; when it
    /// failed the ticket waits on the pile's `retry` list for the hourly job. The candidates it touched.
    pub async fn scan_ticket(self: &Arc<Self>, slug: &str, id: &str) -> Result<Vec<Value>, String> {
        self.scan(slug, id, false).await
    }

    /// `scan_ticket`; `retry`: for the hourly job, which alone reads a ticket on the `retry` list again (else only a new
    /// message does).
    async fn scan(self: &Arc<Self>, slug: &str, id: &str, retry: bool) -> Result<Vec<Value>, String> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let (sl, i) = (slug.to_string(), id.to_string());
        type Prep = (Map<String, Value>, Vec<Value>, Vec<(Scope, Note)>, String, Value, String, Vec<(String, Option<String>)>, Reading);
        let prep: Option<Prep> = tokio::task::spawn_blocking(move || {
            let t = me.index.ticket(&sl, &i)?;
            if !learnable(&t.status) || me.o.runs.is_running(&sl, &i) {
                return None;
            }
            let mut pile = me.read_pile();
            let since = s(&pile, "since");
            if !since.is_empty() && t.updated_at.as_str() < since {
                return None;
            }
            let session = t.json.get("sessionId").and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
            let entries = session.map(|sid| me.o.sessions.entries(&sid)).unwrap_or_default();
            let t = me.index.ticket(&sl, &i)?;
            if !learnable(&t.status) || me.o.runs.is_running(&sl, &i) {
                return None;
            }
            let k = format!("{sl}/{i}");
            let list = me.index.list(&sl);
            let all = lessons::corrections(&t.json, &entries);
            let seen: Vec<String> = pile["scanned"].get(&k).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
            let fresh = learn::new_corrections(&all, &seen);
            let fresh_keys = learn::correction_keys(&fresh);
            if fresh.messages.is_empty() {
                if forget_retry(&mut pile, &k) {
                    me.write_pile(&pile);
                }
                me.note_scanned(&k, &t.updated_at);
                return None;
            }
            if !retry && pile.get("retry").and_then(|m| m.get(&k)).is_some_and(|e| waits_with(e, &fresh_keys)) {
                return None;
            }
            let mut keys = seen.clone();
            for x in learn::correction_keys(&all) {
                if !keys.contains(&x) {
                    keys.push(x);
                }
            }
            let reading = Reading { k, fresh: fresh_keys, keys, updated_at: t.updated_at.clone() };
            let dest = json!({ "kind": "rules", "slug": sl });
            let said: String = fresh.messages.iter().map(|e| s(e, "text")).collect::<Vec<_>>().join("\n");
            // Saved lessons are matched through the rules file itself (SAVED), which the clean-up may have reworded.
            let mut open = pile.clone();
            learn::candidates_mut(&mut open).retain(|c| s(c, "state") != "saved");
            let short = learn::shortlist(&open, "ticket", &dest, &format!("{} {said}", t.title), SHORTLIST);
            let rules = me.saved_rules(&sl);
            let texts: Vec<Note> = rules.iter().map(|(_, n)| n.clone()).collect();
            let known: Vec<Fact> = [Scope::Repo, Scope::General].into_iter().flat_map(|x| facts::read(&facts::file(&me.dir, &sl, x)).unwrap_or_default()).collect();
            let prompt = format!(
                "{}\n\nSAVED:\n{}\n\nPILE:\n{}\n\nFACTS:\n{}",
                lessons::lessons_prompt(&t.json, &entries, &fresh, &me.existing_rules(&sl)),
                learn::saved_text(&texts),
                learn::pile_text(&short),
                learn::known_text(&known)
            );
            let chain: Vec<(String, Option<String>)> = list.tickets.iter().map(|x| (x.id.clone(), x.json.get("madeFrom").and_then(Value::as_str).map(str::to_string))).collect();
            Some((t.json.clone(), short, rules, said, dest, prompt, chain, reading))
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some((t, short, rules, said, dest, prompt, chain, reading)) = prep else { return Ok(Vec::new()) };
        let r = self.ask(SideCallInput {
            system: learn::LEARN_SYSTEM.clone(),
            prompt,
            model: Some(LEARN_MODEL.into()),
            timeout_ms: Some(180_000),
            board: Some(slug.to_string()),
            ..Default::default()
        })
        .await;
        let me = self.clone();
        let (sl, i) = (slug.to_string(), id.to_string());
        let (touched, due) = tokio::task::spawn_blocking(move || {
            let (answer, cost, by) = match r {
                SideCallResult::Ok { text, cost_usd, by, .. } if learn::answered(&text) => (Ok(text), cost_usd, by),
                SideCallResult::Ok { cost_usd, by, .. } => (Err("the answer wasn't the JSON asked for".to_string()), cost_usd, by),
                SideCallResult::Err { error, cost_usd } => (Err(error), cost_usd.unwrap_or(0.0), None),
            };
            let _ = add_side_spend(&me.dir.side_spend_path(&sl, &i), "learn", cost, None);
            let text = match answer {
                Ok(text) => text,
                Err(error) => {
                    me.call_failed(&sl, &reading, &error);
                    return (Vec::new(), Vec::new());
                }
            };
            let mut ids: Vec<String> = short.iter().map(|c| s(c, "id").to_string()).collect();
            ids.extend(learn::saved_ids(rules.len()));
            let mut found = learn::parse_learned(&text, &ids, 3, false).unwrap_or_default();
            // The user's own words, or nothing.
            found.retain(|l| noise::said(&l.evidence, &said));
            let title = t.get("title").and_then(Value::as_str).unwrap_or("").to_string();
            let source = |quote: &str, at: &str, key: &str| {
                let quote = crate::prompts::js::slice16(&note_text(quote), 200).to_string();
                json!({ "kind": "ticket", "slug": sl, "id": i, "title": title, "by": "you", "at": at, "quote": quote, "key": key })
            };
            let today = me.today();
            let learned = |topic: &str, title: &str, text: &str| {
                Fact::from_note(&Note { by: "board".into(), date: Some(today.clone()), ticket: Some(i.clone()), ..Default::default() }, topic, title, text)
            };
            let key = learn::ticket_key(&sl, &i, t.get("madeFrom").and_then(Value::as_str), &chain);
            let mut saved = 0;
            for (f, evidence) in learn::parse_facts(&text, learned) {
                if noise::said(&evidence, &said) {
                    saved += me.save_fact(&sl, Scope::Repo, f, &[source(&evidence, &iso(me.now()), &key)], &by) as usize;
                }
            }
            // Read, in the same write as what was learned: a stop in between can't make one message count twice.
            let mut pile = me.read_pile();
            reading.mark(&mut pile);
            if found.is_empty() {
                me.write_pile(&pile);
                me.note_scanned(&reading.k, &reading.updated_at);
                if saved > 0 {
                    me.emit(Some(&sl));
                }
                return (Vec::new(), Vec::new());
            }
            let at = iso(me.now());
            let (mut touched, mut due) = (Vec::new(), Vec::new());
            for l in found {
                let source = source(&l.evidence, &at, &key);
                if let Some(r) = l.r#match.as_deref().and_then(|m| learn::saved_index(m, rules.len())) {
                    touched.push(me.confirm(&mut pile, &sl, &rules[r], &source));
                    continue;
                }
                let idx = learn::add_to_pile(&mut pile, &l, "ticket", &dest, &source, Some(&said), &mut || (me.o.new_id)());
                learn::written_by(&mut pile, idx, &by);
                // A new correction: a lesson that couldn't be saved gets all its tries again.
                if let Some(c) = learn::candidates_mut(&mut pile)[idx].as_object_mut() {
                    c.shift_remove("saveFailed");
                }
                let c = &learn::candidates(&pile)[idx];
                if learn::should_promote(c) && !due.contains(&s(c, "id").to_string()) {
                    due.push(s(c, "id").to_string());
                }
                touched.push(s(c, "id").to_string());
            }
            learn::prune(&mut pile, me.now(), PILE_CAP);
            me.write_pile(&pile);
            me.note_scanned(&reading.k, &reading.updated_at);
            me.emit(Some(&sl));
            (touched, due)
        })
        .await
        .map_err(|e| e.to_string())?;
        if !due.is_empty() {
            self.save_unless_repeat(slug, id, &due).await;
        }
        let me = self.clone();
        tokio::task::spawn_blocking(move || {
            let pile = me.read_pile();
            touched.iter().filter_map(|id| learn::candidates(&pile).iter().find(|c| s(c, "id") == id).cloned()).collect()
        })
        .await
        .map_err(|e| e.to_string())
    }

    /// A fact goes to the memory at once, logged with Undo. False: it is known already, or can't be saved.
    fn save_fact(&self, slug: &str, scope: Scope, f: Fact, sources: &[Value], by: &Option<Value>) -> bool {
        let mut about = self.about("saved", &f.title, &[]);
        about["where"] = learn::where_text(false, scope).into();
        about["sources"] = json!(sources);
        if let Some(by) = by {
            about["by"] = by.clone();
        }
        let done = memory::change(&self.dir, slug, about, |m| {
            let k = note_key(&f.text);
            if [&m.board, &m.all].iter().any(|s| s.facts.iter().any(|x| facts::same(x, &f)) || s.rules.iter().any(|r| note_key(&r.text) == k)) {
                return Err(Fail::new(409, "known"));
            }
            facts::add_by_date(&mut m.at_mut(scope).facts, f);
            Ok(())
        });
        match done {
            Ok(_) => true,
            Err(e) if e.status == 409 => false,
            Err(e) => {
                eprintln!("saving a fact of {slug}: {}", e.message);
                false
            }
        }
    }

    /// A correction that matched a saved rule: noted on that rule's candidate (made for it when the rule has none, say
    /// after a clean-up reworded it), and the rule dated today, the date it was last confirmed. Its words stay as they
    /// are. The candidate's id.
    fn confirm(&self, pile: &mut Value, slug: &str, (scope, rule): &(Scope, Note), source: &Value) -> String {
        let key = note_text(&rule.text).to_lowercase();
        let dest = json!({ "kind": "rules", "slug": slug });
        let at = s(source, "at").to_string();
        let pos = learn::candidates(pile).iter().position(|c| {
            s(c, "kind") == "ticket" && s(c, "state") == "saved" && c["dest"].get("slug").and_then(Value::as_str) == Some(slug) && note_text(s(c, "text")).to_lowercase() == key
        });
        let i = pos.unwrap_or_else(|| {
            let mut c = json!({
                "id": (self.o.new_id)(), "kind": "ticket", "text": note_text(&rule.text), "general": true, "dest": dest,
                "sources": [], "firstAt": at, "lastAt": at, "state": "saved",
            });
            if let Some(r) = rule.replies {
                c["replies"] = Value::Bool(r);
            }
            let list = learn::candidates_mut(pile);
            list.push(c);
            list.len() - 1
        });
        let c = &mut learn::candidates_mut(pile)[i];
        let skey = s(source, "key");
        if let Some(src) = c["sources"].as_array_mut()
            && !src.iter().any(|x| s(x, "key") == skey && s(x, "at") == at)
        {
            src.push(source.clone());
        }
        c["lastAt"] = Value::String(at.clone());
        let id = s(c, "id").to_string();
        let today = self.today();
        if let Err(e) = self.touch(slug, *scope, |ns| learn::confirm_rule(&ns, &rule.text, &today)) {
            eprintln!("a lesson of {slug} keeps its date: {e}");
        }
        id
    }

    /// Lessons ready to be saved to a board's rules (`due`, candidate ids), each checked first with one small call:
    /// a lesson that only repeats what every run reads anyway is dropped instead (its `repeats` says why). A failed
    /// check saves it: the weekly clean-up looks again. One that is in the memory already, from before a stop, is only
    /// marked in the pile. The caller holds `serial`.
    async fn save_unless_repeat(self: &Arc<Self>, slug: &str, ticket: &str, due: &[String]) {
        let me = self.clone();
        let sl = slug.to_string();
        let ids = due.to_vec();
        let (already, texts) = tokio::task::spawn_blocking(move || {
            let mut pile = me.read_pile();
            let changes = me.changes();
            let (mut texts, mut marked) = (Vec::new(), false);
            for id in ids {
                let Some(c) = learn::candidates_mut(&mut pile).iter_mut().find(|c| s(c, "id") == id) else { continue };
                let text = s(c, "text").to_string();
                if let Some((state, change)) = me.saved_before(&changes, &sl, &id, &text) {
                    c["state"] = state.into();
                    c["changeId"] = change;
                    marked = true;
                } else {
                    texts.push((id, text));
                }
            }
            if marked {
                me.write_pile(&pile);
                me.emit(Some(&sl));
            }
            (me.already(&sl), texts)
        })
        .await
        .unwrap_or_default();
        if texts.is_empty() {
            return;
        }
        let mut verdicts: Vec<(String, Option<(bool, String)>, f64)> = Vec::new();
        for (id, text) in texts {
            let r = (self.o.side)(SideCallInput {
                system: learn::REPEAT_SYSTEM.clone(),
                prompt: learn::repeat_prompt(&text, &already),
                model: Some(LEARN_MODEL.into()),
                timeout_ms: Some(120_000),
                board: Some(slug.to_string()),
                ..Default::default()
            })
            .await;
            match r {
                SideCallResult::Ok { text, cost_usd, .. } => verdicts.push((id, learn::parse_repeat(&text), cost_usd)),
                SideCallResult::Err { error, cost_usd } => {
                    eprintln!("checking a lesson of {slug} for repeats: {error}");
                    verdicts.push((id, None, cost_usd.unwrap_or(0.0)));
                }
            }
        }
        let me = self.clone();
        let (sl, t) = (slug.to_string(), ticket.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            let mut pile = me.read_pile();
            for (id, verdict, cost) in verdicts {
                if cost > 0.0 {
                    let _ = add_side_spend(&me.dir.side_spend_path(&sl, &t), "learn", cost, None);
                }
                let Some(i) = learn::candidates(&pile).iter().position(|c| s(c, "id") == id) else { continue };
                let mut c = learn::candidates(&pile)[i].clone();
                if s(&c, "state") != "watching" {
                    continue;
                }
                match verdict {
                    Some((true, why)) => {
                        c["state"] = Value::String("dropped".into());
                        c["repeats"] = Value::String(if why.is_empty() { REPEATS_WHY.into() } else { why });
                    }
                    _ => {
                        // Not saved: it waits for the hourly job, or after the last try for a new correction.
                        if let Err(e) = me.promote(&mut c) {
                            let tries = c["saveFailed"]["tries"].as_u64().unwrap_or(0) + 1;
                            eprintln!("saving a lesson of {sl}: {e} (try {tries} of {RETRY_TRIES})");
                            c["saveFailed"] = json!({ "tries": tries, "at": iso(me.now()) });
                        }
                    }
                }
                if s(&c, "state") != "watching"
                    && let Some(o) = c.as_object_mut()
                {
                    o.shift_remove("saveFailed");
                }
                learn::candidates_mut(&mut pile)[i] = c;
            }
            me.write_pile(&pile);
            me.emit(Some(&sl));
        })
        .await;
    }

    // ---- Huddle lessons ----

    /// `addHuddleLessons`: lessons an agent in a meeting proposed when it turned done. They are for every teammate: a
    /// way of working once a second meeting says it too, something true about this project at once, as a fact.
    pub async fn add_huddle_lessons(self: &Arc<Self>, slug: &str, huddle: &str, host_ticket: &str, handle: &str, lessons: Vec<Lesson>) -> Vec<Value> {
        let _g = self.serial.lock().await;
        if lessons.is_empty() {
            return Vec::new();
        }
        let pile = self.read_pile();
        let dests: Vec<Value> = lessons.iter().map(|l| json!({ "kind": "notes", "role": ALL_ROLES, "scope": l.scope, "slug": slug })).collect();
        let mut short: Vec<Value> = Vec::new();
        for (i, d) in dests.iter().enumerate() {
            for c in learn::shortlist(&pile, "huddle", d, &lessons[i].text, SHORTLIST) {
                match short.iter_mut().find(|x| s(x, "id") == s(&c, "id")) {
                    Some(x) => *x = c,
                    None => short.push(c),
                }
            }
        }
        short.truncate(40);
        let pairs: Vec<(String, String)> = lessons.iter().map(|l| (l.text.clone(), l.evidence.clone())).collect();
        let r = self.ask(SideCallInput {
            system: learn::HUDDLE_LEARN_SYSTEM.clone(),
            prompt: learn::huddle_learn_prompt(&pairs, &short),
            model: Some(LEARN_MODEL.into()),
            timeout_ms: Some(120_000),
            board: Some(slug.to_string()),
            ..Default::default()
        })
        .await;
        let me = self.clone();
        let (sl, hid, host, handle) = (slug.to_string(), huddle.to_string(), host_ticket.to_string(), handle.to_string());
        tokio::task::spawn_blocking(move || {
            let found = match &r {
                SideCallResult::Ok { text, cost_usd, .. } => {
                    let _ = add_side_spend(&me.dir.side_spend_path(&sl, &host), "learn", *cost_usd, None);
                    let ids: Vec<String> = short.iter().map(|c| s(c, "id").to_string()).collect();
                    learn::parse_learned(text, &ids, 3, true).unwrap_or_default()
                }
                SideCallResult::Err { error, .. } => {
                    eprintln!("learning from huddle {hid}: {error}");
                    Vec::new()
                }
            };
            let mut pile = me.read_pile();
            let at = iso(me.now());
            let title = me.index.ticket(&sl, &host).map(|t| t.title.clone()).unwrap_or_else(|| "a huddle".into());
            let mut out = Vec::new();
            for (i, l) in lessons.iter().enumerate() {
                let learned = found.get(i).cloned().unwrap_or(Learned { text: String::new(), r#match: None, ..Default::default() });
                let source = json!({
                    "kind": "huddle", "slug": sl, "id": hid, "title": title, "by": handle, "at": at, "quote": l.text,
                    "key": learn::huddle_key(&sl, &hid), "ticket": host,
                });
                if let Some((topic, title)) = &learned.fact {
                    let from = Note { by: handle.clone(), date: Some(me.today()), huddle: Some(hid.clone()), ..Default::default() };
                    let by = match &r {
                        SideCallResult::Ok { by, .. } => by.clone(),
                        SideCallResult::Err { .. } => None,
                    };
                    me.save_fact(&sl, Scope::Repo, Fact::from_note(&from, topic, title, &l.text), &[source], &by);
                    continue;
                }
                let idx = learn::add_to_pile(&mut pile, &learned, "huddle", &dests[i], &source, None, &mut || (me.o.new_id)());
                if let SideCallResult::Ok { by, .. } = &r {
                    learn::written_by(&mut pile, idx, by);
                }
                if learn::should_promote(&learn::candidates(&pile)[idx]) {
                    let mut c = learn::candidates(&pile)[idx].clone();
                    me.promote(&mut c).unwrap_or_else(|e| eprintln!("saving a lesson of {sl}: {e}"));
                    learn::candidates_mut(&mut pile)[idx] = c;
                }
                out.push(learn::candidates(&pile)[idx].clone());
            }
            learn::prune(&mut pile, me.now(), PILE_CAP);
            me.write_pile(&pile);
            me.emit(Some(&sl));
            out
        })
        .await
        .unwrap_or_default()
    }

    // ---- Saving ----

    /// `promote`: a candidate goes to the memory, for every teammate: a rule, or a fact when it is longer than a rule may
    /// be. The caller writes the pile. On an error nothing changed and the candidate waits on.
    fn promote(&self, c: &mut Value) -> Result<(), String> {
        let last = c.get("sources").and_then(Value::as_array).and_then(|a| a.last()).cloned().unwrap_or(Value::Null);
        let dest = &c["dest"];
        let (scope, slug) = (learn::scope_of(dest), s(dest, "slug").to_string());
        let ticket = s(c, "kind") == "ticket";
        let id = Some(s(&last, "id")).filter(|x| !x.is_empty()).map(str::to_string);
        let text = note_text(s(c, "text"));
        let note = Note {
            text: text.clone(),
            by: if ticket { "board".into() } else { Some(s(&last, "by")).filter(|b| !b.is_empty()).unwrap_or("board").to_string() },
            date: Some(self.today()),
            huddle: id.clone().filter(|_| !ticket),
            ticket: id.filter(|_| ticket),
            // A meeting's lesson is about the work: it needs no sorting.
            replies: if ticket { c.get("replies").and_then(Value::as_bool) } else { Some(false) },
            older: false,
        };
        let rule = crate::prompts::js::len16(&text) <= RULE_MAX;
        let mut about = self.about("saved", &text, &[]);
        about["where"] = learn::where_text(rule, scope).into();
        about["candidateId"] = c["id"].clone();
        about["sources"] = c["sources"].clone();
        if let Some(by) = c.get("by") {
            about["by"] = by.clone();
        }
        let change = about["id"].clone();
        memory::change(&self.dir, &slug, about, |m| {
            let shelf = m.at_mut(scope);
            if rule {
                shelf.rules.retain(|n| note_key(&n.text) != note_key(&text));
                shelf.rules.insert(0, note);
            } else {
                facts::add_by_date(&mut shelf.facts, Fact::from_note(&note, "", "", &text));
            }
            Ok(())
        })
        .map_err(|e| e.message)?;
        c["state"] = Value::String("saved".into());
        c["changeId"] = change;
        Ok(())
    }

    // ---- Undo and redo ----

    /// `undo`: each file back to how it was when nothing else changed it since, else note by note. The files and the log
    /// have their own lock, so it doesn't wait for a clean-up that is asking an AI; only the lesson's mark in the pile
    /// may come later.
    pub async fn undo(self: &Arc<Self>, id: &str, redo: bool) -> Result<Value, LearnError> {
        let c = self.undo_files(id, redo).await?;
        if let Some(cid) = c.get("candidateId").and_then(Value::as_str).filter(|x| !x.is_empty()).map(String::from) {
            let state = if redo { "saved" } else { "undone" };
            self.pile_soon(move |pile| {
                if let Some(cand) = learn::candidates_mut(pile).iter_mut().find(|x| s(x, "id") == cid) {
                    cand["state"] = state.into();
                }
            })
            .await;
        }
        self.emit(c.get("slug").and_then(Value::as_str));
        Ok(c)
    }

    /// A small change of the pile: now when no longer step has it, else as soon as that one is done.
    async fn pile_soon(self: &Arc<Self>, f: impl FnOnce(&mut Value) + Send + 'static) {
        let me = self.clone();
        let write = move || {
            let mut pile = me.read_pile();
            f(&mut pile);
            me.write_pile(&pile);
        };
        if let Ok(_g) = self.serial.try_lock() {
            let _ = tokio::task::spawn_blocking(write).await;
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            let _g = me.serial.lock().await;
            let _ = tokio::task::spawn_blocking(write).await;
        });
    }

    async fn undo_files(self: &Arc<Self>, id: &str, redo: bool) -> Result<Value, LearnError> {
        let me = self.clone();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || {
            // Before the log is read: a change saved meanwhile would be written over.
            let _l = memory::lock();
            let mut cs = me.changes();
            let Some(i) = cs.iter().position(|x| s(x, "id") == id) else { return Err(err(404, "that change is gone")) };
            let undone = ckanban_core::jsnum::truthy(cs[i].get("undoneAt"));
            if if redo { !undone } else { undone } {
                return Err(err(409, if redo { "that change isn't undone" } else { "that change was already undone" }));
            }
            let mut edits: Vec<Value> = cs[i].get("edits").and_then(Value::as_array).cloned().unwrap_or_default();
            if !redo {
                edits.reverse();
            }
            if !undoable(&cs[i]) {
                return Err(err(409, "that change can't be undone here; change or forget the line itself"));
            }
            // A nightly change (Dreaming) says so instead of putting the rest back around words that changed since.
            if s(&cs[i], "by") == DREAMING
                && let Some(why) = changed_since(&me.dir, &cs[i], redo)
            {
                return Err(err(409, why));
            }
            let fail = |e: String| err(500, format!("couldn't change it back: {e}"));
            // All files can be read before one is written. A write that fails leaves the change as it is: trying again
            // finishes it.
            let mut todo: Vec<(PathBuf, Back)> = Vec::new();
            for e in &edits {
                let scope = if s(e, "scope") == "general" { Scope::General } else { Scope::Repo };
                let slug = s(e, "slug");
                let (from, to) = if redo { ("before", "after") } else { ("after", "before") };
                if s(e, "role") == "facts" {
                    let read = |k: &str| serde_json::from_value::<Vec<Fact>>(e[k].clone()).map_err(|x| fail(x.to_string()));
                    let file = facts::file(&me.dir, slug, scope);
                    let now = facts::read(&file).map_err(|x| fail(x.to_string()))?;
                    todo.push((file, Back::Facts(facts::shift(&now, &read(from)?, &read(to)?))));
                    continue;
                }
                // Also a change from before the board's Notes for all moved into its own file.
                let (from, to) = (e.get(from).and_then(Value::as_str), e.get(to).and_then(Value::as_str));
                let file = memory::file(&me.dir, slug, ALL_ROLES, scope);
                let now = memory::read(&file).map_err(|x| fail(x.to_string()))?;
                let text = if now.as_deref() == from {
                    to.unwrap_or("").to_string()
                } else {
                    memory::to_text(ALL_ROLES, scope, &learn::shift_notes(&now.as_deref().map(memory::every_line).unwrap_or_default(), from, to))
                };
                todo.push((file, Back::Rules(text)));
            }
            for (file, back) in &todo {
                match back {
                    Back::Rules(t) => ckanban_core::atomic::atomic_write(file, t),
                    Back::Facts(f) => facts::write(file, f),
                }
                .map_err(|x| fail(x.to_string()))?;
            }
            cs[i]["undoneAt"] = if redo { Value::Null } else { Value::String(iso(me.now())) };
            memory::write_changes(&me.dir, &cs).map_err(|x| fail(x.to_string()))?;
            let c = cs[i].clone();
            // A line that came back may be one too many.
            if let Some(slug) = edits.first().map(|e| s(e, "slug").to_string())
                && let Err(e) = memory::keep_cap(&me.dir, &slug)
            {
                eprintln!("[memory] {slug}: {}", e.message);
            }
            Ok(c)
        })
        .await
        .map_err(|e| err(500, e.to_string()))?
    }

    // ---- Sorting the board's rules ----

    /// Sorts each board's rules that have no tag yet into lessons about replies to the user and lessons about the
    /// work, with one small call per board (older rules files, and a merge of the two kinds). A board whose call
    /// failed is tried again a day later. Unsorted rules go to every run meanwhile, as before.
    pub async fn sort_rules(self: &Arc<Self>) {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let due: Vec<(String, Vec<Note>)> = tokio::task::spawn_blocking(move || {
            let pile = me.read_pile();
            let now = me.now();
            let boards: Vec<String> = me.dir.list_profiles().unwrap_or_default().iter().filter_map(|p| p.slug().map(str::to_string)).collect();
            boards
                .into_iter()
                .filter(|b| pile.get("sortTriedAt").and_then(|t| t.get(b)).and_then(Value::as_str).is_none_or(|at| now - ms(at) >= SORT_RETRY_DAYS * DAY))
                .filter_map(|b| {
                    let open: Vec<Note> = me.rules(&b).into_iter().filter(|n| n.replies.is_none()).collect();
                    (!open.is_empty()).then_some((b, open))
                })
                .collect()
        })
        .await
        .unwrap_or_default();
        for (slug, open) in due {
            let r = (self.o.side)(SideCallInput {
                system: learn::SORT_SYSTEM.clone(),
                prompt: learn::sort_prompt(&open),
                model: Some(SORT_MODEL.into()),
                timeout_ms: Some(120_000),
                board: Some(slug.to_string()),
                ..Default::default()
            })
            .await;
            let me = self.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let sorted = match r {
                    SideCallResult::Ok { text, .. } => learn::parse_sort(&text, open.len()).unwrap_or_default(),
                    SideCallResult::Err { error, .. } => {
                        eprintln!("sorting lessons of {slug}: {error}");
                        Vec::new()
                    }
                };
                if sorted.len() < open.len() {
                    let mut pile = me.read_pile();
                    if !pile.get("sortTriedAt").is_some_and(Value::is_object) {
                        pile["sortTriedAt"] = json!({});
                    }
                    pile["sortTriedAt"][&slug] = Value::String(iso(me.now()));
                    me.write_pile(&pile);
                }
                if sorted.is_empty() {
                    return;
                }
                // By text: the file may have changed since it was read (an undo); a lesson no longer there is skipped.
                let tags: HashMap<String, bool> = sorted.iter().map(|(i, r)| (note_text(&open[i - 1].text).to_lowercase(), *r)).collect();
                let r = me.touch(&slug, Scope::Repo, |ns| {
                    ns.into_iter()
                        .map(|mut n| {
                            if n.replies.is_none() {
                                n.replies = tags.get(&note_text(&n.text).to_lowercase()).copied();
                            }
                            n
                        })
                        .collect()
                });
                if let Err(e) = r {
                    eprintln!("sorting lessons of {slug}: {e}");
                }
                me.emit(Some(&slug));
            })
            .await;
        }
    }

    // ---- The clean-up ----

    fn boards(&self) -> Vec<String> {
        self.dir.list_profiles().unwrap_or_default().iter().filter_map(|p| p.slug().map(str::to_string)).collect()
    }

    /// Hourly: a memory with more rules than may be there (an older file, a line written by hand) is cleaned now
    /// instead of at the weekly time. Whatever comes of it, the oldest rules over the limit become facts.
    pub async fn trim_rules(self: &Arc<Self>) {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let due = tokio::task::spawn_blocking(move || {
            // A handful of small files, one per board.
            let boards = me.boards();
            let over = |b: &str, scope: Scope| memory::lines(&me.dir, b, ALL_ROLES, scope).len() > RULES_CAP;
            let mut out: Vec<(String, Scope)> = boards.iter().filter(|b| over(b, Scope::Repo)).map(|b| (b.clone(), Scope::Repo)).collect();
            out.extend(boards.first().filter(|b| over(b, Scope::General)).map(|b| (b.clone(), Scope::General)));
            out
        })
        .await
        .unwrap_or_default();
        for (slug, scope) in due {
            if let Err(e) = self.clean_shelf(&slug, scope).await {
                eprintln!("[memory] {slug}: too many rules, and the clean-up failed: {e}");
            }
            let me = self.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Err(e) = memory::keep_cap(&me.dir, &slug) {
                    eprintln!("[memory] {slug}: {}", e.message);
                }
                me.emit(None);
            })
            .await;
        }
    }

    /// Once a week: every board's memory and the one for all boards, one after the other. One that is as the last
    /// clean-up left it is skipped.
    pub async fn clean_if_due(self: &Arc<Self>) {
        let last = s(&self.read_pile(), "tidyAt").to_string();
        if !last.is_empty() && self.now() - ms(&last) < TIDY_DAYS * DAY {
            return;
        }
        let _g = self.serial.lock().await;
        let me = self.clone();
        let boards = tokio::task::spawn_blocking(move || me.boards()).await.unwrap_or_default();
        let mut todo: Vec<(String, Scope)> = boards.first().map(|b| (b.clone(), Scope::General)).into_iter().collect();
        todo.extend(boards.into_iter().map(|b| (b, Scope::Repo)));
        let (mut called, mut failed) = (0, 0);
        for (slug, scope) in todo {
            let me = self.clone();
            let sl = slug.clone();
            if !tokio::task::spawn_blocking(move || me.changed_since(&sl, scope)).await.unwrap_or(true) {
                continue;
            }
            called += 1;
            if let Err(e) = self.clean_shelf(&slug, scope).await {
                failed += 1;
                eprintln!("[memory] {slug} ({}): the clean-up failed: {e}", scope.name());
            }
        }
        if failed > 0 && failed == called {
            // Nobody could do it: tried again within the hour.
            return;
        }
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let mut pile = me.read_pile();
            pile["tidyAt"] = Value::String(iso(me.now()));
            me.write_pile(&pile);
            me.emit(None);
        })
        .await;
    }

    /// "Clean up now" on a board's Memory page: that board's memory and the one for all boards, in the background. False:
    /// one is running already.
    pub fn clean_now(self: &Arc<Self>, slug: &str) -> bool {
        {
            let mut all = self.by_hand.lock();
            let it = all.entry(slug.to_string()).or_default();
            if it.running {
                return false;
            }
            *it = ByHand { running: true, error: None };
        }
        self.emit(Some(slug));
        let (me, slug) = (self.clone(), slug.to_string());
        tokio::spawn(async move {
            // The page must not wait for ever when the task ends early (a panic, a stop).
            struct End(Arc<Learner>, String, Option<String>);
            impl Drop for End {
                fn drop(&mut self) {
                    self.0.by_hand.lock().insert(self.1.clone(), ByHand { running: false, error: self.2.take() });
                    self.0.emit(None);
                }
            }
            let mut end = End(me.clone(), slug.clone(), Some("The clean-up stopped before it was done.".into()));
            let _g = me.serial.lock().await;
            let (a, b) = tokio::join!(me.clean_shelf(&slug, Scope::Repo), me.clean_shelf(&slug, Scope::General));
            end.2 = a.err().or(b.err());
            if let Some(e) = &end.2 {
                eprintln!("[memory] {slug}: the clean-up failed: {e}");
            }
        });
        true
    }

    /// What tells one state of a memory from another.
    fn state_of(l: &Lines) -> String {
        let mut t = String::new();
        for n in l.rules.iter().chain(&l.also) {
            t.push_str(&n.text);
            t.push('\n');
        }
        for f in &l.facts {
            t.push_str(&format!("{} {} {}\n{}\n", f.id, f.topic, f.title, f.text));
        }
        crate::chat::sha256::hex(t.as_bytes())[..16].to_string()
    }

    fn cleaned_key(slug: &str, scope: Scope) -> String {
        // No board has this name: a slug has no `*`.
        if scope == Scope::General { "*".into() } else { slug.to_string() }
    }

    /// Whether a memory has lines and isn't as the last clean-up left it.
    fn changed_since(&self, slug: &str, scope: Scope) -> bool {
        let Ok(m) = memory::load(&self.dir, slug) else { return true };
        let l = Lines::of(&m, scope);
        !l.is_empty() && self.read_pile()["cleaned"][Self::cleaned_key(slug, scope)]["state"].as_str() != Some(&Self::state_of(&l))
    }

    /// Cleans one memory: one call, and one more for what it left (`Lines::left`). Each step is written and logged by
    /// itself; a line that changed meanwhile keeps its words. The caller holds `serial`.
    async fn clean_shelf(self: &Arc<Self>, slug: &str, scope: Scope) -> Result<(), String> {
        let Some(refused) = self.clean_once(slug, scope, None).await? else { return Ok(()) };
        // What it left gets one more call. The memory is already better, so a failure here is only logged.
        if let Err(e) = self.clean_once(slug, scope, Some(refused)).await {
            eprintln!("[memory] {slug}: the second look of the clean-up failed: {e}");
        }
        let me = self.clone();
        let sl = slug.to_string();
        tokio::task::spawn_blocking(move || {
            memory::keep_cap(&me.dir, &sl).map_err(|e| e.message)?;
            let m = memory::load(&me.dir, &sl).map_err(|e| e.to_string())?;
            // "Clean up now" cleans two memories at once, and both write here.
            static ONE: Mutex<()> = Mutex::new(());
            let _g = ONE.lock();
            let mut pile = me.read_pile();
            if !pile.get("cleaned").is_some_and(Value::is_object) {
                pile["cleaned"] = json!({});
            }
            pile["cleaned"][Self::cleaned_key(&sl, scope)] = json!({ "at": iso(me.now()), "state": Self::state_of(&Lines::of(&m, scope)) });
            me.write_pile(&pile);
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// One call and its steps; the steps that were left out, or None when there was nothing to ask. `second`: the first
    /// call's left out steps, when this one is only for the lines it left.
    async fn clean_once(self: &Arc<Self>, slug: &str, scope: Scope, second: Option<Vec<String>>) -> Result<Option<Vec<String>>, String> {
        let me = self.clone();
        let sl = slug.to_string();
        let again = second.is_some();
        let (lines, prompt) = tokio::task::spawn_blocking(move || {
            let m = memory::load(&me.dir, &sl).map_err(|e| format!("The memory can't be read: {e}"))?;
            let lines = Lines::of(&m, scope);
            let mut left = Vec::new();
            if let Some(refused) = second {
                left = lines.left();
                if left.is_empty() {
                    return Ok((Lines::default(), String::new()));
                }
                left.extend(refused.iter().map(|r| format!("a step that was left out the last time: {r}")));
            }
            // What fits every board can't be said by one project's own files.
            let already = if scope == Scope::Repo { me.already(&sl) } else { learn::already_text(&[], me.user_text().as_deref()) };
            let prompt = clean::prompt(&lines, &already, &me.today(), &left);
            Ok::<_, String>((lines, prompt))
        })
        .await
        .map_err(|e| e.to_string())??;
        if lines.is_empty() {
            return Ok(None);
        }
        let r = self
            .ask(SideCallInput { system: clean::SYSTEM.clone(), prompt, model: Some(CLEAN_MODEL.into()), timeout_ms: Some(420_000), board: Some(slug.to_string()), ..Default::default() })
            .await;
        let (text, by) = match r {
            SideCallResult::Err { error, .. } => return Err(error),
            SideCallResult::Ok { text, by, .. } => (text, by),
        };
        let me = self.clone();
        let sl = slug.to_string();
        tokio::task::spawn_blocking(move || {
            let plan = clean::parse(&text, &lines, &me.today()).ok_or("The answer wasn't in the expected form; try again.")?;
            for r in &plan.refused {
                eprintln!("[memory] {sl}: left a step of the clean-up out: {r}");
            }
            let told = |kind: &str, text: &str, old: &[String], why: &str, rule: bool| {
                let mut about = me.about(kind, text, old);
                about["why"] = why.into();
                about["where"] = learn::where_text(rule, scope).into();
                if let Some(by) = &by {
                    about["by"] = by.clone();
                }
                about
            };
            for p in &plan.steps {
                let (kind, text, old) = p.step.told();
                let about = told(kind, &text, &old, &p.why, p.step.is_rule());
                match memory::change(&me.dir, &sl, about, |m| clean::apply(m, scope, &p.step)) {
                    Ok(_) => {}
                    Err(e) if e.status == 409 => {}
                    Err(e) => return Err(e.message),
                }
            }
            let log = memory::changes(&me.dir);
            for c in plan.clashes.iter().filter(|_| !again) {
                // Said once: it stays in the list until the user settles it.
                if log.iter().any(|x| s(x, "kind") == "clash" && x["old"] == json!(c.texts)) {
                    continue;
                }
                let mut about = told("clash", &c.why, &c.texts, &c.why, true);
                about["slug"] = if scope == Scope::General { Value::Null } else { sl.clone().into() };
                about["edits"] = json!([]);
                memory::log(&me.dir, about).map_err(|e| e.to_string())?;
            }
            Ok(Some(plan.refused))
        })
        .await
        .map_err(|e| e.to_string())?
    }

    // ---- The Memory page's list of changes ----

    /// `view`: what changed in a board's memory and in the one for all boards, newest first, and the clean-up's state.
    pub fn view(&self, slug: &str) -> Value {
        let now = self.now();
        let pile = self.read_pile();
        let mut all: Vec<Value> = self.changes().into_iter().filter(|c| matches!(c.get("slug"), Some(Value::Null)) || c.get("slug").and_then(Value::as_str) == Some(slug)).collect();
        all.reverse();
        let seen = pile.get("seen").and_then(|x| x.get(slug)).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string).max(self.seen.lock().get(slug).cloned());
        let is_new = |c: &Value| {
            s(c, "kind") == "saved" && now - ms(s(c, "at")) < NEW_DAYS * DAY && !ckanban_core::jsnum::truthy(c.get("undoneAt")) && seen.as_deref().is_none_or(|x| s(c, "at") > x)
        };
        let new_count = all.iter().filter(|c| is_new(c)).count();
        all.truncate(SHOWN_MAX);
        for c in &mut all {
            c["undo"] = undoable(c).into();
            // The whole files before and after: for Undo only.
            if let Some(o) = c.as_object_mut() {
                o.remove("edits");
            }
        }
        let last = [Some(&pile["tidyAt"]), Some(&pile["cleaned"][slug]["at"])].into_iter().flatten().filter_map(Value::as_str).max();
        let hand = self.by_hand.lock().get(slug).cloned().unwrap_or_default();
        json!({ "changes": all, "newCount": new_count, "cleanedAt": last, "cleaning": hand.running, "cleanError": hand.error, "cleaner": (self.o.cleaner)(slug) })
    }

    /// `markSeen`: what was saved so far counts as seen.
    pub async fn mark_seen(self: &Arc<Self>, slug: &str) {
        let (sl, at) = (slug.to_string(), iso(self.now()));
        self.seen.lock().insert(sl.clone(), at.clone());
        self.pile_soon(move |pile| {
            if !pile.get("seen").is_some_and(Value::is_object) {
                pile["seen"] = json!({});
            }
            pile["seen"][&sl] = at.into();
        })
        .await;
        self.emit(Some(slug));
    }
}

/// A file as an undo leaves it.
enum Back {
    Rules(String),
    Facts(Vec<Fact>),
}

/// Whether a change can be taken back: not one without edits (a clash), nor one from before Dec 2026 to the lines only
/// one teammate had, which are facts now.
/// `by` of a change of the memory that the nightly run made.
pub const DREAMING: &str = "dreaming";

/// Why a change can't be undone (or, with `redo`, made again) without writing over later words: a line it left is no
/// longer there as it left it. None when it can. Blocking: the memory's files.
pub fn changed_since(dir: &DataDir, c: &Value, redo: bool) -> Option<String> {
    let (from, to) = if redo { ("before", "after") } else { ("after", "before") };
    for e in c.get("edits").and_then(Value::as_array).into_iter().flatten() {
        let scope = if s(e, "scope") == "general" { Scope::General } else { Scope::Repo };
        let gone = if s(e, "role") == "facts" {
            let read = |k: &str| serde_json::from_value::<Vec<Fact>>(e[k].clone()).unwrap_or_default();
            let Ok(now) = facts::read(&facts::file(dir, s(e, "slug"), scope)) else { return Some("The memory can't be read right now.".into()) };
            let to = read(to);
            read(from).iter().filter(|f| !to.contains(f)).any(|f| !now.iter().any(|n| (&n.id, &n.title, &n.text) == (&f.id, &f.title, &f.text)))
        } else {
            let read = |t: Option<&str>| t.map(memory::every_line).unwrap_or_default();
            let Ok(now) = memory::read(&memory::file(dir, s(e, "slug"), ALL_ROLES, scope)) else { return Some("The memory can't be read right now.".into()) };
            let (now, to) = (read(now.as_deref()), read(e.get(to).and_then(Value::as_str)));
            let has = |l: &[Note], n: &Note| l.iter().any(|x| x.text == n.text);
            read(e.get(from).and_then(Value::as_str)).iter().filter(|n| !has(&to, n)).any(|n| !has(&now, n))
        };
        if gone {
            return Some("These words have changed since, so nothing was put back.".into());
        }
    }
    None
}

fn undoable(c: &Value) -> bool {
    let edits = c.get("edits").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    !edits.is_empty() && edits.iter().all(|e| matches!(s(e, "role"), "rules" | "facts" | ALL_ROLES))
}

#[cfg(test)]
#[path = "learner_bugs.rs"]
mod bugs;

#[cfg(test)]
#[path = "learner_retry_tests.rs"]
mod retries;

#[cfg(test)]
#[path = "learner_full_tests.rs"]
mod full;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::StandIn;

    pub(super) const SLUG: &str = "bb";

    /// 23:30 UTC on the 24th is the morning of the 25th in Tokyo: a lesson learned there then is from the 25th. In a
    /// process of its own, since the time zone counts for the whole process.
    #[test]
    fn a_learned_line_gets_the_day_where_the_board_runs() {
        if std::env::var_os("CKANBAN_TEST_LOCAL_DAY").is_none() {
            let test = format!("{}::a_learned_line_gets_the_day_where_the_board_runs", module_path!().split_once("::").unwrap().1);
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &test, "--nocapture"])
                .env("CKANBAN_TEST_LOCAL_DAY", "1")
                .env("TZ", "Asia/Tokyo")
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success() && said.contains("1 passed"), "{said}{}", String::from_utf8_lossy(&out.stderr));
            return;
        }
        let w = World::new("", json!({}));
        *w.now.lock() = ms("2026-12-24T23:30:00.000Z");
        assert_eq!(w.learner.today(), "2026-12-25");
    }

    pub(super) const JOB_RULE: &str = "When a background job runs, say when it starts and what it checks, then report when it finishes. Do not wait for the user to ask.";

    /// Sessions whose entries a test changes between scans.
    #[derive(Default)]
    pub(super) struct Chats(pub(super) Mutex<HashMap<String, Vec<Value>>>);
    impl SessionInfo for Chats {
        fn summary(&self, _: &str) -> Option<Value> {
            None
        }
        fn version(&self, _: &str) -> Option<String> {
            None
        }
        fn entries(&self, id: &str) -> Vec<Value> {
            self.0.lock().get(id).cloned().unwrap_or_default()
        }
    }

    pub(super) struct World {
        _dir: tempfile::TempDir,
        pub(super) root: PathBuf,
        pub(super) learner: Arc<Learner>,
        pub(super) chats: Arc<Chats>,
        pub(super) now: Arc<Mutex<f64>>,
        side: SideFn,
        ids: Arc<Mutex<u32>>,
        /// Nobody can do the learning call now, or its AI is at its limit (`LearnerOptions::held`).
        pub(super) held: Arc<Mutex<bool>>,
        /// (system, prompt) of every side call, in order.
        pub(super) calls: Arc<Mutex<Vec<(String, String)>>>,
        /// The learning call's answers, first in first out. One that starts with `!` is a failed call with that error.
        pub(super) answers: Arc<Mutex<Vec<String>>>,
    }

    impl World {
        pub(super) fn new(rules: &str, pile: Value) -> World {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("data");
            let project = dir.path().join("project");
            std::fs::create_dir_all(root.join("profiles").join(SLUG)).unwrap();
            std::fs::create_dir_all(root.join("learned")).unwrap();
            std::fs::create_dir_all(&project).unwrap();
            std::fs::write(project.join("CLAUDE.md"), "# Project\n- Run the tests before landing.\n").unwrap();
            std::fs::write(dir.path().join("user.md"), "# How I like answers\n- Lead with the answer: yes or no, the number, the recommendation.\n").unwrap();
            let profile = json!({ "name": "BB", "slug": SLUG, "path": project.to_string_lossy(), "createdAt": "2026-10-01T00:00:00.000Z" });
            std::fs::write(root.join("profiles").join(SLUG).join("profile.json"), profile.to_string()).unwrap();
            if !rules.is_empty() {
                std::fs::write(root.join("profiles").join(SLUG).join("learned-rules.md"), rules).unwrap();
            }
            std::fs::write(root.join("learned").join("pile.json"), pile.to_string()).unwrap();
            let chats = Arc::new(Chats::default());
            let now = Arc::new(Mutex::new(ms("2026-11-18T12:00:00.000Z")));
            let calls: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
            let answers: Arc<Mutex<Vec<String>>> = Arc::default();
            let (c, a) = (calls.clone(), answers.clone());
            let side: SideFn = Arc::new(move |i: SideCallInput| {
                c.lock().push((i.system.clone(), i.prompt.clone()));
                let text = if i.system == *learn::LEARN_SYSTEM {
                    let mut a = a.lock();
                    if a.is_empty() { r#"{"lessons":[]}"#.to_string() } else { a.remove(0) }
                } else if i.system == *learn::REPEAT_SYSTEM {
                    // Stands in for the model: a lesson the user's own CLAUDE.md already says word for word.
                    let lesson = i.prompt.split("\n\nALREADY:").next().unwrap_or("").to_lowercase();
                    if lesson.contains("lead with the answer: yes or no") && i.prompt.contains("<user-claude-md>") {
                        r#"{"repeats":true,"why":"Your own instructions already say to lead with the yes or no."}"#.to_string()
                    } else {
                        r#"{"repeats":false,"why":""}"#.to_string()
                    }
                } else {
                    let mut a = a.lock();
                    if a.is_empty() { r#"{"ops":[]}"#.to_string() } else { a.remove(0) }
                };
                Box::pin(async move {
                    match text.strip_prefix('!') {
                        Some(e) => SideCallResult::Err { error: e.into(), cost_usd: None },
                        None => SideCallResult::Ok { text, cost_usd: 0.001, model: "haiku".into(), by: None },
                    }
                })
            });
            let (ids, held) = (Arc::default(), Arc::default());
            let learner = Self::learner(&root, &side, &chats, &now, &ids, &held);
            World { _dir: dir, root, learner, chats, now, side, ids, held, calls, answers }
        }

        fn learner(root: &Path, side: &SideFn, chats: &Arc<Chats>, now: &Arc<Mutex<f64>>, ids: &Arc<Mutex<u32>>, held: &Arc<Mutex<bool>>) -> Arc<Learner> {
            let (clock, n, held) = (now.clone(), ids.clone(), held.clone());
            Learner::new(
                root,
                Index::new(root),
                Arc::new(Bus::new()),
                LearnerOptions {
                    side: side.clone(),
                    sessions: chats.clone(),
                    runs: Arc::new(StandIn),
                    now: Arc::new(move || *clock.lock()),
                    new_id: Arc::new(move || {
                        let mut n = n.lock();
                        *n += 1;
                        format!("id{n}")
                    }),
                    settle_ms: 0,
                    tidy_check_ms: 0,
                    user_rules: Some(root.parent().unwrap().join("user.md")),
                    cleaner: Arc::new(|_| Some("claude".to_string())),
                    held: Arc::new(move |_| *held.lock()),
                },
            )
        }

        /// The board stops and starts again on the same files.
        pub(super) fn restart(&mut self) {
            self.learner.stop();
            self.learner = Self::learner(&self.root, &self.side, &self.chats, &self.now, &self.ids, &self.held);
        }

        pub(super) fn ticket(&self, id: &str, updated: &str) {
            let d = self.root.join("profiles").join(SLUG).join("tickets").join(id);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("ticket.md"), format!("---\nid: {id}\ntitle: \"Work {id}\"\nstatus: done\nsessionId: s_{id}\nupdatedAt: {updated}\n---\nbody\n")).unwrap();
        }

        /// The user corrects the ticket's finished run (the run's result line, then their message).
        pub(super) fn correct(&self, id: &str, at: &str, text: &str) {
            let mut chats = self.chats.0.lock();
            let e = chats.entry(format!("s_{id}")).or_insert_with(|| {
                vec![json!({ "role": "assistant", "kind": "text", "at": "2026-11-01T00:00:00.000Z", "text": "Started.\nCKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":null,\"summary\":\"Started the job.\"}" })]
            });
            e.push(json!({ "role": "user", "kind": "text", "at": at, "uuid": format!("u_{at}"), "text": text }));
        }

        pub(super) async fn scan(&self, id: &str, at: &str, answer: Value) -> Vec<Value> {
            *self.now.lock() = ms(at);
            self.ticket(id, at);
            self.answers.lock().push(answer.to_string());
            self.learner.scan_ticket(SLUG, id).await.unwrap()
        }

        pub(super) fn rules(&self) -> Vec<Note> {
            self.learner.rules(SLUG)
        }
    }

    pub(super) fn rules_md(lines: &[(&str, &str)]) -> String {
        let notes: Vec<Note> = lines.iter().map(|(t, d)| Note { text: t.to_string(), by: "board".into(), date: Some(d.to_string()), replies: Some(true), ..Default::default() }).collect();
        learn::serialize_rules(&notes)
    }

    pub(super) fn lesson(rule: &str, m: &str, evidence: &str) -> Value {
        json!({ "lessons": [{ "mistake": "m", "evidence": evidence, "rule": rule, "for": "replies", "match": m, "standing": "" }] })
    }

    /// Corrections about reporting on a background job: the second ticket saves the rule, later ones are only noted on
    /// it. No near-copy is left watching.
    #[tokio::test]
    async fn the_second_ticket_saves_a_rule_and_later_ones_are_noted_on_it() {
        let pile = json!({
            "candidates": [{
                "id": "c_job", "kind": "ticket", "text": JOB_RULE, "general": true, "dest": { "kind": "rules", "slug": SLUG },
                "sources": [{ "kind": "ticket", "slug": SLUG, "id": "t_qdir", "title": "Debate", "by": "you", "at": "2026-11-17T09:00:00.000Z", "quote": "tell me when it stalls", "key": "ticket:bb/t_qdir" }],
                "firstAt": "2026-11-17T09:00:00.000Z", "lastAt": "2026-11-17T09:00:00.000Z", "state": "watching", "replies": true,
            }],
            "scanned": {}, "since": "2026-01-01T00:00:00.000Z",
        });
        let w = World::new("", pile);
        w.ticket("t_qdir", "2026-11-17T09:00:00.000Z");
        w.correct("t_wwyj", "2026-11-18T10:00:00.000Z", "you should have told me it was stuck");
        w.scan("t_wwyj", "2026-11-18T12:00:00.000Z", lesson(JOB_RULE, "c_job", "you should have told me it was stuck")).await;
        assert_eq!(w.rules().iter().map(|r| r.text.as_str()).collect::<Vec<_>>(), vec![JOB_RULE]);

        for (at, id) in [("2026-11-20", "t_wwyj"), ("2026-12-05", "t_6ig7")] {
            w.correct(id, &format!("{at}T10:00:00.000Z"), "stuck again and you said nothing");
            w.scan(id, &format!("{at}T12:00:00.000Z"), lesson("Check a job's status before saying when it ends", "r1", "stuck again and you said nothing")).await;
            assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].date.as_deref(), w.rules()[0].replies), (JOB_RULE, Some(at), Some(true)));
        }
        let (system, prompt) = w.calls.lock().last().cloned().unwrap();
        assert_eq!(system, *learn::LEARN_SYSTEM);
        assert!(prompt.contains(&format!("SAVED:\n[r1] {JOB_RULE}")) && prompt.ends_with("FACTS:\n(none)"), "{prompt}");
        assert!(!prompt.contains("[c_job]"), "a saved lesson is matched as a SAVED rule, not from the pile");
        let pile = w.learner.read_pile();
        let cs = learn::candidates(&pile);
        assert_eq!((cs.len(), s(&cs[0], "state"), s(&cs[0], "text")), (1, "saved", JOB_RULE));
        assert_eq!(cs[0]["sources"].as_array().unwrap().len(), 4);

        let changes = w.learner.changes();
        assert_eq!(changes.iter().map(|c| (s(c, "kind"), s(c, "where"))).collect::<Vec<_>>(), vec![("saved", "Rule for this board")]);
        let view = w.learner.view(SLUG);
        assert_eq!((view["newCount"].as_u64(), s(&view["changes"][0], "kind"), view["changes"][0]["undo"].as_bool()), (Some(0), "saved", Some(true)));
        assert!(view["changes"][0].get("edits").is_none(), "the page doesn't need the files");
        w.learner.undo(s(&changes[0], "id"), false).await.unwrap();
        assert!(w.rules().is_empty());
        w.learner.undo(s(&changes[0], "id"), true).await.unwrap();
        assert_eq!(w.rules().len(), 1);
        // The saved one went through the repeat check first.
        let systems: Vec<&str> = w.calls.lock().iter().map(|(s, _)| if *s == *learn::LEARN_SYSTEM { "learn" } else if *s == *learn::REPEAT_SYSTEM { "repeat" } else { "other" }).collect();
        assert_eq!(systems, vec!["learn", "repeat", "learn", "learn"]);
    }

    /// A rule over the limit is asked for once more, with the limit named. Never half a sentence (what "If a limit still
    /// blocks i" was, 17 Dec 2026).
    #[tokio::test]
    async fn a_rule_past_the_limit_is_asked_again_and_never_cut() {
        let long = format!("{JOB_RULE} {}", "When it waits on something else, name that thing and say when you look again. ".repeat(2).trim());
        assert!(long.len() > RULE_MAX);
        let w = World::new("", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "from now on tell me when it stalls");
        let standing = |rule: &str| json!({ "lessons": [{ "mistake": "m", "evidence": "tell me when it stalls", "rule": rule, "for": "replies", "match": "", "standing": "from now on" }] });
        w.answers.lock().push(standing(&long).to_string());
        w.scan("t_a", "2026-11-18T12:00:00.000Z", standing(JOB_RULE)).await;
        assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].ticket.as_deref()), (JOB_RULE, Some("t_a")));
        let calls = w.calls.lock().clone();
        assert!(calls[1].1.starts_with(&calls[0].1) && calls[1].1.contains("over the limit of 200 characters") && calls[1].1.contains(&long), "{}", calls[1].1);
    }

    /// A new rule over the limit: its correction is kept without general words, so the next one can match it.
    #[tokio::test]
    async fn a_new_rule_past_the_limit_keeps_its_correction() {
        let w = World::new("", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        let long = "Say what you do now and when it should end. ".repeat(16);
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "always say when it ends");
        w.answers.lock().push(lesson(&long, "", "always say when it ends").to_string());
        let got = w.scan("t_a", "2026-11-18T12:00:00.000Z", lesson(&long, "", "always say when it ends")).await;
        assert_eq!((got[0]["general"].as_bool(), s(&got[0], "state"), s(&got[0], "text")), (Some(false), "watching", "always say when it ends"));
        assert!(w.rules().is_empty());
    }

    /// The lines the user wrote are in the board's file too, and the ones for all boards count as saved: a correction
    /// that matches one dates it, its words stay.
    #[tokio::test]
    async fn a_line_the_user_wrote_and_one_for_all_boards_are_dated() {
        let w = World::new("- My own words. <!-- by you, 2026-11-10, for all runs -->\n- Other <!-- from @board, 2026-11-12, for all runs -->\n", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        std::fs::create_dir_all(w.root.join("huddle-notes")).unwrap();
        std::fs::write(w.root.join("huddle-notes/_all.md"), "- Everywhere <!-- from @board, 2026-11-01 -->\n").unwrap();
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "you forgot it a second time");
        w.scan("t_a", "2026-11-18T12:00:00.000Z", lesson("", "r1", "you forgot it a second time")).await;
        assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].by.as_str(), w.rules()[0].date.as_deref()), ("My own words.", "you", Some("2026-11-18")));
        w.correct("t_b", "2026-11-19T10:00:00.000Z", "you forgot it a second time");
        w.scan("t_b", "2026-11-19T12:00:00.000Z", lesson("", "r3", "you forgot it a second time")).await;
        let all = memory::lines(&w.learner.dir, SLUG, ALL_ROLES, Scope::General);
        assert_eq!((all[0].text.as_str(), all[0].date.as_deref()), ("Everywhere", Some("2026-11-19")));
        assert!(w.learner.changes().is_empty());
    }

    /// Lessons of a meeting are for every teammate: a way of working once a second meeting says it, something true about
    /// the project at once. A change from before the board had one file is undone in that file.
    #[tokio::test]
    async fn what_a_meeting_learned_goes_to_the_shared_memory() {
        let w = World::new("- Newer <!-- from @board, 2026-11-25, for all runs -->\n- Older <!-- from @board, 2026-11-02, for runs with you -->\n", json!({ "candidates": [], "scanned": {} }));
        let lesson = |t: &str| Lesson { text: t.into(), evidence: "#1".into(), scope: "repo" };
        w.answers.lock().push(json!({ "lessons": [{ "rule": "Give a repro", "match": "", "fact": null }, { "rule": "", "match": "", "fact": { "topic": "Limits", "title": "Pages load 50 rows" } }] }).to_string());
        w.learner.add_huddle_lessons(SLUG, "h_1", "t_x", "qa-1", vec![lesson("Give a repro"), lesson("The list loads 50 rows at a time.")]).await;
        assert_eq!(w.rules().len(), 2, "a way of working waits for a second meeting");
        let known = facts::read(&facts::file(&w.learner.dir, SLUG, Scope::Repo)).unwrap();
        assert_eq!((known[0].title.as_str(), known[0].text.as_str(), known[0].huddle.as_deref()), ("Pages load 50 rows", "The list loads 50 rows at a time.", Some("h_1")));
        let first = w.learner.read_pile()["candidates"][0]["id"].as_str().unwrap().to_string();
        w.answers.lock().push(json!({ "lessons": [{ "rule": "Give a repro", "match": first }] }).to_string());
        w.learner.add_huddle_lessons(SLUG, "h_2", "t_x", "qa-2", vec![lesson("Give a repro")]).await;
        let first = &w.rules()[0];
        assert_eq!((first.text.as_str(), first.by.as_str(), first.huddle.as_deref(), first.replies), ("Give a repro", "qa-2", Some("h_2"), Some(false)));

        let old = w.root.join("profiles").join(SLUG).join("huddle-notes/_all.md");
        let edit = |role: &str| json!([{ "file": old.to_string_lossy(), "role": role, "scope": "repo", "slug": SLUG, "before": "- Gone <!-- by you, 2026-11-01 -->\n", "after": "" }]);
        let change = |id: &str, role: &str| json!({ "id": id, "at": "2026-11-20T00:00:00.000Z", "kind": "removed", "slug": SLUG, "text": "Gone", "old": ["Gone"], "why": "x", "where": "y", "edits": edit(role) });
        std::fs::write(w.root.join("learned/changes.json"), json!([change("old1", "_all"), change("old2", "qa")]).to_string()).unwrap();
        w.learner.undo("old1", false).await.unwrap();
        assert!(!old.exists() && w.rules().len() == 4 && w.rules().iter().any(|r| r.text == "Gone"));
        // The lines only one teammate had are facts now: such a change can't go back into a file nobody reads.
        assert_eq!(w.learner.undo("old2", false).await.unwrap_err().0, 409);
        assert_eq!(w.learner.view(SLUG)["changes"].as_array().unwrap().iter().map(|c| c["undo"].as_bool().unwrap()).collect::<Vec<_>>(), vec![false, true]);
    }

    /// The repeat check sees the project's rules wherever they are: AGENTS.md, CLAUDE.md, or both without repeats.
    #[tokio::test]
    async fn the_repeat_check_reads_agents_md_and_claude_md() {
        let w = World::new("", json!({}));
        let project = w.root.parent().unwrap().join("project");
        let already = || w.learner.already(SLUG);
        assert!(already().contains("- Run the tests before landing."));
        std::fs::write(project.join("AGENTS.md"), "# Project\n- Run the tests before landing.\n- Land on main.\n").unwrap();
        std::fs::write(project.join("CLAUDE.md"), "# Project\n- Run the tests before landing.\n- Use Bun.\n").unwrap();
        let both = already();
        assert!(both.contains("- Land on main.") && both.contains("- Use Bun."), "{both}");
        assert_eq!(both.matches("- Run the tests before landing.").count(), 1, "{both}");
        std::fs::remove_file(project.join("CLAUDE.md")).unwrap();
        let agents = already();
        assert!(agents.contains("- Land on main.") && !agents.contains("- Use Bun."), "{agents}");
    }

    /// A lesson the user made a standing rule is still not saved when it only repeats the user's own CLAUDE.md; one
    /// that adds a detail to it is saved.
    #[tokio::test]
    async fn a_lesson_that_only_repeats_what_runs_read_anyway_is_not_saved() {
        let w = World::new("", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "always lead with the answer: yes or no");
        let only = json!({ "lessons": [{ "mistake": "m", "evidence": "always lead with the answer", "rule": "Lead with the answer: yes or no first.", "for": "replies", "match": "", "standing": "always" }] });
        let got = w.scan("t_a", "2026-11-18T12:00:00.000Z", only).await;
        assert_eq!(s(&got[0], "state"), "dropped");
        assert_eq!(s(&got[0], "repeats"), "Your own instructions already say to lead with the yes or no.");
        assert!(w.rules().is_empty());
        let (system, prompt) = w.calls.lock().last().cloned().unwrap();
        assert_eq!(system, *learn::REPEAT_SYSTEM);
        assert!(prompt.contains("<board-instructions>") && prompt.contains("Run the tests before landing.") && prompt.contains("Lead with the answer: yes or no, the number"), "{prompt}");

        w.correct("t_b", "2026-11-19T10:00:00.000Z", "always say yes or no first, then the link to the live page");
        let more = json!({ "lessons": [{ "mistake": "m", "evidence": "always say yes or no first", "rule": "When the user asks if a deploy is live, say yes or no first, then give the link to the live page.", "for": "replies", "match": "", "standing": "always" }] });
        let got = w.scan("t_b", "2026-11-19T12:00:00.000Z", more).await;
        assert_eq!(s(&got[0], "state"), "saved");
        assert_eq!(w.rules()[0].text, "When the user asks if a deploy is live, say yes or no first, then give the link to the live page.");
    }

    fn many(n: usize) -> String {
        let lines: Vec<(String, String)> = (1..=n).map(|i| (format!("Rule number {i}."), format!("2026-11-{:02}", 31 - (i % 30).max(1)))).collect();
        rules_md(&lines.iter().map(|(t, d)| (t.as_str(), d.as_str())).collect::<Vec<_>>())
    }

    fn known(w: &World, scope: Scope) -> Vec<Fact> {
        facts::read(&facts::file(&w.learner.dir, SLUG, scope)).unwrap()
    }

    /// A board over the limit is cleaned within the hour. When the clean-up can't do it, the oldest rules are facts.
    #[tokio::test]
    async fn a_board_over_the_limit_gets_back_under_it_and_loses_nothing() {
        let w = World::new(&many(32), json!({ "candidates": [], "scanned": {} }));
        w.answers.lock().push(r#"{"ops":[{"op":"merge","ids":["r2","r1"],"text":"Rules one and two as one.","why":"They ask for the same step."}]}"#.into());
        w.learner.trim_rules().await;
        let (system, prompt) = w.calls.lock().last().cloned().unwrap();
        assert_eq!(system, *clean::SYSTEM);
        assert!(prompt.contains("RULES (32, aim for 20, never over 30):\n[r1] (2026-11-30, from the user's correction) Rule number 1."), "{prompt}");
        assert!(prompt.contains("ALREADY:\n<board-instructions>") && prompt.contains("<user-claude-md>"), "{prompt}");
        assert_eq!(w.rules().len(), RULES_CAP);
        assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].date.as_deref()), ("Rules one and two as one.", Some("2026-11-30")));
        // The merge lost two numbers, so its old words are a fact; and one rule was still over the limit.
        assert_eq!(known(&w, Scope::Repo).len(), 2);
        assert_eq!(w.learner.changes().iter().map(|c| s(c, "kind")).collect::<Vec<_>>(), vec!["merged", "moved"]);
        w.learner.trim_rules().await;
        assert_eq!(w.calls.lock().len(), 1, "at the limit there is nothing to do");
    }

    /// "Clean up now": this board's memory and the one for all boards, each step listed with who did it and its Undo.
    #[tokio::test]
    async fn clean_up_now_lists_each_step_with_undo() {
        let long = "Check the price list before you quote. The list is in the shared folder and changes each month. Quartz is 300 a foot. Never quote from memory, not even for a small job, since a wrong price costs a customer. ".repeat(2);
        let w = World::new(&rules_md(&[("Report on a job", "2026-11-20"), (&long, "2026-11-19"), ("Say how a job goes", "2026-11-18")]), json!({ "candidates": [], "scanned": {} }));
        w.answers.lock().push(json!({ "ops": [
            { "op": "merge", "ids": ["r1", "r3"], "text": "Say how a job goes and when it ends.", "why": "Same thing." },
            { "op": "shorten", "id": "r2", "text": "Check the price list before you quote, never from memory.", "details": { "topic": "Prices", "title": "Where the price list is" }, "why": "Too long." },
        ], "clashes": [{ "ids": ["r1", "r2"], "why": "They don't agree." }] }).to_string());
        assert!(w.learner.clean_now(SLUG));
        assert!(!w.learner.clean_now(SLUG), "one at a time");
        assert_eq!(w.learner.view(SLUG)["cleaning"], json!(true));
        while w.learner.view(SLUG)["cleaning"] == json!(true) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(w.rules().iter().map(|r| r.text.as_str()).collect::<Vec<_>>(), ["Say how a job goes and when it ends.", "Check the price list before you quote, never from memory."]);
        let f = known(&w, Scope::Repo);
        assert_eq!((f.len(), f[0].topic.as_str(), f[0].title.as_str(), f[0].text.as_str()), (1, "Prices", "Where the price list is", long.trim()));
        assert_eq!(w.calls.lock().len(), 1, "nothing for all boards, so no second call");
        let v = w.learner.view(SLUG);
        assert_eq!(v["cleanError"], Value::Null);
        assert_eq!(v["changes"].as_array().unwrap().iter().map(|c| (s(c, "kind"), c["undo"].as_bool().unwrap(), s(c, "why"))).collect::<Vec<_>>(), vec![("clash", false, "They don't agree."), ("shortened", true, "Too long."), ("merged", true, "Same thing.")]);
        // Undo brings the words back and takes the fact away.
        let id = s(&v["changes"][1], "id").to_string();
        w.learner.undo(&id, false).await.unwrap();
        assert!(w.rules().iter().any(|r| r.text == long.trim()) && known(&w, Scope::Repo).is_empty());
        w.learner.undo(&id, true).await.unwrap();
        assert_eq!((w.rules().len(), known(&w, Scope::Repo).len()), (2, 1));
    }

    /// A clean-up asks an AI for minutes: a click on Undo, or on the list of changes, doesn't wait for it.
    #[tokio::test]
    async fn undo_and_seen_dont_wait_for_a_long_step() {
        let changes = json!([{ "id": "c1", "at": "2026-11-18T11:00:00.000Z", "kind": "saved", "slug": SLUG, "text": "Old rule", "old": [], "candidateId": "x1",
            "edits": [{ "role": "rules", "scope": "repo", "slug": SLUG, "before": null, "after": rules_md(&[("Old rule", "2026-11-17")]) }] }]);
        let w = World::new(&rules_md(&[("Old rule", "2026-11-17")]), json!({ "candidates": [{ "id": "x1", "state": "saved" }], "scanned": {} }));
        std::fs::write(w.root.join("learned/changes.json"), changes.to_string()).unwrap();
        assert_eq!(w.learner.view(SLUG)["newCount"], 1);
        let long = w.learner.serial.lock().await;
        tokio::time::timeout(Duration::from_secs(5), async {
            w.learner.mark_seen(SLUG).await;
            assert_eq!(w.learner.view(SLUG)["newCount"], 0);
            w.learner.undo("c1", false).await.unwrap();
        })
        .await
        .expect("no wait");
        assert!(w.rules().is_empty());
        drop(long);
        // The pile follows once the long step is done.
        let pile = || { let p = w.learner.read_pile(); (s(&p["candidates"][0], "state").to_string(), p["seen"][SLUG].is_string()) };
        for _ in 0..200 {
            if pile() == ("undone".into(), true) { break }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(pile(), ("undone".into(), true));
    }

    /// Once a week, and only where something changed since the last clean-up.
    #[tokio::test]
    async fn the_weekly_clean_up_skips_a_memory_that_is_as_it_left_it() {
        let w = World::new(&rules_md(&[("Report on a job", "2026-11-17")]), json!({ "candidates": [], "scanned": {} }));
        w.learner.clean_if_due().await;
        assert_eq!(w.calls.lock().len(), 1);
        assert_eq!(s(&w.learner.view(SLUG), "cleanedAt"), "2026-11-18T12:00:00.000Z");
        *w.now.lock() += 3.0 * DAY;
        w.learner.clean_if_due().await;
        *w.now.lock() += 5.0 * DAY;
        w.learner.clean_if_due().await;
        assert_eq!(w.calls.lock().len(), 1, "not a week yet, then nothing new");
        w.correct("t_a", "2026-11-26T13:00:00.000Z", "always use plain words");
        let standing = json!({ "lessons": [{ "mistake": "m", "evidence": "always use plain words", "rule": "Use plain words.", "for": "work", "match": "", "standing": "always" }] });
        w.scan("t_a", "2026-12-04T12:00:00.000Z", standing).await;
        let before = w.calls.lock().len();
        w.learner.clean_if_due().await;
        assert_eq!(w.calls.lock().len(), before + 1);
    }

    /// A step that can't be written changes nothing and is not listed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_clean_up_that_cant_write_changes_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let w = World::new(&rules_md(&[("Marble is out of stock", "2026-11-25")]), json!({ "candidates": [], "scanned": {} }));
        let board = w.root.join("profiles").join(SLUG);
        w.answers.lock().push(r#"{"ops":[{"op":"to_fact","id":"r1","topic":"Stock","title":"Marble","why":"It is only true."}]}"#.into());
        std::fs::set_permissions(&board, std::fs::Permissions::from_mode(0o555)).unwrap();
        let r = w.learner.clean_shelf(SLUG, Scope::Repo).await;
        std::fs::set_permissions(&board, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(r.is_err() && w.learner.changes().is_empty() && w.rules().len() == 1 && known(&w, Scope::Repo).is_empty(), "{r:?}");
    }

    /// A file that can't be read (say a hand edit that isn't text any more) is never written over.
    #[tokio::test]
    async fn a_memory_file_that_cant_be_read_is_left_alone() {
        let w = World::new("", json!({ "candidates": [{ "id": "c_1", "kind": "ticket", "text": "Test first", "general": true, "dest": { "kind": "rules", "slug": SLUG },
            "sources": [], "firstAt": "2026-11-17T00:00:00.000Z", "lastAt": "2026-11-17T00:00:00.000Z", "state": "watching" }], "scanned": {} }));
        let file = w.root.join("profiles").join(SLUG).join("learned-rules.md");
        let mut bytes = b"- Saved line <!-- by you -->\n".to_vec();
        bytes.push(0xff);
        std::fs::write(&file, &bytes).unwrap();
        let mut c = w.learner.read_pile()["candidates"][0].clone();
        assert!(w.learner.promote(&mut c).is_err());
        assert_eq!(s(&c, "state"), "watching", "it can still be saved later");
        assert!(w.learner.clean_shelf(SLUG, Scope::Repo).await.is_err() && w.calls.lock().is_empty());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        let change = json!([{ "id": "x1", "at": "2026-11-20T00:00:00.000Z", "kind": "saved", "slug": SLUG, "text": "A", "old": [], "where": "y",
            "edits": [{ "file": file.to_string_lossy(), "role": "rules", "scope": "repo", "slug": SLUG, "before": null, "after": "- A\n" }] }]);
        std::fs::write(w.root.join("learned/changes.json"), change.to_string()).unwrap();
        assert!(w.learner.undo("x1", false).await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        assert!(w.learner.changes()[0].get("undoneAt").is_none());
    }

    /// By hand, with real side calls, on a copy of a data folder (never the live one): one clean-up of every board (or of
    /// `CKANBAN_LIVE_BOARD`), printing the rules and facts before and after. `CKANBAN_LIVE_ROOT=<copy> cargo test -p
    /// ckanban-board-sessions --lib live_clean -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn live_clean_up_of_a_copy() {
        let root = PathBuf::from(std::env::var("CKANBAN_LIVE_ROOT").expect("CKANBAN_LIVE_ROOT: a copy of the data folder"));
        assert!(!root.starts_with(ckanban_core::home::home_dir().join(".claude-kanban")), "use a copy, not the live data folder");
        let learner = live_learner(&root, Arc::new(StandIn));
        let only = std::env::var("CKANBAN_LIVE_BOARD").ok();
        let boards = learner.boards();
        let mut todo: Vec<(String, Scope)> = vec![(boards[0].clone(), Scope::General)];
        todo.extend(boards.into_iter().filter(|b| only.as_ref().is_none_or(|o| o == b)).map(|b| (b, Scope::Repo)));
        let show = |b: &str, scope: Scope| {
            let m = memory::load(&learner.dir, b).unwrap();
            let shelf = m.at(scope);
            let rules: Vec<String> = shelf.rules.iter().map(|r| format!("  - ({}) {}", r.text.chars().count(), r.text)).collect();
            let facts: Vec<String> = shelf.facts.iter().map(|f| format!("  * {} | {}\n      {}", f.topic, f.title, f.text.replace('\n', "\n      "))).collect();
            format!("{} rules, {} facts\n{}\n{}", rules.len(), facts.len(), rules.join("\n"), facts.join("\n"))
        };
        let one = |b: String, scope: Scope| {
            let (l, before) = (learner.clone(), show(&b, scope));
            async move { (b.clone(), scope, before, l.clean_shelf(&b, scope).await) }
        };
        for (b, scope, before, r) in futures_util::future::join_all(todo.into_iter().map(|(b, x)| one(b, x))).await {
            println!("=== {b} ({}) {r:?}\nBEFORE: {before}\nAFTER: {}", scope.name(), show(&b, scope));
        }
        for c in learner.changes().iter().filter(|c| c.get("why").is_some() && s(c, "at") > "2026-12-22") {
            println!("STEP {} [{}] {}\n  why: {}\n  old: {}", s(c, "kind"), c["slug"], s(c, "text"), s(c, "why"), c["old"]);
        }
    }

    fn live_learner(root: &Path, sessions: Arc<dyn SessionInfo>) -> Arc<Learner> {
        Learner::new(
            root,
            Index::new(root),
            Arc::new(Bus::new()),
            LearnerOptions {
                side: super::super::side_caller(None),
                sessions,
                runs: Arc::new(StandIn),
                now: Arc::new(ckanban_core::time::now_ms),
                new_id: Arc::new(new_id),
                settle_ms: 0,
                tidy_check_ms: 0,
                user_rules: Some(crate::provider::claude::history::files::config_dir().join(lessons::USER_RULES_FILE)),
                cleaner: Arc::new(|_| None),
                held: Arc::new(|_| false),
            },
        )
    }

    /// By hand, with real side calls: the messages of `CKANBAN_LIVE_MESSAGES` (JSON: a list of `{text, before?}`, what
    /// the user typed and the teammate's message before it), each on a ticket of its own. Prints what each one saved.
    #[tokio::test]
    #[ignore]
    async fn live_replay_of_messages() {
        let list: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(std::env::var("CKANBAN_LIVE_MESSAGES").expect("CKANBAN_LIVE_MESSAGES: a JSON file")).unwrap()).unwrap();
        let w = World::new("", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        let live = live_learner(&w.root, w.chats.clone());
        for (i, m) in list.iter().enumerate() {
            let id = format!("t_{i}");
            if let Some(b) = m["before"].as_str() {
                w.chats.0.lock().entry(format!("s_{id}")).or_default().push(json!({ "role": "assistant", "kind": "text", "at": "2026-11-18T09:00:00.000Z", "text": format!("{b}\nCKANBAN_RESULT: {{\"status\":\"done\",\"prUrl\":null,\"summary\":\"x\"}}") }));
            }
            w.correct(&id, "2026-11-18T10:00:00.000Z", s(m, "text"));
            w.ticket(&id, "2026-11-18T12:00:00.000Z");
            let read = !lessons::corrections(&Map::new(), &w.chats.entries(&format!("s_{id}"))).messages.is_empty();
            let (rules, known) = (live.rules(SLUG).len(), facts::read(&facts::file(&live.dir, SLUG, Scope::Repo)).unwrap());
            let got = live.scan_ticket(SLUG, &id).await.unwrap();
            let now = facts::read(&facts::file(&live.dir, SLUG, Scope::Repo)).unwrap();
            let new: Vec<String> = now.iter().filter(|f| !known.iter().any(|k| k.id == f.id)).map(|f| format!("{} | {}: {}", f.topic, f.title, f.text)).collect();
            println!("{} [{}] {}\n    noted: {:?}\n    facts: {new:?}", if !read { "SKIPPED" } else if live.rules(SLUG).len() > rules || !new.is_empty() { "SAVED" } else { "nothing" }, i, s(m, "text"), got.iter().map(|c| s(c, "text")).collect::<Vec<_>>());
        }
    }

    /// By hand, with real side calls: the sort pass puts a lesson about drafting a customer message with the work, and
    /// the repeat check drops a lesson the user's own CLAUDE.md already says but keeps one that adds a detail.
    /// `cargo test -p ckanban-board --lib live_sort -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn live_sort_and_repeat_checks() {
        let side = super::super::side_caller(None);
        let lessons = [
            "When drafting a reply to a customer, use their first name and keep it under five sentences.",
            "When a background job runs, say when it starts and report when it finishes, without waiting for the user to ask.",
            "Run the related tests before saying a fix is done.",
        ];
        let notes: Vec<Note> = lessons.iter().map(|t| Note { text: t.to_string(), by: "board".into(), ..Default::default() }).collect();
        let r = side(SideCallInput { system: learn::SORT_SYSTEM.clone(), prompt: learn::sort_prompt(&notes), model: Some(SORT_MODEL.into()), ..Default::default() }).await;
        let SideCallResult::Ok { text, .. } = r else { panic!("{r:?}") };
        let sorted = learn::parse_sort(&text, notes.len()).unwrap();
        println!("sort: {sorted:?}");
        assert!(sorted.contains(&(1, false)), "a customer message draft is work: {text}");
        assert!(sorted.contains(&(2, true)) && sorted.contains(&(3, false)), "{text}");

        let user = std::fs::read_to_string(crate::provider::claude::history::files::config_dir().join(lessons::USER_RULES_FILE)).ok();
        let project = lessons::project_texts(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../..")));
        let already = learn::already_text(&project, user.as_deref());
        for (lesson, want) in [
            ("Lead with the answer: the yes or no, the number or the recommendation.", true),
            ("When the user asks whether a deploy is live, say yes or no first, then give the link to the live page and the time it went live.", false),
        ] {
            let r = side(SideCallInput { system: learn::REPEAT_SYSTEM.clone(), prompt: learn::repeat_prompt(lesson, &already), model: Some(LEARN_MODEL.into()), ..Default::default() }).await;
            let SideCallResult::Ok { text, .. } = r else { panic!("{r:?}") };
            println!("repeat check: {lesson}\n  {text}");
            assert_eq!(learn::parse_repeat(&text).map(|(r, _)| r), Some(want), "{lesson}: {text}");
        }
    }

}

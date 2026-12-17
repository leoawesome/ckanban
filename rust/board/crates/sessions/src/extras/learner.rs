//! `src/board/learner.ts`: reads corrected tickets once they settle in Review or Done, takes huddle agents' lessons,
//! saves the ones that come back, tidies the notes once a week, and undoes any of it on the user's click. Every step
//! holds one lock (`serial`), so the pile and the files are never written by two steps at once. The files are Bun's:
//! `learned/pile.json`, `changes.json`, `scanned-at.json`, `profiles/<slug>/learned-rules.md` and the role notes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ckanban_core::datafile::{formats, render, to_text, Layout};
use ckanban_core::DataDir;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};

use super::learn::{self, ms, s, Learned, TidyNote, TidyOp, CHANGES_CAP, DAY, PILE_CAP, SHORTLIST, TIDY_DAYS};
use super::lessons;
use super::SideFn;
use crate::api::{RunControl, SessionInfo};
use crate::bus::Bus;
use crate::index::store::Index;
use crate::runs::side_call::{add_side_spend, SideCallInput, SideCallResult};
use crate::team::memory::{self, RULES, RULES_CAP};
use crate::team::notes::{note_key, note_text, parse_notes, Lesson, Note, Scope, ALL_ROLES};

pub const LEARN_MODEL: &str = "haiku";
/// The model that sorts lessons into ones about replies and ones about the work.
pub const SORT_MODEL: &str = "haiku";
/// How long after a failed sort call the same board is tried again.
const SORT_RETRY_DAYS: f64 = 1.0;
pub const TIDY_MODEL: &str = "sonnet";
const SAVED_DAYS: f64 = 7.0;
const CLEANED_DAYS: f64 = 30.0;
const WATCHING_MAX: usize = 50;
/// Why a saved rule was made sharper (the Learned view shows it).
const SHARPENED_WHY: &str = "The same mistake came back on another task, so the rule now says more exactly what to do and when.";
/// Why a lesson wasn't saved when the check gave no reason.
const REPEATS_WHY: &str = "Every run is already told this.";

/// `LearnError`: a refusal with its HTTP status.
#[derive(Debug, Clone, PartialEq)]
pub struct LearnError(pub u16, pub String);

fn err(status: u16, m: impl Into<String>) -> LearnError {
    LearnError(status, m.into())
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
    timers: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    /// `scanned-at.json`, read once; and whether a write is due.
    scanned: Mutex<(Option<Map<String, Value>>, bool)>,
    jobs: Mutex<Vec<tokio::task::AbortHandle>>,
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
            timers: Mutex::new(HashMap::new()),
            scanned: Mutex::new((None, false)),
            jobs: Mutex::new(Vec::new()),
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
    fn changes_file(&self) -> PathBuf {
        self.learned_dir().join("changes.json")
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
        match std::fs::read_to_string(self.changes_file()).ok().and_then(|t| crate::runs::js::parse(&t)) {
            Some(Value::Array(a)) => a,
            _ => Vec::new(),
        }
    }

    fn write_changes(&self, cs: &[Value]) {
        let from = cs.len().saturating_sub(CHANGES_CAP);
        self.write_pretty(&self.changes_file(), &Value::Array(cs[from..].to_vec()));
    }

    fn add_change(&self, c: Value) {
        let mut cs = self.changes();
        cs.push(c);
        self.write_changes(&cs);
    }

    /// The board's learned rules, newest first.
    pub fn rules(&self, slug: &str) -> Vec<Note> {
        memory::lines(&self.dir, slug, RULES, Scope::Repo)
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
        let user = self.o.user_rules.as_ref().and_then(|p| std::fs::read_to_string(p).ok());
        learn::already_text(&project, user.as_deref())
    }

    /// None: no file. A file that can't be read is an error: nothing may be written over lines nobody saw.
    fn read(file: &Path) -> Result<Option<String>, String> {
        memory::read(file).map_err(|e| format!("can't read {}: {e}", file.display()))
    }

    fn put(file: &Path, text: Option<&str>) -> Result<(), String> {
        let done = match text {
            None => match std::fs::remove_file(file) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            },
            Some(t) => file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| ckanban_core::atomic::atomic_write(file, t)),
        };
        done.map_err(|e| format!("can't write {}: {e}", file.display()))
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

    /// One notes file changed through f, not written yet: the edit, the whole file before and after.
    fn plan_edit(&self, slug: &str, role: &str, scope: Scope, f: impl FnOnce(Vec<Note>) -> Vec<Note>) -> Result<Value, String> {
        let file = memory::file(&self.dir, slug, role, scope);
        let before = Self::read(&file)?;
        let after = memory::to_text(role, scope, &f(before.as_deref().map(parse_notes).unwrap_or_default()));
        // In a saved change the board's file is "rules" (its path tells it from a teammate of that name).
        let role = if role == RULES { "rules" } else { role };
        Ok(json!({ "file": file.to_string_lossy(), "role": role, "scope": scope.name(), "slug": slug, "before": before, "after": after }))
    }

    fn write_edit(e: &Value) -> Result<(), String> {
        Self::put(Path::new(s(e, "file")), e.get("after").and_then(Value::as_str))
    }

    /// `editNotes`: one notes file changed through f and written; the edit.
    fn edit_notes(&self, slug: &str, role: &str, scope: Scope, f: impl FnOnce(Vec<Note>) -> Vec<Note>) -> Result<Value, String> {
        let _l = memory::lock();
        let e = self.plan_edit(slug, role, scope, f)?;
        Self::write_edit(&e)?;
        Ok(e)
    }

    fn emit(&self, slug: Option<&str>) {
        self.bus.emit_json(json!({ "type": "learned.updated", "profile": slug }));
    }

    // ---- Watching tickets ----

    /// `start`: tickets that settled while the board was down, then each ticket that settles, and the weekly tidy.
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
                    if let Err(e) = l.tidy_if_due().await {
                        eprintln!("tidy pass failed: {e}");
                    }
                    l.trim_rules().await;
                    l.sort_rules().await;
                    drop(l);
                    tokio::time::sleep(Duration::from_millis(every)).await;
                }
            });
            self.jobs.lock().push(tick.abort_handle());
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
        let mut out = Vec::new();
        for p in self.dir.list_profiles().unwrap_or_default() {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            for t in self.index.list(&slug).tickets.iter() {
                if learnable(&t.status) && t.updated_at.as_str() >= since.as_str() && scanned.get(&format!("{slug}/{}", t.id)).and_then(Value::as_str) != Some(t.updated_at.as_str()) {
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

    /// `scanTicket`: a settled ticket's new corrections (each read once) into the pile with one cheap call; saves a
    /// lesson that came back or that the user made a standing rule (unless it only repeats what every run reads
    /// anyway), and records a correction that matches a saved rule on that rule, making the rule sharper when the
    /// repeat comes from a later ticket. The candidates it touched.
    pub async fn scan_ticket(self: &Arc<Self>, slug: &str, id: &str) -> Result<Vec<Value>, String> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let (sl, i) = (slug.to_string(), id.to_string());
        type Prep = (Map<String, Value>, Vec<Value>, Vec<Note>, String, Value, String, Vec<(String, Option<String>)>);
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
            me.note_scanned(&k, &t.updated_at);
            let list = me.index.list(&sl);
            let maps: Vec<&Map<String, Value>> = list.tickets.iter().map(|x| &x.json).collect();
            let all = lessons::corrections(&t.json, &entries, &maps);
            let seen: Vec<String> = pile["scanned"].get(&k).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
            let fresh = learn::new_corrections(&all, &seen);
            if !lessons::has_corrections(&fresh) {
                return None;
            }
            let mut keys = seen.clone();
            for x in learn::correction_keys(&all) {
                if !keys.contains(&x) {
                    keys.push(x);
                }
            }
            if !pile["scanned"].is_object() {
                pile["scanned"] = json!({});
            }
            pile["scanned"][&k] = json!(keys);
            me.write_pile(&pile);
            let dest = json!({ "kind": "rules", "slug": sl });
            let said: String = fresh.messages.iter().map(|e| s(e, "text")).collect::<Vec<_>>().join("\n");
            // Saved lessons are matched through the rules file itself (SAVED), which the weekly tidy may have reworded.
            let mut open = pile.clone();
            learn::candidates_mut(&mut open).retain(|c| s(c, "state") != "saved");
            let short = learn::shortlist(&open, "ticket", &dest, &format!("{} {said}", t.title), SHORTLIST);
            let rules = me.rules(&sl);
            let prompt = format!(
                "{}\n\nSAVED:\n{}\n\nPILE:\n{}",
                lessons::lessons_prompt(&t.json, &entries, &fresh, &me.existing_rules(&sl)),
                learn::saved_text(&rules),
                learn::pile_text(&short)
            );
            let chain: Vec<(String, Option<String>)> = list.tickets.iter().map(|x| (x.id.clone(), x.json.get("madeFrom").and_then(Value::as_str).map(str::to_string))).collect();
            Some((t.json.clone(), short, rules, said, dest, prompt, chain))
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some((t, short, rules, said, dest, prompt, chain)) = prep else { return Ok(Vec::new()) };
        let k = format!("{slug}/{id}");
        let r = self.ask(SideCallInput {
            system: learn::LEARN_SYSTEM.clone(),
            prompt,
            model: Some(LEARN_MODEL.into()),
            timeout_ms: Some(180_000),
            board: Some(slug.to_string()),
            ..Default::default()
        })
        .await;
        let (text, cost, by) = match r {
            SideCallResult::Err { error, .. } => {
                eprintln!("learning from {k}: {error}");
                return Ok(Vec::new());
            }
            SideCallResult::Ok { text, cost_usd, by, .. } => (text, cost_usd, by),
        };
        let me = self.clone();
        let (sl, i) = (slug.to_string(), id.to_string());
        let (touched, due) = tokio::task::spawn_blocking(move || {
            let _ = add_side_spend(&me.dir.side_spend_path(&sl, &i), "learn", cost, None);
            let mut ids: Vec<String> = short.iter().map(|c| s(c, "id").to_string()).collect();
            ids.extend(learn::saved_ids(rules.len()));
            let found = learn::parse_learned(&text, &ids, 3, false).unwrap_or_default();
            if found.is_empty() {
                return (Vec::new(), Vec::new());
            }
            let mut pile = me.read_pile();
            let at = iso(me.now());
            let title = t.get("title").and_then(Value::as_str).unwrap_or("").to_string();
            let key = learn::ticket_key(&sl, &i, t.get("madeFrom").and_then(Value::as_str), &chain);
            let (mut touched, mut due) = (Vec::new(), Vec::new());
            for l in found {
                let raw = if l.evidence.is_empty() { &l.mistake } else { &l.evidence };
                let quote = crate::prompts::js::slice16(&note_text(raw), 200).to_string();
                let source = json!({ "kind": "ticket", "slug": sl, "id": i, "title": title, "by": "you", "at": at, "quote": quote, "key": key });
                if let Some(r) = l.r#match.as_deref().and_then(|m| learn::saved_index(m, rules.len())) {
                    touched.push(me.confirm(&mut pile, &sl, &rules[r], &l, &source));
                    continue;
                }
                let idx = learn::add_to_pile(&mut pile, &l, "ticket", &dest, &source, Some(&said), &mut || (me.o.new_id)());
                learn::written_by(&mut pile, idx, &by);
                let c = &learn::candidates(&pile)[idx];
                if learn::should_promote(c) && !due.contains(&s(c, "id").to_string()) {
                    due.push(s(c, "id").to_string());
                }
                touched.push(s(c, "id").to_string());
            }
            learn::prune(&mut pile, me.now(), PILE_CAP);
            me.write_pile(&pile);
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

    /// A correction that matched a saved rule: recorded on that rule's candidate (made for it when the rule has none,
    /// say after a tidy reworded it), and the rule dated today, the date it was last confirmed. When the correction
    /// comes from a ticket that hadn't confirmed the rule before, the rule didn't stop the mistake: it takes the
    /// learning call's sharper wording, logged as its own change with Undo. The candidate's id.
    fn confirm(&self, pile: &mut Value, slug: &str, rule: &Note, l: &Learned, source: &Value) -> String {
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
        let later = !c["sources"].as_array().is_some_and(|a| a.iter().any(|x| s(x, "key") == skey));
        if let Some(src) = c["sources"].as_array_mut()
            && !src.iter().any(|x| s(x, "key") == skey && s(x, "at") == at)
        {
            src.push(source.clone());
        }
        c["lastAt"] = Value::String(at.clone());
        // A line the user wrote keeps their words.
        let sharper = Some(note_text(&l.sharper)).filter(|t| later && rule.by != "you" && !t.is_empty() && t.to_lowercase() != key);
        let id = s(c, "id").to_string();
        let _l = memory::lock();
        let now = self.rules(slug);
        let today = iso(self.now())[..10].to_string();
        let after = learn::confirm_rule(&now, &rule.text, sharper.as_deref(), source.get("id").and_then(Value::as_str), &today);
        if after == now {
            return id;
        }
        let edit = match self.edit_notes(slug, RULES, Scope::Repo, |_| after.clone()) {
            Ok(e) => e,
            Err(e) => {
                eprintln!("a lesson of {slug} stays as it was: {e}");
                return id;
            }
        };
        if let Some(t) = sharper {
            c["text"] = Value::String(t.clone());
            c["sharpenedAt"] = Value::String(at.clone());
            self.add_change(json!({
                "id": (self.o.new_id)(), "at": at, "kind": "sharpened", "slug": slug, "edits": [edit], "text": t,
                "old": [note_text(&rule.text)], "why": SHARPENED_WHY, "where": learn::where_text(&dest), "sources": [source],
            }));
        }
        id
    }

    /// Lessons ready to be saved to a board's rules (`due`, candidate ids), each checked first with one small call:
    /// a lesson that only repeats what every run reads anyway is dropped instead (its `repeats` says why). A failed
    /// check saves it: the weekly tidy looks again.
    async fn save_unless_repeat(self: &Arc<Self>, slug: &str, ticket: &str, due: &[String]) {
        let me = self.clone();
        let sl = slug.to_string();
        let ids = due.to_vec();
        let (already, texts) = tokio::task::spawn_blocking(move || {
            let pile = me.read_pile();
            let texts: Vec<(String, String)> = ids.iter().filter_map(|id| learn::candidates(&pile).iter().find(|c| s(c, "id") == id).map(|c| (id.clone(), s(c, "text").to_string()))).collect();
            (me.already(&sl), texts)
        })
        .await
        .unwrap_or_default();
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
                    // Not saved: it keeps waiting in Learned, where the user can save it.
                    _ => me.promote(&mut c).unwrap_or_else(|e| eprintln!("saving a lesson of {sl}: {e}")),
                }
                learn::candidates_mut(&mut pile)[i] = c;
            }
            me.write_pile(&pile);
            me.emit(Some(&sl));
        })
        .await;
    }

    // ---- Huddle lessons ----

    /// `addHuddleLessons`: lessons a huddle agent proposed when it turned done (`role`: where they would go).
    pub async fn add_huddle_lessons(self: &Arc<Self>, slug: &str, huddle: &str, host_ticket: &str, handle: &str, role: &str, lessons: Vec<Lesson>) -> Vec<Value> {
        let _g = self.serial.lock().await;
        if lessons.is_empty() {
            return Vec::new();
        }
        let pile = self.read_pile();
        let dests: Vec<Value> = lessons.iter().map(|l| json!({ "kind": "notes", "role": role, "scope": l.scope, "slug": slug })).collect();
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
            prompt: learn::huddle_learn_prompt(role, &pairs, &short),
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

    /// `promote`: writes a candidate where it goes (newest first) and logs the change; the caller writes the pile.
    /// On an error nothing changed and the candidate waits on.
    fn promote(&self, c: &mut Value) -> Result<(), String> {
        let now = self.now();
        let today = iso(now)[..10].to_string();
        let last = c.get("sources").and_then(Value::as_array).and_then(|a| a.last()).cloned();
        let d = c["dest"].clone();
        let ticket = s(c, "kind") == "ticket";
        let note = Note {
            text: s(c, "text").to_string(),
            by: if ticket { "board".into() } else { last.as_ref().and_then(|l| l.get("by")).and_then(Value::as_str).unwrap_or("board").to_string() },
            date: Some(today),
            huddle: if s(c, "kind") == "huddle" { last.as_ref().and_then(|l| l.get("id")).and_then(Value::as_str).map(str::to_string) } else { None },
            ticket: if ticket { last.as_ref().and_then(|l| l.get("id")).and_then(Value::as_str).map(str::to_string) } else { None },
            // A meeting's lesson is about the work: in the board's file it needs no sorting, a teammate's own has no mark.
            replies: if ticket { c.get("replies").and_then(Value::as_bool) } else { memory::in_board_file(s(&d, "role"), learn::scope_of(&d)).then_some(false) },
            older: false,
        };
        let text = note_text(s(c, "text")).to_lowercase();
        let slug = s(&d, "slug").to_string();
        let keep = |ns: Vec<Note>| {
            let mut out = vec![note.clone()];
            out.extend(ns.into_iter().filter(|n| note_text(&n.text).to_lowercase() != text));
            out
        };
        let edit = if s(&d, "kind") == "rules" || memory::in_board_file(s(&d, "role"), learn::scope_of(&d)) {
            self.edit_notes(&slug, RULES, Scope::Repo, keep)?
        } else {
            self.edit_notes(&slug, s(&d, "role"), learn::scope_of(&d), keep)?
        };
        let general = s(&d, "kind") == "notes" && s(&d, "scope") == "general";
        let id = (self.o.new_id)();
        let mut change = json!({
            "id": id, "at": iso(self.now()), "kind": "saved", "slug": if general { Value::Null } else { Value::String(slug) },
            "edits": [edit], "text": s(c, "text"), "old": [], "where": learn::where_text(&d), "candidateId": s(c, "id"), "sources": c.get("sources"),
        });
        if let Some(by) = c.get("by") {
            change["by"] = by.clone();
        }
        c["state"] = Value::String("saved".into());
        c["changeId"] = Value::String(id);
        self.add_change(change);
        Ok(())
    }

    fn dest_board(c: &Value) -> Option<String> {
        let d = &c["dest"];
        if s(d, "kind") == "notes" && s(d, "scope") == "general" { None } else { Some(s(d, "slug").to_string()) }
    }

    /// `saveNow`: the user saves a lesson seen once.
    pub async fn save_now(self: &Arc<Self>, id: &str) -> Result<Value, LearnError> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut pile = me.read_pile();
            let Some(i) = learn::candidates(&pile).iter().position(|x| s(x, "id") == id) else { return Err(err(404, "that lesson is gone")) };
            let mut c = learn::candidates(&pile)[i].clone();
            let state = s(&c, "state").to_string();
            if state != "watching" {
                return Err(err(409, format!("that lesson was already {state}")));
            }
            if !ckanban_core::jsnum::truthy(c.get("general")) {
                return Err(err(409, "that lesson isn't in general words yet; the board saves it once it comes up again"));
            }
            me.promote(&mut c).map_err(|e| err(500, format!("the lesson isn't saved: {e}")))?;
            learn::candidates_mut(&mut pile)[i] = c.clone();
            me.write_pile(&pile);
            me.emit(Self::dest_board(&c).as_deref());
            Ok(c)
        })
        .await
        .map_err(|e| err(500, e.to_string()))?
    }

    /// `drop`: the user drops a lesson seen once (keep: puts it back).
    pub async fn drop_lesson(self: &Arc<Self>, id: &str, keep: bool) -> Result<Value, LearnError> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut pile = me.read_pile();
            let Some(i) = learn::candidates(&pile).iter().position(|x| s(x, "id") == id) else { return Err(err(404, "that lesson is gone")) };
            let state = s(&learn::candidates(&pile)[i], "state").to_string();
            if state != if keep { "dropped" } else { "watching" } {
                return Err(err(409, format!("that lesson is {state}")));
            }
            let c = &mut learn::candidates_mut(&mut pile)[i];
            c["state"] = Value::String(if keep { "watching" } else { "dropped" }.into());
            let c = c.clone();
            me.write_pile(&pile);
            Ok(c)
        })
        .await
        .map_err(|e| err(500, e.to_string()))?
    }

    // ---- Undo and redo ----

    /// `undo`: each file back to how it was when nothing else changed it since, else note by note.
    pub async fn undo(self: &Arc<Self>, id: &str, redo: bool) -> Result<Value, LearnError> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || {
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
            let _l = memory::lock();
            let fail = |e: String| err(500, format!("couldn't change it back: {e}"));
            // All files can be read before one is written. A write that fails leaves the change as it is: trying again
            // finishes it.
            let mut todo: Vec<(PathBuf, Option<String>)> = Vec::new();
            for e in &edits {
                let text = |k: &str| e.get(k).and_then(Value::as_str).map(str::to_string);
                let (from, to) = if redo { (text("before"), text("after")) } else { (text("after"), text("before")) };
                let scope = if s(e, "scope") == "general" { Scope::General } else { Scope::Repo };
                let board = scope == Scope::Repo && Path::new(s(e, "file")).file_name().is_some_and(|f| f == "learned-rules.md");
                let role = if board { RULES } else { s(e, "role") };
                // A change from before a board's Notes for all moved into its own file is undone there.
                let moved = role == ALL_ROLES && memory::in_board_file(role, scope);
                let file = if moved { memory::file(&me.dir, s(e, "slug"), role, scope) } else { PathBuf::from(s(e, "file")) };
                let now = match todo.iter().rev().find(|(f, _)| *f == file) {
                    Some((_, t)) => t.clone(),
                    None => Self::read(&file).map_err(fail)?,
                };
                let new = if now == from {
                    to
                } else {
                    let ns = learn::shift_notes(&now.as_deref().map(parse_notes).unwrap_or_default(), from.as_deref(), to.as_deref());
                    if ns.is_empty() && to.is_none() { None } else { Some(memory::to_text(role, scope, &ns)) }
                };
                todo.push((file, new));
            }
            for (file, text) in &todo {
                Self::put(file, text.as_deref()).map_err(fail)?;
            }
            cs[i]["undoneAt"] = if redo { Value::Null } else { Value::String(iso(me.now())) };
            me.write_changes(&cs);
            let c = cs[i].clone();
            if let Some(cid) = c.get("candidateId").and_then(Value::as_str).filter(|x| !x.is_empty()) {
                let mut pile = me.read_pile();
                if let Some(cand) = learn::candidates_mut(&mut pile).iter_mut().find(|x| s(x, "id") == cid) {
                    cand["state"] = Value::String(if redo { "saved" } else { "undone" }.into());
                    me.write_pile(&pile);
                }
            }
            me.emit(c.get("slug").and_then(Value::as_str));
            Ok(c)
        })
        .await
        .map_err(|e| err(500, e.to_string()))?
    }

    // ---- Tidy ----

    /// `tidyIfDue`.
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
                let r = me.edit_notes(&slug, RULES, Scope::Repo, |ns| {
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

    /// Hourly: a board with more lessons than reach a run (`RULES_CAP`) gets them tidied now instead of at the weekly pass.
    /// A board still over the limit afterwards waits `TRIM_RETRY_DAYS` before the next try (`pile.trimTriedAt`).
    pub async fn trim_rules(self: &Arc<Self>) -> Vec<Value> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        // A handful of small files, one per board.
        let due = tokio::task::spawn_blocking(move || {
            let boards: Vec<String> = me.dir.list_profiles().unwrap_or_default().iter().filter_map(|p| p.slug().map(str::to_string)).collect();
            let counts: Vec<(String, usize)> = boards.into_iter().map(|b| {
                let n = me.rules(&b).len();
                (b, n)
            }).collect();
            learn::boards_to_trim(&counts, &me.read_pile(), me.now())
        })
        .await
        .unwrap_or_default();
        let mut out = Vec::new();
        for slug in due {
            match self.tidy_group(&slug, Scope::Repo, &[RULES.to_string()]).await {
                Ok(Some(steps)) => out.extend(steps),
                Ok(None) => {}
                Err(e) => eprintln!("trimming lessons of {slug}: {e}"),
            }
            let me = self.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let over = me.rules(&slug).len() > RULES_CAP;
                let mut pile = me.read_pile();
                if !pile.get("trimTriedAt").is_some_and(Value::is_object) {
                    pile["trimTriedAt"] = json!({});
                }
                let map = pile["trimTriedAt"].as_object_mut().expect("an object");
                if over {
                    map.insert(slug.clone(), Value::String(iso(me.now())));
                } else if map.remove(&slug).is_none() {
                    return;
                }
                me.write_pile(&pile);
            })
            .await;
        }
        if !out.is_empty() {
            self.emit(None);
        }
        out
    }

    pub async fn tidy_if_due(self: &Arc<Self>) -> Result<Vec<Value>, String> {
        let last = s(&self.read_pile(), "tidyAt").to_string();
        if !last.is_empty() && self.now() - ms(&last) < TIDY_DAYS * DAY {
            return Ok(Vec::new());
        }
        self.tidy().await
    }

    fn note_file_roles(&self, slug: &str, scope: Scope) -> Vec<String> {
        let dir = if scope == Scope::General { self.dir.root.join("huddle-notes") } else { self.dir.profile_dir(slug).join("huddle-notes") };
        let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
        let mut out: Vec<String> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter_map(|f| f.strip_suffix(".md").map(String::from)).collect();
        out.sort();
        out
    }

    /// `tidy`: one call per group of notes; applied at once, one logged change per step.
    pub async fn tidy(self: &Arc<Self>) -> Result<Vec<Value>, String> {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let groups = tokio::task::spawn_blocking(move || {
            let mut groups: Vec<(String, Scope, Vec<String>)> = Vec::new();
            let boards: Vec<String> = me.dir.list_profiles().unwrap_or_default().iter().filter_map(|p| p.slug().map(str::to_string)).collect();
            if let Some(first) = boards.first() {
                groups.push((first.clone(), Scope::General, me.note_file_roles(first, Scope::General)));
            }
            for b in &boards {
                groups.push((b.clone(), Scope::Repo, me.note_file_roles(b, Scope::Repo)));
                if me.dir.learned_rules(b).exists() {
                    groups.push((b.clone(), Scope::Repo, vec![RULES.into()]));
                }
            }
            groups
        })
        .await
        .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let (mut called, mut failed) = (0, 0);
        for (slug, scope, roles) in groups {
            match self.tidy_group(&slug, scope, &roles).await {
                Ok(Some(steps)) => {
                    called += 1;
                    out.extend(steps);
                }
                Ok(None) => {}
                Err(e) => {
                    called += 1;
                    failed += 1;
                    eprintln!("tidy {} {slug}: {e}", scope.name());
                }
            }
        }
        if failed > 0 && failed == called {
            return Ok(out);
        }
        let mut pile = self.read_pile();
        pile["tidyAt"] = Value::String(iso(self.now()));
        self.write_pile(&pile);
        if !out.is_empty() {
            self.emit(None);
        }
        Ok(out)
    }

    async fn tidy_group(self: &Arc<Self>, slug: &str, scope: Scope, roles: &[String]) -> Result<Option<Vec<Value>>, String> {
        let raw = |me: &Learner| roles.iter().map(|r| Self::read(&memory::file(&me.dir, slug, r, scope))).collect::<Result<Vec<_>, String>>();
        let was = raw(self)?;
        let mut uid = 0usize;
        let mut files: learn::Files = Vec::new();
        for (i, r) in roles.iter().enumerate() {
            let ns = was[i].as_deref().map(parse_notes).unwrap_or_default();
            files.push((r.clone(), ns.into_iter().map(|n| {
                uid += 1;
                (uid, n)
            }).collect()));
        }
        let list: Vec<TidyNote> = files.iter().flat_map(|(role, ns)| ns.iter().map(move |(u, n)| TidyNote { role: role.clone(), note: n.clone(), uid: *u })).collect();
        if !list.iter().any(|n| n.note.by != "you") {
            return Ok(None);
        }
        let targets: Vec<String> = if roles.iter().any(|r| r == RULES) {
            vec![RULES.into()]
        } else {
            let mut t: Vec<String> = Vec::new();
            for r in roles.iter().map(String::as_str).chain([ALL_ROLES]) {
                if !t.iter().any(|x| x == r) {
                    t.push(r.to_string());
                }
            }
            t
        };
        let (system, prompt) = if targets == [RULES] {
            let me = self.clone();
            let sl = slug.to_string();
            let already = tokio::task::spawn_blocking(move || me.already(&sl)).await.unwrap_or_default();
            (learn::RULES_TIDY_SYSTEM.clone(), learn::rules_tidy_prompt(&list, &already))
        } else {
            (learn::TIDY_SYSTEM.clone(), learn::tidy_prompt(&list, &targets))
        };
        let r = self.ask(SideCallInput {
            system,
            prompt,
            model: Some(TIDY_MODEL.into()),
            timeout_ms: Some(240_000),
            board: Some(slug.to_string()),
            ..Default::default()
        })
        .await;
        let (text, by) = match r {
            SideCallResult::Err { error, .. } => return Err(error),
            SideCallResult::Ok { text, by, .. } => (text, by),
        };
        // From the check on, nobody else changes the files.
        let _l = memory::lock();
        if raw(self)? != was {
            return Ok(Some(Vec::new()));
        }
        let ops = learn::parse_tidy(&text, &list, &targets).unwrap_or_default();
        let today = iso(self.now())[..10].to_string();
        let mut out = Vec::new();
        let mut cur = files;
        for op in ops {
            let next = learn::apply_tidy_op(&cur, &op, &list, &today, &mut uid);
            let notes_of = |f: &learn::Files, role: &str| f.iter().find(|(r, _)| r == role).map(|(_, v)| v.iter().map(|(_, n)| n.clone()).collect::<Vec<_>>());
            let mut edits = Vec::new();
            for (role, ns) in &next {
                if role == ALL_ROLES && scope == Scope::Repo {
                    // A note moved to every teammate on this board goes to the board's own file, which this call didn't
                    // read: it is added there (each note once: no later step names it).
                    let had = cur.iter().find(|(r, _)| r == role).map_or(0, |(_, v)| v.len());
                    let new: Vec<Note> = ns.iter().take(ns.len().saturating_sub(had)).map(|(_, n)| Note { replies: n.replies.or(Some(false)), ..n.clone() }).collect();
                    if !new.is_empty() {
                        let e = self.plan_edit(slug, RULES, scope, |mut now| {
                            for n in new {
                                if !now.iter().any(|x| note_key(&x.text) == note_key(&n.text)) {
                                    memory::add_by_date(&mut now, n);
                                }
                            }
                            now
                        })?;
                        edits.insert(0, e);
                    }
                    continue;
                }
                let now: Vec<Note> = ns.iter().map(|(_, n)| n.clone()).collect();
                if now != notes_of(&cur, role).unwrap_or_default() {
                    let e = self.plan_edit(slug, role, scope, |_| now.clone())?;
                    // The file the note goes to comes first: a stop after it leaves the note in both, never in neither.
                    if op.to() == Some(role.as_str()) { edits.insert(0, e) } else { edits.push(e) }
                }
            }
            cur = next;
            if edits.is_empty() {
                continue;
            }
            out.push(self.tidy_step(&op, &list, edits, (slug, scope), by.clone())?);
        }
        Ok(Some(out))
    }

    /// Writes one tidy step. It is logged before its first file is written, with the files as they were, so Undo has the
    /// old lines whatever happens next. A file that can't be written ends the tidy: the log keeps only what was done.
    fn tidy_step(&self, op: &TidyOp, list: &[TidyNote], edits: Vec<Value>, (slug, scope): (&str, Scope), by: Option<Value>) -> Result<Value, String> {
        let old: Vec<String> = op.ids().iter().map(|n| note_text(&list[n - 1].note.text)).collect();
        let (kind, role, text, why) = match op {
            TidyOp::Merge { to, text, why, .. } => ("merged", to.clone(), text.clone(), why.clone()),
            TidyOp::Rewrite { to, text, why, .. } => ("rewrote", to.clone(), text.clone(), why.clone()),
            TidyOp::Remove { id, why } => ("removed", list[id - 1].role.clone(), old[0].clone(), why.clone()),
        };
        let dest = if role == RULES { json!({ "kind": "rules", "slug": slug }) } else { json!({ "kind": "notes", "role": role, "scope": scope.name(), "slug": slug }) };
        let change = super::linker::with_by(json!({
            "id": (self.o.new_id)(), "at": iso(self.now()), "kind": kind, "slug": if scope == Scope::General { Value::Null } else { Value::String(slug.into()) },
            "edits": edits, "text": text, "old": old, "why": why, "where": learn::where_text(&dest),
        }), by);
        self.add_change(change.clone());
        let edits = change["edits"].as_array().map_or(&[][..], Vec::as_slice);
        for (done, e) in edits.iter().enumerate() {
            if let Err(why) = Self::write_edit(e) {
                let mut cs = self.changes();
                if done == 0 {
                    cs.retain(|c| c["id"] != change["id"]);
                } else if let Some(c) = cs.iter_mut().find(|c| c["id"] == change["id"]) {
                    c["edits"] = json!(edits[..done]);
                }
                self.write_changes(&cs);
                return Err(why);
            }
        }
        Ok(change)
    }

    // ---- The Learned view ----

    /// `view`: one board's Learned view, its own and what every board shares.
    pub fn view(&self, slug: &str) -> Value {
        let now = self.now();
        let pile = self.read_pile();
        let recent = |c: &Value, days: f64| now - ms(s(c, "at")) < days * DAY;
        let mut all: Vec<Value> = self.changes().into_iter().filter(|c| matches!(c.get("slug"), Some(Value::Null)) || c.get("slug").and_then(Value::as_str) == Some(slug)).collect();
        all.reverse();
        let seen = pile.get("seen").and_then(|x| x.get(slug)).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
        let saved: Vec<Value> = all.iter().filter(|c| s(c, "kind") == "saved" && recent(c, SAVED_DAYS)).cloned().collect();
        let cleaned: Vec<Value> = all.iter().filter(|c| s(c, "kind") != "saved" && recent(c, CLEANED_DAYS)).cloned().collect();
        let mut watching: Vec<Value> = learn::candidates(&pile)
            .iter()
            .filter(|c| s(c, "state") == "watching" && (c["dest"].get("slug").and_then(Value::as_str) == Some(slug) || (s(&c["dest"], "kind") == "notes" && s(&c["dest"], "scope") == "general")))
            .cloned()
            .collect();
        watching.sort_by(|a, b| crate::runs::js::locale_compare(s(b, "lastAt"), s(a, "lastAt")));
        watching.truncate(WATCHING_MAX);
        let new_count = saved.iter().filter(|c| !ckanban_core::jsnum::truthy(c.get("undoneAt")) && seen.as_deref().is_none_or(|x| s(c, "at") > x)).count();
        json!({
            "saved": saved, "cleaned": cleaned, "watching": watching, "newCount": new_count,
            "tidyAt": match pile.get("tidyAt") { Some(Value::Null) | None => Value::Null, Some(x) => x.clone() },
        })
    }

    /// `markSeen`: what was saved so far counts as seen.
    pub async fn mark_seen(self: &Arc<Self>, slug: &str) {
        let _g = self.serial.lock().await;
        let me = self.clone();
        let sl = slug.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            let mut pile = me.read_pile();
            if !pile.get("seen").is_some_and(Value::is_object) {
                pile["seen"] = json!({});
            }
            pile["seen"][&sl] = Value::String(iso(me.now()));
            me.write_pile(&pile);
            me.emit(Some(&sl));
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::StandIn;

    const SLUG: &str = "bb";
    const JOB_RULE: &str = "When a background job runs, say when it starts and what it checks, then report when it finishes. Do not wait for the user to ask.";
    const SHARPER: &str = "When a background job runs, say when it starts and what it checks, check its real status before each update, say at once when it stalls and why, and report when it finishes. Do not wait for the user to ask.";

    /// Sessions whose entries a test changes between scans.
    #[derive(Default)]
    struct Chats(Mutex<HashMap<String, Vec<Value>>>);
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

    struct World {
        _dir: tempfile::TempDir,
        root: PathBuf,
        learner: Arc<Learner>,
        chats: Arc<Chats>,
        now: Arc<Mutex<f64>>,
        /// (system, prompt) of every side call, in order.
        calls: Arc<Mutex<Vec<(String, String)>>>,
        /// The learning call's answers, first in first out.
        answers: Arc<Mutex<Vec<String>>>,
    }

    impl World {
        fn new(rules: &str, pile: Value) -> World {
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
                Box::pin(async move { SideCallResult::Ok { text, cost_usd: 0.001, model: "haiku".into(), by: None } })
            });
            let clock = now.clone();
            let n = Arc::new(Mutex::new(0u32));
            let learner = Learner::new(
                &root,
                Index::new(&root),
                Arc::new(Bus::new()),
                LearnerOptions {
                    side,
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
                    user_rules: Some(dir.path().join("user.md")),
                },
            );
            World { _dir: dir, root, learner, chats, now, calls, answers }
        }

        fn ticket(&self, id: &str, updated: &str) {
            let d = self.root.join("profiles").join(SLUG).join("tickets").join(id);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("ticket.md"), format!("---\nid: {id}\ntitle: \"Work {id}\"\nstatus: done\nsessionId: s_{id}\nupdatedAt: {updated}\n---\nbody\n")).unwrap();
        }

        /// The user corrects the ticket's finished run (the run's result line, then their message).
        fn correct(&self, id: &str, at: &str, text: &str) {
            let mut chats = self.chats.0.lock();
            let e = chats.entry(format!("s_{id}")).or_insert_with(|| {
                vec![json!({ "role": "assistant", "kind": "text", "at": "2026-11-01T00:00:00.000Z", "text": "Started.\nCKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":null,\"summary\":\"Started the job.\"}" })]
            });
            e.push(json!({ "role": "user", "kind": "text", "at": at, "uuid": format!("u_{at}"), "text": text }));
        }

        async fn scan(&self, id: &str, at: &str, answer: Value) -> Vec<Value> {
            *self.now.lock() = ms(at);
            self.ticket(id, at);
            self.answers.lock().push(answer.to_string());
            self.learner.scan_ticket(SLUG, id).await.unwrap()
        }

        fn rules(&self) -> Vec<Note> {
            self.learner.rules(SLUG)
        }
    }

    fn rules_md(lines: &[(&str, &str)]) -> String {
        let notes: Vec<Note> = lines.iter().map(|(t, d)| Note { text: t.to_string(), by: "board".into(), date: Some(d.to_string()), replies: Some(true), ..Default::default() }).collect();
        learn::serialize_rules(&notes)
    }

    fn lesson(rule: &str, m: &str, sharper: &str, evidence: &str) -> Value {
        json!({ "lessons": [{ "mistake": "m", "evidence": evidence, "rule": rule, "for": "replies", "match": m, "sharper": sharper, "standing": "" }] })
    }

    /// berry-best's four corrections about reporting on a background job (2026-11-18 to 2026-12-05): the second ticket
    /// saves the rule, two more from that same ticket are only recorded on it, and the one from a later ticket makes
    /// the rule sharper once. No near-copy is left watching.
    #[tokio::test]
    async fn a_repeat_correction_sharpens_the_saved_rule_once_instead_of_adding_candidates() {
        let pile = json!({
            "candidates": [{
                "id": "c_job", "kind": "ticket", "text": JOB_RULE, "general": true, "dest": { "kind": "rules", "slug": SLUG },
                "sources": [{ "kind": "ticket", "slug": SLUG, "id": "t_qdir", "title": "Debate", "by": "you", "at": "2026-11-17T09:00:00.000Z", "quote": "what is the status?", "key": "ticket:bb/t_qdir" }],
                "firstAt": "2026-11-17T09:00:00.000Z", "lastAt": "2026-11-17T09:00:00.000Z", "state": "watching", "replies": true,
            }],
            "scanned": {}, "since": "2026-01-01T00:00:00.000Z",
        });
        let w = World::new("", pile);
        w.ticket("t_qdir", "2026-11-17T09:00:00.000Z");

        w.correct("t_wwyj", "2026-11-18T10:00:00.000Z", "why this take so long? lol");
        w.scan("t_wwyj", "2026-11-18T12:00:00.000Z", lesson(JOB_RULE, "c_job", "", "why this take so long? lol")).await;
        assert_eq!(w.rules().iter().map(|r| r.text.as_str()).collect::<Vec<_>>(), vec![JOB_RULE]);

        // The same ticket again, twice: recorded on the rule, which is dated with its latest correction.
        w.correct("t_wwyj", "2026-11-20T10:00:00.000Z", "Done?");
        w.scan("t_wwyj", "2026-11-20T12:00:00.000Z", lesson("Check a job's status before saying when it ends", "r1", SHARPER, "Done?")).await;
        let (system, prompt) = w.calls.lock().last().cloned().unwrap();
        assert_eq!(system, *learn::LEARN_SYSTEM);
        assert!(prompt.contains(&format!("SAVED:\n[r1] {JOB_RULE}")), "{prompt}");
        assert!(!prompt.contains("[c_job]"), "a saved lesson is matched as a SAVED rule, not from the pile");
        w.correct("t_wwyj", "2026-11-29T10:00:00.000Z", "why this take so long? and Done?");
        w.scan("t_wwyj", "2026-11-29T12:00:00.000Z", lesson("", "r1", SHARPER, "Done?")).await;
        assert_eq!(w.rules()[0].text, JOB_RULE);
        assert_eq!(w.rules()[0].date.as_deref(), Some("2026-11-29"));

        // A later ticket: the rule didn't stop the mistake, so it gets sharper, once.
        w.correct("t_6ig7", "2026-12-05T10:00:00.000Z", "Is it all good? Why stuck?");
        w.scan("t_6ig7", "2026-12-05T12:00:00.000Z", lesson("Say when a job stalls", "r1", SHARPER, "Why stuck?")).await;
        let rules = w.rules();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].text, SHARPER);
        assert_eq!((rules[0].date.as_deref(), rules[0].replies), (Some("2026-12-05"), Some(true)));

        let pile = w.learner.read_pile();
        let cs = learn::candidates(&pile);
        assert_eq!(cs.len(), 1, "no near-copies: {cs:?}");
        assert_eq!((s(&cs[0], "state"), s(&cs[0], "text")), ("saved", SHARPER));
        assert_eq!(cs[0]["sources"].as_array().unwrap().len(), 5);
        let changes = w.learner.changes();
        assert_eq!(changes.iter().map(|c| s(c, "kind")).collect::<Vec<_>>(), vec!["saved", "sharpened"]);
        assert_eq!(changes[1]["old"], json!([JOB_RULE]));
        assert_eq!(s(&changes[1], "where"), "Rule for this board");
        // The sharpening shows under Cleaned up and undoes like any change.
        let view = w.learner.view(SLUG);
        assert_eq!(s(&view["cleaned"][0], "kind"), "sharpened");
        w.learner.undo(s(&changes[1], "id"), false).await.unwrap();
        assert_eq!(w.rules()[0].text, JOB_RULE);
        // Every learning call checked once; the saved one went through the repeat check first.
        let systems: Vec<String> = w.calls.lock().iter().map(|(s, _)| if *s == *learn::LEARN_SYSTEM { "learn".into() } else if *s == *learn::REPEAT_SYSTEM { "repeat".into() } else { "other".into() }).collect();
        assert_eq!(systems, vec!["learn", "repeat", "learn", "learn", "learn"]);
    }

    /// A sharpened rule over the limit is refused: one more call that names the limit, and when that is too long as
    /// well the saved rule stays as it was. Never half a sentence (what "If a limit still blocks i" was, 17 Dec 2026).
    #[tokio::test]
    async fn a_rule_sharpened_past_the_limit_is_asked_again_and_never_cut() {
        let long = format!("{SHARPER} {}", "When it waits on something else, name that thing and say when you look again. ".repeat(6).trim());
        assert!(long.len() > learn::MERGED_MAX);
        let w = World::new(&rules_md(&[(JOB_RULE, "2026-11-17")]), json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        // The second answer fits.
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "Why stuck?");
        w.answers.lock().push(lesson("", "r1", &long, "Why stuck?").to_string());
        w.scan("t_a", "2026-11-18T12:00:00.000Z", lesson("", "r1", SHARPER, "Why stuck?")).await;
        assert_eq!(w.rules()[0].text, SHARPER);
        assert_eq!(w.rules()[0].ticket.as_deref(), Some("t_a"), "a line from before sources were kept now has one");
        let calls = w.calls.lock().clone();
        assert_eq!(calls.len(), 2);
        assert!(calls[1].1.starts_with(&calls[0].1) && calls[1].1.contains("over the limit of 600 characters") && calls[1].1.contains(&long), "{}", calls[1].1);
        // Both answers are too long: the rule stays word for word, dated with the correction, after one retry.
        w.correct("t_b", "2026-11-19T10:00:00.000Z", "Stuck again?");
        w.answers.lock().push(lesson("", "r1", &long, "Stuck again?").to_string());
        w.scan("t_b", "2026-11-19T12:00:00.000Z", lesson("", "r1", &long, "Stuck again?")).await;
        assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].date.as_deref()), (SHARPER, Some("2026-11-19")));
        assert_eq!(w.calls.lock().len(), 4);
        assert_eq!(w.learner.changes().len(), 1);
    }

    /// A new rule over the limit: its correction is kept without general words, so the next one can match it.
    #[tokio::test]
    async fn a_new_rule_past_the_limit_keeps_its_correction() {
        let w = World::new("", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        let long = "Say what you do now and when it should end. ".repeat(16);
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "always say when it ends");
        w.answers.lock().push(lesson(&long, "", "", "always say when it ends").to_string());
        let got = w.scan("t_a", "2026-11-18T12:00:00.000Z", lesson(&long, "", "", "always say when it ends")).await;
        assert_eq!((got[0]["general"].as_bool(), s(&got[0], "state"), s(&got[0], "text")), (Some(false), "watching", "always say when it ends"));
        assert!(w.rules().is_empty());
    }

    /// The lines the user wrote are in the board's file too now: a correction that matches one dates it, its words stay.
    #[tokio::test]
    async fn a_line_the_user_wrote_is_never_reworded() {
        let w = World::new("- My own words. <!-- by you, 2026-11-10, for all runs -->\n- Other <!-- from @board, 2026-11-12, for all runs -->\n", json!({ "candidates": [], "scanned": {}, "since": "2026-01-01T00:00:00.000Z" }));
        w.correct("t_a", "2026-11-18T10:00:00.000Z", "again!");
        w.scan("t_a", "2026-11-18T12:00:00.000Z", lesson("", "r1", "Better words.", "again!")).await;
        assert_eq!((w.rules()[0].text.as_str(), w.rules()[0].by.as_str(), w.rules()[0].date.as_deref()), ("My own words.", "you", Some("2026-11-18")));
        // Only lines of the user: the tidy has nothing to change and makes no call.
        assert!(w.learner.tidy_group(SLUG, Scope::Repo, &[RULES.into()]).await.unwrap().is_some());
    }

    /// A lesson for every teammate on one board goes to the board's own file: from two meetings, from a tidy that moves
    /// a teammate's note there, and when a change from before the move is undone.
    #[tokio::test]
    async fn what_every_teammate_on_a_board_learned_goes_to_the_boards_file() {
        let w = World::new("- Newer <!-- from @board, 2026-11-25, for all runs -->\n- Older <!-- from @board, 2026-11-02, for runs with you -->\n", json!({ "candidates": [], "scanned": {} }));
        let notes = w.root.join("profiles").join(SLUG).join("huddle-notes");
        let lesson = |t: &str| Lesson { text: t.into(), evidence: "#1".into(), scope: "repo" };
        w.answers.lock().push(json!({ "lessons": [{ "rule": "Give a repro", "match": "" }] }).to_string());
        w.learner.add_huddle_lessons(SLUG, "h_1", "t_x", "qa-1", ALL_ROLES, vec![lesson("Give a repro")]).await;
        w.answers.lock().push(json!({ "lessons": [{ "rule": "Give a repro", "match": "id1" }] }).to_string());
        w.learner.add_huddle_lessons(SLUG, "h_2", "t_x", "qa-2", ALL_ROLES, vec![lesson("Give a repro")]).await;
        let first = &w.rules()[0];
        assert_eq!((first.text.as_str(), first.by.as_str(), first.huddle.as_deref(), first.replies), ("Give a repro", "qa-2", Some("h_2"), Some(false)));
        assert!(!notes.join("_all.md").exists());

        std::fs::create_dir_all(&notes).unwrap();
        std::fs::write(notes.join("qa.md"), "- For everyone <!-- from @qa, 2026-11-10, huddle h_0 -->\n- Only qa <!-- from @qa, 2026-11-11, huddle h_0 -->\n").unwrap();
        w.answers.lock().push(r#"{"ops":[{"op":"rewrite","id":1,"text":"For every teammate","to":"_all","why":"It fits everyone."}]}"#.into());
        let steps = w.learner.tidy_group(SLUG, Scope::Repo, &["qa".into()]).await.unwrap().unwrap();
        let texts = |w: &World| w.rules().iter().map(|r| r.text.clone()).collect::<Vec<_>>();
        assert_eq!(texts(&w), ["Give a repro", "Newer", "For every teammate", "Older"], "by its date, the rest as it was");
        assert!(!notes.join("_all.md").exists() && !std::fs::read_to_string(notes.join("qa.md")).unwrap().contains("For every"));
        w.learner.undo(s(&steps[0], "id"), false).await.unwrap();
        assert_eq!(texts(&w), ["Give a repro", "Newer", "Older"]);
        assert!(std::fs::read_to_string(notes.join("qa.md")).unwrap().contains("- For everyone <!-- from @qa, 2026-11-10, huddle h_0 -->"));

        // A change of the board's old `_all.md`, undone after the move.
        let old = notes.join("_all.md");
        let change = json!([{ "id": "old1", "at": "2026-11-20T00:00:00.000Z", "kind": "removed", "slug": SLUG, "text": "Gone", "old": ["Gone"], "why": "x", "where": "y",
            "edits": [{ "file": old.to_string_lossy(), "role": "_all", "scope": "repo", "slug": SLUG, "before": "- Gone <!-- by you, 2026-11-01 -->\n", "after": "" }] }]);
        std::fs::write(w.root.join("learned/changes.json"), change.to_string()).unwrap();
        w.learner.undo("old1", false).await.unwrap();
        assert!(!old.exists());
        assert!(texts(&w).contains(&"Gone".to_string()) && texts(&w).len() == 4);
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
        let only = json!({ "lessons": [{ "mistake": "m", "evidence": "always lead with the answer", "rule": "Lead with the answer: yes or no first.", "for": "replies", "match": "", "sharper": "", "standing": "always" }] });
        let got = w.scan("t_a", "2026-11-18T12:00:00.000Z", only).await;
        assert_eq!(s(&got[0], "state"), "dropped");
        assert_eq!(s(&got[0], "repeats"), "Your own instructions already say to lead with the yes or no.");
        assert!(w.rules().is_empty());
        let (system, prompt) = w.calls.lock().last().cloned().unwrap();
        assert_eq!(system, *learn::REPEAT_SYSTEM);
        assert!(prompt.contains("<board-instructions>") && prompt.contains("Run the tests before landing.") && prompt.contains("Lead with the answer: yes or no, the number"), "{prompt}");

        w.correct("t_b", "2026-11-19T10:00:00.000Z", "always say yes or no first, then the link to the live page");
        let more = json!({ "lessons": [{ "mistake": "m", "evidence": "always say yes or no first", "rule": "When the user asks if a deploy is live, say yes or no first, then give the link to the live page.", "for": "replies", "match": "", "sharper": "", "standing": "always" }] });
        let got = w.scan("t_b", "2026-11-19T12:00:00.000Z", more).await;
        assert_eq!(s(&got[0], "state"), "saved");
        assert_eq!(w.rules()[0].text, "When the user asks if a deploy is live, say yes or no first, then give the link to the live page.");
    }

    /// A board over the limit is tidied within the hour with the board-rules instructions, and a merge keeps the
    /// newest lesson's place and date.
    #[tokio::test]
    async fn a_board_over_the_limit_is_trimmed_with_the_rules_instructions() {
        let lines: Vec<(String, String)> = (1..=32).map(|i| (format!("Lesson number {i} about step {i}."), format!("2026-11-{:02}", 30 - (i % 28)))).collect();
        let refs: Vec<(&str, &str)> = lines.iter().map(|(t, d)| (t.as_str(), d.as_str())).collect();
        let w = World::new(&rules_md(&refs), json!({ "candidates": [], "scanned": {} }));
        *w.now.lock() = ms("2026-12-07T12:00:00.000Z");
        let side_answer = r#"{"ops":[{"op":"merge","ids":[2,1],"text":"Lessons one and two as one rule.","why":"They ask for the same step."},{"op":"remove","id":32,"why":"It only fit one past task."}]}"#;
        let calls = w.calls.clone();
        // The tidy's answer for this test (the learning fake answers everything else).
        let learner = Learner::new(
            &w.root,
            Index::new(&w.root),
            Arc::new(Bus::new()),
            LearnerOptions {
                side: Arc::new(move |i: SideCallInput| {
                    calls.lock().push((i.system.clone(), i.prompt.clone()));
                    Box::pin(async move { SideCallResult::Ok { text: side_answer.to_string(), cost_usd: 0.0, model: "sonnet".into(), by: None } })
                }),
                sessions: w.chats.clone(),
                runs: Arc::new(StandIn),
                now: Arc::new(|| ms("2026-12-07T12:00:00.000Z")),
                new_id: Arc::new(new_id),
                settle_ms: 0,
                tidy_check_ms: 0,
                user_rules: Some(w._dir.path().join("user.md")),
            },
        );
        let steps = learner.trim_rules().await;
        assert_eq!(steps.iter().map(|c| s(c, "kind")).collect::<Vec<_>>(), vec!["merged", "removed"]);
        let (system, prompt) = w.calls.lock().last().cloned().unwrap();
        assert_eq!(system, *learn::RULES_TIDY_SYSTEM);
        assert!(prompt.starts_with("32 lessons (limit 30):\n1. [last confirmed 2026-11-29] Lesson number 1"), "{prompt}");
        assert!(prompt.contains("\n\nALREADY:\n<board-instructions>") && prompt.contains("<user-claude-md>"), "{prompt}");
        let rules = learner.rules(SLUG);
        assert_eq!(rules.len(), 30);
        // Lesson 1 (2026-11-29) is newer than lesson 2 (2026-11-28): the merge takes its place and date.
        assert_eq!((rules[0].text.as_str(), rules[0].date.as_deref()), ("Lessons one and two as one rule.", Some("2026-11-29")));
        assert!(learner.read_pile().get("trimTriedAt").is_none());
        // At the limit: nothing to trim.
        assert!(learner.trim_rules().await.is_empty());
    }

    /// A note that moves to another file is written there first: when that file can't be written, or the board stops in
    /// between, it is still where it was.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_tidy_that_cant_write_the_new_place_keeps_the_note_where_it_was() {
        use std::os::unix::fs::PermissionsExt;
        let w = World::new(&rules_md(&[("Shared", "2026-11-25")]), json!({ "candidates": [], "scanned": {} }));
        let board = w.root.join("profiles").join(SLUG);
        std::fs::create_dir_all(board.join("huddle-notes")).unwrap();
        let qa = "- For everyone <!-- from @qa, 2026-11-10, huddle h_0 -->\n";
        std::fs::write(board.join("huddle-notes/qa.md"), qa).unwrap();
        let answer = r#"{"ops":[{"op":"rewrite","id":1,"text":"For every teammate","to":"_all","why":"It fits everyone."}]}"#;
        w.answers.lock().push(answer.into());
        std::fs::set_permissions(&board, std::fs::Permissions::from_mode(0o555)).unwrap();
        let r = w.learner.tidy_group(SLUG, Scope::Repo, &["qa".into()]).await;
        std::fs::set_permissions(&board, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(std::fs::read_to_string(board.join("huddle-notes/qa.md")).unwrap(), qa);
        assert!(r.is_err() && w.learner.changes().is_empty(), "nothing happened, so nothing is listed: {r:?}");
        // The other way round: the note is in the new place and the old file can't be changed. It is in both, never in neither.
        w.answers.lock().push(answer.into());
        std::fs::set_permissions(board.join("huddle-notes"), std::fs::Permissions::from_mode(0o555)).unwrap();
        let r = w.learner.tidy_group(SLUG, Scope::Repo, &["qa".into()]).await;
        std::fs::set_permissions(board.join("huddle-notes"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(r.is_err());
        assert_eq!(w.rules().iter().map(|r| r.text.as_str()).collect::<Vec<_>>(), ["Shared", "For every teammate"]);
        assert_eq!(std::fs::read_to_string(board.join("huddle-notes/qa.md")).unwrap(), qa);
        // What did happen is listed, and can be undone.
        let cs = w.learner.changes();
        assert_eq!(cs.len(), 1);
        w.learner.undo(s(&cs[0], "id"), false).await.unwrap();
        assert_eq!(w.rules().len(), 1);
        assert_eq!(std::fs::read_to_string(board.join("huddle-notes/qa.md")).unwrap(), qa);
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
        assert!(w.learner.save_now("c_1").await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        let pile = w.learner.read_pile();
        assert_eq!(s(&learn::candidates(&pile)[0], "state"), "watching", "it can still be saved later");
        assert!(w.learner.tidy_group(SLUG, Scope::Repo, &[RULES.into()]).await.is_err());
        let change = json!([{ "id": "x1", "at": "2026-11-20T00:00:00.000Z", "kind": "saved", "slug": SLUG, "text": "A", "old": [], "where": "y",
            "edits": [{ "file": file.to_string_lossy(), "role": "rules", "scope": "repo", "slug": SLUG, "before": null, "after": "- A\n" }] }]);
        std::fs::write(w.root.join("learned/changes.json"), change.to_string()).unwrap();
        assert!(w.learner.undo("x1", false).await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        assert!(w.learner.changes()[0].get("undoneAt").is_none());
    }

    /// The move of Notes for all can put a board over the limit: the hourly pass then tidies the merged file back under it,
    /// and every line keeps its place by date.
    #[tokio::test]
    async fn a_board_over_the_limit_after_the_move_is_trimmed_and_stays_in_order() {
        let lines: Vec<(String, String)> = (1..=29).map(|i| (format!("Lesson number {i}."), format!("2026-11-{:02}", 30 - i))).collect();
        let refs: Vec<(&str, &str)> = lines.iter().map(|(t, d)| (t.as_str(), d.as_str())).collect();
        let w = World::new(&rules_md(&refs), json!({ "candidates": [], "scanned": {} }));
        let notes = w.root.join("profiles").join(SLUG).join("huddle-notes");
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::write(notes.join("_all.md"), "- For all one <!-- from @qa, 2026-11-28, huddle h_a -->\n- For all two <!-- from @qa, 2026-11-15, huddle h_a -->\n- For all three <!-- from @qa, 2026-10-01, huddle h_a -->\n").unwrap();
        assert_eq!(memory::move_shared(&w.learner.dir, SLUG).unwrap(), 3);
        let dates = |w: &World| w.rules().iter().map(|r| r.date.clone().unwrap()).collect::<Vec<_>>();
        assert!(w.rules().len() == 32 && dates(&w).windows(2).all(|d| d[0] >= d[1]), "{:?}", dates(&w));
        w.answers.lock().push(r#"{"ops":[{"op":"remove","id":31,"why":"Old."},{"op":"remove","id":32,"why":"Old."}]}"#.into());
        assert_eq!(w.learner.trim_rules().await.len(), 2);
        assert!(w.rules().len() == 30 && dates(&w).windows(2).all(|d| d[0] >= d[1]));
        assert!(w.rules().iter().any(|r| r.text == "For all one" && r.huddle.as_deref() == Some("h_a")));
        assert!(w.learner.trim_rules().await.is_empty());
    }

    /// By hand, with real side calls, on a copy of a data folder (never the live one): one forced tidy and sort pass,
    /// printing every board's rules before and after. `CKANBAN_LIVE_ROOT=<copy> cargo test -p ckanban-board --lib
    /// live_tidy -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn live_tidy_and_sort_on_a_copy() {
        let root = PathBuf::from(std::env::var("CKANBAN_LIVE_ROOT").expect("CKANBAN_LIVE_ROOT: a copy of the data folder"));
        assert!(!root.starts_with(ckanban_core::home::home_dir().join(".claude-kanban")), "use a copy, not the live data folder");
        let learner = Learner::new(
            &root,
            Index::new(&root),
            Arc::new(Bus::new()),
            LearnerOptions {
                side: super::super::side_caller(None),
                sessions: Arc::new(StandIn),
                runs: Arc::new(StandIn),
                now: Arc::new(ckanban_core::time::now_ms),
                new_id: Arc::new(new_id),
                settle_ms: 0,
                tidy_check_ms: 0,
                user_rules: Some(crate::provider::claude::history::files::config_dir().join(lessons::USER_RULES_FILE)),
            },
        );
        let boards: Vec<String> = learner.dir.list_profiles().unwrap().iter().filter_map(|p| p.slug().map(str::to_string)).collect();
        let show = |l: &Learner, b: &str| l.rules(b).iter().map(|r| format!("  - {} <!-- {:?}, {:?} -->", r.text, r.date, r.replies)).collect::<Vec<_>>().join("\n");
        let before: Vec<String> = boards.iter().map(|b| show(&learner, b)).collect();
        let steps = learner.tidy().await.unwrap();
        learner.sort_rules().await;
        for (i, b) in boards.iter().enumerate() {
            println!("=== {b}: {} before, {} after\nBEFORE:\n{}\nAFTER:\n{}", before[i].lines().count(), learner.rules(b).len(), before[i], show(&learner, b));
        }
        for c in &steps {
            println!("STEP {} [{}] {}\n  why: {}\n  old: {}", s(c, "kind"), c["slug"], s(c, "text"), s(c, "why"), c["old"]);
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

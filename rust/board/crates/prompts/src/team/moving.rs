//! The one-time move of older boards to one list of teammates, at the daemon's start (contracts/data-files.md,
//! `teammates-moved.json`). Off the request path; the board works as before until it is done.
//!
//! What it does, one step after another:
//! 1. each board's own `huddle-presets.json`: its own version of an AI's teammate where its model or effort differs
//!    from the one for all boards (written before that one, so no board ever sees another's model), and a twin
//!    (`twinOf`) becomes an ordinary teammate;
//! 2. all boards' `huddle-presets.json`: a row for every AI in use that has none (`ai_rows::plan`); twins as above;
//! 3. each board's `profile.json`: `defaultTeammate` (and who does its small jobs) where it differs from the one for
//!    all boards;
//! 4. `teammates.json`: the default and the jobs for all boards;
//! 5. `teammates-moved.json`: done, never again.
//!
//! Safe to repeat and to cut off after any step: each file is kept as it was first (`<file>.bak-<date>`, never
//! overwritten), what exists is skipped and never changed, and the marker is written last. It removes nothing but the
//! `twinOf` mark, so an older version of the board still reads everything.
//!
//! A board whose `profile.json`, `huddle-presets.json` or a schedule can't be read is left alone with a line in the
//! log, named in the marker (`left`), and tried again at each start. A damaged file for all boards stops the whole move
//! until the next start. Until its move a board works on its older settings alone (`Who::waiting`). Putting one right
//! later adds only what that board needs; a new row for all boards then gives every other board whose settings differ
//! its own version too. A new data folder gets no teammates: setup makes the first one.
//!
//! It holds the team's lock from its first read to the marker, so a save or a settings change made meanwhile comes
//! after it. The schedules and tickets are read before that: they may take a moment on a busy Mac.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use ckanban_core::datafile::{Replace, formats, write_json, write_text};
use serde_json::{Map, Value, json};

use super::ai_rows::{BoardRows, board_ai, most_common, plan, read_list_strict, read_object_strict, set_board_job};
use super::jsv::Obj;
use super::layers;
use super::store::{Team, WRITES};
use super::who::{DEFAULT_KEY, JOBS_KEY, TEAMMATES_FILE, Who};
use crate::provider::choice::ai_id;
use crate::provider::{CLAUDE, GEMINI, GROK, HELPER_AI, HUDDLE_AI, PROVIDER_IDS, board_pick, catalog::provider_setting_keys};

pub const MOVED_FILE: &str = "teammates-moved.json";
const PRESETS: &str = "huddle-presets.json";

/// Which AIs are in use, as the board's other parts know it.
pub struct InUse<'a> {
    /// Installed and signed in now.
    pub ready: Vec<&'static str>,
    /// The AIs a board's tickets are on or picked (from the ticket list in memory).
    pub tickets: &'a dyn Fn(&str) -> HashSet<String>,
}

/// A step that was just finished.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Board(String),
    AllBoards,
    Settings(String),
    Defaults,
    Marker,
}

/// What the move did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Moved {
    /// The teammates added, as "<board or all>:<name>".
    pub added: Vec<String>,
    /// Twins that became ordinary teammates.
    pub twins: usize,
    /// Boards that couldn't be read, with why.
    pub left: Left,
    /// Stopped by the step check (tests only).
    pub stopped: bool,
}

struct Ctx<'a> {
    team: &'a Team,
    day: String,
}

impl Ctx<'_> {
    /// Keeps a file as it was before the move changes it: once a day at most, never overwritten.
    fn keep(&self, file: &Path) -> Result<(), String> {
        let name = file.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        let bak = file.with_file_name(format!("{name}.bak-{}", self.day));
        if bak.exists() {
            return Ok(());
        }
        match std::fs::read(file) {
            Ok(bytes) => write_text(&bak, &bytes, Replace::Atomic, false).map_err(|e| format!("{}: {e}", bak.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("{}: {e}", file.display())),
        }
    }

    /// Adds rows to one level's list and takes the twin mark off. Everything else in the file stays as it is. The file
    /// is read again here. Answers how many twins there were.
    fn level(&self, slug: Option<&str>, rows: &[Obj]) -> Result<usize, String> {
        let file = self.team.level_file(slug, PRESETS);
        let mut list = read_list_strict(&file)?;
        let mut twins = 0;
        for r in list.iter_mut().filter_map(Value::as_object_mut) {
            if r.shift_remove("twinOf").is_some() {
                twins += 1;
            }
        }
        if rows.is_empty() && twins == 0 {
            return Ok(0);
        }
        self.keep(&file)?;
        list.extend(rows.iter().cloned().map(Value::Object));
        let list = Value::Array(list);
        write_json(&file, &list, formats::HUDDLE_PRESETS).map_err(|e| format!("{}: {e}", file.display()))?;
        self.team.keep_rows(&file, list.as_array().map(Vec::as_slice).unwrap_or_default());
        Ok(twins)
    }
}

/// Every board: each folder under `profiles/` with a `profile.json`, the ones that can't be read apart, with why.
fn read_boards(team: &Team) -> Result<(Vec<BoardRows>, Left), String> {
    let (mut ok, mut bad) = (Vec::new(), Vec::new());
    for slug in names_in(&team.dir.profiles_dir())? {
        let read = || -> Result<Option<BoardRows>, String> {
            let Some(profile) = read_object_strict(&team.level_file(Some(&slug), "profile.json"))? else { return Ok(None) };
            read_list_strict(&team.level_file(Some(&slug), PRESETS))?;
            Ok(Some(BoardRows { slug: slug.clone(), profile, rows: team.level_presets(Some(&slug)) }))
        };
        match read() {
            Ok(b) => ok.extend(b),
            Err(why) => bad.push((slug, why)),
        }
    }
    Ok((ok, bad))
}

/// Boards that couldn't be read, with why.
type Left = Vec<(String, String)>;

/// The names in a folder, sorted; none when it isn't there.
fn names_in(dir: &Path) -> Result<Vec<String>, String> {
    let fail = |e: std::io::Error| format!("{}: {e}", dir.display());
    let entries = match std::fs::read_dir(dir) {
        Ok(d) => d,
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return Ok(Vec::new()),
        Err(e) => return Err(fail(e)),
    };
    let mut out = Vec::new();
    for e in entries {
        out.extend(e.map_err(fail)?.file_name().into_string());
    }
    // `.DS_Store` and the like.
    out.retain(|n| !n.starts_with('.'));
    out.sort();
    Ok(out)
}

/// The AIs the board's schedules pick (its small schedule files).
fn schedule_ais(dir: &Path) -> Result<HashSet<String>, String> {
    let mut out = HashSet::new();
    for f in names_in(dir)?.into_iter().filter(|n| n.ends_with(".json")) {
        if let Some(s) = read_object_strict(&dir.join(f))? {
            out.extend(s.get("provider").and_then(Value::as_str).map(str::to_string));
        }
    }
    Ok(out)
}

fn some_text(m: &Map<String, Value>, k: &str) -> bool {
    m.get(k).and_then(Value::as_str).is_some_and(|s| !s.is_empty())
}

/// The AIs these boards use: picked by one (its AI, its helpers', a `taskModels` row, a model or effort of its own), by a
/// schedule or by a ticket (`picked`, by board).
fn used_by<'a>(boards: impl Iterator<Item = &'a BoardRows>, picked: &HashMap<String, HashSet<String>>) -> HashSet<String> {
    let mut on = HashSet::new();
    for b in boards {
        on.extend(["provider", HUDDLE_AI, HELPER_AI].iter().filter_map(|k| b.profile.get(*k).and_then(Value::as_str)).map(str::to_string));
        if let Some(Value::Object(rows)) = b.profile.get("taskModels") {
            on.extend(rows.values().filter_map(|r| r.get("provider").and_then(Value::as_str)).map(str::to_string));
        }
        for ai in PROVIDER_IDS {
            let (m, e) = provider_setting_keys(ai);
            if some_text(&b.profile, m) || some_text(&b.profile, e) {
                on.insert(ai.to_string());
            }
        }
        on.extend(picked.get(&b.slug).into_iter().flatten().cloned());
    }
    on
}

fn in_order(on: &HashSet<String>) -> Vec<&'static str> {
    PROVIDER_IDS.into_iter().filter(|a| on.contains(*a)).collect()
}

/// The AI a board's tickets start on: its own pick; none saved: Claude as before, or on a Mac where nobody ever used
/// Claude the first AI that is in use.
fn start_ai(profile: &Map<String, Value>, used: &[&'static str], ready: &[&'static str]) -> &'static str {
    if profile.get("provider").and_then(Value::as_str).and_then(ai_id).is_some() || used.contains(&CLAUDE) {
        return board_ai(profile);
    }
    used.iter().copied().find(|a| ready.contains(a)).or(used.first().copied()).unwrap_or(CLAUDE)
}

fn name_of(r: &Obj) -> String {
    r.get("name").and_then(Value::as_str).unwrap_or("").to_string()
}

/// A data folder with no board and no teammate yet: marked as moved right away, before its first board can be made, so
/// a board made there never counts as an old one. Initialize both empty lists before the first board can race setup.
pub fn mark_new_folder(team: &Team) -> Result<(), String> {
    let new = !team.dir.root.join(MOVED_FILE).exists() && !team.dir.profiles_dir().exists() && !team.level_file(None, PRESETS).exists();
    if new {
        move_boards(team, &InUse { ready: Vec::new(), tickets: &|_| HashSet::new() }, &mut |_| true)?;
        super::bots::Store::new(&team.dir.root).initialize().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Moves the boards that weren't yet (see the top). `after`: asked after every step whether to go on; the daemon always
/// does, tests stop there. Err: nothing more could be done now; the next start tries again. Blocking.
pub fn move_boards(team: &Team, u: &InUse, after: &mut dyn FnMut(&Step) -> bool) -> Result<Moved, String> {
    let root = team.dir.root.clone();
    let marker_file = root.join(MOVED_FILE);
    // A damaged marker is no marker: every step skips what is there.
    let marker = read_object_strict(&marker_file).ok().flatten();
    let only: Option<Vec<String>> = match &marker {
        None => None,
        Some(m) => {
            let left: Vec<String> = m.get("left").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            if left.is_empty() {
                return Ok(Moved::default());
            }
            Some(left)
        }
    };
    let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
    let ctx = Ctx { team, day: now.chars().take(10).filter(|c| c.is_ascii_digit()).collect() };
    let mut out = Moved::default();
    let mut picked: HashMap<String, HashSet<String>> = HashMap::new();
    let mut unread: HashMap<String, String> = HashMap::new();
    for slug in names_in(&team.dir.profiles_dir())? {
        match schedule_ais(&team.dir.profile_dir(&slug).join("schedules")) {
            Ok(mut on) => {
                on.extend((u.tickets)(&slug));
                picked.insert(slug, on);
            }
            Err(why) => {
                unread.insert(slug, why);
            }
        }
    }
    let _w = WRITES.lock();
    let (mut boards, mut bad) = read_boards(team)?;
    // Only a board still to move can be left because of a schedule.
    let to_move = |slug: &str| only.as_ref().is_none_or(|o| o.iter().any(|x| x == slug));
    for b in boards.iter().filter(|b| to_move(&b.slug)) {
        bad.extend(unread.get(&b.slug).map(|why| (b.slug.clone(), why.clone())));
    }
    boards.retain(|b| !bad.iter().any(|(s, _)| *s == b.slug));
    bad.retain(|(s, _)| to_move(s));
    bad.sort();
    out.left = bad;
    for (slug, why) in &out.left {
        eprintln!("ckanban-rs: board {slug} keeps its old AI settings for now, tried again at the next start: {why}");
    }
    read_list_strict(&team.level_file(None, PRESETS))?;
    let moving: Vec<usize> = boards.iter().enumerate().filter(|(_, b)| to_move(&b.slug)).map(|(i, _)| i).collect();
    let new_folder = only.is_none() && boards.is_empty() && out.left.is_empty() && team.level_presets(None).is_empty();
    if !new_folder {
        let mut all = used_by(boards.iter(), &picked);
        all.extend(u.ready.iter().map(|a| a.to_string()));
        if let Some(a) = read_object_strict(&root.join("avatars.json"))? {
            all.extend(PROVIDER_IDS.iter().filter(|ai| a.get(**ai).and_then(Value::as_object).is_some_and(|l| !l.is_empty())).map(|a| a.to_string()));
        }
        let used = in_order(&all);
        // A later try adds only what its boards need: a teammate the user deleted since stays deleted.
        // With no default for all boards yet (every board was left so far), one made meanwhile gets its own here too.
        let saved = read_object_strict(&root.join(TEAMMATES_FILE))?.unwrap_or_default();
        let set_up: Vec<usize> = if some_text(&saved, "default") { moving.clone() } else { (0..boards.len()).collect() };
        let wanted = if only.is_none() {
            used.clone()
        } else {
            let mut on = used_by(moving.iter().map(|i| &boards[*i]), &picked);
            on.extend(set_up.iter().map(|i| start_ai(&boards[*i].profile, &used, &u.ready).to_string()));
            in_order(&on)
        };
        if !steps(&ctx, &boards, &moving, &set_up, &wanted, &used, u, &mut out, after)? {
            out.stopped = true;
            return Ok(out);
        }
    }
    let left: Vec<&String> = out.left.iter().map(|(s, _)| s).collect();
    let mut m = marker.unwrap_or_default();
    if !m.contains_key("movedAt") {
        m.insert("movedAt".into(), Value::from(now));
        m.insert("teammates".into(), Value::from(out.added.len()));
        m.insert("boards".into(), Value::from(moving.len()));
    }
    m.insert("left".into(), json!(left));
    write_json(&marker_file, &Value::Object(m), formats::PROFILE).map_err(|e| e.to_string())?;
    out.stopped = !after(&Step::Marker);
    Ok(out)
}

/// Steps 1 to 4, under the team's lock. `boards`: every one that reads; `moving`: the ones to move now (the others only
/// get their own version of a row that is new for all boards); `set_up`: the ones to give a default and jobs. `wanted`: the AIs to make teammates for; `used`: all in
/// use. False: stopped in between.
#[allow(clippy::too_many_arguments)]
fn steps(ctx: &Ctx, boards: &[BoardRows], moving: &[usize], set_up: &[usize], wanted: &[&'static str], used: &[&'static str], u: &InUse, out: &mut Moved, after: &mut dyn FnMut(&Step) -> bool) -> Result<bool, String> {
    let team = ctx.team;
    let global = team.level_presets(None);
    let names: Vec<String> = layers::names(&global).into_iter().chain(boards.iter().flat_map(|b| layers::names(&b.rows))).collect();
    let (mut new, mut own): (Vec<Obj>, HashMap<String, Vec<Obj>>) = (Vec::new(), HashMap::new());
    for ai in wanted {
        let (g, rows) = plan(&team.dir.root, ai, &global, boards, &names);
        for (slug, r) in rows {
            // A moved board only follows a row that is new; what it has (or no longer has) is the user's.
            if g.is_some() || moving.iter().any(|i| boards[*i].slug == slug) {
                own.entry(slug).or_default().push(r);
            }
        }
        new.extend(g);
    }
    for (i, b) in boards.iter().enumerate() {
        let rows = own.remove(&b.slug).unwrap_or_default();
        if !moving.contains(&i) && rows.is_empty() {
            continue;
        }
        out.twins += ctx.level(Some(&b.slug), &rows)?;
        out.added.extend(rows.iter().map(|r| format!("{}:{}", b.slug, name_of(r))));
        if !after(&Step::Board(b.slug.clone())) {
            return Ok(false);
        }
    }
    out.twins += ctx.level(None, &new)?;
    out.added.extend(new.iter().map(|r| format!("all:{}", name_of(r))));
    if !after(&Step::AllBoards) {
        return Ok(false);
    }
    let boards: Vec<&BoardRows> = set_up.iter().map(|i| &boards[*i]).collect();
    // Who each board's default and small jobs are today, and the most common ones for all boards.
    let rank = |ai: &&'static str| PROVIDER_IDS.iter().position(|p| p == ai).unwrap_or(0);
    let start: Vec<&'static str> = boards.iter().map(|b| start_ai(&b.profile, used, &u.ready)).collect();
    let small: Vec<&'static str> = boards.iter().map(|b| board_pick(Some(&b.profile), HELPER_AI)).collect();
    let global = Who::new(team.level_presets(None), None, None);
    let named = |w: &Who, ai: &str| w.of_ai(ai).map(name_of);
    let saved = read_object_strict(&team.dir.root.join(TEAMMATES_FILE))?.unwrap_or_default();
    let all_default = saved.get("default").and_then(Value::as_str).map(str::to_string).or_else(|| named(&global, most_common(&start, rank)?));
    let saved_jobs = saved.get("jobs").and_then(Value::as_object).cloned().unwrap_or_default();
    // Nobody picked it: never a teammate on Gemini or Grok (`provider::ONLY_WHEN_PICKED`; Codex keeps what the move gave it).
    let fits = |n: &String| global.choice(n).is_some_and(|r| !matches!(super::jobs::ai_of_row(r), GEMINI | GROK));
    let all_job = |k: &str, ai: Option<&str>| saved_jobs.get(k).and_then(Value::as_str).map(str::to_string).or_else(|| named(&global, ai?)).or_else(|| all_default.clone().filter(fits));
    let all_alerts = all_job("alerts", Some(CLAUDE));
    let all_small = all_job("small", most_common(&small, rank));
    for ((b, start), small) in boards.iter().zip(&start).zip(&small) {
        let who = team.who_saved(&b.slug);
        ctx.keep_if_changed(&b.slug, |p| {
            if !some_text(p, DEFAULT_KEY)
                && let Some(n) = named(&who, start)
                && Some(&n) != all_default.as_ref()
            {
                p.insert(DEFAULT_KEY.into(), Value::from(n));
            }
            // A board on a Mac without Claude had no AI that could start its tickets: it starts on the one there is.
            if *start != board_ai(p) && !some_text(p, "provider") {
                p.insert("provider".into(), Value::from(*start));
            }
            if p.get(JOBS_KEY).is_none()
                && let Some(r) = who.of_ai(small)
                && Some(&name_of(r)) != all_small.as_ref()
            {
                set_board_job(p, "small", r);
            }
        })?;
        if !after(&Step::Settings(b.slug.clone())) {
            return Ok(false);
        }
    }
    if let Some(d) = all_default {
        let fill = |m: &mut Map<String, Value>| {
            m.entry("default").or_insert(Value::from(d.clone()));
            let jobs = m.entry("jobs").or_insert_with(|| json!({}));
            if let Value::Object(jobs) = jobs {
                for (k, v) in [("alerts", &all_alerts), ("small", &all_small)] {
                    if let Some(v) = v {
                        jobs.entry(k).or_insert(Value::from(v.clone()));
                    }
                }
            }
        };
        let mut next = saved.clone();
        fill(&mut next);
        if next != saved {
            ctx.keep(&team.dir.root.join(TEAMMATES_FILE))?;
            team.patch_global(fill).map_err(|f| f.message)?;
        }
    }
    Ok(after(&Step::Defaults))
}

impl Ctx<'_> {
    /// Changes a board's `profile.json` when `f` changes anything, its old version kept first.
    fn keep_if_changed(&self, slug: &str, f: impl Fn(&mut Map<String, Value>)) -> Result<(), String> {
        let file = self.team.level_file(Some(slug), "profile.json");
        let before = read_object_strict(&file)?.unwrap_or_default();
        let mut next = before.clone();
        f(&mut next);
        if next == before {
            return Ok(());
        }
        self.keep(&file)?;
        self.team.patch_board(slug, |p, _| f(p)).map_err(|e| e.message)
    }
}

/// Whether the move is done for every board (tests and the log).
pub fn done(root: &Path) -> bool {
    matches!(read_object_strict(&root.join(MOVED_FILE)), Ok(Some(m)) if m.get("left").and_then(Value::as_array).is_none_or(Vec::is_empty))
}

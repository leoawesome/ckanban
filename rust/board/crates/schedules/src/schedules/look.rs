//! Look around in "Decide and do" (`team::look`): each teammate that has it on gets one quiet schedule, `look<bot>`, kept in
//! step with its settings at every tick. The rounds are that schedule's runs, so history, the one catch-up after sleep and
//! the skip while one still runs are the schedules' own. These schedules stand in no list (`Files::list_schedules` leaves
//! them out): change Look around in its window or through bot_routines.
//!
//! Before a round with an empty instruction box starts, `changed` looks whether any ticket or the folder changed since the
//! last one; if not, no AI starts.

use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use super::files::Obj;
use super::{Schedules, now_iso, obj, st};
use crate::prompts::look as words;
use crate::quickchat::service::routines::LookRounds;
use crate::team::bots::Store;
use crate::team::look::{self, Look};

/// How many files of a folder without version history are looked at for a change.
const FILES_MAX: usize = 2000;

/// The board whose folder a round without a home board works in (the Chat page's), set by board mode.
pub type Fallback = std::sync::Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// Whether a schedule is a Look around one.
pub fn is_look(s: &Obj) -> bool {
    s.get(look::SCHEDULE).is_some_and(Value::is_string)
}

impl Schedules {
    pub fn set_look_fallback(&self, f: Fallback) {
        let _ = self.look_fallback.set(f);
    }

    /// The board whose card a round gets: the home board, else the Chat page's, else the first one in the chosen place.
    fn look_board(&self, l: &Look) -> Option<String> {
        let there = |s: &String| self.files.board(s).is_some();
        l.home
            .clone()
            .filter(there)
            .or_else(|| self.look_fallback.get().and_then(|f| f()).filter(there))
            .or_else(|| self.files.boards().into_iter().map(|(s, _)| s).next())
    }

    fn board_label(&self, slug: &str) -> String {
        self.files.board(slug).map(|p| st(&p, "name").to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| slug.into())
    }

    /// The teammate's round that still works, or rests at a usage limit: its board and ticket.
    fn look_going(&self, bot: &str) -> Option<(String, String)> {
        let id = look::schedule_id(bot);
        // A schedule file per board at most; only the boards that have one are looked at.
        self.files.boards().into_iter().filter(|(slug, _)| self.files.dir.schedule(slug, &id).is_some_and(|f| f.exists())).find_map(|(slug, _)| Some((slug.clone(), self.unfinished_ticket(&slug, &id)?)))
    }

    /// Writes the teammate's schedule as its settings say (`l`: None for one that is gone or hidden). True: the
    /// permission it ran on before has ended. Holds `fire_lock`.
    fn look_step(&self, bot: &str, l: Option<&Look>) -> bool {
        let _g = self.fire_lock.lock();
        let id = look::schedule_id(bot);
        let on = l.filter(|l| l.on && l.act);
        let at = on.filter(|l| l.stuck().is_none()).and_then(|l| self.look_board(l));
        let mut ended = false;
        let place = on.map(|l| if l.all_boards { "all" } else { l.home.as_deref().unwrap_or("") }).unwrap_or("").to_string();
        for (slug, _) in self.files.boards() {
            let Some(mut old) = self.files.dir.schedule(&slug, &id).filter(|f| f.exists()).and_then(|_| self.files.get_schedule(&slug, &id)) else { continue };
            ended |= !st(&old, "since").is_empty() && (on.is_none_or(|l| l.since != st(&old, "since")) || st(&old, "lookPlace") != place);
            if at.as_ref() == Some(&slug) {
                continue;
            }
            // Kept but switched off: a round that still runs ends by it.
            if old.get("enabled") == Some(&Value::Bool(true)) || !st(&old, "since").is_empty() {
                old.insert("enabled".into(), false.into());
                old.insert("nextRunAt".into(), Value::Null);
                old.insert("since".into(), "".into());
                self.look_save(&slug, &old);
            }
        }
        let (Some(l), Some(slug)) = (on, at) else { return ended };
        let old = self.files.get_schedule(&slug, &id);
        let cron = l.cron();
        let want = json!({
            "name": "Look around", "title": "Look around {date} {time}", "cron": cron, "mode": "auto", "body": words::round_body(l, &self.board_label(l.home.as_deref().unwrap_or(&slug))),
            "enabled": true, "skipIfRunning": true, "tags": ["look-around"], "quiet": true, "teammate": bot, "since": l.since, look::SCHEDULE: bot, "lookPlace": place,
        });
        let same = old.as_ref().is_some_and(|o| want.as_object().unwrap().iter().all(|(k, v)| o.get(k) == Some(v)));
        if same {
            return ended;
        }
        let keep_slot = old.as_ref().is_some_and(|o| o.get("enabled") == Some(&Value::Bool(true)) && st(o, "cron") == cron && crate::runs::js::truthy(o.get("nextRunAt")));
        let mut s = old.unwrap_or_else(|| obj(json!({ "id": id, "createdAt": now_iso(), "lastFiredAt": null, "lastError": null, "nextRunAt": null })));
        s.extend(obj(want));
        s.insert("updatedAt".into(), now_iso().into());
        if !keep_slot {
            s.insert("nextRunAt".into(), self.next_run_at(&cron).map(Value::from).unwrap_or(Value::Null));
        }
        self.look_save(&slug, &s);
        ended
    }

    fn look_save(&self, slug: &str, s: &Obj) {
        if let Err(e) = self.files.save_schedule(slug, s) {
            eprintln!("[look around] can't save {slug}/{}: {e}", st(s, "id"));
        }
    }

    /// The timer's part: every teammate's schedule in step, and the due rounds started. A few small files per teammate.
    pub fn tick_look(&self) {
        let root = &self.d.root;
        let Ok(roster) = Store::new(root).list(None) else { return };
        let mut bots: Vec<String> = roster.bots.into_iter().map(|b| b.id).collect();
        // Schedules of teammates that were hidden or deleted since.
        for (slug, _) in self.files.boards() {
            bots.extend(self.files.look_schedules(&slug).iter().map(|s| st(s, look::SCHEDULE).to_string()));
        }
        bots.sort_unstable();
        bots.dedup();
        for bot in bots {
            let l = look::of(root, &bot);
            self.look_sync(&bot, l.as_ref());
            if let Some(l) = l.filter(|l| l.on && l.act && l.stuck().is_none()) {
                self.look_due(&bot, &l);
            }
        }
    }

    fn look_sync(&self, bot: &str, l: Option<&Look>) {
        if self.look_step(bot, l) {
            self.d.runs.look_stopped(bot, self.look_going(bot));
        }
    }

    /// Starts the teammate's round when its time came; one round however many times were missed.
    fn look_due(&self, bot: &str, l: &Look) {
        let Some(slug) = self.look_board(l) else { return };
        let id = look::schedule_id(bot);
        let (due, now) = {
            let _g = self.fire_lock.lock();
            let Some(mut s) = self.files.get_schedule(&slug, &id) else { return };
            let (due, now) = (crate::runloop::followup::iso_ms(st(&s, "nextRunAt")), self.now());
            if due.is_nan() || due > now || self.d.runs.closing(&slug) {
                return;
            }
            // Moved on first: a crash or an error in this round never repeats it at every tick.
            s.insert("nextRunAt".into(), self.next_run_at(st(&s, "cron")).map(Value::from).unwrap_or(Value::Null));
            if let Err(e) = self.files.save_schedule(&slug, &s) {
                eprintln!("[look around] can't save {slug}/{id}: {e}");
                return;
            }
            (due, now)
        };
        if self.look_going(bot).is_some() || look::suggesting(&self.d.root, bot) {
            self.look_skipped(bot, "The last round is still working.");
            return;
        }
        // Outside the lock: it may ask git.
        let seen = look::seen(&self.d.root, bot);
        let print = self.look_print(l);
        if l.instructions.is_empty() && !self.changed(bot, l, &seen, &print) {
            self.look_skipped(bot, "No ticket and no file changed since the last round.");
            return;
        }
        let trigger = if now - due > super::scheduler::MISSED_AFTER_MS { "missed" } else { "schedule" };
        let _ = self.look_fire(bot, &slug, trigger, due, &print, None);
    }

    fn look_skipped(&self, bot: &str, why: &str) {
        look::log(&self.d.root, bot, &json!({ "at": now_iso(), "mode": "act", "kind": "skipped", "title": "Skipped", "text": why }));
    }

    fn look_fire(&self, bot: &str, slug: &str, trigger: &str, due: f64, print: &str, chain: Option<Value>) -> Result<(), String> {
        let at = now_iso();
        let fired = {
            let _naming = self.d.tickets.team().map(|t| t.naming());
            let _g = self.fire_lock.lock();
            let s = self.files.get_schedule(slug, &look::schedule_id(bot)).ok_or("Look around is off")?;
            self.fire(slug, &s, trigger, due, None, chain)
        };
        if st(&obj(fired.clone()), "kind") == "fired" {
            if let Err(e) = look::set_seen(&self.d.root, bot, &format!("{at} {print}")) {
                eprintln!("[look around] {bot}: {e}");
            }
            return Ok(());
        }
        let why = match fired["kind"].as_str() {
            Some("skipped") => "The last round is still working.".to_string(),
            _ => fired["message"].as_str().unwrap_or("It could not start.").to_string(),
        };
        look::log(&self.d.root, bot, &json!({ "at": at, "mode": "act", "kind": "error", "title": "Couldn't start", "text": self.d.tickets.masked(&why) }));
        Err(why)
    }

    /// What a round's ticket carries: the mark that the permission is held against. Err: Decide and do is off by now.
    pub(super) fn look_mark(&self, s: &Obj) -> Result<Option<Value>, String> {
        let Some(bot) = s.get(look::SCHEDULE).and_then(Value::as_str) else { return Ok(None) };
        let l = look::of(&self.d.root, bot).filter(|l| l.on && l.act).ok_or("Look around is off")?;
        Ok(Some(json!({ "bot": bot, "since": l.since })))
    }

    /// The folders in the chosen place as they are now, in one short text.
    fn look_print(&self, l: &Look) -> String {
        let folders: Vec<String> = self.look_boards(l).iter().filter_map(|b| self.files.board(b)).map(|p| folder_print(Path::new(st(&p, "path")))).collect();
        super::sha256::hex(folders.join("\n").as_bytes())
    }

    fn look_boards(&self, l: &Look) -> Vec<String> {
        self.files.dir.list_profiles().unwrap_or_default().iter().filter(|p| p.of_teammate().is_none()).filter_map(|p| p.slug()).filter(|s| l.covers(s)).map(str::to_string).collect()
    }

    /// Something for a round to look at since the last one (`seen`: when it started and what the folders were). A round's
    /// own card doesn't count; work the rounds started counts only once it needs somebody again. Reads only the ticket
    /// index in memory.
    fn changed(&self, bot: &str, l: &Look, seen: &str, print: &str) -> bool {
        let Some((at, was)) = seen.split_once(' ') else { return true };
        if was != print {
            return true;
        }
        let started = look::started(&self.d.root, bot);
        let mine: std::collections::HashSet<(&str, &str)> = started.iter().filter(|r| r["how"] != "created").filter_map(|r| Some((r["board"].as_str()?, r["id"].as_str()?))).collect();
        self.look_boards(l).iter().any(|slug| {
            self.d.tickets.list(slug).tickets.iter().any(|t| {
                t.updated_at.as_str() > at
                    && !t.is(look::ROUND)
                    && (!mine.contains(&(slug.as_str(), t.id.as_str())) || t.status == "backlog" || matches!(t.s("outcome"), Some("needs_input" | "blocked" | "failed")))
            })
        })
    }
}

/// A folder in one line: its last commit and what isn't committed, or for a plain folder its files' newest change.
fn folder_print(dir: &Path) -> String {
    let git = |args: &[&str]| {
        let out = Command::new(crate::git::cmd::git_bin()).arg("--no-optional-locks").args(args).current_dir(dir).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    };
    if dir.join(".git").exists()
        && let Some(status) = git(&["status", "--porcelain"])
    {
        return format!("{} {}", git(&["rev-parse", "HEAD"]).unwrap_or_default().trim(), super::sha256::hex(status.as_bytes()));
    }
    // A plain folder can hold anything: only the first `FILES_MAX` files are looked at, so a change deep in a bigger one
    // may be missed. With instructions in the box a round runs anyway.
    let (mut newest, mut count, mut dirs) = (0u128, 0usize, vec![dir.to_path_buf()]);
    while let Some(d) = dirs.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') || matches!(name.as_ref(), "node_modules" | "target" | "dist") {
                continue;
            }
            if count >= FILES_MAX {
                return format!("{newest} {count}");
            }
            count += 1;
            let Ok(m) = e.metadata() else { continue };
            if m.is_dir() {
                dirs.push(e.path());
            }
            let at = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis());
            newest = newest.max(at);
        }
    }
    format!("{newest} {count}")
}

impl LookRounds for Schedules {
    fn changed(&self, bot: &str) {
        self.look_sync(bot, look::of(&self.d.root, bot).as_ref());
    }

    fn run_now(&self, bot: &str, chain: Option<Value>) -> Result<(), String> {
        let l = look::of(&self.d.root, bot).filter(|l| l.on && l.act).ok_or("Look around is off")?;
        self.look_sync(bot, Some(&l));
        if self.look_going(bot).is_some() || look::suggesting(&self.d.root, bot) {
            return Err("It is looking around already".into());
        }
        let slug = self.look_board(&l).ok_or("No board to look at")?;
        let print = self.look_print(&l);
        self.look_fire(bot, &slug, "manual", self.now(), &print, chain)
    }

    fn running(&self, bot: &str) -> Option<(String, String)> {
        self.look_going(bot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_folder_shows_a_new_file() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.txt"), "1").unwrap();
        let before = folder_print(d.path());
        assert_eq!(before, folder_print(d.path()));
        std::fs::write(d.path().join("b.txt"), "1").unwrap();
        assert_ne!(before, folder_print(d.path()));
    }
}

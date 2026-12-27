//! Clears the working files Claude Code leaves behind for finished tickets. Claude Code keeps a folder for every
//! session, `<system temp>/claude-<user id>/<folder path with dashes>/<session id>/` (`scratchpad`, `tasks`), and never
//! removes it: trial copies, builds and packages there grew to tens of GB. This is another place than the temp folder
//! the board gives each run (`runs/run_temp.rs`).
//!
//! Whose folder it is: only the session id counts, never the dashed name. The board's index names the tickets that
//! recorded it (`BoardOps::session_owners`: a ticket's session, its earlier ones, its visitors' and its meetings'
//! helpers). A folder is looked at only when every owner is a ticket that is Done and waits for nothing (no follow-up,
//! no Tracking only). One nobody knows, or that a chat or an unfinished ticket has too, stays.
//!
//! What goes, counted from when the ticket last became Done (`doneAt`; the latest of several owners):
//! - After `BULKY_AFTER_MS` (at once with Free up space), what can be made again (`find_bulky`): installed packages and
//!   caches by their folder's name (`node_modules` only with a package manager's mark in it: some projects keep code of
//!   their own there), build output by the `CACHEDIR.TAG` cargo and other tools put in it, and code copies
//!   that hold nobody's work (`is_clean_copy`). Inside a copy that isn't clean, only packages and build output that git
//!   ignores and tracks no file in. When git can't say, nothing in that copy. A code copy with work in it keeps the
//!   package or build folder around it too (`holds_no_work`).
//! - After `REST_AFTER_MS`, the session's whole folder.
//!
//! In use: one look at all processes (`sessions_in_use`) finds every session id in their open files, arguments and
//! settings; a folder of one of those stays. The look is shared by a pass and taken again when it is older than
//! `LOOK_FRESH` right before a removal. When it fails, nothing is removed. No program is ever stopped.
//!
//! Right before removing, with the owners' session locks held (a run starting now waits), the owners are read again:
//! the same tickets, still Done since the same moment, nothing of them running. Links are never followed. It follows
//! `dryrun::deletes_on()`: with deletes off it only reports (job `work-files`).
//!
//! When: hourly for at most `HOURLY_TICKETS` tickets with something to look at (`trim::run_forever`) and in Free up
//! space (`trim::free_up`), one ticket at a time on the blocking pool. A folder whose bulky files are gone isn't walked
//! again until the rest is due (`Settled`).

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::build_free::size_words;
use super::landing::Git;
use super::trim::{DEPENDENCY_DIRS, Trimmed, remove_dirs, tree_size};
use crate::dryrun;

/// How long a ticket stays Done before what can be made again goes (1 day; Free up space doesn't wait).
pub const BULKY_AFTER_MS: f64 = 86_400_000.0;
/// How long before everything else goes (14 days, with Free up space too).
pub const REST_AFTER_MS: f64 = 14.0 * 86_400_000.0;
/// Tickets the hourly pass removes something of at most; the rest wait for the next hour. Ones with nothing to remove
/// don't count, or after each restart the oldest would take every place.
pub const HOURLY_TICKETS: usize = 25;
/// Where Claude Code's folder is instead (tests).
pub const ROOT_ENV: &str = "CKANBAN_CLAUDE_TEMP_ROOT";
/// A look at the processes older than this is taken again before a removal.
const LOOK_FRESH: Duration = Duration::from_secs(60);
/// How long the look may take before it counts as failed.
const LOOK_LIMIT: Duration = Duration::from_secs(90);
/// What a cache folder's `CACHEDIR.TAG` starts with (bford.info/cachedir).
const CACHE_TAG: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";
/// A copy with more commits to check than this isn't checked: it counts as holding work.
const MOST_TIPS: usize = 2000;
/// How long one git question may take; no answer by then counts as "can't tell".
const GIT_LIMIT: Duration = Duration::from_secs(120);
/// An hourly pass stops taking new tickets after this long.
const HOURLY_TIME: Duration = Duration::from_secs(600);
/// What git keeps in a copy's git folder while a rebase, merge or the like is paused: unsaved changes can be put aside
/// there without `git status` showing them. And a linked copy's lock.
const PAUSED: [&str; 10] = [
    "rebase-merge", "rebase-apply", "sequencer", "MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "BISECT_START", "locked",
];

/// Who recorded a Claude session.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionOwner {
    pub session: String,
    pub slug: String,
    /// None: a chat, or a meeting whose ticket is gone.
    pub ticket: Option<String>,
    /// Since when the ticket is finished (`done_since`); None: it isn't.
    pub done_at: Option<f64>,
}

/// When a ticket last became Done (ms). None: it isn't Done, or it still waits for something (a follow-up, Tracking
/// only), or it has no date.
pub fn done_since(t: &Map<String, Value>) -> Option<f64> {
    let st = |k: &str| t.get(k).and_then(Value::as_str).filter(|x| !x.is_empty());
    let on = |k: &str| ckanban_core::jsnum::truthy(t.get(k));
    if st("status") != Some("done") || on("followUp") || on("tracking") {
        return None;
    }
    st("doneAt").or_else(|| st("updatedAt")).and_then(ckanban_core::time::parse_date)
}

/// The session ids that a process uses; None when that can't be told. Tests give their own.
pub type Look = Arc<dyn Fn() -> Option<HashSet<String>> + Send + Sync>;

/// What this module keeps on the board's `Git`.
pub struct WorkFiles {
    /// Claude Code's folder; None: this server leaves it alone.
    pub root: Option<PathBuf>,
    pub look: Option<Look>,
    /// Where files don't last: a repo in one of these doesn't count as somewhere else.
    pub temps: Vec<PathBuf>,
    /// Folders whose bulky files are gone, and the `done_at` that was for.
    settled: HashMap<PathBuf, f64>,
}

impl WorkFiles {
    pub fn new(data: &Path) -> WorkFiles {
        WorkFiles { root: default_root(data), look: None, temps: temp_folders(), settled: HashMap::new() }
    }
}

fn resolved(p: &Path) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// The system's temp folders.
fn temp_folders() -> Vec<PathBuf> {
    ["/tmp", "/var/tmp", "/var/folders"].iter().map(PathBuf::from).chain([std::env::temp_dir()]).map(|p| resolved(&p)).collect()
}

/// `<system temp>/claude-<user id>`. A server whose data folder is itself in a temp folder is a trial one, maybe on a
/// copy of the real board's tickets: it never touches the real folder.
fn default_root(data: &Path) -> Option<PathBuf> {
    if let Some(r) = std::env::var_os(ROOT_ENV).filter(|r| !r.is_empty()) {
        return Some(PathBuf::from(r));
    }
    let data = resolved(data);
    if temp_folders().iter().any(|t| data.starts_with(t)) {
        return None;
    }
    Some(resolved(Path::new("/tmp")).join(format!("claude-{}", unsafe { libc::geteuid() })))
}

static UUID: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}").unwrap());

fn is_session_id(name: &str) -> bool {
    name.len() == 36 && UUID.is_match(name.as_bytes())
}

fn real_dir(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())
}

/// The real folders in `dir` (links are left out).
fn dirs_in(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(dir) else { return Vec::new() };
    rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.path()).collect()
}

/// Every session's folders under Claude Code's folder, which must be a real one of this user's.
fn session_folders(root: &Path) -> HashMap<String, Vec<PathBuf>> {
    let mut out: HashMap<String, Vec<PathBuf>> = HashMap::new();
    if !fs::symlink_metadata(root).is_ok_and(|m| m.is_dir() && m.uid() == unsafe { libc::geteuid() }) {
        return out;
    }
    for d in dirs_in(root).iter().flat_map(|p| dirs_in(p)) {
        if let Some(sid) = d.file_name().and_then(|n| n.to_str()).filter(|n| is_session_id(n)) {
            out.entry(sid.to_string()).or_default().push(d.clone());
        }
    }
    out
}

/// One finished ticket (or several that share a session) and its sessions' folders that are due.
#[derive(Debug, Clone, PartialEq)]
struct Due {
    /// (board, ticket, done at), sorted.
    owners: Vec<(String, String, f64)>,
    sessions: Vec<String>,
    folders: Vec<PathBuf>,
    /// The latest `done_at` of the owners.
    done_at: f64,
    /// The whole folder is due, not only what can be made again.
    whole: bool,
}

/// The finished tickets that own `session`, sorted; None unless every owner is one.
fn finished(owners: &[&SessionOwner]) -> Option<Vec<(String, String, f64)>> {
    let mut out = owners.iter().map(|o| Some((o.slug.clone(), o.ticket.clone()?, o.done_at?))).collect::<Option<Vec<_>>>()?;
    out.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    out.dedup();
    (!out.is_empty()).then_some(out)
}

fn by_session(owners: &[SessionOwner]) -> HashMap<&str, Vec<&SessionOwner>> {
    let mut m: HashMap<&str, Vec<&SessionOwner>> = HashMap::new();
    for o in owners {
        m.entry(&o.session).or_default().push(o);
    }
    m
}

/// What is due now, the longest finished first.
fn due(folders: &HashMap<String, Vec<PathBuf>>, owners: &[SessionOwner], now: f64, bulky_after: f64, settled: &HashMap<PathBuf, f64>) -> Vec<Due> {
    let mut groups: HashMap<Vec<(String, String)>, Due> = HashMap::new();
    for (sid, own) in by_session(owners) {
        let (Some(dirs), Some(own)) = (folders.get(sid), finished(&own)) else { continue };
        let done_at = own.iter().map(|o| o.2).fold(f64::MIN, f64::max);
        let whole = now - done_at >= REST_AFTER_MS;
        if !whole && now - done_at < bulky_after {
            continue;
        }
        let dirs: Vec<PathBuf> = dirs.iter().filter(|d| whole || settled.get(*d) != Some(&done_at)).cloned().collect();
        if dirs.is_empty() {
            continue;
        }
        let key = own.iter().map(|o| (o.0.clone(), o.1.clone())).collect();
        let g = groups.entry(key).or_insert_with(|| Due { owners: own, sessions: Vec::new(), folders: Vec::new(), done_at, whole });
        g.sessions.push(sid.to_string());
        g.folders.extend(dirs);
    }
    let mut out: Vec<Due> = groups.into_values().collect();
    for d in &mut out {
        d.folders.sort();
    }
    out.sort_by(|a, b| a.done_at.total_cmp(&b.done_at).then_with(|| a.folders.cmp(&b.folders)));
    out
}

// ---------- which programs use what ----------

/// Every session id in the open files, arguments and settings (environment) of the processes this user can see. None
/// when they can't be listed. The text can hold secrets: only the ids are kept.
async fn sessions_in_use() -> Option<HashSet<String>> {
    if cfg!(target_os = "linux") {
        return tokio::task::spawn_blocking(|| in_use_linux(Path::new("/proc"))).await.ok()?;
    }
    let me = std::process::id().to_string();
    let run = |cmd: &'static str, args: &'static [&'static str]| async move {
        let mut c = tokio::process::Command::new(cmd);
        c.args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        // Both can exit 1 when a process ended or couldn't be read; what they printed still counts.
        // One that was killed didn't get to the end.
        tokio::time::timeout(LOOK_LIMIT, c.output()).await.ok()?.ok().filter(|o| o.status.code().is_some()).map(|o| o.stdout)
    };
    let (files, args) = tokio::join!(run("/usr/sbin/lsof", &["-w", "-n", "-P", "-Fpn"]), run("/bin/ps", &["axwwE", "-o", "pid=,command="]));
    let (files, args) = (files?, args?);
    // A list without this very process isn't one to trust.
    let line = |out: &[u8], ok: &dyn Fn(&[u8]) -> bool| out.split(|b| *b == b'\n').any(ok);
    let listed = line(&files, &|l| l.strip_prefix(b"p") == Some(me.as_bytes()))
        && line(&args, &|l| l.trim_ascii_start().strip_prefix(me.as_bytes()).is_some_and(|r| r.first() == Some(&b' ')));
    listed.then(|| ids_in(&files).chain(ids_in(&args)).collect())
}

fn ids_in(text: &[u8]) -> impl Iterator<Item = String> + '_ {
    UUID.find_iter(text).map(|m| String::from_utf8_lossy(m.as_bytes()).into_owned())
}

/// The same from `/proc` (a minimal Linux has no `lsof`).
fn in_use_linux(proc: &Path) -> Option<HashSet<String>> {
    let mut out = HashSet::new();
    let mut me = false;
    for e in fs::read_dir(proc).ok()? {
        let p = e.ok()?.path();
        let Some(pid) = p.file_name().and_then(|n| n.to_str()).and_then(|n| n.parse::<u32>().ok()) else { continue };
        for f in ["cmdline", "environ", "maps"] {
            let mut text = Vec::new();
            // A process that ended, or another user's: nothing to read, as with lsof.
            if fs::File::open(p.join(f)).and_then(|mut f| f.read_to_end(&mut text)).is_ok() {
                me |= pid == std::process::id();
                out.extend(ids_in(&text));
            }
        }
        let fds = fs::read_dir(p.join("fd")).into_iter().flatten().flatten().map(|e| e.path());
        for l in [p.join("cwd"), p.join("exe")].into_iter().chain(fds) {
            if let Ok(t) = fs::read_link(l) {
                out.extend(ids_in(t.as_os_str().as_bytes()));
            }
        }
    }
    me.then_some(out)
}

// ---------- what can be made again ----------

/// `git <args>` in `dir`, never in a repo above it; its output, None when it fails. Looking changes nothing: no locks,
/// no hooks, no file watcher.
fn git_out(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    git_said(dir, args).map(|(out, _)| out)
}

/// `git_out` with what git warned about.
fn git_said(dir: &Path, args: &[&str]) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut child = git_cmd(dir, args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    fn read(mut from: impl Read + Send + 'static) -> std::thread::JoinHandle<Option<Vec<u8>>> {
        std::thread::spawn(move || {
            let mut all = Vec::new();
            from.read_to_end(&mut all).ok().map(|_| all)
        })
    }
    let (out, err) = (read(child.stdout.take()?), read(child.stderr.take()?));
    let started = Instant::now();
    let mut nap = Duration::from_millis(1);
    let status = loop {
        if let Some(s) = child.try_wait().ok()? {
            break s;
        }
        if started.elapsed() > GIT_LIMIT {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(nap);
        nap = (nap * 2).min(Duration::from_millis(50));
    };
    let (out, err) = (out.join().ok()??, err.join().ok()??);
    status.success().then_some((out, err))
}

fn git_cmd(dir: &Path, args: &[&str]) -> std::process::Command {
    let mut c = std::process::Command::new(super::cmd::git_bin());
    c.args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.ignoreStat=false"]).args(args).current_dir(dir).stderr(Stdio::null());
    for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"] {
        c.env_remove(k);
    }
    // Never fetches what a partial copy lacks, never asks for a password.
    c.env("GIT_NO_LAZY_FETCH", "1").env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C");
    c.env("GIT_OPTIONAL_LOCKS", "0").env("GIT_LITERAL_PATHSPECS", "1").env("GIT_CEILING_DIRECTORIES", dir.parent().unwrap_or(dir));
    c
}

fn text(out: Vec<u8>) -> String {
    String::from_utf8_lossy(&out).trim().to_string()
}

/// A folder whose name or own marker says it can be made again.
fn is_bulky(dir: &Path) -> bool {
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let file = |n: &str| fs::symlink_metadata(dir.join(n)).is_ok_and(|m| m.is_file());
    if name == "node_modules" {
        // Some projects keep code of their own under this name (a Lambda layer), so a package manager's mark must be in it.
        return [".package-lock.json", ".yarn-integrity", ".modules.yaml"].iter().any(|n| file(n)) || real_dir(&dir.join(".bin"));
    }
    if DEPENDENCY_DIRS.contains(&name) {
        return !matches!(name, "venv" | ".venv") || file("pyvenv.cfg");
    }
    if !file("CACHEDIR.TAG") {
        return false;
    }
    let mut head = vec![0; CACHE_TAG.len()];
    fs::File::open(dir.join("CACHEDIR.TAG")).and_then(|mut f| f.read_exact(&mut head)).is_ok() && head == CACHE_TAG
}

/// Where the `.git` file of a linked copy points; None for a normal repo.
fn linked_to(copy: &Path) -> Option<PathBuf> {
    let dot = copy.join(".git");
    if !fs::symlink_metadata(&dot).ok()?.is_file() {
        return None;
    }
    let to = fs::read_to_string(&dot).ok()?;
    Some(copy.join(to.strip_prefix("gitdir:")?.trim()))
}

/// Every repo in `dir` (itself too) is a clean copy. A repo without files of its own (a stand-in for a server) and a
/// folder that can't be read count as work.
fn holds_no_work(dir: &Path, temps: &[PathBuf]) -> bool {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        if fs::symlink_metadata(d.join(".git")).is_ok() {
            if !is_clean_copy(&d, temps) {
                return false;
            }
            continue;
        }
        if fs::read_dir(&d).is_err() || (real_dir(&d.join("objects")) && real_dir(&d.join("refs")) && fs::symlink_metadata(d.join("HEAD")).is_ok()) {
            return false;
        }
        stack.extend(dirs_in(&d));
    }
    true
}

/// The code copy `dir` holds nobody's work: no changed, new or hidden file (only packages and build output besides what
/// is committed), no stash, nothing paused, no other copy or repo inside it, and every commit it has is also in the repo
/// it is linked to, on its server, or in the local repo it was cloned from. `temps`: what lies in these folders doesn't
/// count as somewhere else. Anything that can't be checked: false.
///
/// One gap: for a server the copy's own record of it counts (what it fetched or pushed). Nobody asks the server, so a
/// commit removed there since isn't noticed.
fn is_clean_copy(dir: &Path, temps: &[PathBuf]) -> bool {
    clean_copy(dir, temps).unwrap_or(false)
}

fn clean_copy(dir: &Path, temps: &[PathBuf]) -> Option<bool> {
    let real = fs::canonicalize(dir).ok()?;
    let temps: Vec<PathBuf> = temps.iter().map(|t| resolved(t)).collect();
    let in_temp = |p: &Path| temps.iter().any(|t| p.starts_with(t));
    let path = |args: &[&str]| -> Option<PathBuf> { fs::canonicalize(dir.join(text(git_out(dir, args)?))).ok() };
    if path(&["rev-parse", "--show-toplevel"])? != real {
        return Some(false);
    }
    let git_dir = path(&["rev-parse", "--git-dir"])?;
    let common = path(&["rev-parse", "--git-common-dir"])?;
    let linked = git_dir != common;
    let empty = |d: &Path| match fs::read_dir(d) {
        Ok(mut r) => r.next().is_none(),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    };
    if !empty(&git_dir.join("modules")) || (!linked && !empty(&common.join("worktrees"))) || (linked && in_temp(&common)) {
        return Some(false);
    }
    if PAUSED.iter().any(|f| fs::symlink_metadata(git_dir.join(f)).is_ok()) {
        return Some(false);
    }
    // Changed and new files; ignored ones too, unless they are packages or build output.
    let (files, warned) = git_said(dir, &["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=traditional"])?;
    // A folder git couldn't read is only a warning.
    if !warned.is_empty() {
        return Some(false);
    }
    for e in files.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let Some(p) = e.strip_prefix(b"!! ") else { return Some(false) };
        let p = dir.join(std::ffi::OsStr::from_bytes(p.strip_suffix(b"/")?));
        if !real_dir(&p) || !is_bulky(&p) || !holds_no_work(&p, &temps) {
            return Some(false);
        }
    }
    // Files git was told not to look at (lowercase or `S`), and other repos recorded inside this one.
    for f in git_out(dir, &["ls-files", "-v", "-s", "-z"])?.split(|b| *b == 0).filter(|f| !f.is_empty()) {
        if f[0].is_ascii_lowercase() || f[0] == b'S' || f.get(2..8) == Some(b"160000") {
            return Some(false);
        }
    }
    let lines = |args: &[&str]| -> Option<Vec<String>> { Some(text(git_out(dir, args)?).lines().map(str::to_string).collect()) };
    let mut tips = lines(&["rev-parse", "--verify", "HEAD^{commit}"])?;
    if linked {
        tips.extend(lines(&["log", "-g", "--format=%H", "HEAD", "--"])?);
    } else {
        if !lines(&["for-each-ref", "refs/stash"])?.is_empty() {
            return Some(false);
        }
        tips.extend(lines(&["rev-list", "--no-walk", "--all", "--reflog"])?);
        // Commits on no branch and in no history, e.g. of a side copy that is gone.
        let lost = lines(&["fsck", "--no-reflogs", "--connectivity-only", "--dangling", "--no-progress"])?;
        tips.extend(lost.iter().filter_map(|l| l.strip_prefix("dangling commit ")).map(str::to_string));
    }
    tips.sort();
    tips.dedup();
    if tips.len() > MOST_TIPS {
        return Some(false);
    }
    // Every commit is reachable in the repo at `at` from these refs. A commit it doesn't have is an error there.
    let has_all = |at: &Path, refs: &[&str]| {
        let args: Vec<&str> = ["rev-list", "-n1"].into_iter().chain(tips.iter().map(String::as_str)).chain(["--not"]).chain(refs.iter().copied()).collect();
        git_out(at, &args).is_some_and(|o| o.is_empty())
    };
    const KEPT: [&str; 3] = ["--branches", "--tags", "--remotes"];
    if linked {
        return Some(has_all(dir, &KEPT));
    }
    // Cloned from a folder and pointed at a server later: its record of the server is that folder's.
    let from_folder = lines(&["log", "-g", "--format=%gs", "HEAD", "--"])?.iter().any(|l| l.strip_prefix("clone: from ").is_some_and(|u| local_path(dir, u).is_some()));
    for r in lines(&["remote"])? {
        let Some(url) = git_out(dir, &["remote", "get-url", &r]).map(text) else { continue };
        let ok = match local_path(dir, &url) {
            // On a server: what was fetched from it or pushed to it.
            None => !from_folder && has_all(dir, &[&format!("--remotes={r}")]),
            Some(p) => fs::canonicalize(p).is_ok_and(|p| !in_temp(&p) && has_all(&p, &KEPT)),
        };
        if ok {
            return Some(true);
        }
    }
    Some(false)
}

/// The folder a remote's address names; None for one on a server (`https://...`, `git@host:path`).
fn local_path(dir: &Path, url: &str) -> Option<PathBuf> {
    if let Some(p) = url.strip_prefix("file://") {
        return Some(PathBuf::from(p));
    }
    let server = url.contains("://") || url.split_once(':').is_some_and(|(host, _)| !host.contains('/'));
    (!server).then(|| dir.join(url))
}

/// Of `dirs` in the code copy `repo` (paths below it), the ones git ignores and tracks no file in. None when git can't
/// say.
fn ignored(repo: &Path, dirs: &[PathBuf]) -> Option<Vec<PathBuf>> {
    use std::io::Write;
    // A copy made with `cp` of a ticket's folder that is gone since: git can't open it, but its `.gitignore` files are
    // there. They are read with an empty repo in place of the missing one. What was tracked can't be known then, so
    // only folders nobody keeps files of their own in count.
    let orphan = linked_to(repo).is_some_and(|to| matches!(fs::symlink_metadata(&to), Err(e) if e.kind() == std::io::ErrorKind::NotFound));
    let spare = if orphan { Some(Spare::new()?) } else { None };
    let mut args = Vec::new();
    let dot = spare.as_ref().map(|s| s.0.join(".git").to_string_lossy().into_owned());
    if let Some(d) = &dot {
        args.extend(["--git-dir", d, "--work-tree", "."]);
    }
    args.extend(["check-ignore", "-z", "--stdin"]);
    // `check-ignore` takes no pathspecs and refuses the setting for them.
    let mut child = git_cmd(repo, &args).env_remove("GIT_LITERAL_PATHSPECS").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().ok()?;
    let input: Vec<u8> = dirs.iter().flat_map(|d| [d.as_os_str().as_bytes(), b"\0"].concat()).collect();
    let mut stdin = child.stdin.take()?;
    let feed = std::thread::spawn(move || stdin.write_all(&input));
    let out = child.wait_with_output().ok()?;
    let fed = feed.join().is_ok_and(|r| r.is_ok());
    // 0: some are ignored, 1: none, anything else an error.
    if !fed || !matches!(out.status.code(), Some(0 | 1)) {
        return None;
    }
    let said: HashSet<&[u8]> = out.stdout.split(|b| *b == 0).collect();
    let mut keep = Vec::new();
    let made = |d: &Path| !d.file_name().is_some_and(|n| DEPENDENCY_DIRS.iter().any(|x| n == *x && !matches!(*x, "node_modules" | "__pycache__")));
    for d in dirs.iter().filter(|d| said.contains(d.as_os_str().as_bytes()) && (!orphan || made(d))) {
        if orphan || git_out(repo, &["ls-files", "-z", "--", d.to_str()?])?.is_empty() {
            keep.push(d.clone());
        }
    }
    Some(keep)
}

/// An empty repo in the temp folder, removed when dropped.
struct Spare(PathBuf);

impl Spare {
    fn new() -> Option<Spare> {
        let s = Spare(std::env::temp_dir().join(format!("ckanban-ignore-{}", crate::runs::js::random_uuid())));
        fs::create_dir(&s.0).ok()?;
        git_out(&s.0, &["init", "-q"])?;
        Some(s)
    }
}

impl Drop for Spare {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// What can be made again in a session's folder, paths below it, none inside another.
fn find_bulky(session: &Path, temps: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    // Per code copy that isn't clean: its packages and build output, for git to say which it ignores.
    let mut in_copies: HashMap<PathBuf, Vec<PathBuf>> = HashMap::new();
    let mut stack: Vec<(PathBuf, Option<PathBuf>)> = vec![(PathBuf::new(), None)];
    while let Some((rel, mut copy)) = stack.pop() {
        let dir = session.join(&rel);
        if fs::symlink_metadata(dir.join(".git")).is_ok() {
            if !rel.as_os_str().is_empty() && is_clean_copy(&dir, temps) {
                out.push(rel);
                continue;
            }
            copy = Some(rel.clone());
        } else if !rel.as_os_str().is_empty() && is_bulky(&dir) {
            match &copy {
                Some(c) => in_copies.entry(c.clone()).or_default().push(rel.strip_prefix(c).unwrap_or(&rel).to_path_buf()),
                None => out.push(rel),
            }
            continue;
        }
        let names: Vec<OsString> = dirs_in(&dir).iter().filter_map(|d| d.file_name().map(OsString::from)).filter(|n| n != ".git").collect();
        stack.extend(names.into_iter().map(|n| (rel.join(n), copy.clone())));
    }
    for (copy, dirs) in in_copies {
        out.extend(ignored(&session.join(&copy), &dirs).unwrap_or_default().into_iter().map(|d| copy.join(d)));
    }
    // A clean copy was looked at whole.
    out.retain(|rel| fs::symlink_metadata(session.join(rel).join(".git")).is_ok() || holds_no_work(&session.join(rel), temps));
    out.sort();
    out
}

// ---------- removing ----------

/// The code copies below `dir` that are linked to a repo elsewhere, which lists them.
fn linked_copies(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        if linked_to(&d).is_some() {
            out.push(d.clone());
        }
        stack.extend(dirs_in(&d).into_iter().filter(|x| !x.file_name().is_some_and(|n| n == ".git" || DEPENDENCY_DIRS.iter().any(|b| n == *b))));
    }
    out
}

/// The repo a linked copy belongs to still lists this very folder (not one it was copied from with `cp`).
fn listed(copy: &Path) -> bool {
    let back = linked_to(copy).and_then(|to| fs::read_to_string(to.join("gitdir")).ok());
    let same = |b: String| matches!((fs::canonicalize(b.trim()), fs::canonicalize(copy.join(".git"))), (Ok(a), Ok(b)) if a == b);
    back.is_some_and(same)
}

/// Removes the folders `rels` below `base`; the bytes they held. `whole`: whatever is in them; else a code copy only
/// goes when it is still clean, and a linked one when git agrees.
fn remove(base: &Path, rels: &[PathBuf], whole: bool, temps: &[PathBuf]) -> u64 {
    let mut freed = 0;
    for rel in rels {
        let dir = base.join(rel);
        let one = std::slice::from_ref(rel);
        if whole {
            // So the repo doesn't keep listing a folder that is gone.
            for c in linked_copies(&dir).iter().filter(|c| listed(c)) {
                let size = tree_size(c);
                let _ = git_out(c, &["worktree", "remove", "--force", &c.to_string_lossy()]);
                freed += size.saturating_sub(tree_size(c));
            }
        } else if fs::symlink_metadata(dir.join(".git")).is_ok() && !is_clean_copy(&dir, temps) {
            continue;
        } else if listed(&dir) {
            let size = tree_size(&dir);
            let _ = git_out(&dir, &["worktree", "remove", &dir.to_string_lossy()]);
            freed += size.saturating_sub(tree_size(&dir));
            continue;
        }
        freed += remove_dirs(base, one);
        if real_dir(&dir) {
            // Some tools (Go's module cache) make their folders read-only.
            unlock(&dir);
            freed += remove_dirs(base, one);
        }
    }
    freed
}

/// Makes the real folders in `dir` writable for their owner.
fn unlock(dir: &Path) {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        if let Ok(m) = fs::symlink_metadata(&d)
            && m.is_dir()
            && m.permissions().mode() & 0o700 != 0o700
        {
            let _ = fs::set_permissions(&d, fs::Permissions::from_mode(m.permissions().mode() | 0o700));
        }
        stack.extend(dirs_in(&d));
    }
}

/// A look at the processes and when it was taken.
struct Seen(Instant, HashSet<String>);

impl Git {
    async fn look(&self) -> Option<Seen> {
        // Counted from before the look: what started since isn't in it.
        let at = Instant::now();
        let own = self.work_files.lock().look.clone();
        let ids = match own {
            Some(f) => tokio::task::spawn_blocking(move || f()).await.ok()?,
            None => sessions_in_use().await,
        };
        if ids.is_none() {
            eprintln!("work files: couldn't tell which programs are running, so nothing is removed now");
        }
        Some(Seen(at, ids?))
    }

    /// One pass over the finished tickets' working files (see the top). `bulky_after`: how long a ticket is Done before
    /// what can be made again goes (0: at once). `limit`: tickets something is removed of at most. `deleting` false only reports.
    pub async fn clear_work_files(self: &Arc<Self>, bulky_after: f64, limit: Option<usize>, deleting: bool) -> Trimmed {
        let _one = self.trim_gate.lock().await;
        let mut out = Trimmed::default();
        let Some(root) = self.work_files.lock().root.clone() else { return out };
        let (me, r) = (self.clone(), root.clone());
        let todo = tokio::task::spawn_blocking(move || {
            let folders = session_folders(&r);
            let owners = me.ops.session_owners(&folders.keys().cloned().collect());
            let mut w = me.work_files.lock();
            w.settled.retain(|d, _| real_dir(d));
            due(&folders, &owners, ckanban_core::time::now_ms(), bulky_after, &w.settled)
        })
        .await
        .unwrap_or_default();
        if todo.is_empty() {
            return out;
        }
        let Some(mut seen) = self.look().await else { return out };
        let started = Instant::now();
        let mut worked = 0;
        for d in todo {
            if limit.is_some_and(|l| worked >= l || started.elapsed() > HOURLY_TIME) {
                break;
            }
            let ids: Vec<(String, String)> = d.owners.iter().map(|o| (o.0.clone(), o.1.clone())).collect();
            // Report-only: the hourly pass logs each ticket's step once per daemon start, not every hour.
            if !deleting && bulky_after > 0.0 && !self.trim_reported.lock().insert(format!("work-files {ids:?} {} {}", d.done_at, d.whole)) {
                continue;
            }
            // A run starting, or a copy being made, for one of the owners right now: skipped this time.
            let locks: Vec<_> = ids.iter().map(|(s, t)| self.session_lock(s, t)).collect();
            let held: Vec<_> = locks.iter().map_while(|l| l.try_lock().ok()).collect();
            let done = if held.len() == locks.len() { self.clear_one(&d, &root, &mut seen, deleting).await } else { Ok(None) };
            drop(held);
            for ((s, t), l) in ids.iter().zip(&locks) {
                self.drop_session_lock(s, t, l);
            }
            match done {
                // The look failed: nothing more is removed in this pass.
                Err(()) => break,
                Ok(None) => {}
                Ok(Some((bytes, decisions))) => {
                    if !decisions.is_empty() {
                        worked += 1;
                        out.tickets.push(ids[0].1.clone());
                    }
                    out.bytes += bytes;
                    out.decisions.extend(decisions);
                }
            }
        }
        out
    }

    /// The owners are still exactly these finished tickets and nothing of theirs works.
    fn still_finished(&self, d: &Due) -> bool {
        let owners = self.ops.session_owners(&d.sessions.iter().cloned().collect());
        let now = by_session(&owners);
        d.sessions.iter().all(|s| now.get(s.as_str()).and_then(|o| finished(o)).as_ref() == Some(&d.owners))
            && d.owners.iter().all(|(slug, id, at)| {
                let t = self.ops.ticket(slug, id);
                t.as_ref().and_then(Value::as_object).and_then(done_since) == Some(*at)
                    && !self.ops.busy(slug, id)
                    && !self.ops.is_running(slug, id)
                    && !self.setup_running(slug, id)
                    && !self.ops.family_working(slug, id)
            })
    }

    /// One ticket's folders, its owners' session locks held: the bytes freed and what was (or would be) removed. None:
    /// left alone this time. Err: the look at the processes failed.
    async fn clear_one(self: &Arc<Self>, d: &Due, root: &Path, seen: &mut Seen, deleting: bool) -> Result<Option<(u64, Vec<Value>)>, ()> {
        let blocking = |f: Box<dyn FnOnce(&Arc<Git>) -> bool + Send>| {
            let me = self.clone();
            async move { tokio::task::spawn_blocking(move || f(&me)).await.unwrap_or(false) }
        };
        let used = |seen: &Seen| d.sessions.iter().any(|s| seen.1.contains(s));
        let (d1, d2) = (d.clone(), d.clone());
        if used(seen) || !blocking(Box::new(move |me| me.still_finished(&d1))).await {
            return Ok(None);
        }
        // What goes, as (base folder, paths below it).
        let temps = [vec![root.to_path_buf()], self.work_files.lock().temps.clone()].concat();
        let (folders, whole, r, t) = (d.folders.clone(), d.whole, root.to_path_buf(), temps.clone());
        let plan: Vec<(PathBuf, Vec<PathBuf>)> = tokio::task::spawn_blocking(move || {
            if whole {
                let rels = folders.iter().filter_map(|f| f.strip_prefix(&r).ok().map(Path::to_path_buf)).collect();
                return vec![(r, rels)];
            }
            folders.into_iter().map(|f| (f.clone(), find_bulky(&f, &t))).filter(|(_, b)| !b.is_empty()).collect()
        })
        .await
        .unwrap_or_default();
        let settle = || {
            if !d.whole {
                self.work_files.lock().settled.extend(d.folders.iter().map(|f| (f.clone(), d.done_at)));
            }
        };
        if plan.is_empty() {
            if deleting {
                settle();
            }
            return Ok(Some((0, Vec::new())));
        }
        if seen.0.elapsed() > LOOK_FRESH {
            *seen = self.look().await.ok_or(())?;
        }
        // The last look right before removing.
        if used(seen) || !blocking(Box::new(move |me| me.still_finished(&d2))).await {
            return Ok(None);
        }
        let mut freed = 0;
        let mut decisions = Vec::new();
        let mut left = false;
        for (base, rels) in plan {
            let mut m = Map::new();
            m.insert("board".into(), json!(d.owners[0].0));
            m.insert("ticket".into(), json!(d.owners[0].1));
            m.insert("path".into(), json!(base.to_string_lossy()));
            m.insert("action".into(), json!("delete"));
            m.insert("dirs".into(), json!(rels.iter().map(|r| r.to_string_lossy()).collect::<Vec<_>>()));
            let temps = temps.clone();
            let (bytes, some_left) = tokio::task::spawn_blocking(move || {
                if deleting {
                    (remove(&base, &rels, whole, &temps), rels.iter().any(|r| real_dir(&base.join(r))))
                } else {
                    (rels.iter().map(|r| tree_size(&base.join(r))).sum(), false)
                }
            })
            .await
            .unwrap_or((0, true));
            m.insert("bytes".into(), json!(bytes));
            left |= some_left;
            if deleting {
                freed += bytes;
            } else {
                dryrun::report(&self.root, "work-files", m.clone());
            }
            decisions.push(Value::Object(m));
        }
        if deleting {
            let names: Vec<String> = d.owners.iter().map(|(s, t, _)| format!("{s}/{t}")).collect();
            let what = if d.whole { "all working files" } else { "packages, build output and clean code copies" };
            let rest = if left { "; some couldn't be removed, tried again next time" } else { "" };
            eprintln!("ticket {}: removed {what} its Claude sessions left in the temp folder ({}){rest}", names.join(", "), size_words(freed));
            if !left {
                settle();
            }
        }
        Ok(Some((freed, decisions)))
    }
}

#[cfg(test)]
mod tests;

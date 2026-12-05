//! A temp folder of its own for each Claude process the board starts for a ticket (runs, chat replies, huddle
//! helpers): `<system temp>/ckanban-runs/srv-<key>/<board>-<ticket>-<random>`, passed to Claude as `TMPDIR`, and
//! removed when the process ends (done, failed or stopped). Scratch clones, trial builds and test daemons a run puts
//! there no longer pile up in the temp folder.
//!
//! `<key>` comes from this server's data folder (`own_dir()`), so two servers on one Mac (the real board and a test
//! daemon a run starts in a /tmp clone) never sweep each other's folders. Only folders in `own_dir()` are swept: at
//! start the ones a stopped daemon of this data folder left behind, and every hour any older than `MAX_AGE_MS` (a run
//! cut off without its clean-up); a folder of a process still running is never touched. Folders of the old flat
//! layout, straight under `root()` and owned by nobody, only go once older than `MAX_AGE_MS`; other servers'
//! `srv-` folders never. With background deletes off (`dryrun.rs`) nothing is removed, only printed.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use parking_lot::Mutex;

/// Leftovers older than this go in the hourly pass.
pub const MAX_AGE_MS: f64 = 86_400_000.0;
/// Where the folders go instead of the system temp folder (tests).
pub const ROOT_ENV: &str = "CKANBAN_RUN_TEMP_ROOT";

/// Folders of processes still running: never removed by a sweep.
static LIVE: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

pub fn root() -> PathBuf {
    std::env::var_os(ROOT_ENV).filter(|r| !r.is_empty()).map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("ckanban-runs"))
}

/// Names of the per-server folders under `root()`: never swept as an old flat-layout leftover.
const OWN_PREFIX: &str = "srv-";

/// This server's folder under `root()`: `srv-` and 16 hex of the SHA-1 of its data folder's path (resolved).
pub fn own_dir() -> PathBuf {
    root().join(server_key(&ckanban_core::DataDir::from_env().root))
}

fn server_key(data: &Path) -> String {
    use sha1::{Digest, Sha1};
    let real = fs::canonicalize(data).unwrap_or_else(|_| data.to_path_buf());
    let hex: String = Sha1::digest(real.to_string_lossy().as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("{OWN_PREFIX}{hex}")
}

fn is_server_dir(name: &str) -> bool {
    name.strip_prefix(OWN_PREFIX).is_some_and(|h| h.len() == 16 && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// `slug/id` (the run's `CKANBAN_TICKET`) as a folder name part: letters, digits, `_` and `-` only.
fn label(ticket: &str) -> String {
    let l: String = ticket.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' }).take(80).collect();
    if l.is_empty() { "run".into() } else { l }
}

/// One process's temp folder; removed when dropped (or by `finish`).
pub struct RunTemp {
    dir: PathBuf,
}

impl RunTemp {
    /// Makes the folder. None when it can't be made (the run then keeps the usual temp folder).
    pub fn make(ticket: &str) -> Option<RunTemp> {
        Self::make_in(&own_dir(), ticket)
    }

    fn make_in(root: &Path, ticket: &str) -> Option<RunTemp> {
        let rand = crate::git::landing::random_uuid();
        let dir = root.join(format!("{}-{}", label(ticket), &rand[..8]));
        if let Err(e) = fs::create_dir_all(&dir) {
            eprintln!("[runs] can't make the run's temp folder {}: {e}", dir.display());
            return None;
        }
        // Resolved, so the path Claude sees is the one the sweep compares (macOS: /var is /private/var).
        let dir = fs::canonicalize(&dir).unwrap_or(dir);
        LIVE.lock().insert(dir.clone());
        Some(RunTemp { dir })
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// Removes the folder now, on the blocking pool, and waits for it.
    pub async fn finish(self) {
        let dir = self.dir.clone();
        std::mem::forget(self);
        let _ = tokio::task::spawn_blocking(move || release(&dir)).await;
    }
}

impl Drop for RunTemp {
    /// A run whose task was cut off: the folder still goes, off the runtime when there is one.
    fn drop(&mut self) {
        let dir = std::mem::take(&mut self.dir);
        match tokio::runtime::Handle::try_current() {
            Ok(h) => {
                h.spawn_blocking(move || release(&dir));
            }
            Err(_) => release(&dir),
        }
    }
}

fn release(dir: &Path) {
    LIVE.lock().remove(dir);
    if !crate::dryrun::deletes_on() {
        eprintln!("[runs] would remove the run's temp folder {} (deletes are off)", dir.display());
        return;
    }
    if let Err(e) = fs::remove_dir_all(dir)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        // Read-only files (a Go module cache, for one) can stop a plain removal: make them writable and try again.
        let _ = std::process::Command::new("chmod").args(["-R", "u+w"]).arg(dir).output();
        if let Err(e) = fs::remove_dir_all(dir) {
            eprintln!("[runs] couldn't remove the run's temp folder {}: {e}", dir.display());
        }
    }
}

/// Removes leftover folders in `own_dir()`: all of them (`max_age_ms` None, at start) or those not changed for that
/// long; a running process's folder never. Then old flat-layout folders straight under `root()`, by age only.
/// Blocking. The number removed (or that would be, with deletes off).
pub fn sweep(max_age_ms: Option<f64>) -> usize {
    let deleting = crate::dryrun::deletes_on();
    sweep_in(&own_dir(), max_age_ms, deleting) + sweep_in(&root(), Some(MAX_AGE_MS), deleting)
}

/// One folder's leftovers. `srv-` folders (servers' own, when `dir` is the shared root) are never swept, only removed
/// when empty and not changed for `MAX_AGE_MS`.
fn sweep_in(dir: &Path, max_age_ms: Option<f64>, deleting: bool) -> usize {
    let Ok(rd) = fs::read_dir(dir) else { return 0 };
    let now = std::time::SystemTime::now();
    let mut n = 0;
    for e in rd.flatten() {
        let p = e.path();
        if !e.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let old = |max: f64| {
            let age = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|m| now.duration_since(m).ok()).map(|d| d.as_millis() as f64);
            age.is_some_and(|a| a >= max)
        };
        if is_server_dir(&e.file_name().to_string_lossy()) {
            // A server's folder (a test daemon long gone leaves an empty one): only ever removed when empty.
            if deleting && old(MAX_AGE_MS) {
                let _ = fs::remove_dir(&p);
            }
            continue;
        }
        let real = fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
        if LIVE.lock().contains(&real) {
            continue;
        }
        if max_age_ms.is_some_and(|max| !old(max)) {
            continue;
        }
        n += 1;
        if !deleting {
            eprintln!("[runs] would remove the old run temp folder {} (deletes are off)", p.display());
            continue;
        }
        let _ = fs::remove_dir_all(&p);
    }
    if n > 0 && deleting {
        eprintln!("[runs] removed {n} old run temp folder{}", if n == 1 { "" } else { "s" });
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_plain_folder_names() {
        assert_eq!(label("kanban/t_20261118_z697"), "kanban-t_20261118_z697");
        assert_eq!(label("../.."), "-----");
        assert_eq!(label(""), "run");
    }

    #[test]
    fn each_data_folder_gets_its_own_server_folder() {
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (ka, kb) = (server_key(a.path()), server_key(b.path()));
        assert!(is_server_dir(&ka) && is_server_dir(&kb) && ka != kb);
        assert_eq!(ka, server_key(a.path()));
        assert!(!is_server_dir("kanban-t_20261205_ph0v-1a2b3c4d") && !is_server_dir("srv-xyz"));
    }

    #[tokio::test]
    async fn a_server_sweeps_only_its_own_folder_and_old_flat_leftovers_by_age() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path();
        let (mine, other) = (root.join("srv-00000000000000aa"), root.join("srv-00000000000000bb"));
        // Another server's live run and its own crashed leftover: this server never touches either.
        let other_live = other.join("k-t_live-11111111");
        fs::create_dir_all(other_live.join("clone")).unwrap();
        let mut old_time = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 86_400);
        let other_old = other.join("k-t_old-22222222");
        fs::create_dir_all(&other_old).unwrap();
        fs::File::open(&other_old).unwrap().set_modified(old_time).unwrap();
        // This server's crashed leftover and a live run.
        let crashed = mine.join("k-t_crash-33333333");
        fs::create_dir_all(crashed.join("x")).unwrap();
        let live = RunTemp::make_in(&mine, "k/t_now").unwrap();
        // Old flat layout: one fresh (maybe a live run of an older server), one older than a day.
        let (flat_new, flat_old) = (root.join("k-t_a-44444444"), root.join("k-t_b-55555555"));
        fs::create_dir_all(&flat_new).unwrap();
        fs::create_dir_all(&flat_old).unwrap();
        old_time -= std::time::Duration::from_secs(1);
        fs::File::open(&flat_old).unwrap().set_modified(old_time).unwrap();

        // Start-up pass of this server: its own leftover goes, its live folder stays.
        assert_eq!(sweep_in(&mine, None, true), 1);
        assert!(!crashed.exists() && live.path().exists());
        // The flat pass is by age only and skips every server's folder.
        assert_eq!(sweep_in(root, Some(MAX_AGE_MS), false), 1);
        assert!(flat_old.exists());
        assert_eq!(sweep_in(root, Some(MAX_AGE_MS), true), 1);
        assert!(!flat_old.exists() && flat_new.exists());
        assert!(other_live.exists() && other_old.exists() && mine.exists() && other.exists());
        live.finish().await;
        // An empty, old server folder (a test daemon long gone) goes; one with folders in it never.
        let gone = root.join("srv-00000000000000cc");
        fs::create_dir_all(&gone).unwrap();
        fs::File::open(&gone).unwrap().set_modified(old_time).unwrap();
        fs::File::open(&other).unwrap().set_modified(old_time).unwrap();
        sweep_in(root, Some(MAX_AGE_MS), true);
        assert!(!gone.exists() && other_old.exists() && other_live.exists());
    }

    #[tokio::test]
    async fn a_folder_goes_when_its_run_ends_and_the_sweep_spares_live_ones() {
        let t = tempfile::tempdir().unwrap();
        let a = RunTemp::make_in(t.path(), "p/t1").unwrap();
        let b = RunTemp::make_in(t.path(), "p/t2").unwrap();
        let (pa, pb) = (a.path().to_path_buf(), b.path().to_path_buf());
        assert!(pa.starts_with(fs::canonicalize(t.path()).unwrap()) && pa.is_dir());
        fs::write(pa.join("scratch.txt"), "x").unwrap();
        // A leftover of a stopped daemon, outside the live set.
        let old = t.path().join("p-t0-deadbeef");
        fs::create_dir_all(old.join("clone")).unwrap();
        // The hourly pass leaves a fresh leftover; the start-up pass takes it but never a live folder.
        assert_eq!(sweep_in(t.path(), Some(MAX_AGE_MS), true), 0);
        assert_eq!(sweep_in(t.path(), None, false), 1);
        assert!(old.exists());
        assert_eq!(sweep_in(t.path(), None, true), 1);
        assert!(!old.exists() && pa.exists() && pb.exists());
        a.finish().await;
        assert!(!pa.exists());
        // Dropped (a run cut off): removed in the background.
        drop(b);
        for _ in 0..100 {
            if !pb.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(!pb.exists());
    }
}

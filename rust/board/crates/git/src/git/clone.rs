//! Building blocks for feature copies: an instant APFS clone of a whole folder (`clone_dir`), a clone of a ticket's
//! copy (a git worktree) with its own worktree entry and branch (`clone_worktree`), and a check whether two folders'
//! package lists (lockfiles) differ (`lockfiles_differ`, `LockSnapshot`).
//!
//! Everything here is blocking file and process work (a `clonefile` call, git commands, reading lockfiles): callers on
//! the runtime run it with `tokio::task::spawn_blocking`, never on a request path or with a lock held.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

/// How `clone_dir` made the copy. Only the APFS clone today; a caller that falls back to a fresh copy on error knows
/// it did so itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloneHow {
    /// One `clonefile(2)` of the whole folder: files share their blocks with the source until either side writes.
    Apfs,
}

/// `clonefile(2)` flag: a symlink given as the source is cloned as the link (inside a folder links are always cloned
/// as links). Not in `libc` for every target, so spelled out (`<sys/clonefile.h>`).
#[cfg(target_os = "macos")]
const CLONE_NOFOLLOW: u32 = 0x0001;

/// Makes `dst` an APFS clone of the whole `src` folder with ONE directory `clonefile(2)` call (cheap even with a big
/// `node_modules` or `target`: no file-by-file copy). `dst` must not exist; its parent folder is created. Fails
/// cleanly, leaving no half folder, when `src` is missing or not a folder, `dst` exists, the folder sits on another
/// file system than APFS (`ENOTSUP`) or another volume than `dst` (`EXDEV`), and on non-macOS builds. The caller
/// then falls back to today's fresh copy. Blocking: run it on `spawn_blocking`.
pub fn clone_dir(src: &Path, dst: &Path) -> Result<CloneHow, String> {
    let meta = fs::symlink_metadata(src).map_err(|e| format!("Cannot clone {}: {e}", src.display()))?;
    if !meta.is_dir() {
        return Err(format!("Cannot clone {}: not a folder", src.display()));
    }
    if fs::symlink_metadata(dst).is_ok() {
        return Err(format!("Cannot clone into {}: it already exists", dst.display()));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create {}: {e}", parent.display()))?;
    }
    clone_dir_sys(src, dst)
}

#[cfg(target_os = "macos")]
fn clone_dir_sys(src: &Path, dst: &Path) -> Result<CloneHow, String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let s = CString::new(src.as_os_str().as_bytes()).map_err(|_| "Path has a NUL byte".to_string())?;
    let d = CString::new(dst.as_os_str().as_bytes()).map_err(|_| "Path has a NUL byte".to_string())?;
    // SAFETY: both pointers are valid NUL-terminated strings for the length of the call.
    let rc = unsafe { libc::clonefile(s.as_ptr(), d.as_ptr(), CLONE_NOFOLLOW) };
    if rc == 0 {
        return Ok(CloneHow::Apfs);
    }
    let err = std::io::Error::last_os_error();
    // dst did not exist before the call (checked above); if the kernel left part of it behind, remove it. EEXIST
    // means something else made dst meanwhile: not ours to remove.
    if err.raw_os_error() != Some(libc::EEXIST) && fs::symlink_metadata(dst).is_ok() {
        let _ = fs::remove_dir_all(dst);
    }
    let why = match err.raw_os_error() {
        Some(libc::ENOTSUP) => "this disk does not support instant copies (not APFS)".to_string(),
        Some(libc::EXDEV) => "the source and the copy are on different disks".to_string(),
        _ => err.to_string(),
    };
    Err(format!("Instant copy of {} failed: {why}", src.display()))
}

/// Makes `dst` an APFS clone of the one file or symlink `src` (a symlink is cloned as the link). `dst` must not exist;
/// its parent folder must. The raw OS error on failure, so a caller can tell "this disk can't" (`ENOTSUP`, `EXDEV`)
/// from a file that went away. Never falls back to copying bytes. Blocking.
#[cfg(target_os = "macos")]
pub fn clone_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let bad = || std::io::Error::new(std::io::ErrorKind::InvalidInput, "Path has a NUL byte");
    let s = CString::new(src.as_os_str().as_bytes()).map_err(|_| bad())?;
    let d = CString::new(dst.as_os_str().as_bytes()).map_err(|_| bad())?;
    // SAFETY: both pointers are valid NUL-terminated strings for the length of the call.
    let rc = unsafe { libc::clonefile(s.as_ptr(), d.as_ptr(), CLONE_NOFOLLOW) };
    if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(not(target_os = "macos"))]
pub fn clone_file(_src: &Path, _dst: &Path) -> std::io::Result<()> {
    Err(std::io::Error::from_raw_os_error(libc::ENOTSUP))
}

#[cfg(not(target_os = "macos"))]
fn clone_dir_sys(src: &Path, _dst: &Path) -> Result<CloneHow, String> {
    Err(format!("Instant copy of {} failed: only available on macOS", src.display()))
}

fn git_out(dir: &Path, args: &[&str]) -> Result<String, String> {
    // Hooks off, as in repo.rs NO_HOOKS: the project's hooks are for the user's own checkouts.
    let out = Command::new(crate::git::cmd::git_bin())
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .output()
        .map_err(|e| format!("git {}: {e}", args.join(" ")))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(format!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
    }
}

/// The admin folder (`<repo>/.git/worktrees/<name>`) a worktree's `.git` file points at, made absolute.
fn admin_dir_of(worktree: &Path) -> Result<PathBuf, String> {
    let text = fs::read_to_string(worktree.join(".git"))
        .map_err(|e| format!("{} is not a copy made with git worktree: {e}", worktree.display()))?;
    let line = text.lines().find_map(|l| l.strip_prefix("gitdir:")).map(str::trim);
    let Some(p) = line.filter(|p| !p.is_empty()) else {
        return Err(format!("{}/.git has no gitdir line", worktree.display()));
    };
    let p = Path::new(p);
    Ok(if p.is_absolute() { p.to_path_buf() } else { worktree.join(p) })
}

/// A unique scratch folder next to `dst` (same volume), removed by the caller.
fn scratch_next_to(dst: &Path) -> PathBuf {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let parent = dst.parent().unwrap_or(Path::new("."));
    parent.join(format!(".ckclone-{}-{nanos}", std::process::id()))
}

/// Clones the git worktree `feature_dir` (a feature's copy of `repo`) into `dst`, and gives the clone its own worktree
/// entry on a new branch `new_branch` that starts at the feature copy's current commit. Blocking: run it on
/// `spawn_blocking`.
///
/// How the entry is made: `git worktree add --no-checkout -b <new_branch> <scratch>/<dst name> <feature HEAD>`
/// registers a fresh admin folder (`.git/worktrees/<name>`, with its own HEAD on the new branch) without writing any
/// files; then `feature_dir` is cloned whole into `dst` with `clone_dir`, `dst/.git` is pointed at the new admin
/// folder, the admin folder's `gitdir` is pointed back at `dst/.git` (then `git worktree repair` so git writes both in
/// its own style), and the scratch folder is removed. The feature copy's index is copied into the new admin folder
/// and refreshed (`update-index --refresh`), because a clone has new inode numbers and change times.
///
/// The clone is a snapshot: the feature copy's uncommitted edits, staged changes and untracked or git-ignored files
/// (`node_modules`, `target`, `.env`) are carried over as they were; an in-progress merge or rebase in the feature
/// copy is not (its state files live in the feature's admin folder). Afterwards `git worktree list` shows both copies,
/// `git status` in the clone shows exactly what the feature copy showed, and commits in the clone move only
/// `new_branch`. On any error nothing is left behind: no `dst`, no worktree entry, no branch.
pub fn clone_worktree(repo: &Path, feature_dir: &Path, dst: &Path, new_branch: &str) -> Result<(), String> {
    if fs::symlink_metadata(dst).is_ok() {
        return Err(format!("Cannot clone into {}: it already exists", dst.display()));
    }
    let feature_admin = admin_dir_of(feature_dir)?;
    let head = git_out(feature_dir, &["rev-parse", "--verify", "HEAD"])?;
    let name = dst.file_name().ok_or_else(|| format!("{} has no folder name", dst.display()))?;
    let scratch = scratch_next_to(dst);
    let tmp = scratch.join(name);
    fs::create_dir_all(&scratch).map_err(|e| format!("Cannot create {}: {e}", scratch.display()))?;
    let tmp_s = tmp.to_string_lossy().to_string();

    if let Err(e) = git_out(repo, &["worktree", "add", "--no-checkout", "-q", "-b", new_branch, &tmp_s, &head]) {
        let _ = fs::remove_dir_all(&scratch);
        return Err(e);
    }
    let undo = |admin: Option<&Path>| {
        let _ = fs::remove_dir_all(dst);
        let _ = fs::remove_dir_all(&scratch);
        if let Some(a) = admin {
            let _ = fs::remove_dir_all(a);
        }
        let _ = git_out(repo, &["worktree", "prune"]);
        let _ = git_out(repo, &["branch", "-D", new_branch]);
    };
    let admin = match admin_dir_of(&tmp) {
        Ok(a) => a,
        Err(e) => {
            undo(None);
            return Err(e);
        }
    };
    let finish = || -> Result<(), String> {
        clone_dir(feature_dir, dst)?;
        let dst_abs = fs::canonicalize(dst).map_err(|e| e.to_string())?;
        fs::write(dst_abs.join(".git"), format!("gitdir: {}\n", admin.display())).map_err(|e| e.to_string())?;
        fs::write(admin.join("gitdir"), format!("{}\n", dst_abs.join(".git").display())).map_err(|e| e.to_string())?;
        let _ = fs::remove_dir_all(&scratch);
        let _ = git_out(&dst_abs, &["worktree", "repair"]);
        let index = feature_admin.join("index");
        if index.is_file() {
            fs::copy(&index, admin.join("index")).map_err(|e| format!("Cannot copy the index: {e}"))?;
            // Exit 1 just means some files differ from the index (uncommitted edits): fine, the stat info is fresh.
            let _ = git_out(&dst_abs, &["update-index", "-q", "--refresh"]);
        } else {
            git_out(&dst_abs, &["reset", "-q", "--mixed"])?;
        }
        Ok(())
    };
    finish().map_err(|e| {
        undo(Some(&admin));
        e
    })
}

/// Lockfile names `lockfiles_differ` and `LockSnapshot` look at.
pub const LOCKFILES: &[&str] = &[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "bun.lock",
    "bun.lockb",
    "yarn.lock",
    "pnpm-lock.yaml",
    "Cargo.lock",
    "Gemfile.lock",
    "poetry.lock",
    "uv.lock",
    "composer.lock",
    "go.sum",
];

/// The path (relative, `/` separated) names a lockfile (`LOCKFILES`), at any depth.
pub fn is_lockfile(rel: &str) -> bool {
    LOCKFILES.contains(&rel.rsplit('/').next().unwrap_or(rel))
}

/// Folders the lockfile walk never enters: installed packages, build output, version history, caches.
const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache",
    ".venv", "venv", "__pycache__", "vendor", "Pods", ".gradle", ".idea", ".vscode", "coverage", ".ckanban-worktrees",
];

/// How deep the walk goes below the top folder (top = 0): monorepo packages like `apps/web/package-lock.json` are
/// depth 2. Keeps the walk cheap on big trees.
pub const MAX_DEPTH: usize = 4;

/// Relative paths of the lockfiles under `root` (sorted). Symlinked folders are not followed; hidden folders other
/// than the skipped ones are walked.
fn find_lockfiles(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![(PathBuf::new(), 0usize)];
    while let Some((rel, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(root.join(&rel)) else { continue };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if ft.is_dir() {
                if depth < MAX_DEPTH && !SKIP_DIRS.contains(&name_s.as_ref()) {
                    stack.push((rel.join(&name), depth + 1));
                }
            } else if ft.is_file() && LOCKFILES.contains(&name_s.as_ref()) {
                found.push(rel.join(&name));
            }
        }
    }
    found.sort();
    found
}

fn same_bytes(a: &Path, b: &Path) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (fs::File::open(a), fs::File::open(b)) else { return false };
    let (mut ba, mut bb) = (vec![0u8; 64 * 1024], vec![0u8; 64 * 1024]);
    loop {
        let na = match read_full(&mut fa, &mut ba) {
            Ok(n) => n,
            Err(_) => return false,
        };
        let nb = match read_full(&mut fb, &mut bb) {
            Ok(n) => n,
            Err(_) => return false,
        };
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

fn read_full(f: &mut fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

/// True when the package lists of folders `a` and `b` differ: a lockfile (see `LOCKFILES`) is only in one of them, or
/// differs in size or bytes. Walks both folders up to `MAX_DEPTH`, skipping `node_modules`, `target`, `.git` and
/// other build folders. Blocking: run it on `spawn_blocking`.
pub fn lockfiles_differ(a: &Path, b: &Path) -> bool {
    let (la, lb) = (find_lockfiles(a), find_lockfiles(b));
    if la != lb {
        return true;
    }
    la.iter().any(|rel| {
        let (pa, pb) = (a.join(rel), b.join(rel));
        match (fs::metadata(&pa), fs::metadata(&pb)) {
            (Ok(ma), Ok(mb)) => ma.len() != mb.len() || !same_bytes(&pa, &pb),
            _ => true,
        }
    })
}

/// A Python virtual environment: a folder holding `pyvenv.cfg` (`.venv`, `venv`, `env` or any other name). Not
/// through a symlink. Blocking.
pub fn is_venv(dir: &Path) -> bool {
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) && fs::symlink_metadata(dir.join("pyvenv.cfg")).is_ok_and(|m| m.is_file())
}

/// Relative paths of the Python virtual environments under `root` (sorted), up to `MAX_DEPTH`, never inside
/// `node_modules`, `target`, `.git` or another environment, never through a symlink. Blocking.
pub fn find_venvs(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![(PathBuf::new(), 0usize)];
    while let Some((rel, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(root.join(&rel)) else { continue };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let name = entry.file_name();
            let path = rel.join(&name);
            if is_venv(&root.join(&path)) {
                found.push(path);
            } else if depth < MAX_DEPTH && !matches!(name.to_string_lossy().as_ref(), "node_modules" | "target" | ".git" | "__pycache__") {
                stack.push((path, depth + 1));
            }
        }
    }
    found.sort();
    found
}

/// Removes the Python virtual environments a fresh clone carried over from the folder it was cloned from: each holds
/// absolute paths into that folder (its `bin/activate`, editable installs), so code run in the clone would import the
/// other folder's files. Only call it on a copy the board just made, never on the project folder. Returns what was
/// removed. Blocking.
pub fn remove_venvs(clone: &Path) -> Vec<PathBuf> {
    let found = find_venvs(clone);
    for rel in &found {
        let p = clone.join(rel);
        if let Err(e) = fs::remove_dir_all(&p) {
            eprintln!("couldn't remove the Python environment {} from a new copy: {e}", p.display());
        }
    }
    found
}

/// One lockfile in a `LockSnapshot`: its size and SHA-1 (hex).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LockEntry {
    pub size: u64,
    pub sha1: String,
}

/// The lockfile set of a folder at one moment (relative path → size and hash), small enough to keep with a ticket
/// (serde), so a later check can compare a clone against the feature copy as it was when cloned.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LockSnapshot {
    pub files: BTreeMap<String, LockEntry>,
}

fn hash_file(path: &Path) -> Option<String> {
    let mut f = fs::File::open(path).ok()?;
    let mut h = Sha1::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// The main ticket field holding the `LockSnapshot` of its folder taken when its setup last succeeded.
pub const SETUP_LOCKS: &str = "setupLocks";

/// True when `dir`'s package lists differ from what the main ticket `main` last installed (`SETUP_LOCKS`). False
/// when the main ticket never recorded one (an older ticket: its `setupPending` decides). Blocking.
pub fn differs_from_installed(main: &serde_json::Value, dir: &Path) -> bool {
    let Some(snap) = main.get(SETUP_LOCKS).and_then(|v| serde_json::from_value::<LockSnapshot>(v.clone()).ok()) else { return false };
    snap.differs_from(dir)
}

impl LockSnapshot {
    /// Reads the lockfile set of `dir` (same walk as `lockfiles_differ`). Blocking.
    pub fn take(dir: &Path) -> Self {
        let mut files = BTreeMap::new();
        for rel in find_lockfiles(dir) {
            let p = dir.join(&rel);
            let (Ok(meta), Some(sha1)) = (fs::metadata(&p), hash_file(&p)) else { continue };
            files.insert(rel.to_string_lossy().to_string(), LockEntry { size: meta.len(), sha1 });
        }
        Self { files }
    }

    /// True when `dir`'s lockfiles now differ from this snapshot: a file added or removed, or a size or hash change.
    /// Hashes only files whose size matches. Blocking.
    pub fn differs_from(&self, dir: &Path) -> bool {
        let now = find_lockfiles(dir);
        if now.len() != self.files.len() {
            return true;
        }
        now.iter().any(|rel| {
            let Some(old) = self.files.get(rel.to_string_lossy().as_ref()) else { return true };
            let p = dir.join(rel);
            match fs::metadata(&p) {
                Ok(m) if m.len() == old.size => hash_file(&p).as_deref() != Some(old.sha1.as_str()),
                _ => true,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) -> String {
        git_out(dir, args).unwrap_or_else(|e| panic!("{e}"))
    }

    fn make_repo(parent: &Path) -> PathBuf {
        let dir = parent.join("repo");
        fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.email", "t@example.com"]);
        git(&dir, &["config", "user.name", "t"]);
        git(&dir, &["config", "commit.gpgsign", "false"]);
        fs::write(dir.join("README.md"), "hello\n").unwrap();
        fs::write(dir.join(".gitignore"), "node_modules/\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-qm", "init"]);
        dir
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clone_dir_copies_nested_files_and_symlinks() {
        let t = tempfile::tempdir().unwrap();
        let src = t.path().join("src");
        fs::create_dir_all(src.join("a/b")).unwrap();
        fs::write(src.join("a/b/c.txt"), "deep").unwrap();
        fs::write(src.join("top.txt"), "top").unwrap();
        std::os::unix::fs::symlink("a/b/c.txt", src.join("link")).unwrap();
        std::os::unix::fs::symlink("/nonexistent/target", src.join("dangling")).unwrap();
        let dst = t.path().join("nested/dst");
        assert_eq!(clone_dir(&src, &dst), Ok(CloneHow::Apfs));
        assert_eq!(fs::read_to_string(dst.join("a/b/c.txt")).unwrap(), "deep");
        assert_eq!(fs::read_to_string(dst.join("top.txt")).unwrap(), "top");
        assert_eq!(fs::read_link(dst.join("link")).unwrap(), PathBuf::from("a/b/c.txt"));
        assert_eq!(fs::read_link(dst.join("dangling")).unwrap(), PathBuf::from("/nonexistent/target"));
        // Writing the clone leaves the source alone.
        fs::write(dst.join("top.txt"), "changed").unwrap();
        assert_eq!(fs::read_to_string(src.join("top.txt")).unwrap(), "top");
    }

    #[test]
    fn clone_dir_failing_paths_leave_nothing() {
        let t = tempfile::tempdir().unwrap();
        let missing = t.path().join("missing");
        let dst = t.path().join("dst");
        assert!(clone_dir(&missing, &dst).is_err());
        assert!(!dst.exists());
        let file = t.path().join("file");
        fs::write(&file, "x").unwrap();
        assert!(clone_dir(&file, &dst).unwrap_err().contains("not a folder"));
        assert!(!dst.exists());
        let src = t.path().join("src");
        fs::create_dir(&src).unwrap();
        fs::create_dir(&dst).unwrap();
        fs::write(dst.join("keep"), "mine").unwrap();
        assert!(clone_dir(&src, &dst).unwrap_err().contains("already exists"));
        assert_eq!(fs::read_to_string(dst.join("keep")).unwrap(), "mine");
    }

    /// A disk image formatted as HFS+ (no clonefile): set CKANBAN_NON_APFS_DIR to a folder on such a volume to run.
    #[cfg(target_os = "macos")]
    #[test]
    fn clone_dir_on_non_apfs_volume() {
        let Ok(dir) = std::env::var("CKANBAN_NON_APFS_DIR") else { return };
        let src = Path::new(&dir).join(format!("src-{}", std::process::id()));
        fs::create_dir_all(src.join("x")).unwrap();
        fs::write(src.join("x/f"), "f").unwrap();
        let dst = Path::new(&dir).join(format!("dst-{}", std::process::id()));
        let err = clone_dir(&src, &dst).unwrap_err();
        assert!(err.contains("not APFS"), "{err}");
        assert!(!dst.exists());
        let _ = fs::remove_dir_all(&src);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clone_worktree_gets_its_own_entry_branch_and_clean_status() {
        let t = tempfile::tempdir().unwrap();
        let repo = make_repo(t.path());
        let wts = t.path().join("wts");
        let feature = wts.join("feature");
        git(&repo, &["worktree", "add", "-q", "-b", "ck/feature", &feature.to_string_lossy(), "main"]);
        // Committed, uncommitted, staged, untracked and ignored state in the feature copy.
        fs::write(feature.join("committed.txt"), "c\n").unwrap();
        git(&feature, &["add", "committed.txt"]);
        git(&feature, &["commit", "-qm", "feature work"]);
        fs::write(feature.join("README.md"), "edited\n").unwrap();
        fs::write(feature.join("staged.txt"), "s\n").unwrap();
        git(&feature, &["add", "staged.txt"]);
        fs::write(feature.join("untracked.txt"), "u\n").unwrap();
        fs::create_dir_all(feature.join("node_modules/pkg")).unwrap();
        fs::write(feature.join("node_modules/pkg/index.js"), "x").unwrap();
        let feature_head = git(&feature, &["rev-parse", "HEAD"]);
        let feature_status = git(&feature, &["status", "--porcelain"]);

        let task = wts.join("task1");
        clone_worktree(&repo, &feature, &task, "ck/task1").unwrap();

        assert_eq!(git(&task, &["status", "--porcelain"]), feature_status);
        assert_eq!(git(&task, &["rev-parse", "--abbrev-ref", "HEAD"]), "ck/task1");
        assert_eq!(git(&task, &["rev-parse", "HEAD"]), feature_head);
        assert!(task.join("node_modules/pkg/index.js").exists());
        let list = git(&repo, &["worktree", "list", "--porcelain"]);
        let task_canon = fs::canonicalize(&task).unwrap();
        assert!(list.contains(&format!("worktree {}", task_canon.display())), "{list}");
        assert!(list.contains("branch refs/heads/ck/task1"));
        assert!(list.contains("branch refs/heads/ck/feature"));
        assert!(!list.contains(".ckclone-"), "{list}");
        assert!(!fs::read_dir(&wts).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(".ckclone-")));
        // The feature copy's own entry and index are untouched.
        assert_eq!(git(&feature, &["status", "--porcelain"]), feature_status);

        // A commit in the clone moves only the clone's branch.
        git(&task, &["add", "-A"]);
        git(&task, &["commit", "-qm", "task work"]);
        assert_eq!(git(&repo, &["rev-parse", "ck/feature"]), feature_head);
        assert_ne!(git(&repo, &["rev-parse", "ck/task1"]), feature_head);
        assert_eq!(git(&feature, &["status", "--porcelain"]), feature_status);
        // The feature copy can fast-forward to the task branch once its own edits are put away (the tool merge).
        git(&feature, &["reset", "-q", "--hard"]);
        git(&feature, &["clean", "-qfd"]);
        git(&feature, &["merge", "-q", "--ff-only", "ck/task1"]);
        // And git can remove the clone like any copy.
        git(&repo, &["worktree", "remove", "--force", &task.to_string_lossy()]);
        assert!(!task.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clone_worktree_failures_leave_nothing() {
        let t = tempfile::tempdir().unwrap();
        let repo = make_repo(t.path());
        let wts = t.path().join("wts");
        let feature = wts.join("feature");
        git(&repo, &["worktree", "add", "-q", "-b", "ck/feature", &feature.to_string_lossy(), "main"]);
        // Branch already exists: no folder, no extra entry.
        let task = wts.join("task");
        assert!(clone_worktree(&repo, &feature, &task, "ck/feature").is_err());
        assert!(!task.exists());
        // Not a worktree (the repo itself has a .git folder).
        assert!(clone_worktree(&repo, &repo, &task, "ck/x").is_err());
        assert!(!task.exists());
        // dst exists.
        fs::create_dir_all(&task).unwrap();
        assert!(clone_worktree(&repo, &feature, &task, "ck/y").unwrap_err().contains("already exists"));
        let list = git(&repo, &["worktree", "list", "--porcelain"]);
        assert_eq!(list.matches("worktree ").count(), 2, "{list}");
        assert!(git(&repo, &["branch", "--list", "ck/x", "ck/y"]).is_empty());
        assert!(!fs::read_dir(&wts).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(".ckclone-")));
    }

    #[test]
    fn lockfile_check() {
        let t = tempfile::tempdir().unwrap();
        let (a, b) = (t.path().join("a"), t.path().join("b"));
        for d in [&a, &b] {
            fs::create_dir_all(d.join("apps/web")).unwrap();
            fs::write(d.join("package-lock.json"), "{\"v\":1}").unwrap();
            fs::write(d.join("apps/web/bun.lock"), "lock").unwrap();
            fs::write(d.join("README.md"), "same").unwrap();
        }
        let snap = LockSnapshot::take(&a);
        assert_eq!(snap.files.len(), 2);
        assert!(!lockfiles_differ(&a, &b));
        assert!(!snap.differs_from(&b));
        // Non-lockfile changes don't count.
        fs::write(b.join("README.md"), "other").unwrap();
        assert!(!lockfiles_differ(&a, &b));
        // Lockfiles inside node_modules, target and too deep are ignored.
        fs::create_dir_all(b.join("node_modules/x")).unwrap();
        fs::write(b.join("node_modules/x/package-lock.json"), "z").unwrap();
        fs::create_dir_all(b.join("target")).unwrap();
        fs::write(b.join("target/Cargo.lock"), "z").unwrap();
        fs::create_dir_all(b.join("1/2/3/4/5")).unwrap();
        fs::write(b.join("1/2/3/4/5/yarn.lock"), "z").unwrap();
        assert!(!lockfiles_differ(&a, &b));
        assert!(!snap.differs_from(&b));
        // Changed bytes, same size (nested).
        fs::write(b.join("apps/web/bun.lock"), "LOCK").unwrap();
        assert!(lockfiles_differ(&a, &b));
        assert!(snap.differs_from(&b));
        // Changed size.
        fs::write(b.join("apps/web/bun.lock"), "lock2").unwrap();
        assert!(lockfiles_differ(&a, &b));
        assert!(snap.differs_from(&b));
        fs::write(b.join("apps/web/bun.lock"), "lock").unwrap();
        assert!(!lockfiles_differ(&a, &b));
        // Added.
        fs::write(b.join("Cargo.lock"), "c").unwrap();
        assert!(lockfiles_differ(&a, &b));
        assert!(snap.differs_from(&b));
        fs::remove_file(b.join("Cargo.lock")).unwrap();
        assert!(!snap.differs_from(&b));
        // Removed.
        fs::remove_file(b.join("package-lock.json")).unwrap();
        assert!(lockfiles_differ(&a, &b));
        assert!(snap.differs_from(&b));
        // Snapshot round-trips through JSON.
        let back: LockSnapshot = serde_json::from_str(&serde_json::to_string(&snap).unwrap()).unwrap();
        assert_eq!(back, snap);
    }

    #[test]
    fn venvs_are_found_by_their_pyvenv_cfg_and_removed() {
        let t = tempfile::tempdir().unwrap();
        let d = t.path();
        for v in [".venv", "env", "apps/api/venv"] {
            fs::create_dir_all(d.join(v).join("lib")).unwrap();
            fs::write(d.join(v).join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        }
        // A folder called env or venv without pyvenv.cfg is ordinary source.
        fs::create_dir_all(d.join("src/env")).unwrap();
        fs::write(d.join("src/env/config.py"), "x = 1\n").unwrap();
        fs::create_dir_all(d.join("node_modules/x/.venv")).unwrap();
        fs::write(d.join("node_modules/x/.venv/pyvenv.cfg"), "").unwrap();
        std::os::unix::fs::symlink(d.join(".venv"), d.join("linked")).unwrap();
        assert_eq!(find_venvs(d), [PathBuf::from(".venv"), PathBuf::from("apps/api/venv"), PathBuf::from("env")]);
        assert_eq!(remove_venvs(d).len(), 3);
        assert!(!d.join(".venv").exists() && !d.join("env").exists() && !d.join("apps/api/venv").exists());
        assert!(d.join("src/env/config.py").exists() && d.join("node_modules/x/.venv/pyvenv.cfg").exists());
        assert!(find_venvs(d).is_empty());
    }
}

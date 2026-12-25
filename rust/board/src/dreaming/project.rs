//! A project's own files: whether only the user works on it, which files Dreaming may change, and changing one file on
//! its own. In a project with version history that is one small commit with only that file, so nobody's unsaved edits are
//! touched; a plain folder just gets the new text. When any of this isn't plainly fine the change becomes a ticket.
//!
//! Blocking (git on the blocking pool).

use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;

use crate::git::cmd::{RunResult, run};
use super::test_stop;
use crate::git::repo;
use crate::tickets::writer::block;

const QUICK: Duration = Duration::from_secs(20);
/// A commit may run the project's own checks first.
const SLOW: Duration = Duration::from_secs(300);
/// A file longer than this isn't one Dreaming edits.
pub const FILE_MAX: u64 = 200_000;

fn git(folder: &Path, args: &[&str], time: Duration) -> RunResult {
    let cmd: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    // Never a question for a password: there is nobody to answer it.
    block(run(&cmd, folder, &[("GIT_TERMINAL_PROMPT", "0")], Some(time)))
}

/// Whether colleagues share the project (everything that can't be told counts as shared), and the names of the people in
/// its version history. Reads the whole history's names once: a second or so on a very long one, at night.
pub fn look(folder: &Path) -> (bool, Vec<String>) {
    let kind = block(repo::repo_kind(folder, true));
    // A link says nothing about where the folder really is.
    let real = folder.canonicalize();
    let off = synced(folder) || real.as_ref().map_or(true, |r| synced(r));
    if !kind.committed() {
        return (off || kind.as_str() == "empty" || unread_history(folder), Vec::new());
    }
    // Real branches only: the board keeps snapshots of its own beside them (`refs/ckanban/...`), which nobody wrote.
    let log = git(folder, &["log", "HEAD", "--branches", "--remotes", "--format=%an%x09%ae"], QUICK);
    let mut people: Vec<(String, String)> = log.out().lines().filter_map(|l| l.split_once('\t')).map(|(n, m)| (n.trim().to_string(), m.trim().to_lowercase())).collect();
    people.sort();
    people.dedup();
    people.retain(|(n, m)| !robot(&n.to_lowercase(), m));
    let names = people.iter().map(|p| p.0.clone()).collect();
    let conf = |k: &str| {
        let r = git(folder, &["config", k], QUICK);
        if r.ok() { r.out().trim().to_lowercase() } else { String::new() }
    };
    let (mail, name) = (conf("user.email"), conf("user.name"));
    let shallow = git(folder, &["rev-parse", "--is-shallow-repository"], QUICK);
    let owners = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].iter().any(|f| folder.join(f).exists());
    if off || owners || !shallow.ok() || shallow.out() == "true" || !log.ok() {
        return (true, names);
    }
    let me = |(n, m): &(String, String)| (!mail.is_empty() && *m == mail) || (!name.is_empty() && n.to_lowercase() == name);
    let remote = kind.as_str() == "remote";
    if mail.is_empty() && name.is_empty() {
        return (people.len() > 1 || remote, names);
    }
    (people.iter().any(|p| !me(p)) || (people.is_empty() && remote), names)
}

/// A version history is there, but git can't read it: the folder only looks like a plain one.
fn unread_history(folder: &Path) -> bool {
    let real = folder.canonicalize().unwrap_or_else(|_| folder.to_path_buf());
    real.ancestors().any(|d| std::fs::symlink_metadata(d.join(".git")).is_ok())
}

fn robot(name: &str, mail: &str) -> bool {
    name.ends_with("[bot]") || mail.contains("[bot]@") || matches!(mail, "noreply@anthropic.com" | "noreply@github.com" | "actions@github.com" | "ckanban@localhost") || name == "github-actions"
}

/// A folder that a sync service may share with others, or one on another disk, which may be a server's.
fn synced(folder: &Path) -> bool {
    if ["/Volumes", "/Network", "/net", "/mnt", "/media"].iter().any(|d| folder.starts_with(d)) {
        return true;
    }
    folder.components().any(|c| {
        let c = c.as_os_str().to_string_lossy().to_lowercase();
        ["dropbox", "onedrive", "google drive", "googledrive", "cloudstorage", "mobile documents", "box sync"].iter().any(|x| c.starts_with(x))
    })
}

/// A path inside the project that Dreaming may write: `AGENTS.md`, a folder's `README.md`, or a skill's `SKILL.md`. The
/// project's front page and Claude's own rules file are the user's to change. Err says why not, for a ticket.
pub fn may_write(folder: &Path, rel: &str) -> Result<PathBuf, String> {
    static SKILL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\.(?:claude|agents)/skills/[A-Za-z0-9_-]+/SKILL\.md$").expect("skills"));
    let p = Path::new(rel);
    if rel.is_empty() || p.is_absolute() || p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("That isn't a file of the project.".into());
    }
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let nested = p.components().count() > 1;
    if !(name == "AGENTS.md" || (name == "README.md" && nested) || SKILL.is_match(rel)) || rel.starts_with(".git/") || rel.contains("node_modules/") {
        return Err(format!("{rel} is not a file that is changed without you."));
    }
    // Through no link: neither the file nor a folder on the way may point out of the project.
    let mut at = folder.to_path_buf();
    for c in p.components() {
        at.push(c);
        match std::fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => return Err(format!("{rel} is a link to another place.")),
            Ok(m) if m.is_file() && m.len() > FILE_MAX => return Err(format!("{rel} is too long to change this way.")),
            _ => {}
        }
    }
    Ok(at)
}

/// How a change of a project file lands.
#[derive(Clone, Debug, PartialEq)]
pub enum Way {
    /// No version history: the file is written.
    Plain,
    /// One commit on the branch the folder is on, which is the project's main one.
    Commit,
}

/// The second line of each of Dreaming's commits.
const MADE_BY: &str = "Made by Dreaming, the board's nightly run.";

/// One board's project folder, and what a change of it has to know.
pub struct Project {
    pub folder: PathBuf,
    pub base: Option<String>,
}

impl Project {
    /// How `rel` can be changed now, Err with the reason when it can't without risk to someone's work.
    pub fn way(&self, rel: &str) -> Result<Way, String> {
        let kind = block(repo::repo_kind(&self.folder, true));
        if !kind.committed() {
            return match kind.as_str() {
                "plain" if !unread_history(&self.folder) => Ok(Way::Plain),
                "plain" => Err("The project's version history can't be read.".into()),
                _ => Err("The project's version history has nothing in it yet.".into()),
            };
        }
        let dirty = git(&self.folder, &["status", "--porcelain", "--untracked-files=all", "--", rel], QUICK);
        if !dirty.ok() || !dirty.stdout.trim().is_empty() {
            return Err(format!("{rel} has edits that aren't saved in the project's version history yet."));
        }
        self.way_there(rel, kind.as_str() == "remote")
    }

    /// `way` for a file whose own state is known already. Nothing is ever sent anywhere: a project with an online copy
    /// would only drift away from it, so its change is a ticket, whose run follows the project's own rules.
    fn way_there(&self, rel: &str, remote: bool) -> Result<Way, String> {
        let folder = &self.folder;
        if git(folder, &["check-ignore", "-q", "--", rel], QUICK).ok() {
            return Err(format!("{rel} isn't kept in the project's version history."));
        }
        let dir = git(folder, &["rev-parse", "--absolute-git-dir"], QUICK);
        let busy = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "index.lock"];
        if !dir.ok() || busy.iter().any(|f| Path::new(dir.out().trim()).join(f).exists()) {
            return Err("Someone is in the middle of a change in this project.".into());
        }
        let saved = self.base.clone().filter(|b| !b.is_empty());
        let main = saved.unwrap_or_else(|| block(repo::detect_base_branch(folder)));
        let main = main.strip_prefix("origin/").unwrap_or(&main).to_string();
        let on = git(folder, &["branch", "--show-current"], QUICK);
        if !on.ok() || on.out().trim() != main {
            return Err("The project folder isn't on its main version right now.".into());
        }
        if remote { Err("The project has an online copy, and Dreaming sends nothing there.".into()) } else { Ok(Way::Commit) }
    }

    /// Writes `text` as `rel` (None takes the file away), when the file still holds `old`. Everything is as it was when
    /// it fails. `note`: the commit's line.
    pub fn write(&self, rel: &str, old: Option<&str>, text: Option<&str>, note: &str) -> Result<(), String> {
        let file = may_write(&self.folder, rel)?;
        let way = self.way(rel)?;
        if std::fs::read_to_string(&file).ok().as_deref() != old {
            return Err(format!("{rel} has changed since."));
        }
        put(&file, rel, text)?;
        test_stop("file written");
        land(&self.folder, &file, rel, &way, old, note.trim())
    }

    /// Goes on with a `write` that a stop cut off after the text was in the file: saves it in the version history. `ours`: whether the file as it is now is just our change of the saved text
    /// (None: not saved yet). With anyone else's edits in it too, the file stays as it is.
    pub fn finish(&self, rel: &str, ours: &dyn Fn(Option<&str>) -> bool, note: &str) -> Result<(), String> {
        let (folder, file) = (&self.folder, may_write(&self.folder, rel)?);
        let kind = block(repo::repo_kind(folder, true));
        let status = git(folder, &["status", "--porcelain", "--untracked-files=all", "--", rel], QUICK);
        if !kind.committed() || !status.ok() {
            return Ok(());
        }
        if status.stdout.trim().is_empty() {
            return Ok(());
        }
        let saved = git(folder, &["show", &format!("HEAD:{rel}")], QUICK);
        let saved = saved.ok().then_some(saved.stdout);
        if !ours(saved.as_deref()) {
            return Ok(());
        }
        match self.way_there(rel, kind.as_str() == "remote") {
            Ok(way) => land(folder, &file, rel, &way, saved.as_deref(), note.trim()),
            Err(e) => put(&file, rel, saved.as_deref()).and(Err(e)),
        }
    }
}

fn put(file: &Path, rel: &str, t: Option<&str>) -> Result<(), String> {
    let r = match t {
        Some(t) => file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| put_text(file, t)),
        None => std::fs::remove_file(file),
    };
    r.map_err(|e| format!("{rel} couldn't be written: {e}"))
}

/// Saves the text just written in the version history, when there is one. The file gets `old` back when it fails.
fn land(folder: &Path, file: &Path, rel: &str, way: &Way, old: Option<&str>, note: &str) -> Result<(), String> {
    if *way == Way::Plain {
        return Ok(());
    }
    let fresh = old.is_none();
    let commit = || -> Result<(), String> {
        if fresh && !git(folder, &["add", "--", rel], QUICK).ok() {
            return Err("the new file couldn't be added".into());
        }
        // `--only`: whatever else is staged or edited stays as it is.
        let r = git(folder, &["commit", "--only", "-m", note, "-m", MADE_BY, "--", rel], SLOW);
        if r.ok() { Ok(()) } else { Err(last_line(&r)) }
    };
    if let Err(e) = commit() {
        if fresh {
            git(folder, &["reset", "-q", "--", rel], QUICK);
        }
        put(file, rel, old)?;
        return Err(format!("The project's own checks refused it: {e}"));
    }
    test_stop("file committed");
    Ok(())
}

/// Keeps the file's own rights, unlike a write to a new file that takes its place.
fn put_text(file: &Path, t: &str) -> std::io::Result<()> {
    let mode = std::fs::metadata(file).ok().map(|m| m.permissions());
    ckanban_core::atomic::atomic_write(file, t)?;
    if let Some(m) = mode {
        std::fs::set_permissions(file, m)?;
    }
    Ok(())
}

fn last_line(r: &RunResult) -> String {
    let t = if r.stderr.trim().is_empty() { &r.stdout } else { &r.stderr };
    super::read::clip(t.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no reason given").trim(), 200)
}

/// The project's files Dreaming can work with: `AGENTS.md` first, then folder READMEs, then skills, by path.
pub fn files(folder: &Path) -> Vec<String> {
    const MAX: usize = 300;
    let mut out: Vec<String> = Vec::new();
    let listed = git(folder, &["ls-files", "-z", "--", "AGENTS.md", "*/AGENTS.md", "*/README.md", ".claude/skills/*/SKILL.md", ".agents/skills/*/SKILL.md"], QUICK);
    if listed.ok() {
        out.extend(listed.stdout.split('\0').filter(|p| !p.is_empty()).map(str::to_string));
    } else {
        let mut left = 3_000;
        walk(folder, folder, 0, &mut left, &mut |rel, _| {
            if rel.ends_with("AGENTS.md") || rel.ends_with("/README.md") || rel.ends_with("/SKILL.md") {
                out.push(rel.to_string());
            }
        });
    }
    out.retain(|p| may_write(folder, p).is_ok());
    out.sort_by_key(|p| (p != "AGENTS.md", !p.ends_with("AGENTS.md"), p.ends_with("SKILL.md"), p.matches('/').count(), p.clone()));
    out.truncate(MAX);
    out
}

/// A plain folder's files, at most `left` entries: a project without version history can be anything.
fn walk(root: &Path, dir: &Path, depth: usize, left: &mut usize, f: &mut dyn FnMut(&str, &Path)) {
    if depth > 6 {
        return;
    }
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if *left == 0 {
            return;
        }
        *left -= 1;
        let (p, name) = (e.path(), e.file_name().to_string_lossy().into_owned());
        let Ok(t) = e.file_type() else { continue };
        if t.is_dir() && (!name.starts_with('.') || matches!(name.as_str(), ".claude" | ".agents")) && !matches!(name.as_str(), "node_modules" | "target" | "dist" | "build" | "vendor") {
            walk(root, &p, depth + 1, left, f);
        } else if t.is_file()
            && let Ok(rel) = p.strip_prefix(root)
        {
            f(&rel.to_string_lossy(), &p);
        }
    }
}

/// Where the project's main version has `words` already: at most `max` lines, `path:line:text`.
pub fn search(folder: &Path, base: Option<&str>, words: &str, max: usize) -> Vec<String> {
    let kind = block(repo::repo_kind(folder, false));
    let mut out = Vec::new();
    if kind.committed() {
        let Some(at) = block(repo::resolve_base_branch(folder, base.unwrap_or(""))) else { return out };
        let r = git(folder, &["grep", "-n", "-I", "-i", "-F", "--max-count=3", "-e", words, &at, "--"], QUICK);
        out.extend(r.stdout.lines().take(max).map(|l| super::read::clip(l.strip_prefix(&format!("{at}:")).unwrap_or(l).trim(), 220)));
        return out;
    }
    let (mut left, find) = (3_000, words.to_lowercase());
    walk(folder, folder, 0, &mut left, &mut |rel, p| {
        if out.len() >= max || std::fs::metadata(p).map_or(true, |m| m.len() > 300_000) {
            return;
        }
        let Ok(t) = std::fs::read_to_string(p) else { return };
        for (i, l) in t.lines().enumerate().filter(|(_, l)| l.to_lowercase().contains(&find)).take(2) {
            out.push(super::read::clip(&format!("{rel}:{}:{}", i + 1, l.trim()), 220));
        }
    });
    out.truncate(max);
    out
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn sh(dir: &Path, args: &[&str]) -> String {
        let o = std::process::Command::new("git")
            .args(["-c", "user.name=Me", "-c", "user.email=me@x.y"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    pub fn repo(files: &[(&str, &str)]) -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        sh(d.path(), &["init", "-q", "-b", "main"]);
        sh(d.path(), &["config", "user.name", "Me"]);
        sh(d.path(), &["config", "user.email", "me@x.y"]);
        for (n, t) in files {
            let f = d.path().join(n);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        }
        sh(d.path(), &["add", "-A"]);
        sh(d.path(), &["commit", "-qm", "first"]);
        d
    }

    fn shared(d: &Path) -> bool {
        look(d).0
    }

    pub fn of(d: &Path, base: Option<&str>) -> Project {
        Project { folder: d.to_path_buf(), base: base.map(str::to_string) }
    }
    fn write(d: &Path, base: Option<&str>, rel: &str, old: Option<&str>, text: Option<&str>, note: &str) -> Result<(), String> {
        of(d, base).write(rel, old, text, note)
    }

    #[test]
    fn who_shares_a_project() {
        let d = repo(&[("AGENTS.md", "a\n")]);
        assert!(!shared(d.path()));
        sh(d.path(), &["commit", "-q", "--allow-empty", "-m", "x", "--author", "dependabot[bot] <1+dependabot[bot]@users.noreply.github.com>"]);
        assert!(!shared(d.path()), "a bot is no colleague");
        sh(d.path(), &["commit", "-q", "--allow-empty", "-m", "x", "--author", "Ann <ann@x.y>"]);
        assert!(shared(d.path()));
        let plain = tempfile::tempdir().unwrap();
        assert!(!shared(plain.path()));
        let cloud = plain.path().join("Dropbox/shop");
        std::fs::create_dir_all(&cloud).unwrap();
        assert!(shared(&cloud));
    }

    #[test]
    fn one_file_is_saved_alone() {
        let d = repo(&[("AGENTS.md", "a\n"), ("src/README.md", "r\n"), ("code.rs", "1\n")]);
        std::fs::write(d.path().join("code.rs"), "2\n").unwrap();
        sh(d.path(), &["add", "code.rs"]);
        std::fs::write(d.path().join("code.rs"), "3\n").unwrap();
        write(d.path(), Some("main"), "AGENTS.md", Some("a\n"), Some("a\nb\n"), "docs: b").unwrap();
        assert_eq!(sh(d.path(), &["show", "--name-only", "--format=%s", "HEAD"]), "docs: b\n\nAGENTS.md");
        assert_eq!(sh(d.path(), &["status", "--porcelain"]), "MM code.rs", "the half finished edit is as it was");
        // A new file, and away again.
        let skill = ".claude/skills/tidy/SKILL.md";
        write(d.path(), None, skill, None, Some("s\n"), "docs: s").unwrap();
        write(d.path(), None, skill, Some("s\n"), None, "docs: no s").unwrap();
        assert!(!d.path().join(skill).exists());
        assert_eq!(sh(d.path(), &["status", "--porcelain"]), "MM code.rs");
    }

    #[test]
    fn a_file_with_unsaved_edits_or_a_refused_save_stays() {
        let d = repo(&[("AGENTS.md", "a\n"), ("src/README.md", "r\n")]);
        std::fs::write(d.path().join("AGENTS.md"), "mine\n").unwrap();
        assert!(write(d.path(), None, "AGENTS.md", Some("mine\n"), Some("x\n"), "m").unwrap_err().contains("aren't saved"));
        assert_eq!(std::fs::read_to_string(d.path().join("AGENTS.md")).unwrap(), "mine\n");
        let hook = d.path().join(".git/hooks/pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(&hook, "#!/bin/sh\necho no readme changes >&2; exit 1\n").unwrap();
        std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        assert!(write(d.path(), None, "src/README.md", Some("r\n"), Some("x\n"), "m").unwrap_err().contains("no readme changes"));
        assert_eq!(std::fs::read_to_string(d.path().join("src/README.md")).unwrap(), "r\n");
        assert_eq!(sh(d.path(), &["status", "--porcelain"]), "M AGENTS.md");
        sh(d.path(), &["checkout", "-q", "-b", "other"]);
        assert!(of(d.path(), Some("main")).way("src/README.md").is_err());
    }

    #[test]
    fn nothing_goes_online() {
        let up = tempfile::tempdir().unwrap();
        sh(up.path(), &["init", "-q", "--bare", "-b", "main"]);
        let d = repo(&[("AGENTS.md", "Push straight to `main` (no pull request).\n")]);
        sh(d.path(), &["remote", "add", "origin", &up.path().to_string_lossy()]);
        sh(d.path(), &["push", "-q", "-u", "origin", "main"]);
        assert!(write(d.path(), None, "AGENTS.md", Some("Push straight to `main` (no pull request).\n"), Some("x\n"), "x").unwrap_err().contains("online copy"));
        assert_eq!(sh(d.path(), &["status", "--porcelain"]), "");
    }

    /// The board keeps snapshots of a run's folder beside the branches, under its own name.
    #[test]
    fn the_boards_snapshots_are_no_colleague() {
        let d = repo(&[("AGENTS.md", "a\n")]);
        for (who, name) in [("ckanban <ckanban@localhost>", "refs/ckanban/rewind/1"), ("Ann <ann@x.y>", "refs/ckanban/rewind/2")] {
            let id = sh(d.path(), &["-c", &format!("user.name={}", who.split(' ').next().unwrap()), "-c", &format!("user.email={}", who.split(['<', '>']).nth(1).unwrap()), "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "snapshot"]);
            sh(d.path(), &["update-ref", name, &id]);
        }
        assert!(!shared(d.path()));
        sh(d.path(), &["branch", "anns", "refs/ckanban/rewind/2"]);
        assert!(shared(d.path()), "a real branch counts");
    }

    #[test]
    fn only_these_files() {
        let d = tempfile::tempdir().unwrap();
        for ok in ["AGENTS.md", "src/README.md", "a/AGENTS.md", ".claude/skills/x/SKILL.md"] {
            assert!(may_write(d.path(), ok).is_ok(), "{ok}");
        }
        for no in ["README.md", "CLAUDE.md", "../AGENTS.md", "/etc/README.md", "src/main.rs", ".git/x/README.md", ""] {
            assert!(may_write(d.path(), no).is_err(), "{no}");
        }
        std::os::unix::fs::symlink("/tmp", d.path().join("l")).unwrap();
        assert!(may_write(d.path(), "l/README.md").is_err());
    }

    /// Finding 9: what can't be told counts as shared.
    #[test]
    fn not_sure_is_shared() {
        let d = repo(&[("AGENTS.md", "a\n")]);
        std::fs::write(d.path().join(".git/config"), "[core\n broken").unwrap();
        assert!(shared(d.path()), "a version history that can't be read");
        assert!(write(d.path(), None, "AGENTS.md", Some("a\n"), Some("b\n"), "x").is_err());

        let cloud = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(cloud.path().join("Dropbox/shop")).unwrap();
        std::os::unix::fs::symlink(cloud.path().join("Dropbox/shop"), cloud.path().join("shop")).unwrap();
        assert!(shared(&cloud.path().join("shop")), "a link to a synced folder");
        assert!(synced(Path::new("/Volumes/Team/shop")), "another disk");

        let d = repo(&[("AGENTS.md", "a\n")]);
        let o = std::process::Command::new("git").args(["commit", "-q", "--allow-empty", "-m", "x", "--author", "Ann <ann@x.y>"]).current_dir(d.path()).env("GIT_COMMITTER_DATE", "2024-01-01T00:00:00Z").env("GIT_AUTHOR_DATE", "2024-01-01T00:00:00Z").output().unwrap();
        assert!(o.status.success());
        assert!(shared(d.path()), "a colleague from long ago");
    }
}

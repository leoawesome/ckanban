//! How big a ticket's change is to review: lines added plus removed, lock files and generated files left out. The
//! board measures it at a run's end (`runloop/review_size.rs`) and warns on the card when it passes the board's
//! `reviewLimit` (lines; 0: off; missing: `DEFAULT_LIMIT`).
//!
//! - A copy or folder with version history: `diff::numstat`, the Changes tab's comparison (counts only).
//! - A folder without it: each run's undo snapshot (`run_undo`) against the folder after the run, line by line here
//!   (`plain_run`); the ticket's size is the sum of its runs not undone.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value};

/// The board's limit when it never set one.
pub const DEFAULT_LIMIT: u64 = 400;
/// Highest limit the settings take.
pub const MAX_LIMIT: u64 = 1_000_000;
/// Files bigger than this aren't read line by line (counted as changed, no lines).
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// The board's limit in lines; 0: off.
pub fn limit(profile: &Map<String, Value>) -> u64 {
    match profile.get("reviewLimit") {
        Some(v) if v.is_number() => v.as_f64().filter(|n| n.is_finite() && *n >= 0.0).map(|n| (n as u64).min(MAX_LIMIT)).unwrap_or(DEFAULT_LIMIT),
        _ => DEFAULT_LIMIT,
    }
}

/// Lock files and generated files: nobody reviews them line by line.
pub fn skipped(path: &str) -> bool {
    const LOCKS: [&str; 14] = [
        "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "Cargo.lock", "Gemfile.lock",
        "poetry.lock", "Pipfile.lock", "composer.lock", "go.sum", "uv.lock", "Podfile.lock",
    ];
    const DIRS: [&str; 8] = ["node_modules", "dist", "build", "out", ".next", "target", "vendor", "__pycache__"];
    const ENDS: [&str; 7] = [".min.js", ".min.css", ".map", ".lock", ".pb.go", "_pb2.py", ".generated.ts"];
    let name = path.rsplit('/').next().unwrap_or(path);
    LOCKS.contains(&name)
        || ENDS.iter().any(|e| name.ends_with(e))
        || path.split('/').rev().skip(1).any(|d| DIRS.contains(&d))
}

/// Lines and files of a `diff::numstat` answer, skipped files left out (a binary file counts as a file, no lines).
pub fn total(stats: &[(Option<u64>, String)]) -> (u64, u64) {
    let kept = stats.iter().filter(|(_, p)| !skipped(p));
    kept.fold((0, 0), |(l, f), (n, _)| (l + n.unwrap_or(0), f + 1))
}

/// The lines of a text file (None: missing, binary or too big).
fn lines_of(p: &Path) -> Option<Vec<Vec<u8>>> {
    let m = fs::symlink_metadata(p).ok()?;
    if !m.is_file() || m.len() > MAX_FILE_BYTES {
        return None;
    }
    let b = fs::read(p).ok()?;
    if b[..b.len().min(8000)].contains(&0) {
        return None;
    }
    let mut v: Vec<Vec<u8>> = b.split(|c| *c == b'\n').map(<[u8]>::to_vec).collect();
    // A last newline ends the last line, it doesn't start an empty one.
    if v.last().is_some_and(Vec::is_empty) {
        v.pop();
    }
    Some(v)
}

/// Lines added plus removed between two versions of a file (None: not there), as lines that appear more often in one
/// version than in the other. Close to `git diff`'s count; a moved line counts zero here (git counts it twice).
pub fn line_delta(before: Option<&[Vec<u8>]>, after: Option<&[Vec<u8>]>) -> u64 {
    let mut count: HashMap<&[u8], i64> = HashMap::new();
    for l in before.unwrap_or(&[]) {
        *count.entry(l.as_slice()).or_default() += 1;
    }
    for l in after.unwrap_or(&[]) {
        *count.entry(l.as_slice()).or_default() -= 1;
    }
    count.values().map(|n| n.unsigned_abs()).sum()
}

/// One run in a folder without version history: (lines, files) between its snapshot (`before`: the snapshot's
/// `before/` folder) and the folder now, for the files it added, changed or deleted. Blocking: reads those files.
pub fn plain_run(project: &Path, before: &Path, changed: &[String]) -> (u64, u64) {
    let mut out = (0, 0);
    for rel in changed.iter().filter(|p| !skipped(p)) {
        let (b, a) = (lines_of(&before.join(rel)), lines_of(&project.join(rel)));
        out.0 += line_delta(b.as_deref(), a.as_deref());
        out.1 += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lines(s: &str) -> Vec<Vec<u8>> {
        s.lines().map(|l| l.as_bytes().to_vec()).collect()
    }

    #[test]
    fn limit_defaults_and_off() {
        let p = |v: Value| v.as_object().cloned().unwrap();
        assert_eq!(limit(&p(json!({}))), 400);
        assert_eq!(limit(&p(json!({ "reviewLimit": 0 }))), 0);
        assert_eq!(limit(&p(json!({ "reviewLimit": 250 }))), 250);
        assert_eq!(limit(&p(json!({ "reviewLimit": null }))), 400);
        assert_eq!(limit(&p(json!({ "reviewLimit": -3 }))), 400);
    }

    #[test]
    fn skips_locks_and_generated() {
        for p in ["package-lock.json", "web/bun.lock", "rust/Cargo.lock", "dist/app.js", "a/node_modules/x/y.js", "x.min.js", "app.js.map"] {
            assert!(skipped(p), "{p}");
        }
        for p in ["src/main.rs", "web/src/App.tsx", "README.md", "build.rs", "distance.ts", "docs/build-notes.md"] {
            assert!(!skipped(p), "{p}");
        }
    }

    #[test]
    fn totals_leave_skipped_out() {
        let s = vec![(Some(10), "src/a.rs".to_string()), (Some(900), "Cargo.lock".to_string()), (None, "logo.png".to_string())];
        assert_eq!(total(&s), (10, 2));
        assert_eq!(total(&crate::git::diff::parse_numstat("3\t1\tsrc/a.rs\0-\t-\timg.png\0")), (4, 2));
    }

    #[test]
    fn line_delta_counts_added_and_removed() {
        let (a, b) = (lines("one\ntwo\nthree"), lines("one\n2\nthree\nfour"));
        assert_eq!(line_delta(Some(&a), Some(&b)), 3);
        assert_eq!(line_delta(None, Some(&b)), 4);
        assert_eq!(line_delta(Some(&a), None), 3);
        assert_eq!(line_delta(Some(&a), Some(&a)), 0);
    }

    #[test]
    fn plain_run_reads_both_sides() {
        let t = std::env::temp_dir().join(format!("ckanban-review-size-{}", std::process::id()));
        let (proj, before) = (t.join("p"), t.join("b"));
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(&before).unwrap();
        fs::write(before.join("a.txt"), "x\ny\n").unwrap();
        fs::write(proj.join("a.txt"), "x\nz\nw\n").unwrap();
        fs::write(proj.join("new.txt"), "1\n2\n").unwrap();
        fs::write(proj.join("package-lock.json"), "{}\n".repeat(50)).unwrap();
        let got = plain_run(&proj, &before, &["a.txt".into(), "new.txt".into(), "package-lock.json".into(), "gone.txt".into()]);
        assert_eq!(got, (3 + 2, 3));
        let _ = fs::remove_dir_all(&t);
    }
}

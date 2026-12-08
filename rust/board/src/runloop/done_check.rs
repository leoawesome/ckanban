//! The done check: a board's `doneCheck` command (for example `npm test`) that the board runs in the ticket's copy
//! (or the folder itself) after a run that changed files says it's done. A pass lets the ticket end as the run said; a
//! failure resumes the same session with the output; after `TRIES` failures in a row the ticket comes back to the user
//! (Review, outcome blocked) with Try again and Mark done anyway.
//!
//! What the ticket keeps: `doneChecks`, the newest `MAX_ENTRIES` checks (`{at, state, command, try, exitCode?,
//! timedOut?, output?, startedAt?}`; `state` is `running`, `passed`, `failed`, `gaveUp`, `stopped`, `skipped`, `retry`
//! (the user's Try again) or `overridden` (Mark done anyway)), and `skipDoneCheck` (the user's per-ticket skip).
//! Nothing here holds a lock or blocks the runtime: the folder look and the command run as child processes or on
//! the blocking pool.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// Failed checks in a row before the ticket comes back to the user.
pub const TRIES: usize = 2;
/// Checks a ticket keeps (the chat shows each one where it happened).
pub const MAX_ENTRIES: usize = 20;
/// Output lines kept per check.
pub const TAIL_LINES: usize = 200;
/// Output characters kept per check (a few very long lines must not grow the ticket file).
const TAIL_CHARS: usize = 24_000;
/// Output lines sent to Claude with a failure.
const PROMPT_LINES: usize = 80;
/// The check is stopped after this long (`CKANBAN_DONE_CHECK_LIMIT_MS` shortens it for tests only).
pub fn limit() -> Duration {
    std::env::var("CKANBAN_DONE_CHECK_LIMIT_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0).map(Duration::from_millis).unwrap_or(Duration::from_secs(15 * 60))
}

/// The board's check command, None when off (empty).
pub fn command(profile: &Map<String, Value>) -> Option<String> {
    profile.get("doneCheck").and_then(Value::as_str).map(str::trim).filter(|c| !c.is_empty()).map(str::to_string)
}

/// The ticket's checks, oldest first.
pub fn entries(t: &Map<String, Value>) -> Vec<Value> {
    t.get("doneChecks").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn state(e: &Value) -> &str {
    e.get("state").and_then(Value::as_str).unwrap_or("")
}

/// Failed checks since the round began (after the last pass, give-up, Try again, skip or stop), a running one not counted.
pub fn failed_in_round(list: &[Value]) -> usize {
    list.iter().rev().filter(|e| state(e) != "running").take_while(|e| state(e) == "failed").count()
}

/// A failure Claude is still fixing, or the user's Try again: the next "done" is checked even if nothing changed.
pub fn owed(list: &[Value]) -> bool {
    matches!(list.iter().rev().find(|e| state(e) != "running").map(state), Some("failed" | "retry"))
}

/// The list with `e` added (a running entry at the end replaced), cut to `MAX_ENTRIES`.
pub fn with_entry(mut list: Vec<Value>, e: Value) -> Value {
    if list.last().is_some_and(|l| state(l) == "running") {
        list.pop();
    }
    list.push(e);
    let cut = list.len().saturating_sub(MAX_ENTRIES);
    Value::Array(list.split_off(cut))
}

/// The last lines of the output, at most `TAIL_LINES` lines and `TAIL_CHARS` characters.
pub fn tail(output: &str) -> String {
    let t = crate::git::setup::tail_lines(output, TAIL_LINES);
    if t.len() <= TAIL_CHARS {
        return t;
    }
    let mut start = t.len() - TAIL_CHARS;
    while !t.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &t[start..])
}

/// How the check ended, for Claude and the note: "exit code 1", "it ran out of time after 15 minutes".
pub fn how(exit_code: Option<i32>, timed_out: bool) -> String {
    if timed_out {
        format!("it ran out of time after {}", crate::git::setup::span_text(limit()))
    } else {
        match exit_code {
            Some(c) => format!("exit code {c}"),
            None => "it could not run".into(),
        }
    }
}

/// The message that resumes Claude after a failed check (the chat shows only its note).
pub fn failure_prompt(cmd: &str, try_no: usize, exit_code: Option<i32>, timed_out: bool, output: &str) -> String {
    let lines = crate::git::setup::tail_lines(output, PROMPT_LINES);
    let body = format!(
        "# Done check failed (try {try_no} of {TRIES})\nYou said this ticket is done, so the board ran its done check `{cmd}` in this folder, and it failed ({}). The last lines of its output:\n```\n{lines}\n```\nFix what made it fail, run `{cmd}` yourself until it passes, then land your work as before and end with your result line again; the board runs the check once more when you say done. If it can't pass because of something this ticket didn't cause (for example tests that were already failing before it started), don't change unrelated code: say so plainly in your summary and end with status \"done\"; after {TRIES} failed checks the ticket comes back to the user, who decides.",
        how(exit_code, timed_out)
    );
    crate::prompts::rules::context(&format!("The done check failed (try {try_no} of {TRIES})"), &body, &[])
}

/// The message Try again resumes Claude with.
pub fn retry_prompt(cmd: &str, last: Option<&Value>) -> String {
    let out = last.and_then(|e| e.get("output")).and_then(Value::as_str).unwrap_or("");
    let lines = crate::git::setup::tail_lines(out, PROMPT_LINES);
    let body = format!(
        "# Try the done check again\nThe user asked you to try again: the board's done check `{cmd}` failed {TRIES} times. The last lines of its output:\n```\n{lines}\n```\nFix what makes it fail, run `{cmd}` yourself until it passes, then land your work and end with your result line; the board runs the check again (up to {TRIES} more tries). If it can't pass because of something this ticket didn't cause, say so plainly in your summary."
    );
    crate::prompts::rules::context("Try the done check again", &body, &[])
}

/// The prompt line for runs on a board with a check.
pub fn prompt_note(cmd: &str) -> String {
    crate::prompts::rules::context(
        "Done check",
        &format!("# Done check\nBefore this ticket can end as done, the board runs `{cmd}` in this folder when your run changed files. If it fails, you get the output and keep working. Run `{cmd}` yourself and make it pass before you land or push your work."),
        &[],
    )
}

/// A run's Edit, Write or NotebookEdit tool calls (the files Claude's own tools changed).
pub fn edited_in(events: &[Value]) -> bool {
    events.iter().any(|e| {
        e.get("type").and_then(Value::as_str) == Some("assistant")
            && e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array).is_some_and(|c| {
                c.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use") && matches!(b.get("name").and_then(Value::as_str), Some("Edit" | "Write" | "NotebookEdit" | "MultiEdit")))
            })
    })
}

/// The folder as a run starts, to tell afterwards whether it changed.
#[derive(Debug, Clone)]
pub enum Mark {
    /// Version history: HEAD and the changed paths (`git status`).
    Git(String),
    /// A plain folder: when the run started (files changed after it count).
    Plain(SystemTime),
}

async fn git_key(dir: &Path) -> Option<String> {
    let head = crate::git::cmd::run(&["git", "rev-parse", "HEAD"], dir, &[], Some(Duration::from_secs(30))).await;
    if !head.ok() {
        return None;
    }
    let st = crate::git::cmd::run(&["git", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], dir, &[], Some(Duration::from_secs(60))).await;
    if !st.ok() {
        return None;
    }
    Some(format!("{}|{}", head.out(), st.stdout))
}

pub async fn mark(dir: &Path) -> Mark {
    match git_key(dir).await {
        Some(k) => Mark::Git(k),
        None => Mark::Plain(SystemTime::now()),
    }
}

/// Folders a plain folder's look skips (dependencies, build output, caches).
const SKIP: [&str; 9] = ["node_modules", "dist", "build", "out", "target", "vendor", "coverage", "tmp", "__pycache__"];
/// Entries a plain folder's look reads at most. A shortcut while folders are small enough: past it a change deeper
/// in is missed, and only the run's own edit tools tell.
const MAX_SCAN: usize = 20_000;

/// Any file changed since `since` (blocking: a bounded walk, newest first not needed).
fn changed_since(dir: &Path, since: SystemTime) -> bool {
    let mut stack: Vec<PathBuf> = vec![dir.to_path_buf()];
    let mut seen = 0usize;
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen > MAX_SCAN {
                return false;
            }
            let name = e.file_name();
            let name = name.to_string_lossy();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if !name.starts_with('.') && !SKIP.contains(&name.as_ref()) {
                    stack.push(e.path());
                }
                continue;
            }
            if e.metadata().ok().and_then(|m| m.modified().ok()).is_some_and(|m| m > since) {
                return true;
            }
        }
    }
    false
}

/// The folder changed since `m` was taken.
pub async fn changed(dir: &Path, m: &Mark) -> bool {
    match m {
        Mark::Git(before) => git_key(dir).await.is_none_or(|now| &now != before),
        Mark::Plain(at) => {
            let (d, at) = (dir.to_path_buf(), *at);
            tokio::task::spawn_blocking(move || changed_since(&d, at)).await.unwrap_or(false)
        }
    }
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// The command the board suggests for a folder (`POST /api/profiles/:slug/detect-check`): `{command, from}`, an
/// empty command when none was found. Reads a few files at the folder's top (blocking).
pub fn detect_check(repo: &Path) -> Value {
    let has = |f: &str| repo.join(f).is_file();
    if let Some(pkg) = std::fs::read_to_string(repo.join("package.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        let test = pkg.get("scripts").and_then(|s| s.get("test")).and_then(Value::as_str).unwrap_or("");
        // npm's placeholder ("Error: no test specified") is not a test.
        if !test.trim().is_empty() && !test.contains("no test specified") {
            let cmd = if has("bun.lock") || has("bun.lockb") {
                "bun run test"
            } else if has("pnpm-lock.yaml") {
                "pnpm test"
            } else if has("yarn.lock") {
                "yarn test"
            } else {
                "npm test"
            };
            return json!({ "command": cmd, "from": "package.json" });
        }
    }
    if has("Cargo.toml") {
        return json!({ "command": "cargo test", "from": "Cargo.toml" });
    }
    if has("go.mod") {
        return json!({ "command": "go test ./...", "from": "go.mod" });
    }
    let pytest = has("pytest.ini") || has("conftest.py") || std::fs::read_to_string(repo.join("pyproject.toml")).is_ok_and(|t| t.contains("pytest"));
    if pytest {
        let cmd = if has("uv.lock") {
            "uv run pytest"
        } else if has("poetry.lock") {
            "poetry run pytest"
        } else {
            "pytest"
        };
        let from = if has("pytest.ini") { "pytest.ini" } else if has("pyproject.toml") { "pyproject.toml" } else { "conftest.py" };
        return json!({ "command": cmd, "from": from });
    }
    json!({ "command": "", "from": null })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(s: &str) -> Value {
        json!({ "state": s })
    }

    #[test]
    fn rounds_count_failures_since_the_last_end() {
        assert_eq!(failed_in_round(&[]), 0);
        assert_eq!(failed_in_round(&[e("failed")]), 1);
        assert_eq!(failed_in_round(&[e("failed"), e("running")]), 1);
        assert_eq!(failed_in_round(&[e("failed"), e("gaveUp")]), 0);
        assert_eq!(failed_in_round(&[e("failed"), e("gaveUp"), e("retry"), e("failed")]), 1);
        assert!(owed(&[e("failed")]));
        assert!(owed(&[e("gaveUp"), e("retry"), e("running")]));
        assert!(!owed(&[e("failed"), e("gaveUp")]));
        assert!(!owed(&[e("passed")]));
    }

    #[test]
    fn with_entry_replaces_a_running_one_and_keeps_the_newest() {
        let v = with_entry(vec![e("failed"), e("running")], e("passed"));
        assert_eq!(v, json!([{ "state": "failed" }, { "state": "passed" }]));
        let many: Vec<Value> = (0..MAX_ENTRIES).map(|i| json!({ "state": "passed", "i": i })).collect();
        let v = with_entry(many, e("failed"));
        assert_eq!(v.as_array().unwrap().len(), MAX_ENTRIES);
        assert_eq!(v[0]["i"], 1);
    }

    #[test]
    fn tail_keeps_the_last_lines() {
        let out: String = (0..500).map(|i| format!("line {i}\n")).collect();
        let t = tail(&out);
        assert_eq!(t.lines().count(), TAIL_LINES);
        assert!(t.ends_with("line 499"));
        let wide = "x".repeat(100_000);
        assert!(tail(&wide).chars().count() <= TAIL_CHARS + 1);
    }

    #[test]
    fn finds_a_command_to_suggest() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(detect_check(d.path())["command"], "");
        std::fs::write(d.path().join("package.json"), r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#).unwrap();
        assert_eq!(detect_check(d.path())["command"], "");
        std::fs::write(d.path().join("package.json"), r#"{"scripts":{"test":"vitest"}}"#).unwrap();
        assert_eq!(detect_check(d.path()), json!({ "command": "npm test", "from": "package.json" }));
        std::fs::write(d.path().join("bun.lock"), "").unwrap();
        assert_eq!(detect_check(d.path())["command"], "bun run test");
        let r = tempfile::tempdir().unwrap();
        std::fs::write(r.path().join("Cargo.toml"), "").unwrap();
        assert_eq!(detect_check(r.path())["command"], "cargo test");
        let p = tempfile::tempdir().unwrap();
        std::fs::write(p.path().join("pyproject.toml"), "[tool.pytest.ini_options]").unwrap();
        std::fs::write(p.path().join("uv.lock"), "").unwrap();
        assert_eq!(detect_check(p.path()), json!({ "command": "uv run pytest", "from": "pyproject.toml" }));
    }

    #[test]
    fn edit_tools_count_as_changes() {
        let ev = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Write", "input": {} }] } });
        assert!(edited_in(&[ev]));
        let read = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Read", "input": {} }] } });
        assert!(!edited_in(&[read]));
    }

    #[tokio::test]
    async fn a_plain_folder_changes_when_a_file_is_written_after_the_mark() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.txt"), "a").unwrap();
        let m = Mark::Plain(SystemTime::now() + Duration::from_millis(5));
        assert!(!changed(d.path(), &m).await);
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(d.path().join("b.txt"), "b").unwrap();
        assert!(changed(d.path(), &m).await);
    }
}

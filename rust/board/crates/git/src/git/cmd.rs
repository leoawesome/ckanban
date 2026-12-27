//! Running `git`, `gh` and other commands as child processes (`run` and `which` in `src/runs/git.ts`). Every git call
//! stays a child process, as in Bun; none of it runs on a lock or blocks the runtime.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl RunResult {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    /// stdout without the surrounding white space (`.stdout.trim()`).
    pub fn out(&self) -> &str {
        self.stdout.trim()
    }
}

/// After a command with a limit ended or was killed, how long its output pipes may stay open at the least (something it
/// left behind may hold them).
const PIPE_GRACE: Duration = Duration::from_secs(2);

/// `run(cmd, cwd, env, timeoutMs)`: the command's exit code and output. A command that can't start is code -1 with the
/// reason in stderr; one killed after `timeout` is code -1 with "timed out after Ns" added to stderr. The limit
/// holds for the helpers the command starts too (`git fetch` leaves the talking to `git-remote-https` or `ssh`): they
/// share a process group of their own and are killed with it, so a silent server can't hold the caller.
pub async fn run(cmd: &[&str], cwd: &Path, env: &[(&str, &str)], timeout: Option<Duration>) -> RunResult {
    go(cmd, cwd, env, timeout, None, usize::MAX).await
}

/// `run` that keeps at most `max` bytes of output: with more the command is stopped, and the result is code -1 with "too
/// much output" in stderr. For commands whose output grows with the project (`git grep`, `git log`).
pub async fn run_max(cmd: &[&str], cwd: &Path, env: &[(&str, &str)], timeout: Option<Duration>, max: usize) -> RunResult {
    let mut r = go(cmd, cwd, env, timeout, None, max).await;
    if r.stdout.len() > max {
        r.code = -1;
        r.stdout.clear();
        r.stderr = "too much output".into();
    }
    r
}

/// `run` with `input` written to the command's stdin (closed after it).
pub async fn run_input(cmd: &[&str], cwd: &Path, env: &[(&str, &str)], timeout: Option<Duration>, input: Option<&[u8]>) -> RunResult {
    go(cmd, cwd, env, timeout, input, usize::MAX).await
}

async fn go(cmd: &[&str], cwd: &Path, env: &[(&str, &str)], timeout: Option<Duration>, input: Option<&[u8]>, max: usize) -> RunResult {
    let Some((bin, args)) = cmd.split_first() else {
        return RunResult { code: -1, stdout: String::new(), stderr: "no command".into() };
    };
    let mut c = if *bin == "git" { Command::new(git_bin_async().await) } else { Command::new(bin) };
    c.args(args)
        .current_dir(cwd)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if timeout.is_some() {
        c.process_group(0);
    }
    for (k, v) in env {
        c.env(k, v);
    }
    let started = Instant::now();
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => return RunResult { code: -1, stdout: String::new(), stderr: spawn_error(bin, cwd, &e) },
    };
    if let (Some(mut stdin), Some(bytes)) = (child.stdin.take(), input) {
        let bytes = bytes.to_vec();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(&bytes).await;
        });
    }
    let (read_out, out) = pump(child.stdout.take().expect("piped"), max);
    let (read_err, err) = pump(child.stderr.take().expect("piped"), max);
    let mut timed_out = false;
    let status = match timeout {
        Some(t) => match tokio::time::timeout(t, child.wait()).await {
            Ok(s) => s.ok(),
            Err(_) => {
                timed_out = true;
                if let Some(pid) = child.id() {
                    // SAFETY: kill(2) on the process group started above; its leader isn't collected yet, so the id is ours.
                    unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
                }
                let _ = child.start_kill();
                child.wait().await.ok()
            }
        },
        None => child.wait().await.ok(),
    };
    let (stop_out, stop_err) = (read_out.abort_handle(), read_err.abort_handle());
    let read = async {
        let _ = read_out.await;
        let _ = read_err.await;
    };
    match timeout {
        // What was left behind still holds a pipe: keep what came and stop reading.
        Some(t) => {
            if tokio::time::timeout(t.saturating_sub(started.elapsed()).max(PIPE_GRACE), read).await.is_err() {
                stop_out.abort();
                stop_err.abort();
            }
        }
        None => read.await,
    }
    let stdout = String::from_utf8_lossy(&out.lock()).into_owned();
    let mut stderr = String::from_utf8_lossy(&err.lock()).into_owned();
    if timed_out {
        let secs = timeout.map(|t| (t.as_millis() as f64 / 1000.0).round() as u64).unwrap_or(0);
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str(&format!("timed out after {secs}s"));
        return RunResult { code: -1, stdout, stderr };
    }
    let code = status.map(exit_code).unwrap_or(-1);
    RunResult { code, stdout, stderr }
}

/// Reads `r` to its end into a shared buffer, so what came is there even when the reader is stopped before the end. Past
/// `max` bytes it stops and closes the pipe, which ends the command at its next write.
fn pump(mut r: impl tokio::io::AsyncRead + Unpin + Send + 'static, max: usize) -> (tokio::task::JoinHandle<()>, Arc<parking_lot::Mutex<Vec<u8>>>) {
    let buf = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let into = buf.clone();
    let task = tokio::spawn(async move {
        let mut chunk = [0u8; 8192];
        loop {
            match r.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut b = into.lock();
                    b.extend_from_slice(&chunk[..n]);
                    if b.len() > max {
                        break;
                    }
                }
            }
        }
    });
    (task, buf)
}

/// The exit code; a signal death is 128 + the signal, as a shell says it (callers only test for 0).
fn exit_code(s: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0))
}

fn spawn_error(bin: &str, cwd: &Path, e: &std::io::Error) -> String {
    // Bun: `Executable not found in $PATH: "x"` / `No such file or directory (os error 2)`; callers show the text only.
    if e.kind() == std::io::ErrorKind::NotFound && !cwd.is_dir() {
        return format!("No such file or directory: {}", cwd.display());
    }
    if e.kind() == std::io::ErrorKind::NotFound {
        return format!("Executable not found in $PATH: \"{bin}\"");
    }
    e.to_string()
}

/// `Bun.which(bin)`: the first executable file named `bin` on `PATH` (or `bin` itself when it has a slash).
pub fn which_path(bin: &str) -> Option<PathBuf> {
    if bin.contains('/') {
        return is_exec(Path::new(bin)).then(|| PathBuf::from(bin));
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(bin)).find(|p| is_exec(p))
}

fn is_exec(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

/// `gitRuns`: whether the `git` at `bin` can run. A new Mac has /usr/bin/git, but it is only a placeholder until the
/// Command Line Tools are installed (every call pops up the "install developer tools" dialog); `xcode-select -p` tells.
pub fn git_runs(bin: Option<&Path>, has_developer_tools: impl FnOnce() -> bool, darwin: bool, developer_dir_set: bool) -> bool {
    let Some(bin) = bin else { return false };
    !darwin || bin != Path::new("/usr/bin/git") || developer_dir_set || has_developer_tools()
}

static GIT_WORKS: AtomicBool = AtomicBool::new(false);

/// `gitUsable`: `git_runs` for this computer. Once git works it stays working, so only a "no" is checked again.
/// Blocking (a `which` and maybe `xcode-select -p`): call it off the runtime, or through `which`.
pub fn git_usable() -> bool {
    if GIT_WORKS.load(Ordering::Relaxed) {
        return true;
    }
    let ok = git_runs(
        which_path("git").as_deref(),
        || {
            std::process::Command::new("xcode-select")
                .arg("-p")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        },
        cfg!(target_os = "macos"),
        std::env::var_os("DEVELOPER_DIR").is_some_and(|v| !v.is_empty()),
    );
    if ok {
        GIT_WORKS.store(true, Ordering::Relaxed);
    }
    ok
}

/// Apple's /usr/bin/git is a stub: each call asks xcode-select where the real git is and, with Xcode.app selected,
/// runs `xcodebuild -license check` first. That costs about 0.3 s per call on a quiet Mac and 3-5 s on a busy one,
/// and a run's start alone makes a dozen git calls in a row. So the real binary is found once (`xcrun --find git`)
/// and run directly. Anywhere else (another git first on PATH, not a Mac, no developer tools, xcrun fails): "git".
static REAL_GIT: OnceLock<Option<PathBuf>> = OnceLock::new();
/// How long `xcrun --find git` may take before the board keeps the stub.
const XCRUN_LIMIT: Duration = Duration::from_secs(10);

/// The git to run, for `Command::new`. Blocking the first time only (see `REAL_GIT`); `git_bin_async` from async code.
/// The daemon finds it once at start, off the async threads.
pub fn git_bin() -> &'static OsStr {
    match REAL_GIT.get_or_init(find_real_git) {
        // Still there (an Xcode update may move it while the board runs).
        Some(p) if is_exec(p) => p.as_os_str(),
        _ => OsStr::new("git"),
    }
}

/// `git_bin` for async code: the first lookup runs on the blocking pool.
pub async fn git_bin_async() -> &'static OsStr {
    if REAL_GIT.get().is_none() {
        let _ = tokio::task::spawn_blocking(git_bin).await;
    }
    git_bin()
}

fn find_real_git() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    real_git(which_path("git").as_deref(), git_usable, xcrun_find_git)
}

/// The real git behind Apple's stub: only when `on_path` is the stub and it can run (`usable`: not the placeholder
/// of a Mac without developer tools, where xcrun would pop up the install dialog), and `found` names an absolute,
/// runnable file other than the stub.
pub fn real_git(on_path: Option<&Path>, usable: impl FnOnce() -> bool, found: impl FnOnce() -> Option<String>) -> Option<PathBuf> {
    if on_path != Some(Path::new("/usr/bin/git")) || !usable() {
        return None;
    }
    let p = PathBuf::from(found()?.trim());
    (p.is_absolute() && p != Path::new("/usr/bin/git") && is_exec(&p)).then_some(p)
}

/// `xcrun --find git`, stopped after `XCRUN_LIMIT`.
fn xcrun_find_git() -> Option<String> {
    let mut child = std::process::Command::new("/usr/bin/xcrun")
        .args(["--find", "git"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) if st.success() => break,
            Ok(None) if started.elapsed() < XCRUN_LIMIT => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            _ => return None,
        }
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    Some(out)
}

/// `which(bin)`: git counts only when it can run (`git_usable`).
pub async fn which(bin: &str) -> bool {
    let bin = bin.to_string();
    tokio::task::spawn_blocking(move || if bin == "git" { git_usable() } else { which_path(&bin).is_some() }).await.unwrap_or(false)
}

/// The environment of the daemon as a map, for commands that add to it.
pub fn env_with(extra: &[(&str, &str)]) -> HashMap<String, String> {
    let mut m: HashMap<String, String> = std::env::vars().collect();
    for (k, v) in extra {
        m.insert(k.to_string(), v.to_string());
    }
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_real_git_is_used_only_behind_apples_stub() {
        let d = tempfile::tempdir().unwrap();
        let real = d.path().join("git");
        std::fs::write(&real, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&real, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let stub = Some(Path::new("/usr/bin/git"));
        let found = || Some(format!("{}\n", real.display()));
        assert_eq!(real_git(stub, || true, found), Some(real.clone()));
        // Another git first on PATH (Homebrew), or none: PATH decides, as before; xcrun isn't asked.
        assert_eq!(real_git(Some(Path::new("/opt/homebrew/bin/git")), || true, || panic!("asked xcrun")), None);
        assert_eq!(real_git(None, || true, || panic!("asked xcrun")), None);
        // No developer tools: the stub is a placeholder; xcrun would pop up the install dialog.
        assert_eq!(real_git(stub, || false, || panic!("asked xcrun")), None);
        // xcrun failed, named the stub itself, a relative path or a file that isn't there.
        assert_eq!(real_git(stub, || true, || None), None);
        assert_eq!(real_git(stub, || true, || Some("/usr/bin/git".into())), None);
        assert_eq!(real_git(stub, || true, || Some("git".into())), None);
        assert_eq!(real_git(stub, || true, || Some(d.path().join("nope").display().to_string())), None);
    }

    #[tokio::test]
    async fn git_runs_through_the_found_binary() {
        let d = tempfile::tempdir().unwrap();
        let r = run(&["git", "--version"], d.path(), &[], None).await;
        assert_eq!(r.code, 0, "{}", r.stderr);
        assert!(r.stdout.starts_with("git version"), "{}", r.stdout);
        let bin = git_bin();
        assert!(bin == "git" || Path::new(bin).is_absolute(), "{bin:?}");
        assert_ne!(bin, "/usr/bin/git");
    }

    #[tokio::test]
    async fn runs_a_command_and_reports_code_and_output() {
        let d = tempfile::tempdir().unwrap();
        let r = run(&["sh", "-c", "echo out; echo err >&2; exit 3"], d.path(), &[], None).await;
        assert_eq!(r, RunResult { code: 3, stdout: "out\n".into(), stderr: "err\n".into() });
        let r = run(&["sh", "-c", "printf %s \"$X\""], d.path(), &[("X", "y")], None).await;
        assert_eq!(r.stdout, "y");
    }

    #[tokio::test]
    async fn a_missing_command_or_a_timeout_is_code_minus_one() {
        let d = tempfile::tempdir().unwrap();
        let r = run(&["no-such-command-ckanban"], d.path(), &[], None).await;
        assert_eq!(r.code, -1);
        assert!(r.stderr.contains("not found"), "{}", r.stderr);
        // The limit counts from the start of the process, and on a busy Mac `sh` alone can take over 200 ms to get to its
        // `echo`: a limit with room for that, on a command that would run far past it.
        let started = Instant::now();
        let r = run(&["sh", "-c", "echo partial >&2; exec sleep 100"], d.path(), &[], Some(Duration::from_secs(5))).await;
        assert_eq!(r.code, -1);
        assert_eq!(r.stderr, "partial\ntimed out after 5s");
        assert!(started.elapsed() < Duration::from_secs(60), "{:?}", started.elapsed());
    }

    /// Whether the process `pid` is gone, looked at for up to 5 s (a killed one is a zombie until its new parent collects it).
    async fn is_gone(pid: i32) -> bool {
        for _ in 0..100 {
            // SAFETY: kill(2) with signal 0 only asks whether the process exists.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    /// `git fetch` leaves the talking to a helper (`git-remote-https`, `ssh`) that keeps the output pipe open.
    #[tokio::test]
    async fn a_timeout_ends_the_helpers_of_the_command_too() {
        let d = tempfile::tempdir().unwrap();
        let started = Instant::now();
        let r = run(&["sh", "-c", "sleep 40 & echo $!; echo partial >&2; wait"], d.path(), &[], Some(Duration::from_secs(5))).await;
        let took = started.elapsed();
        assert!(took < Duration::from_secs(20), "held by the helper for {took:?}");
        // On a busy Mac the shell may live long enough to say that its helper was killed.
        assert!(r.code == -1 && r.stderr.starts_with("partial\n") && r.stderr.ends_with("timed out after 5s"), "{r:?}");
        let helper: i32 = r.stdout.trim().parse().expect("the helper's process id");
        assert!(is_gone(helper).await, "the helper {helper} still runs");
    }

    /// The real case: an online copy that takes the connection and never says a word.
    #[tokio::test]
    async fn a_fetch_from_a_silent_server_ends_at_the_timeout() {
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/shop.git", silent.local_addr().unwrap());
        let d = tempfile::tempdir().unwrap();
        assert!(run(&["git", "init", "-q"], d.path(), &[], None).await.ok());
        let started = Instant::now();
        let r = run(&["git", "fetch", "--quiet", &url, "main"], d.path(), &[("GIT_TERMINAL_PROMPT", "0"), ("no_proxy", "*")], Some(Duration::from_secs(5))).await;
        let took = started.elapsed();
        assert!(took < Duration::from_secs(20), "held for {took:?}");
        assert!(r.code == -1 && r.stderr.ends_with("timed out after 5s"), "{r:?}");
    }

    /// The command itself ended in time, but something it left behind keeps the pipe open: its answer counts.
    #[tokio::test]
    async fn a_helper_left_behind_does_not_outlast_the_timeout() {
        let d = tempfile::tempdir().unwrap();
        let started = Instant::now();
        let r = run(&["sh", "-c", "sleep 40 & echo done"], d.path(), &[], Some(Duration::from_secs(5))).await;
        let took = started.elapsed();
        assert!(took < Duration::from_secs(20), "held by the helper for {took:?}");
        assert_eq!(r, RunResult { code: 0, stdout: "done\n".into(), stderr: String::new() });
    }

    /// Only a command with a limit gets a process group of its own; one without stays in the board's.
    #[tokio::test]
    async fn only_a_command_with_a_timeout_leaves_the_boards_process_group() {
        let d = tempfile::tempdir().unwrap();
        // SAFETY: getpgrp(2) only reads.
        let ours = unsafe { libc::getpgrp() }.to_string();
        let group = async |t| run(&["sh", "-c", "ps -o pgid= -p $$"], d.path(), &[], t).await.out().to_string();
        assert_eq!(group(None).await, ours);
        assert_ne!(group(Some(Duration::from_secs(60))).await, ours);
    }

    #[tokio::test]
    async fn a_fetch_with_a_timeout_still_works() {
        let d = tempfile::tempdir().unwrap();
        let limit = Some(Duration::from_secs(60));
        let script = "git init -q --bare online.git && git init -q shop && cd shop && git -c user.name=Sam -c user.email=sam@example.com commit -q --allow-empty -m first && git push -q ../online.git HEAD:refs/heads/main && cd .. && git init -q copy && git -C copy remote add origin ../online.git";
        let made = run(&["sh", "-c", script], d.path(), &[], None).await;
        assert!(made.ok(), "{}", made.stderr);
        let copy = d.path().join("copy");
        let r = run(&["git", "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"], &copy, &[], limit).await;
        assert!(r.ok(), "{}", r.stderr);
        assert!(run(&["git", "rev-parse", "--verify", "origin/main"], &copy, &[], limit).await.ok());
    }

    #[tokio::test]
    async fn a_command_with_too_much_output_is_stopped() {
        let d = tempfile::tempdir().unwrap();
        let limit = Some(Duration::from_secs(60));
        let started = Instant::now();
        let r = run_max(&["yes"], d.path(), &[], limit, 100_000).await;
        assert_eq!(r, RunResult { code: -1, stdout: String::new(), stderr: "too much output".into() });
        assert!(started.elapsed() < Duration::from_secs(30), "{:?}", started.elapsed());
        assert_eq!(run_max(&["echo", "short"], d.path(), &[], limit, 100_000).await.stdout, "short\n");
    }

    #[tokio::test]
    async fn writes_input_to_stdin() {
        let d = tempfile::tempdir().unwrap();
        let r = run_input(&["cat"], d.path(), &[], None, Some(b"a\0b")).await;
        assert_eq!(r.stdout, "a\0b");
    }

    #[test]
    fn git_runs_rules() {
        let usr = Path::new("/usr/bin/git");
        let brew = Path::new("/opt/homebrew/bin/git");
        assert!(!git_runs(None, || true, true, false));
        assert!(git_runs(Some(brew), || false, true, false));
        assert!(!git_runs(Some(usr), || false, true, false));
        assert!(git_runs(Some(usr), || true, true, false));
        assert!(git_runs(Some(usr), || false, true, true));
        assert!(git_runs(Some(usr), || false, false, false));
    }
}

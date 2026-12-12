//! Test copies of the board server stop when the test run that started them is gone.
//!
//! The contract tests (`test/contract/daemon.ts`) and the speed check start `ckanban-rs dev` with `CKANBAN_PARENT_PID`
//! set to their own process id. A cut-off test run (bun test killed by a timeout, a ticket run stopped) never reaches its
//! `afterAll`, so without this its copies were handed to launchd and ran for days. When the variable is set, a cheap
//! timer checks that process every few seconds; once it is gone the daemon stops the same way as on SIGTERM.
//! Unset (the real board launchd runs, every user install), nothing is watched.

use std::time::Duration;

/// The env var naming the process whose end stops this daemon.
pub const ENV: &str = "CKANBAN_PARENT_PID";
/// How often the watched process is checked.
pub const EVERY: Duration = Duration::from_secs(5);

/// The pid to watch, when the variable holds one (launchd's pid 1 and nonsense are ignored), taken out of this
/// process's environment so the runs and tools the board starts don't carry it. Call it before any other thread starts.
pub fn take_parent_pid() -> Option<i32> {
    let v = std::env::var(ENV).ok()?;
    // SAFETY: called from main before the runtime or any other thread exists, so nothing reads the environment meanwhile.
    unsafe { std::env::remove_var(ENV) };
    v.trim().parse::<i32>().ok().filter(|p| *p > 1)
}

/// Whether a process with this pid exists (EPERM: it exists, it is only someone else's).
pub fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists; nothing is sent.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Ends once `pid` is gone, checked every `every`; never ends when `pid` is None. When `pid` is this process's own
/// parent at the start, being handed to another parent (launchd) also counts as gone: an unreaped parent still answers
/// `kill(pid, 0)` as a zombie, and a reused pid would answer forever.
pub async fn gone(pid: Option<i32>, every: Duration) {
    let Some(pid) = pid else { return std::future::pending().await };
    // SAFETY: getppid has no preconditions.
    let direct = unsafe { libc::getppid() } == pid;
    loop {
        tokio::time::sleep(every).await;
        if !alive(pid) || (direct && unsafe { libc::getppid() } != pid) {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_process_is_alive() {
        assert!(alive(std::process::id() as i32));
    }

    #[tokio::test]
    async fn ends_after_the_watched_process_exits() {
        let mut child = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let pid = child.id() as i32;
        let watch = tokio::spawn(gone(Some(pid), Duration::from_millis(50)));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!watch.is_finished(), "the watch ended while the process still ran");
        child.kill().unwrap();
        child.wait().unwrap();
        tokio::time::timeout(Duration::from_secs(5), watch).await.expect("the watch did not end").unwrap();
    }

    #[tokio::test]
    async fn never_ends_without_a_pid() {
        assert!(tokio::time::timeout(Duration::from_millis(200), gone(None, Duration::from_millis(10))).await.is_err());
    }
}

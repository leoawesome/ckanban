//! Keeps the logins of a sign-in window when it closes. Many sites (AWS, Buildkite...) save a login without an end
//! date, and Chrome drops those the next time it starts. So between the sign-in window's Chrome and the browser's next
//! start, the board gives each cookie without an end date one 30 days ahead (`SESSION_DAYS`, as copied logins get).
//!
//! Rules this file keeps:
//! - The caller makes sure no Chrome has the profile open (`BoardBrowsers::keep_logins`). SQLite is the last guard:
//!   Chrome holds its cookie file locked while it runs, and `BEGIN EXCLUSIVE` fails at once on a locked file.
//! - One transaction: anything that fails (a locked file, another file format, a full disk) leaves the file as it was.
//! - No cookie value is ever selected, copied, logged or put in an error: only names and dates are read, and the
//!   update touches the three end-date columns alone.
//!
//! The work runs in the Mac's own `sqlite3`, so no async thread waits on the disk.

use std::collections::BTreeSet;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use super::login_copy::{self, SESSION_DAYS, WINDOWS_EPOCH_S};
use super::login_health;

/// Far more than the one small update needs; a Mac under load can be slow to start a program.
const LIMIT: Duration = Duration::from_secs(10);

/// `ms` on Chrome's cookie clock (microseconds since 1601).
fn chrome_time(ms: f64) -> i64 {
    ((ms / 1000.0 + WINDOWS_EPOCH_S) * 1e6) as i64
}

/// Runs `sql` (one line) on `db` and returns what it printed. Errors say what kind of failure it was, never sqlite's own text.
pub(super) async fn sqlite(db: &Path, readonly: bool, sql: &str) -> Result<String, &'static str> {
    let mut cmd = tokio::process::Command::new(login_copy::sqlite3_bin());
    // `-init /dev/null`: the user's own ~/.sqliterc never changes what runs here.
    cmd.args(["-batch", "-bail", "-init", "/dev/null"]);
    if readonly {
        cmd.arg("-readonly");
    }
    // The words go in by its input: every program on this Mac can read the arguments of another.
    let mut child = cmd.arg(db).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().map_err(|_| "sqlite3 is missing")?;
    let mut out = child.stdout.take().ok_or("sqlite3 didn't answer")?;
    let mut input = child.stdin.take().ok_or("sqlite3 didn't answer")?;
    let run = async {
        let _ = tokio::io::AsyncWriteExt::write_all(&mut input, format!("{sql};\n").as_bytes()).await;
        drop(input);
        let mut text = String::new();
        let _ = tokio::io::AsyncReadExt::read_to_string(&mut out, &mut text).await;
        (child.wait().await, text)
    };
    match tokio::time::timeout(LIMIT, run).await {
        Ok((Ok(s), text)) if s.success() => Ok(text),
        Ok(_) => Err("the cookie file is in use or can't be changed"),
        Err(_) => {
            // Gone before the browser starts: what it hadn't finished is undone by the next program that opens the file.
            let _ = child.kill().await;
            Err("it took too long")
        }
    }
}

/// Gives every cookie without an end date one `SESSION_DAYS` from `now_ms`; how many. No cookie file where one is
/// expected is an error too: a Chrome that ran has one, so a newer Chrome may have moved it.
/// Only while no Chrome has the profile open.
pub async fn keep(folder: &Path, now_ms: f64) -> Result<u64, &'static str> {
    let Some(db) = login_health::board_cookies_file(folder) else { return Err("the cookie file wasn't found where Chrome keeps it") };
    let ends = chrome_time(now_ms + SESSION_DAYS * 86_400_000.0);
    let sql = format!(
        "BEGIN EXCLUSIVE; UPDATE cookies SET is_persistent = 1, has_expires = 1, expires_utc = {ends} WHERE is_persistent = 0 AND has_expires = 0; SELECT changes(); COMMIT;"
    );
    sqlite(&db, false, &sql).await?.trim().parse().map_err(|_| "sqlite3 gave no answer")
}

/// The sites (`login_health::site_key`) whose login cookies were saved or renewed since `since_ms`: what the user
/// signed in to in the window. Names and dates only. Empty when it can't tell.
pub async fn signed_in_since(folder: &Path, since_ms: f64) -> BTreeSet<String> {
    let Some(db) = login_health::board_cookies_file(folder) else { return BTreeSet::new() };
    let since = chrome_time(since_ms);
    let sql = format!("SELECT DISTINCT host_key || ' ' || name FROM cookies WHERE creation_utc >= {since} OR last_update_utc >= {since};");
    let Ok(text) = sqlite(&db, true, &sql).await else { return BTreeSet::new() };
    text.lines().filter_map(|l| l.split_once(' ')).filter(|(_, name)| login_health::is_login_name(name)).map(|(host, _)| login_copy::site_of(host)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sql(db: &Path, q: &str) -> String {
        let o = std::process::Command::new("sqlite3").arg(db).arg(q).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    /// Made-up cookies `a` (host a.com) and `session` (b.com), both without an end date.
    fn jar(d: &Path) -> std::path::PathBuf {
        std::fs::create_dir_all(d.join("Default/Network")).unwrap();
        let db = d.join("Default/Network/Cookies");
        sql(&db, "CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, name TEXT, value TEXT, expires_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, last_update_utc INTEGER);\
                  INSERT INTO cookies VALUES(1,'a.com','a','made-up',0,0,0,1),(13444473600000000,'.app.b.com','session','made-up',0,0,0,1);");
        db
    }

    const DATES: &str = "SELECT name, is_persistent, has_expires, expires_utc FROM cookies ORDER BY name";

    #[tokio::test]
    async fn a_failure_part_way_leaves_every_cookie_as_it_was() {
        let d = tempfile::tempdir().unwrap();
        assert!(keep(d.path(), 0.0).await.unwrap_err().contains("wasn't found"), "no cookie file: said, never skipped silently");
        let db = jar(d.path());
        let before = sql(&db, DATES);
        // The second row fails after the first one changed.
        sql(&db, "CREATE TRIGGER stop BEFORE UPDATE ON cookies WHEN old.name = 'session' BEGIN SELECT RAISE(FAIL, 'no'); END;");
        assert!(keep(d.path(), 0.0).await.is_err());
        assert_eq!(sql(&db, DATES), before);
        sql(&db, "DROP TRIGGER stop;");
        assert_eq!(keep(d.path(), 0.0).await, Ok(2));
        assert_eq!(keep(d.path(), 0.0).await, Ok(0), "nothing without an end date is left");
        assert_eq!(sql(&db, "SELECT value FROM cookies"), "made-up\nmade-up");
        // Another file format: refused, not half changed.
        sql(&db, "ALTER TABLE cookies DROP COLUMN has_expires;");
        assert!(keep(d.path(), 0.0).await.is_err());
    }

    /// Chrome holds the file locked while it runs: the change is refused at once.
    #[tokio::test]
    async fn a_locked_cookie_file_is_left_alone() {
        use std::io::{BufRead, Write};
        let d = tempfile::tempdir().unwrap();
        let db = jar(d.path());
        let before = sql(&db, DATES);
        let mut c = std::process::Command::new("sqlite3").arg(&db).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut to = c.stdin.take().unwrap();
        writeln!(to, "PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE; SELECT 'locked';").unwrap();
        let mut from = std::io::BufReader::new(c.stdout.take().unwrap()).lines();
        while from.next().unwrap().unwrap() != "locked" {}
        assert!(keep(d.path(), 0.0).await.is_err());
        drop(to);
        c.wait().unwrap();
        assert_eq!(sql(&db, DATES), before);
    }

    #[tokio::test]
    async fn sites_signed_in_to_since_the_window_opened() {
        let d = tempfile::tempdir().unwrap();
        jar(d.path());
        let at = 1_800_000_000_000.0;
        assert_eq!(signed_in_since(d.path(), at).await.into_iter().collect::<Vec<_>>(), ["b.com"], "a login cookie saved since; a.com's is old");
        assert!(signed_in_since(d.path(), at + 1000.0).await.is_empty());
    }
}

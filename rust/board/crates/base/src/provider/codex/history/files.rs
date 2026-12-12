//! Where Codex keeps conversations: `<CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl`,
//! one append-only file per thread, in the folder of the day the thread started (local time; a resume appends to the
//! same file). Older files may be compressed to `.jsonl.zst` by Codex: those are not read (no zstd here).
//!
//! The sessions folder grows without bound (every Codex conversation on the Mac, the user's own included), so nothing
//! here walks all of it: a thread's file is found from its id (a UUIDv7 holds its creation time, so the day folder is
//! known: three folder listings at most), and lists look at the newest day folders only. Blocking file reads: callers
//! run them off the async runtime.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

const DAY_MS: i64 = 86_400_000;

/// Codex's home: `CODEX_HOME` when set and not empty, else `~/.codex`.
pub fn codex_home() -> PathBuf {
    match std::env::var_os("CODEX_HOME").filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => ckanban_core::home::home_dir().join(".codex"),
    }
}

/// `<codex home>/sessions`.
pub fn sessions_dir() -> PathBuf {
    codex_home().join("sessions")
}

/// The creation time (ms since 1970) a UUIDv7 thread id holds; None for any other id (a Claude session id is v4).
pub fn thread_time_ms(id: &str) -> Option<i64> {
    let hex: String = id.chars().filter(|c| *c != '-').collect();
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) || hex.as_bytes()[12] != b'7' {
        return None;
    }
    i64::from_str_radix(&hex[..12], 16).ok()
}

/// (year, month, day) of a day count since 1970-01-01 (proleptic Gregorian).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `sessions/YYYY/MM/DD` of a day count.
fn day_dir(sessions: &Path, days: i64) -> PathBuf {
    let (y, m, d) = civil(days);
    sessions.join(format!("{y:04}")).join(format!("{m:02}")).join(format!("{d:02}"))
}

/// The day folders a moment may be filed under: its UTC day and the days before and after (the folder is local time).
fn day_dirs_around(sessions: &Path, ms: i64) -> [PathBuf; 3] {
    let day = ms.div_euclid(DAY_MS);
    [day_dir(sessions, day), day_dir(sessions, day - 1), day_dir(sessions, day + 1)]
}

/// The thread id of a rollout file name (`rollout-<time>-<id>.jsonl`), None for anything else.
pub fn thread_id_of(name: &str) -> Option<&str> {
    let stem = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let id = stem.get(stem.len().checked_sub(36)?..)?;
    thread_time_ms(id).map(|_| id)
}

/// A folder's entry names (none when it can't be read).
fn names(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir).map(|d| d.flatten().filter_map(|e| e.file_name().into_string().ok()).collect()).unwrap_or_default()
}

/// The thread's rollout file: at most three folder listings (its day and the days around it).
pub fn find_rollout(sessions: &Path, id: &str) -> Option<PathBuf> {
    let ms = thread_time_ms(id)?;
    let tail = format!("-{id}.jsonl");
    day_dirs_around(sessions, ms).into_iter().find_map(|dir| {
        let name = names(&dir).into_iter().find(|n| n.starts_with("rollout-") && n.ends_with(&tail))?;
        Some(dir.join(name))
    })
}

/// The rollout files of the days around `now_ms` by thread id: the threads started lately (older ones are found by
/// id, `find_rollout`).
pub fn recent_rollouts(sessions: &Path, now_ms: i64) -> HashMap<String, PathBuf> {
    let mut out = HashMap::new();
    for dir in day_dirs_around(sessions, now_ms) {
        for name in names(&dir) {
            if let Some(id) = thread_id_of(&name) {
                out.insert(id.to_string(), dir.join(&name));
            }
        }
    }
    out
}

/// Numeric folder names, highest first (years, months, days).
fn numbered_desc(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = names(dir).into_iter().filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).collect();
    v.sort_by(|a, b| b.cmp(a));
    v
}

/// The newest day folders, newest first, at most `max` of them (a few listings per month folder, never the whole tree).
pub fn newest_day_dirs(sessions: &Path, max: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for y in numbered_desc(sessions) {
        let yd = sessions.join(&y);
        for m in numbered_desc(&yd) {
            let md = yd.join(&m);
            for d in numbered_desc(&md) {
                out.push(md.join(d));
                if out.len() >= max {
                    return out;
                }
            }
        }
    }
    out
}

/// The first lines of a rollout file, at most `max_lines` (the session's own line is about 20 KB).
pub fn head_lines(file: &Path, max_lines: usize) -> Vec<String> {
    let Ok(f) = std::fs::File::open(file) else { return Vec::new() };
    BufReader::new(f).lines().take(max_lines).map_while(Result::ok).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_time_in_a_thread_id() {
        // 2026-12-10T15:15:10.853Z, filed under 2026/12/10 (local 23:15 in UTC+8).
        let id = "01a26085-cb85-7263-ae22-69527f51f913";
        assert_eq!(thread_time_ms(id), Some(0x01a2_6085_cb85));
        assert_eq!(civil(0x01a2_6085_cb85 / DAY_MS), (2026, 12, 10));
        assert_eq!(civil(0), (1970, 1, 1));
        assert_eq!(civil(11_016), (2000, 2, 29));
        // A Claude session id (v4) is never looked for here.
        assert_eq!(thread_time_ms("5f0c2c39-8a51-4c3e-9f61-0a1b2c3d4e5f"), None);
        assert_eq!(thread_time_ms("nope"), None);
        assert_eq!(thread_id_of("rollout-2026-12-10T23-15-10-01a26085-cb85-7263-ae22-69527f51f913.jsonl"), Some(id));
        assert_eq!(thread_id_of("rollout-2026-12-10T23-15-10-01a26085-cb85-7263-ae22-69527f51f913.jsonl.zst"), None);
    }

    #[test]
    fn finds_a_thread_by_its_day_folder() {
        let t = tempfile::tempdir().unwrap();
        let s = t.path().join("sessions");
        let id = "01a26085-cb85-7263-ae22-69527f51f913";
        // Local date a day after the UTC date (a thread started late in the evening east of UTC).
        let dir = s.join("2026/12/11");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join(format!("rollout-2026-12-11T01-15-10-{id}.jsonl"));
        std::fs::write(&f, "{}\n").unwrap();
        std::fs::create_dir_all(s.join("2025/01/01")).unwrap();
        assert_eq!(find_rollout(&s, id), Some(f.clone()));
        assert_eq!(find_rollout(&s, "01a26085-cb85-7263-ae22-000000000000"), None);
        assert_eq!(recent_rollouts(&s, 0x01a2_6085_cb85).get(id), Some(&f));
        assert!(recent_rollouts(&s, 0).is_empty());
        assert_eq!(newest_day_dirs(&s, 5), vec![dir, s.join("2025/01/01")]);
        assert_eq!(newest_day_dirs(&s, 1).len(), 1);
    }
}

//! Signed-out sites on a browser's page (t_20261213_bd9g): which of a board browser's signed-in sites have lost their
//! login, so its page can offer "Copy again" (copied sites) or "Sign in by hand" (Google and hand sign-ins).
//!
//! Two signals, both used:
//! - End dates: the board browser's own cookie file (`<folder>/Default/Network/Cookies`), copied to a private temp
//!   folder and read with the same `sqlite3` read the login copy uses. Only host names, cookie names and end dates are
//!   read, never a value. Read only when a browser's page is opened (`GET /api/board-browsers/:id/copied-logins`), on
//!   the blocking pool.
//! - Marks: a task that stops at a site's sign-in page (`sign_in_pause_started`) marks that site signed out, in
//!   `ckanban-signed-out.json` next to the copied-logins record. A successful copy of the site or a hand sign-in in the
//!   browser's window clears the mark.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::login_copy::{self, ChromeProfile, WINDOWS_EPOCH_S};
use super::sign_in;

/// Sites a task found signed out, in the board browser's own folder (removed with it).
pub const MARKS_FILE: &str = "ckanban-signed-out.json";
/// A login ending within this long reads "Ends soon".
const ENDS_SOON_MS: f64 = 7.0 * 86_400_000.0;
/// Right after a copy Chrome may not have written the cookies to its file yet: no verdict from dates until then.
const FRESH_COPY_MS: f64 = 2.0 * 60_000.0;
/// Most marks kept (a few dozen sites at most in practice); the oldest go first.
const MARKS_MAX: usize = 200;

/// Cookie names that usually carry a login (session ids, auth tokens, "logged in" flags). A site with none of these
/// is judged on all its cookies.
static LOGIN_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)sess|sid|auth|token|login|logged|remember|jwt|user|account|li_at|^c_user$|^xs$|^id$|^uid$").unwrap());

/// Whether a cookie of this name usually carries a login.
pub(super) fn is_login_name(name: &str) -> bool {
    LOGIN_NAME.is_match(name)
}

/// The key a site is matched by: its registrable name, after a login page's site is turned into the site it signs in
/// to ("accounts.google.com" -> "google.com", "app.notion.so" -> "notion.so", "web.whatsapp.com" -> "whatsapp.com").
pub fn site_key(site: &str) -> String {
    login_copy::site_of(&sign_in::login_family(site.trim().trim_start_matches("www.")))
}

// --- Marks ----------------------------------------------------------------------------------------------------

/// `{ "<site key>": { "site": "<site as the task saw it>", "at": "<ISO>" } }`.
pub fn read_marks(folder: &Path) -> Map<String, Value> {
    std::fs::read_to_string(folder.join(MARKS_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("sites").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

fn write_marks(folder: &Path, marks: &Map<String, Value>) {
    if !folder.is_dir() {
        return;
    }
    let text = serde_json::to_string_pretty(&json!({ "sites": marks })).unwrap_or_default() + "\n";
    let tmp = folder.join(format!(".{MARKS_FILE}.tmp"));
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, folder.join(MARKS_FILE));
    }
}

/// A task hit `site`'s sign-in page in this browser: mark the site signed out. Blocking (a small file).
pub fn mark_signed_out(folder: &Path, site: &str, at: &str) {
    let key = site_key(site);
    if key.is_empty() {
        return;
    }
    let mut marks = read_marks(folder);
    marks.shift_remove(&key);
    marks.insert(key, json!({ "site": site, "at": at }));
    let skip = marks.len().saturating_sub(MARKS_MAX);
    let marks: Map<String, Value> = marks.into_iter().skip(skip).collect();
    write_marks(folder, &marks);
}

/// The sites were copied again or signed in to by hand: their marks go. Writes nothing when none was marked.
pub fn clear_marks(folder: &Path, sites: &[String]) {
    let mut marks = read_marks(folder);
    let before = marks.len();
    for s in sites {
        marks.shift_remove(&site_key(s));
    }
    if marks.len() != before {
        write_marks(folder, &marks);
    }
}

// --- End dates ------------------------------------------------------------------------------------------------

/// One site's cookies in the board browser: end times in ms (None for a cookie that ends with the browser).
#[derive(Debug, Default, Clone, PartialEq)]
pub struct SiteCookies {
    pub login: Vec<Option<f64>>,
    pub other: Vec<Option<f64>>,
}

/// The board browser's cookie file (its one profile, "Default").
pub(super) fn board_cookies_file(folder: &Path) -> Option<PathBuf> {
    let p = folder.join("Default");
    [p.join("Network").join("Cookies"), p.join("Cookies")].into_iter().find(|f| f.is_file())
}

/// End dates per site key, for the asked keys only. None when the browser has no cookie file yet or it can't be read.
/// Blocking: call it on the blocking pool.
pub fn read_end_dates(folder: &Path, keys: &BTreeSet<String>) -> Option<BTreeMap<String, SiteCookies>> {
    let file = board_cookies_file(folder)?;
    let copy = login_copy::copy_db(&file).ok()?;
    // Names and end dates only: the value columns are never selected.
    let rows = login_copy::query(&copy.db, "SELECT host_key AS h, name AS n, expires_utc AS e, has_expires AS he, is_persistent AS p FROM cookies").ok()?;
    let mut out: BTreeMap<String, SiteCookies> = BTreeMap::new();
    for r in rows {
        let host = r.get("h").and_then(Value::as_str).unwrap_or("");
        let key = login_copy::site_of(host);
        if !keys.contains(&key) {
            continue;
        }
        let num = |k: &str| r.get(k).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).unwrap_or(0);
        let persistent = num("p") != 0 || num("he") != 0;
        let ends = persistent.then(|| (num("e") as f64 / 1e6 - WINDOWS_EPOCH_S) * 1000.0);
        let e = out.entry(key).or_default();
        if LOGIN_NAME.is_match(r.get("n").and_then(Value::as_str).unwrap_or("")) {
            e.login.push(ends);
        } else {
            e.other.push(ends);
        }
    }
    Some(out)
}

/// What the dates say about one site.
#[derive(Debug, Clone, PartialEq)]
pub enum Dates {
    /// Nothing to go on (no cookie file, a site kept in page storage, a copy too fresh to be on disk).
    Unknown,
    /// Signed in; when its login ends, if it has an end.
    In(Option<f64>),
    EndsSoon(f64),
    /// Every login cookie has run out (or the site has none left).
    RanOut,
}

/// Judges a site from its cookies. `absent_is_out`: a site with no cookies at all has lost its login (a copied site,
/// whose login is only cookies); for a hand sign-in it may live in page storage, so it says nothing.
pub fn judge(c: Option<&SiteCookies>, now_ms: f64, absent_is_out: bool) -> Dates {
    let Some(c) = c.filter(|c| !c.login.is_empty() || !c.other.is_empty()) else {
        return if absent_is_out { Dates::RanOut } else { Dates::Unknown };
    };
    let pick = if c.login.is_empty() { &c.other } else { &c.login };
    if pick.iter().any(Option::is_none) {
        return Dates::In(None);
    }
    let Some(ends) = pick.iter().flatten().copied().filter(|e| *e > now_ms).reduce(f64::max) else { return Dates::RanOut };
    if ends - now_ms < ENDS_SOON_MS { Dates::EndsSoon(ends) } else { Dates::In(Some(ends)) }
}

// --- The page's view ------------------------------------------------------------------------------------------

/// The profile a copied site came from: the folder kept in the record, else (older records keep only the name) the
/// one profile with that display name. None when it is gone or the name is ambiguous.
fn profile_of(rec: &Value, profiles: &[ChromeProfile]) -> Option<String> {
    if let Some(f) = rec.get("profile").and_then(Value::as_str)
        && profiles.iter().any(|p| p.folder == f)
    {
        return Some(f.to_string());
    }
    let name = rec.get("from").and_then(Value::as_str)?;
    let mut same = profiles.iter().filter(|p| p.name == name);
    match (same.next(), same.next()) {
        (Some(p), None) => Some(p.folder.clone()),
        _ => None,
    }
}

/// `GET /api/board-browsers/:id/copied-logins`: the copied sites (`[{site, from, at, profile}]`) and, for them and the
/// sites signed in to by hand (`hand`), `health: {<site>: {state, endsAt, reason, markedAt}}`. Blocking.
pub fn page_view(folder: &Path, chrome_dir: &Path, hand: &[String], now_ms: f64) -> Value {
    let record = login_copy::read_record(folder);
    let profiles = login_copy::list_profiles(chrome_dir);
    let marks = read_marks(folder);
    let mut rows: Vec<(&String, &Value)> = record.iter().collect();
    rows.sort_by(|a, b| a.0.cmp(b.0));
    let mut sites: Vec<(String, bool, Option<f64>)> = rows.iter().map(|(s, v)| ((*s).clone(), true, v.get("at").and_then(Value::as_str).and_then(parse_iso))).collect();
    for h in hand {
        if !sites.iter().any(|(s, _, _)| s == h) {
            sites.push((h.clone(), false, None));
        }
    }
    let keys: BTreeSet<String> = sites.iter().map(|(s, _, _)| site_key(s)).collect();
    let jar = if keys.is_empty() { None } else { read_end_dates(folder, &keys) };
    let iso = |ms: f64| ckanban_core::time::iso(ms);
    let mut health = Map::new();
    for (site, copied, at) in &sites {
        let key = site_key(site);
        let v = if let Some(m) = marks.get(&key) {
            json!({ "state": "out", "endsAt": null, "reason": "task", "markedAt": m.get("at").cloned().unwrap_or(Value::Null) })
        } else {
            let fresh = at.is_some_and(|a| now_ms - a < FRESH_COPY_MS);
            // A site the sign-in check reads inside the page (WhatsApp) keeps its login in page storage, not cookies.
            let dates = match &jar {
                Some(j) if !fresh && !sign_in::has_probe(site) => judge(j.get(&key), now_ms, *copied),
                _ => Dates::Unknown,
            };
            match dates {
                Dates::Unknown => json!({ "state": "unknown", "endsAt": null, "reason": null, "markedAt": null }),
                Dates::In(e) => json!({ "state": "in", "endsAt": e.map(iso), "reason": null, "markedAt": null }),
                Dates::EndsSoon(e) => json!({ "state": "endsSoon", "endsAt": iso(e), "reason": null, "markedAt": null }),
                Dates::RanOut => json!({ "state": "out", "endsAt": null, "reason": "ranOut", "markedAt": null }),
            }
        };
        health.insert(site.clone(), v);
    }
    let list: Vec<Value> = rows
        .iter()
        .map(|(site, v)| json!({ "site": site, "from": v.get("from").cloned().unwrap_or(Value::Null), "at": v.get("at").cloned().unwrap_or(Value::Null), "profile": profile_of(v, &profiles) }))
        .collect();
    json!({ "sites": list, "health": health })
}

fn parse_iso(s: &str) -> Option<f64> {
    ckanban_core::time::parse_date(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: f64 = 86_400_000.0;

    #[test]
    fn site_keys_match_login_pages_to_their_sites() {
        assert_eq!(site_key("accounts.google.com"), "google.com");
        assert_eq!(site_key("app.notion.so"), "notion.so");
        assert_eq!(site_key("web.whatsapp.com"), "whatsapp.com");
        assert_eq!(site_key("www.github.com"), "github.com");
    }

    #[test]
    fn marks_are_set_and_cleared() {
        let t = tempfile::tempdir().unwrap();
        mark_signed_out(t.path(), "accounts.google.com", "2026-12-13T00:00:00.000Z");
        mark_signed_out(t.path(), "app.notion.so", "2026-12-13T00:00:01.000Z");
        assert_eq!(read_marks(t.path()).keys().collect::<Vec<_>>(), ["google.com", "notion.so"]);
        clear_marks(t.path(), &["notion.so".into()]);
        assert_eq!(read_marks(t.path()).keys().collect::<Vec<_>>(), ["google.com"]);
        clear_marks(t.path(), &["google.com".into()]);
        assert!(read_marks(t.path()).is_empty());
        // No folder (browser removed): nothing is written.
        mark_signed_out(&t.path().join("gone"), "x.com", "2026-12-13T00:00:00.000Z");
        assert!(!t.path().join("gone").exists());
    }

    #[test]
    fn judging_dates() {
        let now = 1_000.0 * DAY;
        let c = |login: Vec<Option<f64>>, other: Vec<Option<f64>>| SiteCookies { login, other };
        assert_eq!(judge(None, now, true), Dates::RanOut);
        assert_eq!(judge(None, now, false), Dates::Unknown);
        // Login cookies decide, whatever the long-lived others say.
        assert_eq!(judge(Some(&c(vec![Some(now - DAY)], vec![Some(now + 400.0 * DAY)])), now, true), Dates::RanOut);
        assert_eq!(judge(Some(&c(vec![Some(now + 3.0 * DAY), Some(now - DAY)], vec![])), now, true), Dates::EndsSoon(now + 3.0 * DAY));
        assert_eq!(judge(Some(&c(vec![Some(now + 30.0 * DAY)], vec![])), now, true), Dates::In(Some(now + 30.0 * DAY)));
        assert_eq!(judge(Some(&c(vec![None, Some(now - DAY)], vec![])), now, true), Dates::In(None));
        // No login-looking names: all cookies count.
        assert_eq!(judge(Some(&c(vec![], vec![Some(now + 2.0 * DAY)])), now, true), Dates::EndsSoon(now + 2.0 * DAY));
    }

    /// A board browser folder with a cookie file holding the given (host, name, expires ms or None) rows.
    fn browser(rows: &[(&str, &str, Option<f64>)]) -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("Default").join("Network");
        std::fs::create_dir_all(&dir).unwrap();
        let mut sql = String::from(
            "CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER, has_expires INTEGER, is_persistent INTEGER);",
        );
        for (h, n, e) in rows {
            let (exp, p) = match e {
                Some(ms) => (((ms / 1000.0 + WINDOWS_EPOCH_S) * 1e6) as i64, 1),
                None => (0, 0),
            };
            sql.push_str(&format!("INSERT INTO cookies VALUES('{h}','{n}','secret-value',x'00',{exp},{p},{p});"));
        }
        let st = std::process::Command::new("sqlite3").arg(dir.join("Cookies")).arg(&sql).status().unwrap();
        assert!(st.success());
        t
    }

    #[test]
    fn page_view_joins_record_marks_and_dates_without_values() {
        let now = ckanban_core::time::now_ms();
        let t = browser(&[
            (".github.com", "user_session", Some(now + 60.0 * DAY)),
            (".github.com", "_octo", Some(now + 400.0 * DAY)),
            (".notion.so", "token_v2", Some(now + 2.0 * DAY)),
            (".google.com", "SID", Some(now + 300.0 * DAY)),
        ]);
        let old = ckanban_core::time::iso(now - 3.0 * DAY);
        let rec = json!({ "sites": {
            "github.com": { "from": "Leo", "profile": "Default", "at": old },
            "notion.so": { "from": "Leo", "at": old },
            "producthunt.com": { "from": "Leo", "at": old },
            "linear.app": { "from": "Gone", "at": old },
        }});
        std::fs::write(t.path().join(login_copy::RECORD_FILE), rec.to_string()).unwrap();
        mark_signed_out(t.path(), "accounts.google.com", &old);
        let chrome = tempfile::tempdir().unwrap();
        std::fs::write(chrome.path().join("Local State"), r#"{"profile":{"info_cache":{"Default":{"name":"Leo"}}}}"#).unwrap();
        let v = page_view(t.path(), chrome.path(), &["google.com".into(), "web.whatsapp.com".into()], now);
        let h = &v["health"];
        assert_eq!(h["github.com"]["state"], "in");
        assert_eq!(h["notion.so"]["state"], "endsSoon");
        assert_eq!(h["producthunt.com"]["state"], "out");
        assert_eq!(h["producthunt.com"]["reason"], "ranOut");
        assert_eq!(h["google.com"]["state"], "out");
        assert_eq!(h["google.com"]["reason"], "task");
        assert_eq!(h["web.whatsapp.com"]["state"], "unknown");
        assert_eq!(v["sites"][0]["site"], "github.com");
        assert_eq!(v["sites"][0]["profile"], "Default");
        // Older records keep only the profile's name: found by it.
        assert_eq!(v["sites"][2]["site"], "notion.so");
        assert_eq!(v["sites"][2]["profile"], "Default");
        assert_eq!(v["sites"][1]["profile"], Value::Null, "linear.app came from a profile that is gone");
        assert!(!v.to_string().contains("secret-value"));
        assert!(!v.to_string().contains("user_session"), "cookie names stay on the server");
    }

    #[test]
    fn a_fresh_copy_has_no_verdict_yet() {
        let now = ckanban_core::time::now_ms();
        let t = browser(&[]);
        let rec = json!({ "sites": { "x.com": { "from": "Leo", "at": ckanban_core::time::iso(now - 10_000.0) } } });
        std::fs::write(t.path().join(login_copy::RECORD_FILE), rec.to_string()).unwrap();
        let v = page_view(t.path(), t.path(), &[], now);
        assert_eq!(v["health"]["x.com"]["state"], "unknown");
    }
}

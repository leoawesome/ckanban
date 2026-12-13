//! Last pages: when a run ends, its tool server for a board browser (`ckanban browser-mcp --pages <dir>`) saves the
//! addresses of the tabs the run opened there (at most `MAX_PAGES`, cleaned by `clean_url`) before it closes them, so
//! the ticket's next run (or the schedule's next ticket) is told where it was and can open them again in its own tab.
//!
//! Files: `<ticket folder>/browser-pages/<browser id>.json` and, for a ticket made by a schedule,
//! `<board folder>/schedule-pages/<schedule id>/<browser id>.json`, each `{"at": <ms>, "urls": [...]}`, overwritten
//! (never appended) by the next run that had pages there. Only addresses: never cookies or page content. A run is told
//! about pages saved within the last `KEEP_DAYS` days. Looked up by ticket or schedule id only.

use std::path::{Path, PathBuf};

use ckanban_core::datafile::{Replace, read_json, write_text};
use serde_json::{Value, json};

/// At most this many pages per browser.
pub const MAX_PAGES: usize = 5;
/// Pages older than this aren't offered any more.
pub const KEEP_DAYS: u64 = 30;
/// A longer address is left out (after cleaning).
const MAX_URL: usize = 500;
/// The folder under a board's folder that holds each schedule's last pages.
pub const SCHEDULE_PAGES_DIR: &str = "schedule-pages";

/// A browser or schedule id that is safe as a file name.
fn safe_name(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Where a ticket's last pages live (its ticket folder).
pub fn ticket_dir(ticket_folder: &Path) -> PathBuf {
    ticket_folder.join("browser-pages")
}

/// Where a schedule's last pages live; None for an id that isn't a plain name.
pub fn schedule_dir(board_folder: &Path, schedule_id: &str) -> Option<PathBuf> {
    safe_name(schedule_id).then(|| board_folder.join(SCHEDULE_PAGES_DIR).join(schedule_id))
}

/// Words in a path or host part that mark a sign-in, sign-out or callback page: its query and fragment are dropped.
const AUTH_PARTS: &[&str] = &[
    "login", "log-in", "logout", "signin", "sign-in", "sign_in", "signout", "sign-out", "signup", "sign-up", "oauth", "oauth2", "auth", "authorize",
    "authenticate", "callback", "sso", "saml", "token", "verify", "verification", "confirm", "magic-link", "reset", "reset-password", "password",
    "2fa", "mfa", "otp", "invite", "accounts", "account", "session", "consent",
];

/// Parts of a query or fragment key that may carry a secret: the whole query (or fragment) is dropped.
const SECRET_KEYS: &[&str] = &[
    "token", "code", "key", "secret", "sig", "auth", "sess", "pass", "pwd", "state", "ticket", "otp", "jwt", "nonce", "credential", "assertion",
    "saml", "hash", "hmac", "signature", "expires", "access", "refresh", "invite", "magic", "login", "email", "phone",
];

fn auth_path(host: &str, path: &str) -> bool {
    let first = host.split('.').next().unwrap_or("");
    let lower = path.to_ascii_lowercase();
    AUTH_PARTS.contains(&first) || lower.split(['/', '.', ';']).any(|seg| AUTH_PARTS.contains(&seg))
}

/// Whether a query or fragment (`a=1&b=2`) looks like it may carry a secret.
fn secret_pairs(s: &str) -> bool {
    s.split(['&', ';']).any(|pair| {
        let Some((k, _)) = pair.split_once('=') else { return false };
        let k = k.to_ascii_lowercase();
        SECRET_KEYS.iter().any(|w| k.contains(w))
    })
}

/// An address safe to keep: http(s) only, no user name or password, no fragment or query on a sign-in or callback
/// page, and no query or fragment that has a key which may carry a secret (token, code, state, sig...). None when it
/// isn't worth keeping (about:blank, chrome://, data:, file:, too long).
pub fn clean_url(raw: &str) -> Option<String> {
    let mut u = url::Url::parse(raw.trim()).ok()?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        return None;
    }
    let _ = u.set_username("");
    let _ = u.set_password(None);
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();
    let auth = auth_path(&host, u.path());
    if auth || u.query().is_some_and(secret_pairs) {
        u.set_query(None);
    }
    if auth || u.fragment().is_some_and(|f| secret_pairs(f) || f.len() > 200) {
        u.set_fragment(None);
    }
    let s = u.to_string();
    (s.len() <= MAX_URL).then_some(s)
}

/// How a page is named in the prompt: host and path, without `www.` or a trailing `/`, at most 80 characters.
pub fn page_name(url: &str) -> String {
    let Ok(u) = url::Url::parse(url) else { return url.chars().take(80).collect() };
    let host = u.host_str().unwrap_or("");
    let host = host.strip_prefix("www.").unwrap_or(host);
    let path = u.path().trim_end_matches('/');
    let s = format!("{host}{path}");
    if s.chars().count() > 80 { format!("{}…", s.chars().take(79).collect::<String>()) } else { s }
}

/// Saves a browser's last pages in `dir` (cleaned, without repeats, at most `MAX_PAGES`), over the old file. Nothing
/// is written when no page is worth keeping, so the previous run's pages stay. Returns whether it wrote.
pub fn save(dir: &Path, browser: &str, urls: &[String], now_ms: u64) -> std::io::Result<bool> {
    if !safe_name(browser) {
        return Ok(false);
    }
    let mut keep: Vec<String> = Vec::new();
    for u in urls.iter().filter_map(|u| clean_url(u)) {
        if !keep.contains(&u) && keep.len() < MAX_PAGES {
            keep.push(u);
        }
    }
    if keep.is_empty() {
        return Ok(false);
    }
    let text = serde_json::to_string(&json!({ "at": now_ms, "urls": keep })).unwrap_or_default();
    write_text(&dir.join(format!("{browser}.json")), text.as_bytes(), Replace::Atomic, true)?;
    Ok(true)
}

/// A browser's last pages saved in `dir` within `KEEP_DAYS` (cleaned again, at most `MAX_PAGES`); empty when none.
pub fn load(dir: &Path, browser: &str, now_ms: u64) -> Vec<String> {
    if !safe_name(browser) {
        return Vec::new();
    }
    let Ok(Some(v)) = read_json(&dir.join(format!("{browser}.json"))) else { return Vec::new() };
    let at = v.get("at").and_then(Value::as_u64).unwrap_or(0);
    if now_ms.saturating_sub(at) > KEEP_DAYS * 24 * 3600 * 1000 {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for u in v.get("urls").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter_map(clean_url) {
        if !out.contains(&u) && out.len() < MAX_PAGES {
            out.push(u);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleaning_keeps_plain_pages_and_drops_what_may_carry_secrets() {
        assert_eq!(clean_url("https://github.com/a/b/pulls?q=is%3Aopen").as_deref(), Some("https://github.com/a/b/pulls?q=is%3Aopen"));
        assert_eq!(clean_url("https://mail.google.com/mail/u/0/#inbox/FMfcg").as_deref(), Some("https://mail.google.com/mail/u/0/#inbox/FMfcg"));
        assert_eq!(clean_url("https://app.example.com/oauth/callback?code=abc&state=x").as_deref(), Some("https://app.example.com/oauth/callback"));
        assert_eq!(clean_url("https://example.com/page?access_token=abc").as_deref(), Some("https://example.com/page"));
        assert_eq!(clean_url("https://example.com/p#id_token=abc&x=1").as_deref(), Some("https://example.com/p"));
        assert_eq!(clean_url("https://accounts.google.com/o/x?continue=y#z").as_deref(), Some("https://accounts.google.com/o/x"));
        assert_eq!(clean_url("https://user:pw@example.com/x").as_deref(), Some("https://example.com/x"));
        assert_eq!(clean_url("https://shop.com/login?next=/cart").as_deref(), Some("https://shop.com/login"));
        assert_eq!(clean_url("https://x.com/reset-password?Email=a%40b.c").as_deref(), Some("https://x.com/reset-password"));
        assert_eq!(clean_url("about:blank"), None);
        assert_eq!(clean_url("chrome://newtab/"), None);
        assert_eq!(clean_url("file:///etc/passwd"), None);
        assert_eq!(clean_url("data:text/html,hi"), None);
        assert_eq!(clean_url(&format!("https://e.com/{}", "a".repeat(600))), None);
    }

    #[test]
    fn page_names_are_short() {
        assert_eq!(page_name("https://www.github.com/a/b/"), "github.com/a/b");
        assert_eq!(page_name("https://web.whatsapp.com/"), "web.whatsapp.com");
        assert!(page_name(&format!("https://e.com/{}", "a".repeat(200))).chars().count() <= 80);
    }

    #[test]
    fn saved_pages_round_trip_overwrite_and_expire() {
        let tmp = std::env::temp_dir().join(format!("ck-last-pages-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let urls: Vec<String> = (0..8).map(|i| format!("https://e.com/{i}")).chain(["about:blank".into(), "https://e.com/0".into()]).collect();
        assert!(save(&tmp, "everyday", &urls, 1000).unwrap());
        assert_eq!(load(&tmp, "everyday", 2000), (0..5).map(|i| format!("https://e.com/{i}")).collect::<Vec<_>>());
        // Nothing worth keeping: the old pages stay.
        assert!(!save(&tmp, "everyday", &["about:blank".into()], 3000).unwrap());
        assert_eq!(load(&tmp, "everyday", 3000).len(), 5);
        // Overwritten, not appended.
        assert!(save(&tmp, "everyday", &["https://x.com/a?token=1".into()], 4000).unwrap());
        assert_eq!(load(&tmp, "everyday", 4000), vec!["https://x.com/a".to_string()]);
        // Too old.
        assert!(load(&tmp, "everyday", 4000 + (KEEP_DAYS + 1) * 24 * 3600 * 1000).is_empty());
        // Unsafe names are refused.
        assert!(!save(&tmp, "../x", &["https://e.com".into()], 1).unwrap());
        assert!(load(&tmp, "../x", 1).is_empty());
        assert!(schedule_dir(&tmp, "../s").is_none());
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

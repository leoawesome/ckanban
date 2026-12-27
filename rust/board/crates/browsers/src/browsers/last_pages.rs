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
/// A longer address is left out (after cleaning). Kept short: a page can set its own address, and the address
/// reaches the next run's prompt.
const MAX_URL: usize = 200;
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

/// Words in a path segment or the host's first label that mark a sign-in, sign-out, invite or callback page: the path
/// is cut after that segment and the query dropped (tokens sit in `/magic-link/<token>`, `/invite/<token>`...).
const AUTH_PARTS: &[&str] = &[
    "login", "log-in", "logout", "signin", "sign-in", "sign_in", "signout", "sign-out", "signup", "sign-up", "oauth", "oauth2", "auth", "authorize",
    "authenticate", "callback", "sso", "saml", "token", "verify", "verification", "confirm", "magic-link", "reset", "reset-password", "password",
    "2fa", "mfa", "otp", "invite", "accounts", "account", "session", "consent",
];

/// Parts of a query key that may carry a secret: the whole query is dropped.
const SECRET_KEYS: &[&str] = &[
    "token", "code", "key", "secret", "sig", "auth", "sess", "pass", "pwd", "state", "ticket", "otp", "jwt", "nonce", "credential", "assertion",
    "saml", "hash", "hmac", "signature", "expires", "access", "refresh", "invite", "magic", "login", "email", "phone",
];
/// Short secret words matched only as a whole word of the key (`sid`, `_sid`), so `sidebar` stays.
const SECRET_WORDS: &[&str] = &["sid"];

/// Whether a path segment (raw, without `;params`) is a sign-in, invite or callback word: matched after
/// percent-decoding, as a whole or by its parts split at `.`, `-`, `_` and `/` (`login.php`, `shared_invite`).
fn auth_segment(seg: &str) -> bool {
    let dec = percent_encoding::percent_decode_str(seg).decode_utf8_lossy().to_ascii_lowercase();
    AUTH_PARTS.contains(&dec.as_str()) || dec.split(['.', '-', '_', '/', ';']).any(|w| AUTH_PARTS.contains(&w))
}

/// Whether a query (`a=1&b=2`) looks like it may carry a secret.
fn secret_pairs(s: &str) -> bool {
    s.split(['&', ';']).any(|pair| {
        let Some((k, _)) = pair.split_once('=') else { return false };
        let k = percent_encoding::percent_decode_str(k).decode_utf8_lossy().to_ascii_lowercase();
        SECRET_KEYS.iter().any(|w| k.contains(w)) || k.split(|c: char| !c.is_ascii_alphanumeric()).any(|w| SECRET_WORDS.contains(&w))
    })
}

/// An address safe to keep: http(s) only, no user name or password, never a fragment (share links keep their key
/// there), no `;params` in the path (`;jsessionid=`), on a sign-in, invite or callback page the path cut after that
/// segment (all of it when the host is one, like `accounts.`) and no query, and no query that has a key which may
/// carry a secret (token, code, state, sid...). None when it isn't worth keeping (about:blank, chrome://, data:,
/// file:, longer than `MAX_URL`).
pub fn clean_url(raw: &str) -> Option<String> {
    let s = cleaned(raw)?.to_string();
    (s.len() <= MAX_URL).then_some(s)
}

/// The same for an address that goes with something the user sends: a long one loses its query, never all of it, and a
/// fragment that names a page of an app (`#/cart`) stays, so its pages can be told apart.
pub fn share_url(raw: &str) -> Option<String> {
    let (mut u, auth) = cleaned_to(raw)?;
    if !auth {
        u.set_fragment(url::Url::parse(raw.trim()).ok()?.fragment().and_then(route).as_deref());
    }
    if u.as_str().len() > MAX_URL {
        u.set_query(None);
    }
    if u.as_str().len() > MAX_URL {
        u.set_fragment(None);
    }
    Some(u.to_string())
}

/// Query keys of a search: the address, and mostly the title, hold what the user typed.
const SEARCH_KEYS: &[&str] = &["q", "query", "search", "search_query", "searchterm", "keyword", "keywords", "wd", "text"];

/// The same for the user's own history: None for a sign-in, invite or callback page, also one that an app names in the
/// fragment (`#/login`), and for a page of search results. `sorry` is Google's page for unusual traffic, which holds
/// the search too.
pub fn history_url(raw: &str) -> Option<String> {
    let (u, auth) = cleaned_to(raw)?;
    let full = url::Url::parse(raw.trim()).ok()?;
    let route = full.fragment().and_then(route).unwrap_or_default();
    let typed = |seg: &str| matches!(seg.to_ascii_lowercase().as_str(), "search" | "sorry" | "imgres");
    let mut parts = u.path().split('/').chain(route.split('/'));
    if auth || route.split('/').any(auth_segment) || parts.any(typed) || full.query_pairs().any(|(k, _)| SEARCH_KEYS.contains(&k.to_ascii_lowercase().as_str())) {
        return None;
    }
    share_url(raw)
}

/// A fragment that is a route (`/...` or `!/...`), under the rules of a path: cut after a sign-in or invite word, no
/// `;params`, nothing after a `?` or another `#`. A part that looks like a key with a secret (`/access_token=...`) ends
/// it too. None for any other fragment.
fn route(fragment: &str) -> Option<String> {
    let bang = if fragment.starts_with("!/") { "!" } else { "" };
    let path = fragment[bang.len()..].strip_prefix('/')?.split(['?', '#']).next().unwrap_or("");
    let mut keep: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        let seg = seg.split(';').next().unwrap_or("");
        if secret_pairs(seg) {
            keep.push("");
            break;
        }
        keep.push(seg);
        if auth_segment(seg) {
            break;
        }
    }
    Some(format!("{bang}/{}", keep.join("/")))
}

fn cleaned(raw: &str) -> Option<url::Url> {
    cleaned_to(raw).map(|(u, _)| u)
}

/// The address, and whether it is a sign-in, invite or callback page.
fn cleaned_to(raw: &str) -> Option<(url::Url, bool)> {
    let mut u = url::Url::parse(raw.trim()).ok()?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        return None;
    }
    let _ = u.set_username("");
    let _ = u.set_password(None);
    u.set_fragment(None);
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();
    let mut auth = AUTH_PARTS.contains(&host.split('.').next().unwrap_or(""));
    let mut keep: Vec<String> = Vec::new();
    if !auth {
        for seg in u.path_segments().into_iter().flatten() {
            let seg = seg.split(';').next().unwrap_or("");
            keep.push(seg.to_string());
            if auth_segment(seg) {
                auth = true;
                break;
            }
        }
    }
    let path = format!("/{}", keep.join("/"));
    if path != u.path() {
        u.set_path(&path);
    }
    if auth || u.query().is_some_and(secret_pairs) {
        u.set_query(None);
    }
    Some((u, auth))
}

/// How a page is named in the prompt: host, port and path, without `www.` or a trailing `/`, at most 80 characters.
pub fn page_name(url: &str) -> String {
    let Ok(u) = url::Url::parse(url) else { return url.chars().take(80).collect() };
    let host = u.host_str().unwrap_or("");
    let host = host.strip_prefix("www.").unwrap_or(host);
    let port = u.port().map_or(String::new(), |p| format!(":{p}"));
    let path = u.path().trim_end_matches('/');
    let s = format!("{host}{port}{path}");
    if s.chars().count() > 80 { format!("{}…", s.chars().take(79).collect::<String>()) } else { s }
}

/// For a schedule's folder (`<board folder>/schedule-pages/<id>`): whether that schedule's file
/// (`<board folder>/schedules/<id>.json`, core's `DataDir::schedule`) is gone, so a run that outlives its deleted
/// schedule doesn't write the folder again. False for any other folder.
fn schedule_gone(dir: &Path) -> bool {
    let (Some(parent), Some(id)) = (dir.parent(), dir.file_name().and_then(|n| n.to_str())) else { return false };
    if parent.file_name().and_then(|n| n.to_str()) != Some(SCHEDULE_PAGES_DIR) {
        return false;
    }
    let Some(board) = parent.parent() else { return true };
    !board.join("schedules").join(format!("{id}.json")).is_file()
}

/// Saves a browser's last pages in `dir` (cleaned, without repeats, at most `MAX_PAGES`), over the old file. Nothing
/// is written when no page is worth keeping, so the previous run's pages stay, nor in the folder of a schedule that
/// no longer exists. Returns whether it wrote.
pub fn save(dir: &Path, browser: &str, urls: &[String], now_ms: u64) -> std::io::Result<bool> {
    if !safe_name(browser) || schedule_gone(dir) {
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
        assert_eq!(clean_url("https://mail.google.com/mail/u/0/#inbox/FMfcg").as_deref(), Some("https://mail.google.com/mail/u/0/"));
        assert_eq!(clean_url("https://app.example.com/oauth/callback?code=abc&state=x").as_deref(), Some("https://app.example.com/oauth"));
        assert_eq!(clean_url("https://example.com/page?access_token=abc").as_deref(), Some("https://example.com/page"));
        assert_eq!(clean_url("https://example.com/p#id_token=abc&x=1").as_deref(), Some("https://example.com/p"));
        assert_eq!(clean_url("https://accounts.google.com/o/x?continue=y#z").as_deref(), Some("https://accounts.google.com/"));
        let long = format!("https://user:pw@example.com/{}", "a".repeat(300));
        assert_eq!(clean_url(&long), None);
        assert_eq!(share_url(&format!("{long}?q=1#key")).as_deref(), Some(long.replace("user:pw@", "").as_str()));
        assert_eq!(share_url("https://example.com/p?q=1&token=abc").as_deref(), Some("https://example.com/p"));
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
    fn fragments_go_and_sign_in_or_invite_paths_are_cut() {
        // Share links keep their key in the fragment.
        assert_eq!(clean_url("https://mega.nz/file/AbC#KeyKeyKey").as_deref(), Some("https://mega.nz/file/AbC"));
        assert_eq!(clean_url("https://excalidraw.com/#json=id,KEY").as_deref(), Some("https://excalidraw.com/"));
        assert_eq!(clean_url("https://app.com/#/reset-password/TOKEN").as_deref(), Some("https://app.com/"));
        // Tokens in the path after a sign-in, invite or magic-link segment.
        assert_eq!(clean_url("https://app.com/magic-link/TOKEN123").as_deref(), Some("https://app.com/magic-link"));
        assert_eq!(clean_url("https://app.com/team/invite/TOKEN?x=1").as_deref(), Some("https://app.com/team/invite"));
        assert_eq!(clean_url("https://join.slack.com/t/ws/shared_invite/zt-abc123").as_deref(), Some("https://join.slack.com/t/ws/shared_invite"));
        assert_eq!(clean_url("https://x.com/reset-password/TOKEN").as_deref(), Some("https://x.com/reset-password"));
        // Matched after percent-decoding.
        assert_eq!(clean_url("https://app.com/%6Cogin/TOKEN").as_deref(), Some("https://app.com/%6Cogin"));
        assert_eq!(clean_url("https://app.com/Magic%2DLink/TOKEN").as_deref(), Some("https://app.com/Magic%2DLink"));
        // ;params such as jsessionid go from every segment.
        assert_eq!(clean_url("https://shop.com/cart;jsessionid=ABC/items").as_deref(), Some("https://shop.com/cart/items"));
        assert_eq!(clean_url("https://shop.com/login;jsessionid=ABC/next").as_deref(), Some("https://shop.com/login"));
        // sid is a secret key, as a whole word; sidebar is not.
        assert_eq!(clean_url("https://e.com/p?sid=abc").as_deref(), Some("https://e.com/p"));
        assert_eq!(clean_url("https://e.com/p?x_sid=abc").as_deref(), Some("https://e.com/p"));
        assert_eq!(clean_url("https://e.com/p?sidebar=1").as_deref(), Some("https://e.com/p?sidebar=1"));
        // Plain pages keep their path.
        assert_eq!(clean_url("https://github.com/a/b/").as_deref(), Some("https://github.com/a/b/"));
        assert_eq!(clean_url("https://e.com").as_deref(), Some("https://e.com/"));
        // At most 200 characters.
        assert!(clean_url(&format!("https://e.com/{}", "a".repeat(180))).is_some());
        assert_eq!(clean_url(&format!("https://e.com/{}", "a".repeat(190))), None);
    }

    #[test]
    fn a_shared_address_keeps_a_route_in_its_fragment() {
        let same = |u: &str| assert_eq!(share_url(u).as_deref(), Some(u));
        same("http://localhost:5173/#/cart");
        same("http://localhost:5173/app/?a=1#!/orders/12");
        let cut = |u: &str, to: &str| assert_eq!(share_url(u).as_deref(), Some(to), "{u}");
        // As in a path: cut after a sign-in or invite word, and nothing after a "?" or another "#".
        cut("https://app.com/#/reset-password/TOKEN", "https://app.com/#/reset-password");
        cut("https://app.com/#!/team/%69nvite/TOKEN/x", "https://app.com/#!/team/%69nvite");
        cut("https://app.com/#/cart?token=abc", "https://app.com/#/cart");
        cut("https://app.com/#/cart?q=1", "https://app.com/#/cart");
        cut("https://app.com/#/cart#KEY", "https://app.com/#/cart");
        cut("https://app.com/#/cart;jsessionid=ABC/items", "https://app.com/#/cart/items");
        cut("https://app.com/#/access_token=abc&x=1", "https://app.com/#/");
        cut("https://app.com/#/cart%3Ftoken=abc", "https://app.com/#/");
        // Any other fragment goes, and all of it does on a sign-in page.
        cut("https://app.com/a#token", "https://app.com/a");
        cut("https://mega.nz/file/AbC#KeyKeyKey", "https://mega.nz/file/AbC");
        cut("https://app.com/#!KEY", "https://app.com/");
        cut("https://app.com/login#/cart", "https://app.com/login");
        cut("https://accounts.google.com/#/x", "https://accounts.google.com/");
        cut(&format!("https://app.com/#/{}", "a".repeat(300)), "https://app.com/");
        // Pages saved for the next run still have none.
        assert_eq!(clean_url("http://localhost:5173/#/cart").as_deref(), Some("http://localhost:5173/"));
    }

    #[test]
    fn a_deleted_schedule_gets_no_pages_folder_again() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = schedule_dir(tmp.path(), "abc123").unwrap();
        let urls = vec!["https://e.com/a".to_string()];
        // No schedule file: nothing written, no folder made.
        assert!(!save(&dir, "everyday", &urls, 1).unwrap());
        assert!(!dir.exists());
        std::fs::create_dir_all(tmp.path().join("schedules")).unwrap();
        std::fs::write(tmp.path().join("schedules").join("abc123.json"), "{}").unwrap();
        assert!(save(&dir, "everyday", &urls, 1).unwrap());
        assert_eq!(load(&dir, "everyday", 2), urls);
        // A ticket's own folder needs no schedule.
        assert!(save(&ticket_dir(&tmp.path().join("t1")), "everyday", &urls, 1).unwrap());
    }

    #[test]
    fn page_names_are_short() {
        assert_eq!(page_name("https://www.github.com/a/b/"), "github.com/a/b");
        assert_eq!(page_name("https://web.whatsapp.com/"), "web.whatsapp.com");
        // Two apps on this Mac differ by their port only.
        assert_eq!(page_name("http://localhost:5173/cart"), "localhost:5173/cart");
        assert_eq!(page_name("https://e.com:443/a"), "e.com/a");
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

    #[test]
    fn the_history_leaves_out_sign_ins_and_searches() {
        for no in [
            "https://app.example/login", "https://app.example/#/login", "https://app.example/#!/reset-password/abc", "https://www.google.com/search?q=cake",
            "https://www.google.com/sorry/index?continue=https://www.google.com/search?q=cake", "https://www.google.com/maps/search/cake", "https://www.bing.example/?q=cake",
            "https://video.example/results?search_query=cake", "about:blank",
        ] {
            assert_eq!(history_url(no), None, "{no}");
        }
        for yes in ["https://app.example/#/cart", "https://shop.example/research?page=2", "https://app.example/"] {
            assert_eq!(history_url(yes).as_deref(), Some(yes));
        }
    }
}

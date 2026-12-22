//! Copy logins from one of the user's Chrome profiles into a board browser, once (shared browsers feature,
//! t_20261213_063u). The user picks a profile, sees its signed-in sites, ticks some, and the board copies those sites'
//! cookies into the board browser through the browser itself (CDP `Storage.setCookies`).
//!
//! - Profiles: `<Chrome>/Local State`, `profile.info_cache` (folder and display name).
//! - Sites: the profile's `Cookies` SQLite, copied to a private temp folder first (Chrome may hold it open), read with
//!   the Mac's own `sqlite3 -readonly` and grouped by site. Only host names and counts are read for the list.
//! - Copy: the "Chrome Safe Storage" key from the Mac keychain (the Mac asks the user), PBKDF2-SHA1 (salt "saltysalt",
//!   1003 rounds, 16 bytes), AES-128-CBC with an IV of 16 spaces on `v10` values; from cookie database version 24 the
//!   plain value starts with SHA-256(host_key), which is checked and cut off.
//!
//! Rules this file keeps: the user's Chrome folder is only read (the database is copied, never opened in place); cookie
//! values live only in memory between the decrypt and the CDP call and are never logged, returned, written to a file
//! or put in an error; Google sites are never copied, whatever the request says (Google signs copied sessions out, and
//! a Google account is the key to everything else); no passwords, history or extensions.

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::board_browsers::BoardBrowsers;
use super::cdp;

/// The record of copied sites, kept in the board browser's own folder (removed with it).
pub const RECORD_FILE: &str = "ckanban-copied-logins.json";
/// How long the Mac's keychain question may stay open before the copy gives up.
const KEYCHAIN_WAIT: Duration = Duration::from_secs(120);
/// Most sites one copy takes (the list is a user's ticks: a few dozen at most).
const MAX_SITES: usize = 500;
/// Cookies per `Storage.setCookies` call.
const BATCH: usize = 100;
/// Session cookies (no expiry) are given this long, so they outlive the board browser's next close: the user's own
/// Chrome keeps them across restarts too.
pub(super) const SESSION_DAYS: f64 = 30.0;
/// Seconds between 1601-01-01 (Chrome's cookie clock) and 1970-01-01.
pub(super) const WINDOWS_EPOCH_S: f64 = 11_644_473_600.0;
const CDP_TIMEOUT: Duration = Duration::from_secs(10);

/// Board browsers with a copy going on now: one copy per browser at a time.
static COPYING: LazyLock<Mutex<BTreeSet<String>>> = LazyLock::new(Default::default);

#[derive(Debug, Clone, PartialEq)]
pub struct CopyError {
    pub status: u16,
    pub message: String,
}

fn err(status: u16, message: impl Into<String>) -> CopyError {
    CopyError { status, message: message.into() }
}

// --- Where Chrome keeps things ---------------------------------------------------------------------------------

/// The user's Chrome data folder (`$HOME/Library/Application Support/Google/Chrome`; tests set HOME).
pub fn chrome_dir() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    PathBuf::from(home).join("Library/Application Support/Google/Chrome")
}

/// One Chrome profile: its folder ("Default", "Profile 1") and the name Chrome shows ("Leo", "Work").
#[derive(Debug, Clone, PartialEq)]
pub struct ChromeProfile {
    pub folder: String,
    pub name: String,
}

/// Profiles from `Local State`, in Chrome's own order when it has one (`profile.profiles_order`), else by folder.
pub fn list_profiles(dir: &Path) -> Vec<ChromeProfile> {
    let Ok(text) = std::fs::read_to_string(dir.join("Local State")) else { return Vec::new() };
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    let Some(cache) = v.pointer("/profile/info_cache").and_then(Value::as_object) else { return Vec::new() };
    let mut out: Vec<ChromeProfile> = cache
        .iter()
        .filter(|(folder, _)| super::safe_segment(folder))
        .map(|(folder, info)| {
            let name = info.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(folder);
            ChromeProfile { folder: folder.clone(), name: name.to_string() }
        })
        .collect();
    let order: Vec<String> = v.pointer("/profile/profiles_order").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    out.sort_by_key(|p| (order.iter().position(|o| *o == p.folder).unwrap_or(usize::MAX), p.folder.clone()));
    out
}

fn find_profile(dir: &Path, folder: &str) -> Result<ChromeProfile, CopyError> {
    list_profiles(dir).into_iter().find(|p| p.folder == folder).ok_or_else(|| err(404, "There is no Chrome profile with that name on this Mac."))
}

/// The profile's cookie database: `Network/Cookies` (Chrome 96 and later), else `Cookies`.
fn cookies_file(dir: &Path, folder: &str) -> Option<PathBuf> {
    let p = dir.join(folder);
    [p.join("Network").join("Cookies"), p.join("Cookies")].into_iter().find(|f| f.is_file())
}

// --- Sites ---------------------------------------------------------------------------------------------------

/// Endings where the name before them belongs to someone else (`x.co.uk`, `me.github.io`): a short built-in list, not
/// the whole public suffix list, which is enough to group a cookie jar into sites.
const TWO_PART_ENDINGS: &[&str] = &[
    "github.io", "gitlab.io", "vercel.app", "netlify.app", "herokuapp.com", "pages.dev", "workers.dev", "web.app",
    "firebaseapp.com", "appspot.com", "blogspot.com", "azurewebsites.net", "cloudfront.net", "fly.dev", "onrender.com",
];
/// Second-level names used under two-letter country endings (`co.uk`, `com.sg`, `ne.jp`).
const COUNTRY_SECOND: &[&str] = &["co", "com", "net", "org", "gov", "edu", "ac", "or", "ne", "go", "gob", "mil", "ltd", "plc", "nic", "biz"];

/// The site a cookie host belongs to ("accounts.google.co.uk" -> "google.co.uk", ".github.com" -> "github.com").
pub fn site_of(host: &str) -> String {
    let h = host.trim().trim_start_matches('.').trim_end_matches('.').to_ascii_lowercase();
    if h.parse::<std::net::IpAddr>().is_ok() || h.starts_with('[') {
        return h;
    }
    let labels: Vec<&str> = h.split('.').filter(|l| !l.is_empty()).collect();
    if labels.len() <= 2 {
        return labels.join(".");
    }
    let n = labels.len();
    let last2 = format!("{}.{}", labels[n - 2], labels[n - 1]);
    let keep = if TWO_PART_ENDINGS.contains(&last2.as_str()) || (labels[n - 1].len() == 2 && COUNTRY_SECOND.contains(&labels[n - 2])) { 3 } else { 2 };
    labels[n - keep..].join(".")
}

/// Google's own sites, never copied: any host with a label starting with "google" or "youtube" (google.*, any country,
/// googleusercontent, youtube-nocookie...), Google's other names (youtu.be, gmail, gstatic, ytimg...) and the .google
/// ending. Every label is checked, not only the grouped site's, so a host the grouping gets wrong is still caught.
pub fn is_google(host: &str) -> bool {
    let h = host.trim().trim_start_matches('.').trim_end_matches('.').to_ascii_lowercase();
    let labels: Vec<&str> = h.split('.').filter(|l| !l.is_empty()).collect();
    labels.last() == Some(&"google")
        || labels.iter().any(|l| {
            l.starts_with("google")
                || l.starts_with("youtube")
                || matches!(*l, "youtu" | "gmail" | "gstatic" | "doubleclick" | "withgoogle" | "blogger" | "ggpht" | "gvt1" | "gvt2" | "ytimg")
        })
}

/// Sites that share one login: ticking any of them copies them all. OpenAI signs in on openai.com
/// (auth.openai.com) and keeps the ChatGPT session on chatgpt.com, so copying one alone leaves the user signed out.
/// Never holds a Google site (checked in a test).
const COPY_FAMILIES: &[&[&str]] = &[&["openai.com", "chatgpt.com"]];

/// The ticked sites with the rest of their login family (`COPY_FAMILIES`); a site outside every family stays alone.
pub fn with_login_family(sites: &BTreeSet<String>) -> BTreeSet<String> {
    let mut out = sites.clone();
    for fam in COPY_FAMILIES {
        if fam.iter().any(|f| sites.contains(*f)) {
            out.extend(fam.iter().map(|f| f.to_string()));
        }
    }
    out
}

/// Whether `site` or a site of its login family is in `set`.
fn family_in(site: &str, set: &BTreeMap<String, u64>) -> bool {
    set.contains_key(site) || COPY_FAMILIES.iter().any(|fam| fam.contains(&site) && fam.iter().any(|f| set.contains_key(*f)))
}

// --- Reading a copy of the database --------------------------------------------------------------------------

/// A private temp folder holding a copy of the cookie database; removed when dropped.
pub(super) struct TempCopy {
    dir: PathBuf,
    pub(super) db: PathBuf,
}

impl Drop for TempCopy {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Copies the database (and its journal, when Chrome is mid-write) into a new private folder. Only reads the original.
pub(super) fn copy_db(src: &Path) -> Result<TempCopy, CopyError> {
    let mut rnd = [0u8; 8];
    let _ = getrandom::fill(&mut rnd);
    let name: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join(format!("ckanban-cookies-{name}"));
    std::fs::create_dir(&dir).map_err(|_| err(500, "Couldn't make a temporary folder to read Chrome's logins."))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let copy = TempCopy { db: dir.join("Cookies"), dir };
    std::fs::copy(src, &copy.db).map_err(|_| err(500, "Couldn't read this Chrome profile's logins."))?;
    for ext in ["-journal", "-wal"] {
        let from = PathBuf::from(format!("{}{ext}", src.display()));
        if from.is_file() {
            let _ = std::fs::copy(&from, PathBuf::from(format!("{}{ext}", copy.db.display())));
        }
    }
    Ok(copy)
}

/// Runs one read-only query with the Mac's `sqlite3` and returns its rows. The output stays in memory; errors carry no
/// database text.
pub(super) fn query(db: &Path, sql: &str) -> Result<Vec<Map<String, Value>>, CopyError> {
    let out = std::process::Command::new(sqlite3_bin())
        // Not -readonly: this is the private copy (the original is never opened), and a copied hot journal needs a
        // write to roll back.
        .args(["-json"])
        .arg(db)
        .arg(sql)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| err(500, "Couldn't read this Chrome profile's logins (sqlite3 is missing)."))?;
    if !out.status.success() {
        return Err(err(500, "Couldn't read this Chrome profile's logins: the database didn't open."));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let v: Value = serde_json::from_str(&text).map_err(|_| err(500, "Couldn't read this Chrome profile's logins."))?;
    Ok(v.as_array().map(|a| a.iter().filter_map(|r| r.as_object().cloned()).collect()).unwrap_or_default())
}

pub(super) fn sqlite3_bin() -> &'static str {
    if Path::new("/usr/bin/sqlite3").exists() { "/usr/bin/sqlite3" } else { "sqlite3" }
}

/// A site in a profile: its name, how many cookies, and whether it is Google's (can't be copied).
#[derive(Debug, Clone, PartialEq)]
pub struct Site {
    pub site: String,
    pub cookies: u64,
    pub google: bool,
}

/// Each cookie host in the copy and how many cookies it has (names only, never values).
fn host_counts(db: &Path) -> Result<Vec<(String, u64)>, CopyError> {
    let rows = query(db, "SELECT host_key AS h, COUNT(*) AS n FROM cookies GROUP BY host_key")?;
    Ok(rows.into_iter().filter_map(|r| Some((r.get("h")?.as_str()?.to_string(), r.get("n")?.as_u64()?))).collect())
}

/// The profile's sites, most cookies first. Blocking: call it on the blocking pool.
pub fn list_sites(dir: &Path, folder: &str) -> Result<(ChromeProfile, Vec<Site>), CopyError> {
    let profile = find_profile(dir, folder)?;
    let Some(file) = cookies_file(dir, folder) else { return Ok((profile, Vec::new())) };
    let copy = copy_db(&file)?;
    // Per site: cookies, and whether any of its hosts is Google's.
    let mut by_site: BTreeMap<String, (u64, bool)> = BTreeMap::new();
    for (h, n) in host_counts(&copy.db)? {
        let s = site_of(&h);
        if !s.is_empty() {
            let e = by_site.entry(s.clone()).or_default();
            e.0 += n;
            e.1 |= is_google(&h) || is_google(&s);
        }
    }
    let mut sites: Vec<Site> = by_site.into_iter().map(|(site, (cookies, google))| Site { google, site, cookies }).collect();
    sites.sort_by(|a, b| b.cookies.cmp(&a.cookies).then(a.site.cmp(&b.site)));
    Ok((profile, sites))
}

// --- Decrypting ----------------------------------------------------------------------------------------------

/// The AES key Chrome on macOS makes from its keychain password.
pub fn derive_key(password: &[u8]) -> [u8; 16] {
    let mut key = [0u8; 16];
    aws_lc_rs::pbkdf2::derive(aws_lc_rs::pbkdf2::PBKDF2_HMAC_SHA1, NonZeroU32::new(1003).expect("rounds"), b"saltysalt", password, &mut key);
    key
}

/// One stored value: `v10` + AES-128-CBC, or a plain value. `hashed`: the database's version is 24 or later, so the
/// plain text starts with SHA-256 of the host, which must match. None when it can't be read (wrong key, another
/// scheme such as Linux's `v11`, not text).
pub fn decrypt_value(key: &[u8; 16], encrypted: &[u8], plain: &str, host: &str, hashed: bool) -> Option<String> {
    use aws_lc_rs::cipher::{AES_128, DecryptionContext, PaddedBlockDecryptingKey, UnboundCipherKey};
    use aws_lc_rs::iv::FixedLength;
    if encrypted.is_empty() {
        return Some(plain.to_string());
    }
    let body = encrypted.strip_prefix(b"v10")?;
    if body.is_empty() || body.len() % 16 != 0 {
        return None;
    }
    let k = PaddedBlockDecryptingKey::cbc_pkcs7(UnboundCipherKey::new(&AES_128, key).ok()?).ok()?;
    let mut buf = body.to_vec();
    let out = k.decrypt(&mut buf, DecryptionContext::Iv128(FixedLength::from([b' '; 16]))).ok()?;
    let mut text: &[u8] = out;
    if hashed {
        let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, host.as_bytes());
        text = text.strip_prefix(digest.as_ref())?;
    }
    String::from_utf8(text.to_vec()).ok()
}

/// The "Chrome Safe Storage" password from the Mac keychain: the Mac asks the user to allow it. With
/// `CKANBAN_NO_KEYCHAIN=1` (tests) the keychain is never asked: `CKANBAN_TEST_CHROME_SAFE_STORAGE` stands in, and
/// without it the answer is the same as the user clicking Deny.
pub async fn safe_storage_password() -> Result<Vec<u8>, CopyError> {
    if let Some(r) = test_stand_in(std::env::var("CKANBAN_NO_KEYCHAIN").ok(), std::env::var("CKANBAN_TEST_CHROME_SAFE_STORAGE").ok()) {
        return r;
    }
    if !ckanban_core::host::MAC {
        return Err(err(409, "Copying logins from Chrome works on a Mac only."));
    }
    let child = tokio::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-w", "-s", "Chrome Safe Storage"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| err(500, "Couldn't ask your Mac's keychain for Chrome's key."))?;
    let out = match tokio::time::timeout(KEYCHAIN_WAIT, child.wait_with_output()).await {
        Err(_) => return Err(err(408, "Your Mac's password window wasn't answered in time. Nothing was copied. Try again.")),
        Ok(Err(_)) => return Err(err(500, "Couldn't ask your Mac's keychain for Chrome's key.")),
        Ok(Ok(o)) => o,
    };
    match out.status.code() {
        Some(0) => {
            let mut pw = out.stdout;
            while pw.last().is_some_and(|b| *b == b'\n' || *b == b'\r') {
                pw.pop();
            }
            if pw.is_empty() { Err(refused()) } else { Ok(pw) }
        }
        // errSecItemNotFound
        Some(44) => Err(err(409, "Chrome's key isn't in this Mac's keychain, so its logins can't be read. Open Chrome once, then try again.")),
        _ => Err(refused()),
    }
}

fn refused() -> CopyError {
    err(
        403,
        "Your Mac didn't let the board read Chrome's saved logins (Deny was clicked, or the password window was closed). Nothing was copied. Try again and click Allow when your Mac asks.",
    )
}

/// With `CKANBAN_NO_KEYCHAIN=1` the keychain is never asked: the stand-in password, or the user's Deny without one.
fn test_stand_in(no_keychain: Option<String>, stand_in: Option<String>) -> Option<Result<Vec<u8>, CopyError>> {
    (no_keychain.as_deref() == Some("1")).then(|| stand_in.filter(|s| !s.is_empty()).map(String::into_bytes).ok_or_else(refused))
}

/// One cookie ready for `Storage.setCookies` (holds the value: never log, print or save it).
pub struct CookieParam {
    pub site: String,
    pub param: Value,
}

/// What a read of the ticked sites found.
pub struct ReadCookies {
    pub cookies: Vec<CookieParam>,
    /// Cookies that couldn't be decrypted, per site.
    pub unreadable: BTreeMap<String, u64>,
}

fn s<'a>(r: &'a Map<String, Value>, k: &str) -> &'a str {
    r.get(k).and_then(Value::as_str).unwrap_or("")
}

fn n(r: &Map<String, Value>, k: &str) -> i64 {
    r.get(k).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).unwrap_or(0)
}

fn sql_text(t: &str) -> String {
    format!("'{}'", t.replace('\'', "''"))
}

/// Decrypts the cookies of `sites` (never a Google site) from a copy of the profile's database. Blocking.
pub fn read_cookies(dir: &Path, folder: &str, sites: &BTreeSet<String>, password: &[u8], now_s: f64) -> Result<ReadCookies, CopyError> {
    let mut out = ReadCookies { cookies: Vec::new(), unreadable: BTreeMap::new() };
    let Some(file) = cookies_file(dir, folder) else { return Ok(out) };
    let copy = copy_db(&file)?;
    let hosts: Vec<String> = host_counts(&copy.db)?.into_iter().map(|(h, _)| h).filter(|h| {
        let site = site_of(h);
        sites.contains(&site) && !is_google(&site) && !is_google(h)
    }).collect();
    if hosts.is_empty() {
        return Ok(out);
    }
    let version = query(&copy.db, "SELECT value AS v FROM meta WHERE key = 'version'").ok().and_then(|r| r.first().map(|m| s(m, "v").parse::<i64>().unwrap_or(0))).unwrap_or(0);
    let key = derive_key(password);
    let list = hosts.iter().map(|h| sql_text(h)).collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT host_key, name, value, hex(encrypted_value) AS ev, path, expires_utc, is_secure, is_httponly, has_expires, is_persistent, samesite, \
         COALESCE(top_frame_site_key, '') AS partition FROM cookies WHERE host_key IN ({list})"
    );
    for r in query(&copy.db, &sql)? {
        let host = s(&r, "host_key").to_string();
        let site = site_of(&host);
        // Partitioned cookies belong to a site embedded in another one: never a login.
        if !s(&r, "partition").is_empty() || is_google(&site) || is_google(&host) {
            continue;
        }
        let persistent = n(&r, "is_persistent") != 0 || n(&r, "has_expires") != 0;
        let expires = n(&r, "expires_utc") as f64 / 1e6 - WINDOWS_EPOCH_S;
        if persistent && expires <= now_s {
            continue;
        }
        let enc = hex_decode(s(&r, "ev"));
        let Some(value) = enc.and_then(|e| decrypt_value(&key, &e, s(&r, "value"), &host, version >= 24)) else {
            *out.unreadable.entry(site).or_default() += 1;
            continue;
        };
        let secure = n(&r, "is_secure") != 0;
        let path = Some(s(&r, "path")).filter(|p| p.starts_with('/')).unwrap_or("/");
        let mut p = Map::new();
        p.insert("name".into(), json!(s(&r, "name")));
        p.insert("value".into(), json!(value));
        if host.starts_with('.') {
            p.insert("domain".into(), json!(host));
            p.insert("path".into(), json!(path));
        } else {
            // Host-only (no Domain attribute, as `__Host-` cookies need): set by URL.
            p.insert("url".into(), json!(format!("{}://{}{}", if secure { "https" } else { "http" }, host, path)));
            // Chrome takes the URL's host but not its path.
            p.insert("path".into(), json!(path));
        }
        p.insert("secure".into(), json!(secure));
        p.insert("httpOnly".into(), json!(n(&r, "is_httponly") != 0));
        match n(&r, "samesite") {
            0 if secure => {
                p.insert("sameSite".into(), json!("None"));
            }
            1 => {
                p.insert("sameSite".into(), json!("Lax"));
            }
            2 => {
                p.insert("sameSite".into(), json!("Strict"));
            }
            _ => {}
        }
        p.insert("expires".into(), json!(if persistent { expires.floor() } else { (now_s + SESSION_DAYS * 86_400.0).floor() }));
        out.cookies.push(CookieParam { site, param: Value::Object(p) });
    }
    Ok(out)
}

fn hex_decode(h: &str) -> Option<Vec<u8>> {
    if h.len() % 2 != 0 {
        return None;
    }
    (0..h.len()).step_by(2).map(|i| u8::from_str_radix(&h[i..i + 2], 16).ok()).collect()
}

// --- Writing into the board browser --------------------------------------------------------------------------

/// Sets the cookies in the Chrome behind `port`/`path` (its browser WebSocket); how many were set per site. A batch
/// Chrome refuses is retried one cookie at a time, so one odd cookie doesn't lose the rest. Chrome's error text is
/// never passed on.
pub async fn set_cookies(port: u16, path: &str, cookies: &[CookieParam]) -> Result<BTreeMap<String, u64>, CopyError> {
    let (c, _events) = cdp::Cdp::connect(port, path).await.map_err(|_| err(502, "Couldn't reach the board browser to copy the logins in."))?;
    let mut set: BTreeMap<String, u64> = BTreeMap::new();
    let result = async {
        for chunk in cookies.chunks(BATCH) {
            let all: Vec<&Value> = chunk.iter().map(|k| &k.param).collect();
            if c.send("Storage.setCookies", json!({ "cookies": all }), None, CDP_TIMEOUT).await.is_ok() {
                for k in chunk {
                    *set.entry(k.site.clone()).or_default() += 1;
                }
                continue;
            }
            if c.closed() {
                return Err(err(502, "The board browser closed while the logins were copied in. Try again."));
            }
            for k in chunk {
                if c.send("Storage.setCookies", json!({ "cookies": [&k.param] }), None, CDP_TIMEOUT).await.is_ok() {
                    *set.entry(k.site.clone()).or_default() += 1;
                }
            }
        }
        Ok(())
    }
    .await;
    c.close();
    result.map(|_| set)
}

/// The record of copied sites: `{ "sites": { "<site>": { "from": "<Chrome profile name>", "profile": "<its folder>",
/// "at": "<ISO>" } } }` (records written before the signed-out sites change have no `profile`).
pub fn read_record(folder: &Path) -> Map<String, Value> {
    std::fs::read_to_string(folder.join(RECORD_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("sites").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

/// The copied sites as the routes send them: `[{site, from, at}]`, by site.
pub fn record_view(folder: &Path) -> Value {
    let mut rec: Vec<(String, Value)> = read_record(folder).into_iter().collect();
    rec.sort_by(|a, b| a.0.cmp(&b.0));
    Value::Array(rec.iter().map(|(site, v)| json!({ "site": site, "from": v.get("from").cloned().unwrap_or(Value::Null), "at": v.get("at").cloned().unwrap_or(Value::Null) })).collect())
}

fn write_record(folder: &Path, from: &ChromeProfile, sites: &[String], at: &str) {
    let mut rec = read_record(folder);
    for s in sites {
        rec.insert(s.clone(), json!({ "from": from.name, "profile": from.folder, "at": at }));
    }
    let text = serde_json::to_string_pretty(&json!({ "sites": rec })).unwrap_or_default() + "\n";
    let tmp = folder.join(format!(".{RECORD_FILE}.tmp"));
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, folder.join(RECORD_FILE));
    }
}

// --- The three calls the routes make -------------------------------------------------------------------------

/// `GET /api/chrome-profiles`.
pub async fn profiles_view() -> Value {
    let dir = chrome_dir();
    let list = tokio::task::spawn_blocking(move || list_profiles(&dir)).await.unwrap_or_default();
    json!({ "profiles": list.iter().map(|p| json!({ "folder": p.folder, "name": p.name })).collect::<Vec<_>>() })
}

/// `GET /api/chrome-profiles/<folder>/sites`.
pub async fn sites_view(folder: &str) -> Result<Value, CopyError> {
    if !super::safe_segment(folder) {
        return Err(err(400, "That isn't a Chrome profile's name."));
    }
    let (dir, f) = (chrome_dir(), folder.to_string());
    let (profile, sites) = tokio::task::spawn_blocking(move || list_sites(&dir, &f)).await.map_err(|_| err(500, "Couldn't read this Chrome profile's logins."))??;
    Ok(json!({
        "profile": { "folder": profile.folder, "name": profile.name },
        "sites": sites.iter().map(|s| json!({ "site": s.site, "cookies": s.cookies, "google": s.google })).collect::<Vec<_>>(),
    }))
}

/// `POST /api/board-browsers/<id>/copy-logins` with `{profile, sites}`: copies the ticked sites' cookies into the
/// board browser (started hidden when it isn't running) and records them on it.
pub async fn copy_into(bb: &Arc<BoardBrowsers>, id: &str, body: &Value) -> Result<Value, CopyError> {
    let Some(browser) = bb.get(id) else { return Err(err(404, "There is no board browser with that name.")) };
    let folder_name = body.get("profile").and_then(Value::as_str).unwrap_or("");
    if !super::safe_segment(folder_name) {
        return Err(err(400, "profile must be a Chrome profile's folder, as GET /api/chrome-profiles lists it."));
    }
    let Some(list) = body.get("sites").and_then(Value::as_array) else { return Err(err(400, "sites must be a list of site names.")) };
    if list.len() > MAX_SITES {
        return Err(err(400, format!("At most {MAX_SITES} sites at once.")));
    }
    let asked: BTreeSet<String> = list.iter().filter_map(Value::as_str).map(site_of).filter(|s| !s.is_empty()).collect();
    if asked.is_empty() {
        return Err(err(400, "Tick at least one site to copy."));
    }
    let dir = chrome_dir();
    let profile = {
        let d = dir.clone();
        let f = folder_name.to_string();
        tokio::task::spawn_blocking(move || find_profile(&d, &f)).await.map_err(|_| err(500, "Couldn't read Chrome's profiles."))??
    };
    let (google, copyable): (BTreeSet<String>, BTreeSet<String>) = asked.into_iter().partition(|s| is_google(s));
    let hand: Vec<String> = google.into_iter().collect();
    // openai.com brings chatgpt.com along (and the other way round); a family never adds a Google site.
    let copyable: BTreeSet<String> = with_login_family(&copyable).into_iter().filter(|s| !is_google(s)).collect();
    if copyable.is_empty() {
        return Ok(answer(&[], 0, &hand, &[], &[], &browser.name));
    }
    if !COPYING.lock().insert(id.to_string()) {
        return Err(err(409, "Logins are being copied into this browser now. Wait for that to finish."));
    }
    let r = copy_locked(bb, id, &dir, &profile, &copyable, &hand, &browser.name).await;
    COPYING.lock().remove(id);
    r
}

async fn copy_locked(
    bb: &Arc<BoardBrowsers>,
    id: &str,
    dir: &Path,
    profile: &ChromeProfile,
    sites: &BTreeSet<String>,
    hand: &[String],
    browser_name: &str,
) -> Result<Value, CopyError> {
    let password = safe_storage_password().await?;
    let read = {
        let (d, f, s) = (dir.to_path_buf(), profile.folder.clone(), sites.clone());
        let now_s = ckanban_core::time::now_ms() / 1000.0;
        tokio::task::spawn_blocking(move || read_cookies(&d, &f, &s, &password, now_s)).await.map_err(|_| err(500, "Couldn't read this Chrome profile's logins."))??
    };
    let mut set = BTreeMap::new();
    if !read.cookies.is_empty() {
        let port = bb.ensure(id).await.map_err(|e| err(e.status, e.message))?;
        let folder = bb.folder(id).map_err(|e| err(e.status, e.message))?;
        let pf = cdp::read_port_file(&folder).await.filter(|pf| pf.port == port).ok_or_else(|| err(502, "Couldn't reach the board browser to copy the logins in."))?;
        set = set_cookies(pf.port, &pf.path, &read.cookies).await?;
    }
    let copied: Vec<String> = set.keys().cloned().collect();
    let total: u64 = set.values().sum();
    // Ticked but nothing usable came over: no cookies there, or none could be read. A site whose login family partner
    // came over (chatgpt.com for openai.com) isn't named: that login was copied.
    let missing: Vec<String> = sites.iter().filter(|s| !family_in(s, &set) && !read.unreadable.contains_key(*s)).cloned().collect();
    let unreadable: Vec<String> = sites.iter().filter(|s| !family_in(s, &set) && read.unreadable.contains_key(*s)).cloned().collect();
    if !copied.is_empty()
        && let Ok(folder) = bb.folder(id)
    {
        let at = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let (f, from, c) = (folder, profile.clone(), copied.clone());
        let _ = tokio::task::spawn_blocking(move || {
            write_record(&f, &from, &c, &at);
            // Copied again: a task's "signed out" mark on these sites is over.
            super::login_health::clear_marks(&f, &c);
        })
        .await;
    }
    // daemon.log: counts only, never a value.
    println!("board browsers: copied {total} cookies for {} sites from a Chrome profile into {id}", copied.len());
    Ok(answer(&copied, total, hand, &missing, &unreadable, browser_name))
}

fn answer(copied: &[String], cookies: u64, hand: &[String], missing: &[String], unreadable: &[String], browser: &str) -> Value {
    let mut parts = Vec::new();
    if !copied.is_empty() {
        parts.push(format!("Copied logins for {} site{} into {browser}.", copied.len(), if copied.len() == 1 { "" } else { "s" }));
    } else {
        parts.push("No logins were copied.".to_string());
    }
    if !hand.is_empty() {
        parts.push(format!("Google can't be copied: sign in to {} by hand in the browser's window.", hand.join(", ")));
    }
    let by_hand: Vec<&String> = missing.iter().chain(unreadable).collect();
    if !by_hand.is_empty() {
        parts.push(format!("Nothing to copy for {}: sign in there by hand.", by_hand.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")));
    }
    json!({
        "ok": true,
        "copied": copied,
        "cookies": cookies,
        "handSignIn": hand.iter().chain(missing).chain(unreadable).collect::<BTreeSet<_>>(),
        "google": hand,
        "message": parts.join(" "),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::cipher::{AES_128, EncryptionContext, PaddedBlockEncryptingKey, UnboundCipherKey};
    use aws_lc_rs::iv::FixedLength;

    fn encrypt(key: &[u8; 16], plain: &[u8]) -> Vec<u8> {
        let k = PaddedBlockEncryptingKey::cbc_pkcs7(UnboundCipherKey::new(&AES_128, key).unwrap()).unwrap();
        let mut buf = plain.to_vec();
        k.less_safe_encrypt(&mut buf, EncryptionContext::Iv128(FixedLength::from([b' '; 16]))).unwrap();
        let mut out = b"v10".to_vec();
        out.extend(buf);
        out
    }

    #[test]
    fn sites_group_hosts() {
        assert_eq!(site_of(".github.com"), "github.com");
        assert_eq!(site_of("accounts.google.co.uk"), "google.co.uk");
        assert_eq!(site_of("www.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(site_of("me.github.io"), "me.github.io");
        assert_eq!(site_of("a.b.example.com"), "example.com");
        assert_eq!(site_of("localhost"), "localhost");
        assert_eq!(site_of("127.0.0.1"), "127.0.0.1");
        assert_eq!(site_of("shop.example.com.sg"), "example.com.sg");
    }

    #[test]
    fn google_sites_are_marked() {
        for g in [
            "google.com", ".google.com", "accounts.google.com", "business.google.com", "google.co.uk", "ACCOUNTS.Google.COM.",
            "accounts.google.it.ao", "youtube.com", "m.youtube.com", "youtube-nocookie.com", "i.ytimg.com", "blog.google",
            "gmail.com", "googleusercontent.com", "googleapis.com", "youtu.be", "doubleclick.net", "lh3.ggpht.com",
        ] {
            assert!(is_google(g), "{g}");
        }
        for o in ["github.com", "x.com", "notgoogle.com", "facebook.com", "googl.example.com"] {
            assert!(!is_google(o), "{o}");
        }
    }

    #[test]
    fn openai_and_chatgpt_copy_together_and_never_bring_google() {
        let set = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<BTreeSet<String>>();
        assert_eq!(with_login_family(&set(&["openai.com"])), set(&["chatgpt.com", "openai.com"]));
        assert_eq!(with_login_family(&set(&["chatgpt.com", "x.com"])), set(&["chatgpt.com", "openai.com", "x.com"]));
        assert_eq!(with_login_family(&set(&["github.com", "google.com"])), set(&["github.com", "google.com"]));
        assert_eq!(with_login_family(&set(&[])), set(&[]));
        for fam in COPY_FAMILIES {
            assert!(fam.iter().all(|f| !is_google(f) && site_of(f) == *f), "{fam:?}");
        }
        let got: BTreeMap<String, u64> = [("chatgpt.com".to_string(), 4)].into_iter().collect();
        assert!(family_in("openai.com", &got) && family_in("chatgpt.com", &got));
        assert!(!family_in("x.com", &got));
    }

    #[test]
    fn known_chromium_key() {
        // PBKDF2-HMAC-SHA1("peanuts", "saltysalt", 1003, 16), as Python's hashlib.pbkdf2_hmac gives it.
        assert_eq!(derive_key(b"peanuts").iter().map(|b| format!("{b:02x}")).collect::<String>(), "d9a09d499b4e1b7461f28e67972c6dbd");
    }

    #[test]
    fn decrypts_old_and_hashed_values() {
        let key = derive_key(b"secret-pw");
        let enc = encrypt(&key, b"abc123");
        assert_eq!(decrypt_value(&key, &enc, "", "x.com", false).as_deref(), Some("abc123"));
        let mut hashed = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, b".x.com").as_ref().to_vec();
        hashed.extend(b"tok");
        let enc = encrypt(&key, &hashed);
        assert_eq!(decrypt_value(&key, &enc, "", ".x.com", true).as_deref(), Some("tok"));
        // Wrong host for the hash, wrong key, Linux's v11, plain values.
        assert_eq!(decrypt_value(&key, &enc, "", ".y.com", true), None);
        assert_eq!(decrypt_value(&derive_key(b"other"), &encrypt(&key, b"abc"), "", "x.com", false).filter(|v| v == "abc"), None);
        assert_eq!(decrypt_value(&key, b"v11abcdefabcdefabcdef", "", "x.com", false), None);
        assert_eq!(decrypt_value(&key, b"", "plain", "x.com", false).as_deref(), Some("plain"));
    }

    #[test]
    fn profiles_from_local_state() {
        let t = tempfile::tempdir().unwrap();
        std::fs::write(
            t.path().join("Local State"),
            r#"{"profile":{"info_cache":{"Profile 1":{"name":"Work"},"Default":{"name":"Leo"},"../x":{"name":"bad"}},"profiles_order":["Default","Profile 1"]}}"#,
        )
        .unwrap();
        assert_eq!(
            list_profiles(t.path()),
            vec![ChromeProfile { folder: "Default".into(), name: "Leo".into() }, ChromeProfile { folder: "Profile 1".into(), name: "Work".into() }]
        );
        assert_eq!(list_profiles(&t.path().join("none")), vec![]);
    }

    /// A profile with a Cookies database made by the Mac's sqlite3 (version 24: hashed values).
    fn fixture(pw: &[u8]) -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        std::fs::write(t.path().join("Local State"), r#"{"profile":{"info_cache":{"Default":{"name":"Leo"}}}}"#).unwrap();
        let net = t.path().join("Default/Network");
        std::fs::create_dir_all(&net).unwrap();
        let key = derive_key(pw);
        let enc = |host: &str, v: &str| {
            let mut p = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, host.as_bytes()).as_ref().to_vec();
            p.extend(v.as_bytes());
            encrypt(&key, &p).iter().map(|b| format!("{b:02X}")).collect::<String>()
        };
        // 13e15 microseconds since 1601 is well after 2100; 1 is long past.
        let far = 13_500_000_000_000_000i64;
        let rows = [
            (".github.com", "user_session", enc(".github.com", "SECRET-GH-1"), far, 1, 1, 1, ""),
            ("github.com", "__Host-sess", enc("github.com", "SECRET-GH-2"), 0, 0, 1, 2, ""),
            (".github.com", "old", enc(".github.com", "SECRET-OLD"), 1, 1, 1, 1, ""),
            (".x.com", "auth_token", enc(".x.com", "SECRET-X"), far, 1, 1, 0, ""),
            (".x.com", "embed", enc(".x.com", "SECRET-PART"), far, 1, 1, 0, "https://other.com"),
            (".google.com", "SID", enc(".google.com", "GOOGLE-SECRET-1"), far, 1, 1, 1, ""),
            ("accounts.google.com", "LSID", enc("accounts.google.com", "GOOGLE-SECRET-2"), far, 1, 1, 1, ""),
            // Grouped as "it.ao", still Google's by its host.
            ("accounts.google.it.ao", "SID", enc("accounts.google.it.ao", "GOOGLE-SECRET-3"), far, 1, 1, 1, ""),
        ];
        let mut sql = String::from(
            "CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR); INSERT INTO meta VALUES('version','24');\
             CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, priority INTEGER, samesite INTEGER, source_scheme INTEGER, source_port INTEGER, last_update_utc INTEGER);",
        );
        for (h, name, ev, exp, persistent, secure, same, part) in rows {
            sql += &format!("INSERT INTO cookies VALUES(0,'{h}','{part}','{name}','',X'{ev}','/',{exp},{secure},1,0,{persistent},{persistent},1,{same},2,443,0);");
        }
        let ok = std::process::Command::new(sqlite3_bin()).arg(net.join("Cookies")).arg(sql).status().unwrap();
        assert!(ok.success());
        t
    }

    #[test]
    fn lists_sites_without_values_and_reads_only_ticked_non_google() {
        let t = fixture(b"pw");
        let file = t.path().join("Default/Network/Cookies");
        let before = std::fs::read(&file).unwrap();
        let (p, sites) = list_sites(t.path(), "Default").unwrap();
        assert_eq!(p.name, "Leo");
        assert_eq!(
            sites,
            vec![
                Site { site: "github.com".into(), cookies: 3, google: false },
                Site { site: "google.com".into(), cookies: 2, google: true },
                Site { site: "x.com".into(), cookies: 2, google: false },
                Site { site: "it.ao".into(), cookies: 1, google: true },
            ]
        );
        assert!(list_sites(t.path(), "Nope").is_err());

        let ticked: BTreeSet<String> = ["github.com", "google.com", "x.com", "it.ao"].into_iter().map(String::from).collect();
        let r = read_cookies(t.path(), "Default", &ticked, b"pw", 1_800_000_000.0).unwrap();
        let all = serde_json::to_string(&r.cookies.iter().map(|c| &c.param).collect::<Vec<_>>()).unwrap();
        // Google never, expired and partitioned cookies left out.
        assert!(!all.contains("GOOGLE-SECRET-1") && !all.contains("SECRET-OLD") && !all.contains("SECRET-PART"), "{}", r.cookies.len());
        assert_eq!(r.cookies.len(), 3);
        let gh: Vec<&Value> = r.cookies.iter().filter(|c| c.site == "github.com").map(|c| &c.param).collect();
        assert_eq!(gh[0]["domain"], ".github.com");
        assert_eq!(gh[0]["value"], "SECRET-GH-1");
        assert_eq!(gh[0]["sameSite"], "Lax");
        // Host-only by URL; a session cookie gets a 30-day expiry.
        assert_eq!(gh[1]["url"], "https://github.com/");
        assert_eq!(gh[1]["path"], "/");
        assert!(gh[1].get("domain").is_none());
        assert_eq!(gh[1]["expires"], json!((1_800_000_000.0 + 30.0 * 86_400.0f64).floor()));
        let x = r.cookies.iter().find(|c| c.site == "x.com").unwrap();
        assert_eq!(x.param["sameSite"], "None");
        // The wrong key reads nothing, and says which sites.
        let bad = read_cookies(t.path(), "Default", &ticked, b"wrong", 1_800_000_000.0).unwrap();
        assert!(bad.cookies.is_empty());
        assert_eq!(bad.unreadable.keys().cloned().collect::<Vec<_>>(), vec!["github.com".to_string(), "x.com".to_string()]);
        // The user's database is never changed.
        assert_eq!(std::fs::read(&file).unwrap(), before);
    }

    #[test]
    fn answer_names_hand_sign_ins() {
        let v = answer(&["x.com".into()], 2, &["google.com".into()], &["notion.so".into()], &[], "Work");
        assert_eq!(v["copied"], json!(["x.com"]));
        assert_eq!(v["handSignIn"], json!(["google.com", "notion.so"]));
        assert_eq!(v["google"], json!(["google.com"]));
        assert!(v["message"].as_str().unwrap().contains("Google can't be copied"));
    }

    #[test]
    fn keychain_stand_in_and_refusal() {
        assert!(test_stand_in(None, Some("pw".into())).is_none());
        assert_eq!(test_stand_in(Some("1".into()), Some("pw".into())), Some(Ok(b"pw".to_vec())));
        let e = test_stand_in(Some("1".into()), None).unwrap().unwrap_err();
        assert_eq!(e.status, 403);
        assert!(e.message.contains("Nothing was copied") && e.message.contains("click Allow"));
    }

    /// A stand-in Chrome browser WebSocket: answers each call, refusing any batch that holds a cookie named "bad".
    #[tokio::test]
    async fn set_cookies_goes_through_cdp_and_retries_one_by_one() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let s2 = seen.clone();
        tokio::spawn(async move {
            let (sock, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(sock).await.unwrap();
            while let Some(Ok(Message::Text(t))) = ws.next().await {
                let v: Value = serde_json::from_str(&t).unwrap();
                s2.lock().push(v.clone());
                let bad = v["params"]["cookies"].as_array().unwrap().iter().any(|c| c["name"] == "bad");
                let reply = if bad { json!({ "id": v["id"], "error": { "message": "Invalid cookie fields" } }) } else { json!({ "id": v["id"], "result": {} }) };
                ws.send(Message::text(reply.to_string())).await.unwrap();
            }
        });
        let ck = |site: &str, name: &str| CookieParam { site: site.into(), param: json!({ "name": name, "value": "v", "domain": format!(".{site}"), "path": "/" }) };
        let set = set_cookies(port, "/devtools/browser/abcdefgh-1", &[ck("a.com", "x"), ck("a.com", "bad"), ck("b.com", "y")]).await.unwrap();
        assert_eq!(set, BTreeMap::from([("a.com".to_string(), 1), ("b.com".to_string(), 1)]));
        let calls = seen.lock().clone();
        assert!(calls.iter().all(|c| c["method"] == "Storage.setCookies"));
        assert_eq!(calls.len(), 4);
    }

    #[test]
    fn record_keeps_sites_not_values() {
        let t = tempfile::tempdir().unwrap();
        let p = |f: &str, n: &str| ChromeProfile { folder: f.into(), name: n.into() };
        write_record(t.path(), &p("Default", "Leo"), &["x.com".into()], "2026-12-13T00:00:00.000Z");
        write_record(t.path(), &p("Profile 1", "Work"), &["github.com".into()], "2026-12-13T01:00:00.000Z");
        assert_eq!(
            record_view(t.path()),
            json!([{ "site": "github.com", "from": "Work", "at": "2026-12-13T01:00:00.000Z" }, { "site": "x.com", "from": "Leo", "at": "2026-12-13T00:00:00.000Z" }])
        );
    }
}

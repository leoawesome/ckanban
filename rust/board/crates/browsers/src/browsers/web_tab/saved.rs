//! Which saved logins Chrome has for the site of a field: their user names, never a password. They are read from Chrome's
//! own files where they are (a running Chrome keeps them locked, so read as they stand), only for the site asked about.
//! The password itself comes from Chrome (`secret.rs`). Also the sites the user never wants to be asked about.

use std::path::Path;
use std::time::Duration;

use ckanban_core::datafile::read_json;
use serde_json::{Value, json};
use url::{Host, Url};

use crate::browsers::keep_logins;

/// The sites where the user said "Never for this site", in the browser's folder: addresses only.
pub const NEVER_FILE: &str = "ckanban-never-save.json";
const NEVER_MAX: usize = 1000;
/// Chrome's two stores: that of the Google account, and that of this browser alone.
const FILES: [(&str, bool); 2] = [("Login Data For Account", true), ("Login Data", false)];
const ROWS: usize = 50;
const PATIENCE: Duration = Duration::from_secs(3);
/// A longer name isn't one a person typed.
const NAME_MAX: usize = 300;

/// One saved login. No password is ever in here.
#[derive(Clone, Debug, PartialEq)]
pub struct Login {
    /// Where it was saved ("https://shop.example.com").
    pub origin: String,
    pub name: String,
    /// In the Google account, so in the user's other browsers too.
    pub account: bool,
}

/// "https://shop.example.com" of an address, "" when it isn't a web page's. As a page's own `location.origin`.
pub fn origin_of(url: &str) -> String {
    Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https") && u.has_host()).map(|u| u.origin().ascii_serialization()).unwrap_or_default()
}

/// The name a person or company registered ("example.com" of "shop.example.com"), by the public suffix list: under
/// "github.io" or "co.uk" every name is somebody else's. None for this Mac, a number or an ending nobody knows.
fn registered(u: &Url) -> Option<String> {
    let Some(Host::Domain(h)) = u.host() else { return None };
    let d = psl::domain(h.as_bytes())?;
    if !d.suffix().is_known() {
        return None;
    }
    std::str::from_utf8(d.as_bytes()).ok().map(str::to_string)
}

/// Whether a login of `a` may be used on `b`: the same address, or one of the same owner's, on the same port and with
/// the same protection (as Chrome offers them). Google keeps its own apart.
pub fn same_site(a: &str, b: &str) -> bool {
    let (Ok(x), Ok(y)) = (Url::parse(a), Url::parse(b)) else { return false };
    if !matches!(x.scheme(), "http" | "https") || x.scheme() != y.scheme() || x.port_or_known_default() != y.port_or_known_default() {
        return false;
    }
    if x.host() == y.host() {
        return x.has_host();
    }
    registered(&x).is_some_and(|r| r != "google.com" && registered(&y) == Some(r))
}

/// Text inside a query. Every value here comes out of a parsed address, so nothing needs more than this.
fn quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// The rows of this address and of its owner's others. The names come out as they are; whether there is a password only
/// as yes or no.
fn names_sql(origin: &str) -> Option<String> {
    let u = Url::parse(origin).ok()?;
    let mut which = format!("signon_realm = {}", quoted(&format!("{origin}/")));
    if let Some(r) = registered(&u) {
        let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
        which = format!("({which} OR signon_realm = {} OR signon_realm GLOB {})", quoted(&format!("{}://{r}{port}/", u.scheme())), quoted(&format!("{}://*.{r}{port}/", u.scheme())));
    }
    Some(format!(
        "SELECT json_group_array(json_array(signon_realm, username_value)) FROM (SELECT signon_realm, username_value FROM logins WHERE {which} \
         AND blacklisted_by_user = 0 AND scheme = 0 AND ifnull(federation_url, '') = '' AND length(password_value) > 0 AND length(username_value) <= {NAME_MAX} ORDER BY date_last_used DESC LIMIT {ROWS})"
    ))
}

/// None when they can't be read right now, as while Chrome writes; no file is no rows.
async fn rows(folder: &Path, file: &str, sql: &str) -> Option<Vec<Value>> {
    let db = folder.join("Default").join(file);
    if !tokio::fs::try_exists(&db).await.ok()? {
        return Some(Vec::new());
    }
    let at = Url::from_file_path(&db).ok()?;
    let at = format!("file:{}?immutable=1", at.path());
    let text = tokio::time::timeout(PATIENCE, keep_logins::sqlite(Path::new(&at), true, sql)).await.ok()?.ok()?;
    serde_json::from_str(&text).ok()
}

/// The saved logins for a page at `origin`: those saved there first, then those of its owner's other addresses.
/// None when they can't be read right now.
pub async fn names(folder: &Path, origin: &str) -> Option<Vec<Login>> {
    let sql = names_sql(origin)?;
    let mut out: Vec<Login> = Vec::new();
    for (file, account) in FILES {
        for r in rows(folder, file, &sql).await? {
            let (Some(realm), Some(name)) = (r[0].as_str(), r[1].as_str()) else { continue };
            let l = Login { origin: origin_of(realm), name: name.to_string(), account };
            if same_site(&l.origin, origin) && !out.iter().any(|o| o.origin == l.origin && o.name == l.name) {
                out.push(l);
            }
        }
    }
    out.sort_by_key(|l| l.origin != origin);
    // The same name at another address of the owner is usually the same login: the one saved here is enough.
    let here: Vec<String> = out.iter().filter(|l| l.origin == origin).map(|l| l.name.clone()).collect();
    out.retain(|l| l.origin == origin || !here.contains(&l.name));
    Some(out)
}

/// Whether the user never wants to save a password for this address: said here, or in Chrome itself. None when
/// that can't be read right now.
pub async fn never(folder: &Path, origin: &str) -> Option<bool> {
    let file = folder.join(NEVER_FILE);
    let ours = tokio::task::spawn_blocking(move || never_list(&file)).await.unwrap_or_default();
    if ours.iter().any(|o| o == origin) {
        return Some(true);
    }
    let sql = format!("SELECT json_group_array(id) FROM (SELECT id FROM logins WHERE signon_realm = {} AND blacklisted_by_user = 1 LIMIT 1)", quoted(&format!("{origin}/")));
    for (file, _) in FILES {
        if !rows(folder, file, &sql).await?.is_empty() {
            return Some(true);
        }
    }
    Some(false)
}

fn never_list(file: &Path) -> Vec<String> {
    let Ok(Some(v)) = read_json(file) else { return Vec::new() };
    v["sites"].as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect()
}

/// Blocking (a small file).
pub fn never_again(folder: &Path, origin: &str) -> std::io::Result<()> {
    let file = folder.join(NEVER_FILE);
    let mut list = never_list(&file);
    if list.iter().any(|o| o == origin) {
        return Ok(());
    }
    list.push(origin.to_string());
    let old = list.len().saturating_sub(NEVER_MAX);
    let tmp = folder.join(format!(".{NEVER_FILE}.tmp"));
    std::fs::write(&tmp, format!("{}\n", json!({ "sites": &list[old..] })))?;
    std::fs::rename(&tmp, file)
}

/// "shop.example.com" for the user, with a port that isn't the usual one.
pub fn shown(origin: &str) -> String {
    let host = Url::parse(origin).ok().and_then(|u| u.host_str().map(|h| u.port().map_or(h.to_string(), |p| format!("{h}:{p}"))));
    host.map(|h| h.strip_prefix("www.").map(str::to_string).unwrap_or(h)).unwrap_or_default()
}

/// A database like Chrome's, for tests: `(realm, name, never)`.
#[cfg(test)]
pub fn made_up(folder: &Path, file: &str, logins: &[(&str, &str, bool)]) {
    std::fs::create_dir_all(folder.join("Default")).unwrap();
    let mut sql = "CREATE TABLE logins (origin_url VARCHAR, username_value VARCHAR, password_value BLOB, signon_realm VARCHAR, blacklisted_by_user INTEGER, scheme INTEGER, federation_url VARCHAR, id INTEGER PRIMARY KEY, date_last_used INTEGER DEFAULT 0);".to_string();
    for (realm, name, never) in logins {
        sql += &format!("INSERT INTO logins(origin_url, username_value, password_value, signon_realm, blacklisted_by_user, scheme, federation_url) VALUES('{realm}', '{name}', x'{}', '{realm}', {}, 0, '');", if *never { "" } else { "763131" }, i32::from(*never));
    }
    assert!(std::process::Command::new(crate::browsers::login_copy::sqlite3_bin()).arg(folder.join("Default").join(file)).arg(sql).status().unwrap().success());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_login_is_only_for_its_own_site() {
        for (a, b) in [
            ("https://shop.example.com", "https://shop.example.com"),
            ("https://accounts.example.com", "https://www.example.com"),
            ("https://example.co.uk", "https://my.example.co.uk"),
            ("http://localhost:5000", "http://localhost:5000"),
            ("http://127.0.0.1:5000", "http://127.0.0.1:5000"),
        ] {
            assert!(same_site(a, b), "{a} {b}");
        }
        for (a, b) in [
            // Look-alikes.
            ("https://shop.example.com", "https://shop.example.com.evil.net"),
            ("https://example.com", "https://examp1e.com"),
            ("https://example.com", "https://notexample.com"),
            ("https://example.com", "https://xn--exmple-cua.com"),
            // Somebody else's under a shared ending.
            ("https://ann.github.io", "https://eve.github.io"),
            ("https://ann.myshopify.com", "https://eve.myshopify.com"),
            ("https://ann.co.uk", "https://eve.co.uk"),
            // Less protected, another port, another machine.
            ("https://example.com", "http://example.com"),
            ("https://example.com", "https://example.com:8443"),
            ("http://localhost:5000", "http://localhost:5001"),
            ("http://a.localhost:5000", "http://b.localhost:5000"),
            ("http://10.0.0.1", "http://11.0.0.1"),
            ("https://accounts.google.com", "https://www.google.com"),
            ("android://x@com.example", "https://example.com"),
            ("", ""),
            ("null", "null"),
        ] {
            assert!(!same_site(a, b), "{a} {b}");
        }
    }

    #[tokio::test]
    async fn names_for_the_site_asked_about_only() {
        let d = tempfile::tempdir().unwrap();
        made_up(d.path(), "Login Data For Account", &[
            ("https://www.example.com/", "sam@example.com", false),
            ("https://shop.example.com/", "orders@example.com", false),
            ("https://other.example.com/", "orders@example.com", false),
            ("https://evilexample.com/", "eve", false),
            ("https://shop.example.com.evil.net/", "eve", false),
            ("http://shop.example.com/", "plain", false),
            ("https://shop.example.com/", "", true),
        ]);
        made_up(d.path(), "Login Data", &[("https://shop.example.com/", "orders@example.com", false), ("https://shop.example.com/", "local", false)]);
        let l = |origin: &str, name: &str, account| Login { origin: origin.into(), name: name.into(), account };
        let shop = "https://shop.example.com";
        assert_eq!(names(d.path(), shop).await.unwrap(), [l(shop, "orders@example.com", true), l(shop, "local", false), l("https://www.example.com", "sam@example.com", true)]);
        assert_eq!(names(d.path(), "https://nothing.example.org").await.unwrap(), []);
        assert_eq!(names(d.path(), "https://x'; DROP TABLE logins; --").await, None);
        assert_eq!(never(d.path(), shop).await, Some(true));
        assert_eq!(never(d.path(), "https://www.example.com").await, Some(false));
        // A file that can't be read is no answer, and not "nothing saved".
        std::fs::write(d.path().join("Default/Login Data"), "half a file").unwrap();
        assert_eq!(names(d.path(), shop).await, None);
        assert_eq!(never(d.path(), "https://www.example.com").await, None);
        // No Chrome files at all.
        assert_eq!(names(&d.path().join("none"), shop).await.unwrap(), []);
    }

    #[tokio::test]
    async fn never_is_remembered_once_and_a_damaged_file_is_an_empty_one() {
        let d = tempfile::tempdir().unwrap();
        let shop = "https://shop.example.com";
        assert_eq!(never(d.path(), shop).await, Some(false));
        never_again(d.path(), shop).unwrap();
        never_again(d.path(), shop).unwrap();
        assert_eq!(never(d.path(), shop).await, Some(true));
        assert_eq!(never_list(&d.path().join(NEVER_FILE)), [shop]);
        std::fs::write(d.path().join(NEVER_FILE), "[").unwrap();
        assert_eq!(never(d.path(), shop).await, Some(false));
    }

    #[test]
    fn sites_as_people_read_them() {
        assert_eq!(shown("https://www.example.com"), "example.com");
        assert_eq!(shown("http://localhost:5000"), "localhost:5000");
        assert_eq!(origin_of("https://me:pw@Shop.example.com/a?b#c"), "https://shop.example.com");
        assert_eq!(origin_of("data:text/html,x"), "");
    }
}

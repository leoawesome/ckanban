//! The web pages of a ticket, for the user to open (`GET .../web-pages`), and which addresses the user's own browser
//! on a ticket (`web_tab.rs`) goes to: only http and https, judged on the parsed address.

use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};
use url::Url;

use super::{Browsers, chromes, js, last_pages};

/// At most this many pages in the list.
const PAGES_MAX: usize = 8;
const NAME_MAX: usize = 120;

/// A web address with a host, else None (`file:`, `chrome:`, `javascript:`, `data:`, `about:`, `blob:`...).
pub fn web_url(s: &str) -> Option<Url> {
    let u = Url::parse(s.trim()).ok()?;
    (matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty())).then_some(u)
}

/// Whether a page is served from this Mac.
pub fn is_local(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Domain(d)) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            d == "localhost" || d.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(a)) => a.is_loopback() || a.is_unspecified(),
        Some(url::Host::Ipv6(a)) => a.is_loopback() || a.is_unspecified(),
        None => false,
    }
}

/// What the user typed in the address field. Without a scheme: http for this Mac, else https. "localhost:3000" and
/// "example.com:8080" have none (a port follows), "javascript:1" and "mailto:x" do.
pub fn typed_url(s: &str) -> Option<Url> {
    let s = s.trim();
    if s.is_empty() || s.len() > 8000 || s.chars().any(char::is_whitespace) {
        return None;
    }
    if s.contains("://") && js::has_scheme(s) {
        return web_url(s);
    }
    if js::has_scheme(s) {
        let rest = s.split_once(':').map_or("", |(_, r)| r);
        let port = rest.split(['/', '?', '#']).next().unwrap_or("");
        if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    let s = s.trim_start_matches('/');
    let http = web_url(&format!("http://{s}"))?;
    if is_local(&http) { Some(http) } else { web_url(&format!("https://{s}")) }
}

fn cut(s: &str, max: usize) -> String {
    let s = js::squash_spaces(s);
    let s = s.trim();
    if s.chars().count() > max { format!("{}…", s.chars().take(max - 1).collect::<String>()) } else { s.to_string() }
}

/// The board browser a ticket's pages open in (its first pick its board allows, else the board's first), or why not.
pub fn browser_for(b: &Browsers, slug: &str, ticket: &str) -> Result<String, &'static str> {
    if !b.board_browsers.chrome_installed() {
        return Err("none");
    }
    let first = |picks: &[chromes::BrowserPick]| picks.iter().filter(|p| p.kind == "board").find_map(|p| p.id.clone().filter(|id| b.board_browsers.get(id).is_some()));
    if let Some(id) = first(&b.run_picks(slug, Some(ticket)).picks).or_else(|| first(&b.allowed(slug).picks)) {
        return Ok(id);
    }
    // No list of its own means "the default board browser", and there is none yet: one can be set up.
    let own = chromes::own_picks(b.lookup.profile(slug).as_ref()).unwrap_or_default();
    let open = !own.iter().any(|p| p.kind != "any");
    Err(if open && b.board_browsers.ids().is_empty() { "setup" } else { "none" })
}

/// The answer of `GET .../web-pages`.
pub async fn view(b: &Arc<Browsers>, slug: &str, ticket: &str) -> Value {
    let id = match browser_for(b, slug, ticket) {
        Ok(id) => id,
        Err(state) => return json!({ "state": state, "browser": null, "pages": [] }),
    };
    let mut pages: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut add = |url: &str, title: &str, browser: &str, live: bool| {
        let Some(url) = last_pages::clean_url(url).filter(|u| !seen.contains(u)) else { return };
        if pages.len() < PAGES_MAX {
            let name = cut(title, NAME_MAX);
            let name = if name.is_empty() || name == url { last_pages::page_name(&url) } else { name };
            pages.push(json!({ "url": url, "name": name, "browser": browser, "live": live }));
            seen.push(url);
        }
    };
    let allowed = b.allowed(slug);
    for (browser, p) in b.board_browsers.open_tabs(slug, ticket).await {
        if allowed.has_board(&browser) {
            add(&p.url, &p.title, &browser, true);
        }
    }
    // The last run's pages: one small file per browser the board allows, the ticket's own browser first.
    let mut ids: Vec<String> = allowed.picks.iter().filter(|p| p.kind == "board").filter_map(|p| p.id.clone()).collect();
    ids.sort_by_key(|x| *x != id);
    let dir = last_pages::ticket_dir(&ckanban_core::DataDir::new(b.root.clone()).ticket_dir(slug, ticket));
    let saved = tokio::task::spawn_blocking(move || load_all(&dir, ids)).await.unwrap_or_default();
    for (browser, url) in saved {
        add(&url, "", &browser, false);
    }
    let name = b.board_browsers.get(&id).map(|x| x.name).unwrap_or_default();
    json!({ "state": "ready", "browser": { "id": id, "name": name }, "pages": pages })
}

fn load_all(dir: &Path, ids: Vec<String>) -> Vec<(String, String)> {
    let now = ckanban_core::time::now_ms() as u64;
    ids.into_iter().flat_map(|id| last_pages::load(dir, &id, now).into_iter().map(move |u| (id.clone(), u))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_addresses() {
        let t = |s: &str| typed_url(s).map(|u| u.to_string());
        assert_eq!(t("localhost:3000/a").as_deref(), Some("http://localhost:3000/a"));
        assert_eq!(t("127.0.0.1").as_deref(), Some("http://127.0.0.1/"));
        assert_eq!(t("[::1]:8080").as_deref(), Some("http://[::1]:8080/"));
        assert_eq!(t("app.localhost").as_deref(), Some("http://app.localhost/"));
        assert_eq!(t(" example.com/x?y=1 ").as_deref(), Some("https://example.com/x?y=1"));
        assert_eq!(t("example.com:8443").as_deref(), Some("https://example.com:8443/"));
        assert_eq!(t("HTTP://Example.com").as_deref(), Some("http://example.com/"));
        // A name that only looks like this Mac isn't.
        assert_eq!(t("localhost.example.com").as_deref(), Some("https://localhost.example.com/"));
        for bad in [
            "", "file:///etc/passwd", "file:/etc/passwd", "FILE:///x", "chrome://settings", "javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x",
            "about:blank", "blob:https://example.com/1", "mailto:a@example.com", "view-source:https://example.com", "ftp://example.com", "https://", "two words",
            "chrome-extension://abc/x",
        ] {
            assert_eq!(t(bad), None, "{bad}");
        }
        assert!(!is_local(&web_url("http://192.168.1.2/").unwrap()));
        assert!(is_local(&web_url("http://localhost./").unwrap()));
    }

    #[test]
    fn titles_are_cut() {
        assert_eq!(cut("  a \n b ", 10), "a b");
        assert_eq!(cut(&"x".repeat(50), 10).chars().count(), 10);
    }
}

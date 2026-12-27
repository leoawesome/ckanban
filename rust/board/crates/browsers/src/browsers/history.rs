//! The pages the user visited, for the address bar of the browser inside the app (`POST /api/board-browsers/history`).
//!
//! Two sources, for each board browser:
//! - Chrome's own history (`Default/History`): pages of its windows and of tasks' tabs; Chrome doesn't say whose. It is
//!   searched where it is, by the Mac's own `sqlite3`, and only the best few rows come out. A running Chrome keeps the
//!   file locked, so it is read as if it never changes (`immutable`): at worst a search misses what is written just then.
//! - `HISTORY_FILE` in the browser's folder: pages the user opened inside the app. Those stand in hidden tabs, which
//!   Chrome leaves out of its history. At most `KEEP_PAGES`, for `KEEP_DAYS` as in Chrome, so rewriting it stays small.
//!
//! What leaves this file, or is saved in it, went through `last_pages::history_url`: no sign-in, invite or reset pages,
//! no search results, nothing in an address that may carry a secret. What the user types is never saved or logged.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use ckanban_core::datafile::{Replace, read_json, write_text};
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::login_copy::WINDOWS_EPOCH_S;
use super::{keep_logins, last_pages};

pub const HISTORY_FILE: &str = "ckanban-history.json";
const KEEP_PAGES: usize = 1000;
/// Of one site: a page that opens others by itself doesn't push out the rest.
const KEEP_OF_SITE: usize = 100;
const KEEP_DAYS: f64 = 90.0;
const DAY_MS: f64 = 86_400_000.0;
const TITLE_MAX: usize = 200;
/// Pages offered for what the user typed.
const FOUND_MAX: usize = 8;
/// Of one site in one browser: a much used one doesn't fill the list.
const FOUND_OF_SITE: usize = 3;
/// The user's own last pages, with nothing typed.
const LAST_MAX: usize = 30;
/// With fewer of them than this, sites from Chrome's history fill up.
const LAST_FILL: usize = 8;
/// Rows taken from one browser's file: more than are offered, as some are dropped here.
const ROWS: usize = 60;
const QUERY_MAX: usize = 200;
const WORDS_MAX: usize = 8;
/// A browser that takes longer is left out of this answer.
const PATIENCE: Duration = Duration::from_secs(2);

/// One writer at a time: a page may be noted twice in a row.
static FILE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq)]
pub struct Visit {
    pub url: String,
    pub title: String,
    /// The last visit, in milliseconds.
    pub at: f64,
    pub visits: f64,
    /// The user opened it inside the app.
    pub own: bool,
}

/// A page of an answer: which browser it is in, and whether the words are in the site's name.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub browser: String,
    pub page: Visit,
    pub site: bool,
}

/// One line, without what could turn the text around it.
fn plain(title: &str) -> String {
    let s: String = title.chars().map(|c| if c.is_whitespace() { ' ' } else { c }).filter(|c| !c.is_control() && !matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).take(TITLE_MAX).collect();
    s.trim().to_string()
}

/// "app-ads.apple.com/cm/app": an address without its scheme, `www.` and query.
fn bare(url: &str) -> &str {
    let s = url.split_once("://").map_or(url, |x| x.1);
    let s = s.split('?').next().unwrap_or(s);
    s.strip_prefix("www.").unwrap_or(s)
}

fn site(url: &str) -> &str {
    bare(url).split('/').next().unwrap_or("")
}

/// "apple" of "app-ads.apple.com" and of "apple.co.uk": the name that others can't take for theirs.
fn main_name(host: &str) -> &str {
    let l: Vec<&str> = host.split(':').next().unwrap_or("").split('.').collect();
    let short = l.len() > 2 && l[l.len() - 2].len() <= 3;
    l.len().checked_sub(if short { 3 } else { 2 }).map_or(host, |i| l[i])
}

/// What was typed, as the words to look for.
fn words(q: &str) -> Vec<String> {
    let q: String = q.chars().take(QUERY_MAX).collect::<String>().to_ascii_lowercase();
    q.split_whitespace().map(|w| bare(w).trim_end_matches('/').to_string()).filter(|w| !w.is_empty()).take(WORDS_MAX).collect()
}

/// Whether `word` stands in `text` (lower case); `start`: only where a word begins, so "ads" isn't in "threads".
fn holds(text: &str, word: &str, start: bool) -> bool {
    text.match_indices(word).any(|(i, _)| !start || !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric()))
}

/// How well a page fits the words; None when one of them is missing.
fn fit(page: &Visit, words: &[String], start: bool, now: f64) -> Option<(f64, bool)> {
    let (addr, title) = (bare(&page.url).to_ascii_lowercase(), page.title.to_ascii_lowercase());
    let host = site(&addr).to_string();
    let mut points = 0.0;
    let mut in_site = true;
    for w in words {
        if holds(&host, w, start) || (w.contains('/') && addr.starts_with(w.as_str())) {
            // "cakes.elsewhere.example" never goes before the often used "cakes.example".
            points += if main_name(&host).starts_with(w.as_str()) { 140.0 } else { 100.0 };
            continue;
        }
        in_site = false;
        points += if holds(&title, w, start) { 60.0 } else if holds(&addr, w, start) { 30.0 } else { return None };
    }
    points /= words.len() as f64;
    if in_site && addr.trim_end_matches('/') == host {
        points += 40.0;
    }
    points += (page.visits.max(1.0).ln() * 8.0).min(40.0) + 30.0 * 0.5f64.powf((now - page.at).max(0.0) / DAY_MS / 14.0);
    Some((points + if page.own { 25.0 } else { 0.0 }, in_site))
}

/// `word` for SQLite's GLOB, inside quotes.
fn glob(word: &str, start: bool) -> String {
    let mut s = String::from(if start { "'*[^a-z0-9]" } else { "'*" });
    for c in word.chars() {
        match c {
            '*' | '?' | '[' => s.extend(['[', c, ']']),
            '\'' => s.push_str("''"),
            c if c.is_control() => s.push('?'),
            c => s.push(c),
        }
    }
    s + "*'"
}

/// Rows of Chrome's history as `[address, title, visits, last visit]`.
const PAGES: &str = "WITH a AS (SELECT url, substr(title, 1, 200) AS title, visit_count AS n, last_visit_time AS t, \
    substr(url, instr(url, '://') + 3) AS u FROM urls WHERE hidden = 0 AND url LIKE 'http%' AND length(url) < 2000), \
    b AS (SELECT *, lower(' ' || substr(u, 1, instr(u || '/', '/') - 1)) AS host, lower(' ' || substr(u, 1, instr(u || '?', '?') - 1) || ' ' || title) AS s FROM a) \
    SELECT json_group_array(json_array(url, title, n, t)) FROM ";

fn search_sql(words: &[String], start: bool) -> String {
    let all = |col: &str| words.iter().map(|w| format!("{col} GLOB {}", glob(w, start))).collect::<Vec<_>>().join(" AND ");
    format!("{PAGES}(SELECT * FROM b WHERE {} ORDER BY ({}) DESC, n DESC, t DESC LIMIT {ROWS});", all("s"), all("host"))
}

/// Each site's last page. SQLite takes the other columns from the row that has the `max`.
fn sites_sql() -> String {
    format!("{PAGES}(SELECT url, title, n, max(t) AS t FROM b GROUP BY host ORDER BY t DESC LIMIT {ROWS});")
}

async fn chrome(folder: &Path, sql: &str) -> Vec<Visit> {
    let db = folder.join("Default").join("History");
    if !tokio::fs::try_exists(&db).await.unwrap_or(false) {
        return Vec::new();
    }
    let Ok(at) = url::Url::from_file_path(&db) else { return Vec::new() };
    let at = format!("file:{}?immutable=1", at.path());
    let Ok(Ok(text)) = tokio::time::timeout(PATIENCE, keep_logins::sqlite(Path::new(&at), true, sql)).await else { return Vec::new() };
    let rows: Vec<Value> = serde_json::from_str(&text).unwrap_or_default();
    rows.iter()
        .filter_map(|r| {
            let url = last_pages::history_url(r[0].as_str()?)?;
            Some(Visit { url, title: plain(r[1].as_str().unwrap_or("")), at: (r[3].as_f64()? / 1e6 - WINDOWS_EPOCH_S) * 1000.0, visits: r[2].as_f64().unwrap_or(1.0), own: false })
        })
        .collect()
}

/// The pages opened inside the app, newest first. Blocking (a small file).
fn own(folder: &Path, now: f64) -> Vec<Visit> {
    let Ok(Some(v)) = read_json(&folder.join(HISTORY_FILE)) else { return Vec::new() };
    v["pages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let url = last_pages::history_url(p["url"].as_str()?)?;
            Some(Visit { url, title: plain(p["title"].as_str().unwrap_or("")), at: p["at"].as_f64()?, visits: p["visits"].as_f64().unwrap_or(1.0), own: true })
        })
        .filter(|p| now - p.at < KEEP_DAYS * DAY_MS)
        .take(KEEP_PAGES)
        .collect()
}

/// The user opened `url` inside the app. `again`: the same visit, its title came. Blocking (a small file).
pub fn note(folder: &Path, url: &str, title: &str, again: bool, now: f64) -> std::io::Result<()> {
    let Some(url) = last_pages::history_url(url) else { return Ok(()) };
    let _one = FILE.lock();
    // Removed meanwhile: its folder isn't made again.
    if !folder.is_dir() {
        return Ok(());
    }
    let mut pages = own(folder, now);
    let was = pages.iter().position(|p| p.url == url).map(|i| pages.remove(i));
    let title = Some(plain(title)).filter(|t| !t.is_empty()).or(was.as_ref().map(|w| w.title.clone())).unwrap_or_default();
    let visits = was.map_or(1.0, |w| if again { w.visits } else { w.visits + 1.0 });
    pages.insert(0, Visit { url, title, at: now, visits, own: true });
    let (here, mut n) = (site(&pages[0].url).to_string(), 0);
    pages.retain(|p| site(&p.url) != here || { n += 1; n <= KEEP_OF_SITE });
    pages.truncate(KEEP_PAGES);
    let list: Vec<Value> = pages.iter().map(|p| json!({ "url": p.url, "title": p.title, "at": p.at, "visits": p.visits })).collect();
    write_text(&folder.join(HISTORY_FILE), json!({ "pages": list }).to_string().as_bytes(), Replace::Atomic, true)
}

/// One row for each address: Chrome's and the app's together.
fn joined(pages: impl Iterator<Item = Visit>) -> Vec<Visit> {
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Visit> = Vec::new();
    for p in pages {
        match at.get(&p.url) {
            Some(&i) => {
                let o = &mut out[i];
                if !p.title.is_empty() && (o.title.is_empty() || p.at > o.at) {
                    o.title = p.title;
                }
                (o.at, o.visits, o.own) = (o.at.max(p.at), o.visits + p.visits, o.own || p.own);
            }
            None => {
                at.insert(p.url.clone(), out.len());
                out.push(p);
            }
        }
    }
    out
}

/// The best pages for `q` in these browsers (`id`, folder); with nothing typed, the last ones.
pub async fn look(browsers: Vec<(String, std::path::PathBuf)>, q: &str, now: f64) -> Vec<Found> {
    let words = words(q);
    let folders = browsers.clone();
    let mine: Vec<Vec<Visit>> = tokio::task::spawn_blocking(move || folders.iter().map(|(_, f)| own(f, now)).collect()).await.unwrap_or_default();
    let ask = |sql: String| {
        let all: Vec<_> = browsers.iter().map(|(_, f)| f.clone()).collect();
        async move { futures_util::future::join_all(all.iter().map(|f| chrome(f, &sql))).await }
    };
    if words.is_empty() {
        return last(&browsers, mine, ask).await;
    }
    // Where a word begins; only when nothing does, anywhere in one.
    for start in [true, false] {
        let theirs = ask(search_sql(&words, start)).await;
        let mut found: Vec<(f64, Found)> = Vec::new();
        for (((id, _), theirs), mine) in browsers.iter().zip(theirs).zip(&mine) {
            for page in joined(mine.iter().cloned().chain(theirs)) {
                if let Some((points, site)) = fit(&page, &words, start, now) {
                    found.push((points, Found { browser: id.clone(), page, site }));
                }
            }
        }
        found.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut of: HashMap<(String, String), usize> = HashMap::new();
        found.retain(|(_, f)| {
            let n = of.entry((f.browser.clone(), site(&f.page.url).to_string())).or_default();
            *n += 1;
            *n <= FOUND_OF_SITE
        });
        if !found.is_empty() {
            return found.into_iter().take(FOUND_MAX).map(|x| x.1).collect();
        }
    }
    Vec::new()
}

/// The pages the user opened inside the app, newest first; with only a few, the sites of Chrome's history after them.
async fn last<F: Future<Output = Vec<Vec<Visit>>>>(browsers: &[(String, std::path::PathBuf)], mine: Vec<Vec<Visit>>, ask: impl Fn(String) -> F) -> Vec<Found> {
    let flat = |all: Vec<Vec<Visit>>| {
        let mut v: Vec<Found> = browsers.iter().zip(all).flat_map(|((id, _), l)| l.into_iter().map(|page| Found { browser: id.clone(), page, site: false })).collect();
        v.sort_by(|a, b| b.page.at.total_cmp(&a.page.at));
        v
    };
    let mut out = flat(mine);
    out.truncate(LAST_MAX);
    if out.len() < LAST_FILL {
        for f in flat(ask(sites_sql()).await) {
            if out.len() >= LAST_FILL {
                break;
            }
            if !out.iter().any(|o| site(&o.page.url) == site(&f.page.url)) {
                out.push(f);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_800_000_000_000.0;

    fn page(url: &str, title: &str, visits: f64) -> Visit {
        Visit { url: url.into(), title: title.into(), at: NOW, visits, own: false }
    }

    /// A made-up Chrome history: address, title, visits, days ago.
    fn chrome_history(folder: &Path, rows: &[(&str, &str, u32, f64)]) {
        std::fs::create_dir_all(folder.join("Default")).unwrap();
        let mut sql = String::from("CREATE TABLE urls(id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER NOT NULL, hidden INTEGER DEFAULT 0);");
        for (url, title, n, days) in rows {
            let t = ((NOW - days * DAY_MS) / 1000.0 + WINDOWS_EPOCH_S) * 1e6;
            sql += &format!("INSERT INTO urls(url, title, visit_count, typed_count, last_visit_time) VALUES('{url}', '{title}', {n}, 0, {t:.0});");
        }
        let o = std::process::Command::new(crate::browsers::login_copy::sqlite3_bin()).arg(folder.join("Default/History")).arg(sql).status().unwrap();
        assert!(o.success());
    }

    fn urls(f: &[Found]) -> Vec<String> {
        f.iter().map(|f| format!("{} {}", f.browser, f.page.url)).collect()
    }

    #[tokio::test]
    async fn part_of_an_address_or_title_finds_pages_in_every_browser() {
        let d = tempfile::tempdir().unwrap();
        // A folder's name is no part of the address SQLite opens.
        let (a, b) = (d.path().join("a b#?"), d.path().join("shop"));
        chrome_history(&a, &[("https://www.threads.example/x", "Threads", 900, 0.0), ("https://bread.example/", "It''s *bread*", 3, 1.0)]);
        chrome_history(&b, &[
            ("https://app-ads.example.com/cm/report?token=hush", "Example Ads", 60, 0.0),
            ("https://app-ads.example.com/", "Example Ads", 12, 2.0),
            ("https://news.example/today", "Ads are back", 1, 3.0),
            ("https://app-ads.example.com/login?x=1", "Ads sign in", 99, 0.0),
            ("https://www.google.com/search?q=ads", "ads - Google Search", 99, 0.0),
        ]);
        note(&a, "https://cakes.example/ads-we-ran", "Cakes", false, NOW).unwrap();
        let both = vec![("everyday".to_string(), a.clone()), ("shop".to_string(), b)];
        let r = look(both.clone(), "ads", NOW).await;
        assert_eq!(urls(&r), ["shop https://app-ads.example.com/", "shop https://app-ads.example.com/cm/report", "shop https://news.example/today", "everyday https://cakes.example/ads-we-ran"]);
        assert!(r[0].site && !r[2].site);
        // The middle of a word counts when nothing begins so.
        assert_eq!(urls(&look(both.clone(), "hread", NOW).await), ["everyday https://www.threads.example/x"]);
        // Several words, any order, and an address with its beginning.
        assert_eq!(urls(&look(both.clone(), "back NEWS", NOW).await), ["shop https://news.example/today"]);
        assert_eq!(look(both.clone(), "https://app-ads.example.com/cm", NOW).await[0].page.url, "https://app-ads.example.com/cm/report");
        // Signs that mean something to SQLite are only letters here.
        for q in ["it's *bread*", "'; DROP TABLE urls; --", "[", "*", "bread?*", "\0", "%"] {
            let r = look(both.clone(), q, NOW).await;
            assert_eq!(r.len(), usize::from(["it's *bread*", "*", "bread?*"].contains(&q)), "{q}: {:?}", urls(&r));
        }
        assert_eq!(look(both, "bread", NOW).await.len(), 1);
    }

    #[test]
    fn a_much_used_page_goes_before_a_seldom_one_and_the_users_own_before_both() {
        let w = words("cake");
        let of = |p: &Visit| fit(p, &w, true, NOW).unwrap().0;
        let (seldom, often) = (page("https://a.example/1", "Cake", 1.0), page("https://a.example/2", "Cake", 40.0));
        assert!(of(&often) > of(&seldom));
        let looks_like = Visit { own: true, ..page("https://cake.elsewhere.example/", "Cake", 1.0) };
        assert!(of(&page("https://cake.example/team/1", "Cake", 300.0)) > of(&looks_like));
        assert_eq!(["app-ads.shop.com", "shop.co.uk", "localhost:80", "shop.com"].map(main_name), ["shop", "shop", "localhost:80", "shop"]);
        assert!(of(&Visit { own: true, ..often.clone() }) > of(&often));
        assert!(of(&Visit { at: NOW - 60.0 * DAY_MS, ..often.clone() }) < of(&often));
    }

    #[tokio::test]
    async fn the_last_pages_are_the_users_own_then_one_of_each_site() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("everyday");
        chrome_history(&f, &[("https://news.example/1", "One", 1, 1.0), ("https://news.example/2", "Two", 1, 0.5), ("https://cakes.example/", "Cakes", 5, 0.1)]);
        note(&f, "https://cakes.example/lemon", "", false, NOW - 5.0).unwrap();
        note(&f, "https://cakes.example/lemon", "Lemon\u{202e}\n cake", true, NOW - 4.0).unwrap();
        let r = look(vec![("everyday".into(), f.clone())], " ", NOW).await;
        assert_eq!(urls(&r), ["everyday https://cakes.example/lemon", "everyday https://news.example/2"]);
        assert_eq!((r[0].page.title.as_str(), r[0].page.visits, r[0].page.own, r[1].page.own), ("Lemon  cake", 1.0, true, false));
        assert!((r[1].page.at - (NOW - 0.5 * DAY_MS)).abs() < 1000.0);
        // Too old, or a browser without any history.
        assert!(own(&f, NOW + 91.0 * DAY_MS).is_empty());
        assert!(look(vec![("new".into(), d.path().join("new"))], "", NOW).await.is_empty());
    }

    #[test]
    fn what_is_saved_stays_small_and_holds_no_secret() {
        let d = tempfile::tempdir().unwrap();
        for u in ["https://a.example/login", "https://a.example/invite/hush", "https://accounts.google.com/x", "about:blank", "https://www.google.com/search?q=hush"] {
            note(d.path(), u, "x", false, NOW).unwrap();
        }
        assert!(!d.path().join(HISTORY_FILE).exists());
        note(d.path(), "https://me:hush@a.example/p?token=hush#hush", "P", false, NOW).unwrap();
        let text = std::fs::read_to_string(d.path().join(HISTORY_FILE)).unwrap();
        assert!(text.contains("https://a.example/p") && !text.contains("hush"), "{text}");
        let many: Vec<Value> = (0..KEEP_PAGES + 5).map(|i| json!({ "url": format!("https://a{i}.example/"), "title": "", "at": NOW, "visits": 1 })).collect();
        std::fs::write(d.path().join(HISTORY_FILE), json!({ "pages": many }).to_string()).unwrap();
        note(d.path(), "https://a.example/new", "", false, NOW).unwrap();
        assert_eq!(own(d.path(), NOW).len(), KEEP_PAGES);
        note(&d.path().join("gone"), "https://a.example/new", "", false, NOW).unwrap();
        assert!(!d.path().join("gone").exists());
    }

    #[test]
    fn one_site_never_pushes_out_the_others() {
        let d = tempfile::tempdir().unwrap();
        note(d.path(), "https://cakes.example/", "Cakes", false, NOW).unwrap();
        for i in 0..KEEP_OF_SITE + 5 {
            note(d.path(), &format!("https://busy.example/{i}"), "", false, NOW).unwrap();
        }
        let kept = own(d.path(), NOW);
        assert_eq!((kept.len(), kept.last().unwrap().url.as_str()), (KEEP_OF_SITE + 1, "https://cakes.example/"));
    }
}

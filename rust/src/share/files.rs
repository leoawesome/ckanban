//! Which files of a shared ticket a colleague may open, and sending one.
//!
//! In the ticket's own copy: what version history keeps or would keep there (tracked, or new and not left out). In the
//! project folder: only what the ticket changed. Links are followed first and the real place decides. Every doubt (git
//! missing, an error, a name that doesn't match) is a no.

use std::collections::{HashMap, HashSet};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use ckanban_board::git::files::{self, FileRoot};
use http_body_util::{BodyExt, StreamBody};
use hyper::{HeaderMap, Response};
use hyper::body::Frame;
use hyper::header::{CONTENT_LENGTH, HeaderName, HeaderValue};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::keyfiles::holds_keys;
use super::{Shares, Visitor};
use crate::board_mode::BoardMode;
use crate::ranges::{self, Wanted};
use crate::web::{Body, full};

/// A text larger than this isn't sent: it is read whole to hide keys in it.
const TEXT_MAX: u64 = 10 << 20;

pub(super) struct Found {
    pub root: &'static str,
    /// The real folder and the file in it; never sent.
    pub dir: PathBuf,
    pub rel: String,
}

/// The files of `rels` that version history keeps in `dir` (tracked, or new and not ignored).
async fn kept(dir: &Path, rels: Vec<String>) -> HashSet<String> {
    if rels.is_empty() {
        return HashSet::new();
    }
    let mut c = tokio::process::Command::new(ckanban_board::git::cmd::git_bin());
    c.arg("--literal-pathspecs").args(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"]).args(&rels);
    c.current_dir(dir).stdin(std::process::Stdio::null()).kill_on_drop(true);
    for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
        c.env_remove(k);
    }
    // A plain copy inside somebody's repository isn't that repository's.
    if let Some(up) = dir.parent() {
        c.env("GIT_CEILING_DIRECTORIES", up);
    }
    match tokio::time::timeout(Duration::from_secs(20), c.output()).await {
        Ok(Ok(o)) if o.status.success() => o.stdout.split(|b| *b == 0).filter_map(|p| std::str::from_utf8(p).ok()).filter(|p| !p.is_empty()).map(str::to_string).collect(),
        _ => HashSet::new(),
    }
}

/// The paths a chat mentions, each with where it is, for those a colleague may open.
pub(super) async fn find(b: &Arc<BoardMode>, slug: &str, id: &str, paths: Vec<String>) -> HashMap<String, Found> {
    let none = HashMap::new;
    let Some(t) = b.core.tickets.get(slug, id) else { return none() };
    let root = b.core.root.clone();
    let s = slug.to_string();
    let Ok(Some(profile)) = tokio::task::spawn_blocking(move || ckanban_core::DataDir::new(root).profile(&s).map(|p| Value::Object(p.record.0))).await else { return none() };
    let project = PathBuf::from(profile.get("path").and_then(Value::as_str).unwrap_or(""));
    if project.as_os_str().is_empty() {
        return none();
    }
    let own = t.s("worktree").filter(|w| !w.is_empty()).map(PathBuf::from).filter(|w| files::normalize(w) != files::normalize(&project));
    let is_own = own.is_some();
    let root = match own {
        Some(dir) => FileRoot { name: "ticket", dir },
        None => FileRoot { name: "project", dir: project.clone() },
    };
    let mut found: HashMap<String, Found> = tokio::task::spawn_blocking(move || {
        let home = ckanban_core::home::home_dir();
        let roots = [root];
        paths.into_iter().take(200).filter_map(|p| files::find_in_roots(&roots, &p, &home).map(|f| (p, Found { root: f.root, dir: f.dir, rel: f.rel }))).collect()
    })
    .await
    .unwrap_or_default();
    found.retain(|_, f| !holds_keys(&f.rel) && !f.rel.is_empty());
    let Some(dir) = found.values().next().map(|f| f.dir.clone()) else { return none() };
    let may: HashSet<String> = if is_own {
        kept(&dir, found.values().map(|f| f.rel.clone()).collect::<HashSet<_>>().into_iter().collect()).await
    } else {
        changed(b, slug, id, &profile, &project, &Value::Object(t.json.clone())).await
    };
    found.retain(|_, f| may.contains(&f.rel));
    found
}

/// What the ticket changed in the project folder: the Changes tab, or what its runs did in a folder without version
/// history.
async fn changed(b: &Arc<BoardMode>, slug: &str, id: &str, profile: &Value, project: &Path, t: &Value) -> HashSet<String> {
    if let Ok(d) = ckanban_board::git::routes::changes(profile, project, t, false).await {
        return paths_of(&d.to_json()["files"]);
    }
    let (runs, s, i) = (b.runs.clone(), slug.to_string(), id.to_string());
    let undo = tokio::task::spawn_blocking(move || runs.run_undo_list(&s, &i)).await.unwrap_or_default();
    undo["runs"].as_array().into_iter().flatten().flat_map(|r| paths_of(&r["files"])).collect()
}

fn paths_of(files: &Value) -> HashSet<String> {
    files.as_array().into_iter().flatten().filter_map(|f| f["path"].as_str()).map(str::to_string).collect()
}

impl Shares {
    /// One file, keys in a text hidden. A picture, a recording or another binary goes out piece by piece while the
    /// person is in, and only the part `asked` names; a text always whole, since hiding keys changes its length.
    pub(super) async fn send_file(self: &Arc<Self>, who: &Visitor, file: &Path, headers: Vec<(String, String)>, asked: &HeaderMap) -> Option<Response<Body>> {
        let meta = tokio::fs::metadata(file).await.ok().filter(|m| m.is_file())?;
        let mut f = tokio::fs::File::open(file).await.ok()?;
        let mut head = vec![0u8; 8192];
        let mut n = 0;
        while n < head.len() {
            match f.read(&mut head[n..]).await.ok()? {
                0 => break,
                k => n += k,
            }
        }
        head.truncate(n);
        let kind = headers.iter().find(|(k, _)| k == "content-type").map(|(_, v)| v.as_str()).unwrap_or_default();
        let binary = head.contains(&0) || kind.starts_with("application/pdf") || kind.starts_with("audio/") || (kind.starts_with("image/") && !kind.contains("svg"));
        let mut res = if binary {
            let (from, len) = match ranges::wanted(asked, meta.len()) {
                Wanted::Whole => (0, meta.len()),
                Wanted::Part(a, b) => (a, b - a + 1),
                Wanted::Outside => return Some(ranges::outside(meta.len())),
            };
            f.seek(SeekFrom::Start(from)).await.ok()?;
            let (me, sid, pid) = (self.clone(), who.share.id.clone(), who.person.id.clone());
            let stream = futures_util::stream::unfold(f.take(len), move |mut f| {
                let still = me.is_in(&sid, &pid);
                async move {
                    if !still {
                        return None;
                    }
                    let mut buf = vec![0u8; 64 * 1024];
                    let n = f.read(&mut buf).await.ok().filter(|n| *n > 0)?;
                    buf.truncate(n);
                    Some((Ok::<_, hyper::Error>(Frame::data(Bytes::from(buf))), f))
                }
            });
            let mut r = Response::new(StreamBody::new(stream).boxed());
            r.headers_mut().insert(CONTENT_LENGTH, HeaderValue::from(len));
            ranges::mark(&mut r, ranges::wanted(asked, meta.len()), meta.len());
            r
        } else {
            if meta.len() > TEXT_MAX {
                return Some(super::gate::json(413, &serde_json::json!({ "error": "this file is too large to show here" })));
            }
            let mut all = head;
            f.take(TEXT_MAX).read_to_end(&mut all).await.ok()?;
            let mask = self.mask();
            let text = tokio::task::spawn_blocking(move || mask.text(&String::from_utf8_lossy(&all))).await.ok()?;
            Response::new(full(Bytes::from(text)))
        };
        for (k, v) in headers {
            if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v)) {
                res.headers_mut().insert(k, v);
            }
        }
        Some(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_what_version_history_keeps() {
        let dir = std::env::temp_dir().join(format!("ckfiles-{}", super::super::store::random_id(12)));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let dir = std::fs::canonicalize(dir).unwrap();
        for (f, t) in [(".gitignore", ".env\nlogs/\n"), (".env", "KEY=1"), ("src/a.rs", "a"), ("new.txt", "n"), ("[x].txt", "x")] {
            std::fs::write(dir.join(f), t).unwrap();
        }
        let rels = || ["src/a.rs", "new.txt", ".env", "gone.txt", "src", "[x].txt"].map(String::from).to_vec();
        assert!(kept(&dir, rels()).await.is_empty(), "no version history: nothing");
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap().success());
        let k = kept(&dir, rels()).await;
        assert!(k.contains("src/a.rs") && k.contains("new.txt") && k.contains("[x].txt") && !k.contains(".env") && !k.contains("gone.txt") && !k.contains("src"));
        // A plain copy inside it is not part of it.
        std::fs::create_dir_all(dir.join("inner")).unwrap();
        std::fs::write(dir.join("inner/b.txt"), "b").unwrap();
        assert!(kept(&dir.join("inner"), vec!["b.txt".into()]).await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}

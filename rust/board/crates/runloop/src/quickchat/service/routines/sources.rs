use super::*;
use crate::chat::sha256::hex;
use std::io::{Read, Seek, SeekFrom};

const FIVE_DAYS: i64 = 5 * 86400000;
fn recent(ms: i64, now: i64) -> bool {
    (0..FIVE_DAYS).contains(&now.saturating_sub(ms))
}
fn date(v: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(v).map_or(0, |d| d.timestamp_millis())
}

// Only regular files underneath this project's own .git. Never follow links,
// run project programs, or walk history. Only the last complete entry matters.
fn local(root: &Path, rel: &str, tail: bool) -> Option<String> {
    let mut path = root.to_path_buf();
    for c in rel.split('/') {
        if matches!(c, "" | "." | "..") {
            return None;
        }
        path.push(c);
        if path.symlink_metadata().ok()?.is_symlink() {
            return None;
        }
    }
    if !path.is_file() {
        return None;
    }
    let mut f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    if size > 16384 {
        if !tail {
            return None;
        }
        f.seek(SeekFrom::End(-16384)).ok()?;
    }
    let mut s = String::new();
    f.take(16384).read_to_string(&mut s).ok()?;
    Some(s)
}
fn origin(root: &Path) -> Option<String> {
    let config = local(root, ".git/config", false)?;
    let mut origin = false;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            origin = line == "[remote \"origin\"]"
        }
        if !origin {
            continue;
        }
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "url" {
            continue;
        }
        let url = val.trim().trim_end_matches('/');
        let repo = url
            .strip_prefix("https://github.com/")
            .or_else(|| url.strip_prefix("git@github.com:"))?;
        let repo = repo.strip_suffix(".git").unwrap_or(repo);
        if repo.split('/').count() == 2
            && repo.split('/').all(|s| {
                !matches!(s, "" | "." | "..")
                    && s.len() <= 100
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            })
        {
            return Some(repo.into());
        }
    }
    None
}
fn commit(root: &Path) -> Option<(String, String, i64)> {
    let head = local(root, ".git/HEAD", false)?;
    let sha = match head.trim().strip_prefix("ref: ") {
        Some(r) if r.starts_with("refs/heads/") => {
            local(root, &format!(".git/{r}"), false)?.trim().to_owned()
        }
        None => head.trim().to_owned(),
        _ => return None,
    };
    if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let log = local(root, ".git/logs/HEAD", true)?;
    let (meta, action) = log.lines().last()?.split_once('\t')?;
    if meta.split_whitespace().nth(1)? != sha {
        return None;
    }
    let at = meta
        .split_whitespace()
        .rev()
        .nth(1)?
        .parse::<i64>()
        .ok()?
        .checked_mul(1000)?;
    let (verb, title) = action.split_once(": ")?;
    if !matches!(
        verb,
        "commit" | "commit (initial)" | "commit (amend)" | "commit (merge)"
    ) {
        return None;
    }
    Some((sha, title.into(), at))
}

#[derive(Default)]
pub(super) struct Activity {
    pub items: Vec<Source>,
    pub refs: Value,
    pub details: Vec<Value>,
    pub scopes: Value,
}
impl Activity {
    fn status(&mut self, kind: &str, id: &str, error: Option<&str>) {
        self.details
            .push(json!({"kind":kind,"id":id,"available":error.is_none(),"error":error}));
    }
    pub fn current(&self, a: &Value, preview: bool) -> bool {
        if let Some(inputs) = a["inputs"].as_object()
            && inputs
                .iter()
                .any(|(id, scope)| !scope.is_string() || self.scopes[id] != *scope)
        {
            return false;
        }
        let r = &a["reference"];
        if r["expiresAt"].as_i64().unwrap_or_default() <= now_ms() as i64 {
            return false;
        }
        if preview && let Some(id) = r["connection"].as_str() {
            return self.scopes[id].is_string() && self.scopes[id] == a["scope"];
        }
        self.items
            .iter()
            .any(|s| s.id == a["source"] && s.revision == a["revision"])
    }
    pub fn view(&self, last: &Value) -> Value {
        let mut details = self.details.clone();
        for d in &mut details {
            if d["available"] == true && d["kind"] == "connection" {
                if let Some(prev) = last.as_array().and_then(|l| {
                    l.iter()
                        .find(|p| p["kind"] == d["kind"] && p["id"] == d["id"])
                }) {
                    *d = prev.clone();
                }
            }
        }
        let ids = |kind: &str| {
            details
                .iter()
                .filter(|d| d["kind"] == kind && d["available"] == true)
                .map(|d| d["id"].clone())
                .collect::<Vec<_>>()
        };
        json!({"look":ids("local"),"memory":["home"],"connections":ids("connection"),"details":details})
    }
}

impl QuickChats {
    pub(super) fn activity(
        &self,
        slug: &str,
        config: &Value,
        read: bool,
        pending: &[String],
    ) -> Activity {
        let mut out = Activity::default();
        let ai = config["ai"].as_str().unwrap_or("");
        let now = now_ms() as i64;
        let local_ok = matches!(ai, "claude" | "codex");
        let mut used = std::collections::HashSet::new();
        let mut add = |id: String,
                       raw: &str,
                       prefix: &str,
                       at: i64,
                       external: bool,
                       mut reference: Value,
                       scope: &str| {
            if used.len() >= 20
                || id.len() > 256
                || raw.len() > 4096
                || !local_ok
                || !recent(at, now)
                || raw.trim().is_empty()
                || !eligible(raw)
            {
                return;
            }
            let external = external || outside(raw);
            if external && ai != "claude" {
                return;
            }
            if !used.insert(id.clone()) {
                return;
            }
            let masked = self
                .mask_text
                .get()
                .map_or_else(|| raw.to_owned(), |mask| mask(raw));
            let label = format!(
                "{prefix}{}",
                masked
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(200)
                    .collect::<String>()
            );
            reference["label"] = json!(label);
            reference["expiresAt"] = json!(at + FIVE_DAYS);
            let revision = hex(json!([id, label, scope, reference["url"]])
                .to_string()
                .as_bytes());
            out.refs[&id] = reference;
            out.items.push(Source {
                board: slug.into(),
                id,
                revision,
                text: label,
                kind: if external { Kind::Outside } else { Kind::Board },
            });
        };
        let index = self.routine_context.get().map(|c| &c.index);
        let board = index.is_some_and(|i| i.peek(slug).is_some());
        if let Some(index) = index {
            for t in index.activity_cards(slug, pending) {
                add(
                    t.id.clone(),
                    &t.title,
                    &format!("{}: ", t.status),
                    date(&t.updated_at),
                    false,
                    json!({"ticket":t.id}),
                    "",
                );
            }
        }
        let root = config["path"]
            .as_str()
            .map(Path::new)
            .filter(|p| p.is_absolute());
        let repo = root.and_then(origin);
        let change = root.and_then(commit);
        let project = change.is_some();
        if let Some((sha, title, at)) = change {
            let url = repo
                .as_ref()
                .map(|r| format!("https://github.com/{r}/commit/{sha}"));
            add(
                format!("project/{sha}"),
                &title,
                &format!("Commit {}: ", &sha[..10]),
                at,
                false,
                json!({"commit":sha,"url":url}),
                "",
            );
        }
        let mut statuses = vec![];
        let mut reads = 0;
        if let Some(c) = self.connections.get() {
            for id in c.preview_ids(slug, ai) {
                let result = (|| {
                    if ai != "claude" {
                        return Err("Agent cannot read outside sources");
                    }
                    let (scope, future) = c.reviews.get().ok_or("Connections unavailable")?(
                        slug,
                        &id,
                        repo.as_deref().unwrap_or(""),
                    )?;
                    if reads >= 4 {
                        return Err("Four connection limit");
                    }
                    reads += 1;
                    out.scopes[&id] = json!(scope);
                    if !read {
                        return Ok(());
                    }
                    let data = self.rt.block_on(future)?;
                    let repo = repo.as_deref().unwrap();
                    for item in data["items"].as_array().into_iter().flatten().take(5) {
                        let Some(n) = item["number"].as_u64() else {
                            continue;
                        };
                        let url = format!("https://github.com/{repo}/pull/{n}");
                        if !recent(date(item["updated_at"].as_str().unwrap_or("")), now)
                            || item["state"] != "open"
                            || !item["html_url"]
                                .as_str()
                                .is_some_and(|u| u.eq_ignore_ascii_case(&url))
                        {
                            continue;
                        }
                        let at = date(item["updated_at"].as_str().unwrap_or(""));
                        let key = format!("connection/{id}/{repo}/{n}");
                        add(
                            key,
                            item["title"].as_str().unwrap_or(""),
                            &format!("Review requested on {repo} #{n}: "),
                            at,
                            true,
                            json!({"connection":id,"url":url}),
                            &scope,
                        );
                    }
                    Ok(())
                })();
                statuses.push((id, result.err()));
            }
        }
        out.status(
            "local",
            "board",
            (!local_ok || !board).then_some("Board unavailable"),
        );
        out.status(
            "local",
            "project",
            (!local_ok || !project)
                .then_some("Needs a local project with a verifiable latest commit"),
        );
        for (id, error) in statuses {
            out.status("connection", &id, error)
        }
        out
    }
}

#[test]
fn stale_boundary() {
    let now = date("2026-12-19T12:00:00Z");
    assert!(!recent(date("2026-12-14T12:00:00Z"), now));
    assert!(recent(date("2026-12-14T12:00:01Z"), now));
    assert!(!recent(now + 1, now));
}

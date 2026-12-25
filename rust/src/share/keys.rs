//! The board's own keys that aren't in the pass store: hidden on the share port like the saved ones. Everything read
//! here is small and few (one file each, and one per board).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, SystemTime};

use parking_lot::Mutex;
use serde_json::Value;

use crate::mask;

/// How long a look at the files counts.
const LOOK_MS: u128 = 2_000;

type Stamp = Vec<(PathBuf, Option<SystemTime>, u64)>;
type List = Arc<Vec<String>>;

#[derive(Default)]
struct Kept {
    looked: Option<Instant>,
    stamp: Stamp,
    own: Vec<String>,
    /// The saved keys the list was put together with, and the list.
    all: Option<(List, List)>,
}

pub struct OwnKeys {
    root: PathBuf,
    kept: Mutex<Kept>,
}

const FILES: [&str; 4] = ["cloudflare-key.json", "cloudflare-tunnel.json", "notify.json", "push.json"];

fn stamp(root: &Path) -> Stamp {
    let boards = std::fs::read_dir(root.join("profiles")).into_iter().flatten().flatten().map(|e| e.path().join("board-tools.json"));
    let one = |f: PathBuf| {
        let m = std::fs::metadata(&f).ok()?;
        Some((f, m.modified().ok(), m.len()))
    };
    FILES.iter().map(|f| root.join(f)).chain(boards).filter_map(one).collect()
}

fn read(files: &Stamp) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for (f, ..) in files {
        let Some(v) = std::fs::read(f).ok().and_then(|t| serde_json::from_slice::<Value>(&t).ok()) else { continue };
        if f.ends_with("board-tools.json") {
            tools(&v, &mut out);
            continue;
        }
        out.extend(["/key", "/token", "/webhookUrl", "/telegram/token", "/vapid/privateKey"].iter().filter_map(|p| v.pointer(p)?.as_str()).map(str::to_string));
        out.extend(v.get("devices").and_then(Value::as_array).into_iter().flatten().filter_map(|d| d.pointer("/keys/auth")?.as_str()).map(str::to_string));
    }
    out.retain(|s| mask::js_len(s) >= 8);
    out
}

/// A board's own tools: every header, and what its environment holds under a key's name or that looks like one.
fn tools(v: &Value, out: &mut Vec<String>) {
    let Some(m) = v.as_object() else { return };
    for (k, x) in m {
        match (k.as_str(), x.as_object()) {
            ("headers", Some(h)) => {
                for s in h.values().filter_map(Value::as_str) {
                    out.push(s.to_string());
                    // Its key without the "Bearer" before it.
                    out.extend(s.split_once(' ').map(|(_, key)| key.trim().to_string()));
                }
            }
            ("env", Some(e)) => out.extend(e.iter().filter_map(|(n, s)| Some((n, s.as_str()?))).filter(|(n, s)| mask::is_secret_name(n) || mask::looks_like_a_key(s)).map(|(_, s)| s.to_string())),
            _ => tools(x, out),
        }
    }
}

impl OwnKeys {
    pub fn new(root: &Path) -> OwnKeys {
        OwnKeys { root: root.to_path_buf(), kept: Mutex::default() }
    }

    /// `saved` and the board's own, longest first. Blocking (looks at a few files, at most every two seconds).
    pub fn with(&self, saved: List) -> List {
        let mut k = self.kept.lock();
        if k.looked.is_none_or(|t| t.elapsed().as_millis() >= LOOK_MS) {
            let now = stamp(&self.root);
            if k.looked.is_none() || now != k.stamp {
                k.own = read(&now);
                k.stamp = now;
                k.all = None;
            }
            k.looked = Some(Instant::now());
        }
        if let Some((from, all)) = &k.all
            && Arc::ptr_eq(from, &saved)
        {
            return all.clone();
        }
        let mut all: Vec<String> = saved.iter().chain(&k.own).cloned().collect();
        all.sort_by_key(|s| std::cmp::Reverse(mask::js_len(s)));
        all.dedup();
        let all = Arc::new(all);
        k.all = Some((saved, all.clone()));
        all
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_boards_own_keys_are_found() {
        let root = std::env::temp_dir().join(format!("ckkeys-{}", super::super::store::random_id(12)));
        std::fs::create_dir_all(root.join("profiles/b")).unwrap();
        for (f, v) in [
            ("cloudflare-key.json", json!({ "key": "made-up-cf-key" })),
            ("cloudflare-tunnel.json", json!({ "token": "made-up-tunnel" })),
            ("notify.json", json!({ "webhookUrl": "https://ntfy.sh/made-up", "telegram": { "token": "made-up-bot" } })),
            ("push.json", json!({ "vapid": { "publicKey": "public-is-fine", "privateKey": "made-up-vapid" }, "devices": [{ "keys": { "auth": "made-up-auth" } }] })),
            ("profiles/b/board-tools.json", json!({ "mcpServers": { "x": { "headers": { "Authorization": "Bearer made-up-header" }, "env": { "X_TOKEN": "made-up-env", "NODE_ENV": "production", "X": "aB3dE5fG7hJ9" } } } })),
        ] {
            std::fs::write(root.join(f), v.to_string()).unwrap();
        }
        let all = OwnKeys::new(&root).with(Arc::new(vec!["saved-one".into()]));
        for s in ["saved-one", "made-up-cf-key", "made-up-tunnel", "https://ntfy.sh/made-up", "made-up-bot", "made-up-vapid", "made-up-auth", "made-up-header", "made-up-env", "aB3dE5fG7hJ9"] {
            assert!(all.iter().any(|x| x == s), "{s}");
        }
        assert!(!all.iter().any(|x| x == "production" || x == "public-is-fine"));
        let _ = std::fs::remove_dir_all(root);
    }
}

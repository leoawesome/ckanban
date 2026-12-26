//! Which logins a browser has, to tell what the user signed in to on a page of theirs. Only the names of cookies that
//! usually carry a login are kept, each with a number made from its value: enough to see that it changed. The values
//! themselves go as soon as they are read, and nothing of this is saved or logged.

use std::collections::HashMap;
use std::hash::{BuildHasher, RandomState};
use std::time::Duration;

use serde_json::{Value, json};

use crate::browsers::cdp::Cdp;
use crate::browsers::{login_copy, login_health};

const LIMIT: Duration = Duration::from_secs(5);

pub struct Logins {
    /// Its own secret start, so the numbers mean nothing outside this browser's session.
    hash: RandomState,
    had: HashMap<(String, String, String), u64>,
}

impl Logins {
    pub async fn read(cdp: &Cdp) -> Option<Logins> {
        let hash = RandomState::new();
        let had = look(cdp, &hash).await?;
        Some(Logins { hash, had })
    }

    /// The sites (`login_health::site_key`) with a login that is new or changed since.
    pub async fn changed(&self, cdp: &Cdp) -> Vec<String> {
        let now = look(cdp, &self.hash).await.unwrap_or_default();
        let mut out: Vec<String> = now.iter().filter(|(k, v)| self.had.get(k) != Some(v)).map(|(k, _)| login_copy::site_of(&k.0)).collect();
        out.sort();
        out.dedup();
        out
    }
}

async fn look(cdp: &Cdp, hash: &RandomState) -> Option<HashMap<(String, String, String), u64>> {
    let v = cdp.send("Storage.getCookies", json!({}), None, LIMIT).await.ok()?;
    Some(names(&v, hash))
}

fn names(v: &Value, hash: &RandomState) -> HashMap<(String, String, String), u64> {
    let s = |c: &Value, k: &str| c[k].as_str().unwrap_or("").to_string();
    let list = v["cookies"].as_array().into_iter().flatten();
    list.filter(|c| c["name"].as_str().is_some_and(login_health::is_login_name) && !s(c, "value").is_empty())
        .map(|c| ((s(c, "domain"), s(c, "path"), s(c, "name")), hash.hash_one(c["value"].as_str())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_logins_count_and_no_value_is_kept() {
        let hash = RandomState::new();
        let jar = |v: &str| json!({ "cookies": [
            { "domain": ".shop.example.com", "path": "/", "name": "session_id", "value": v },
            { "domain": "shop.example.com", "path": "/", "name": "theme", "value": "dark" },
            { "domain": "shop.example.com", "path": "/", "name": "auth", "value": "" },
        ] });
        let (a, b) = (names(&jar("one"), &hash), names(&jar("two"), &hash));
        assert_eq!(a.len(), 1);
        assert_ne!(a, b);
        assert_eq!(a, names(&jar("one"), &hash));
        assert!(!format!("{a:?}").contains("one\""));
    }
}

//! The ckanban connection list for runs: which connections a run gets, and its claim (proof it is that run).
//!
//! At a run's start the board asks `Connections::for_run` (board, AI, run key): the server's offer (set once the
//! sign-ins are up, `set_offer`) reads the connection list, picks the ones on for that AI and board, mints a claim for
//! them here (`grant`) and gives one tool server per connection (`ckanban-rs connection-mcp --id <id> --claim <secret>`)
//! plus the claude.ai connector prefixes a Claude run must not also get (`hide_tools`). The run's end calls `release`.
//!
//! A claim is a random secret kept in memory only, like the board browsers' grants: the daemon's
//! `/api/connection-call` trusts nothing else a caller sends (not an AI name, a board or a ticket header). Claims die
//! with the daemon; a restart waits for runs to end and a resumed run gets a new one.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use serde_json::{Map, Value};

/// What a claim was given for: the run's board, its AI, its run key and the connection ids it was offered.
#[derive(Debug, Clone, PartialEq)]
pub struct Claim {
    pub board: String,
    pub ai: String,
    pub run_key: String,
    pub ids: Vec<String>,
}

/// What a run gets: tool servers by name (added to `BoardTools.servers`) and tool prefixes to leave out (Claude).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunConnections {
    pub servers: Map<String, Value>,
    pub hide_tools: Vec<String>,
}

/// The server's offer: `(claims, board, ai, run key)` -> what the run gets. Blocking (reads the small connection
/// list file). It mints the claim itself with `claims.grant`.
pub type Offer = Arc<dyn Fn(&Connections, &str, &str, &str) -> RunConnections + Send + Sync>;

/// Fixed read prepared by the daemon. Dropping it (a preview) never contacts the service.
pub type ReviewRead = std::pin::Pin<Box<dyn std::future::Future<Output=Result<Value, &'static str>> + Send>>;
pub type Reviews = Arc<dyn Fn(&str, &str, &str) -> Result<(String, ReviewRead), &'static str> + Send + Sync>;

#[derive(Default)]
pub struct Connections {
    pub reviews: OnceLock<Reviews>,
    /// Per run key: (secret, claim).
    claims: Mutex<HashMap<String, (String, Claim)>>,
    offer: OnceLock<Offer>,
}

fn new_secret() -> String {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).expect("random bytes");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl Connections {
    pub fn new() -> Arc<Connections> {
        Arc::new(Connections::default())
    }

    /// Run the same offer against a disposable claim registry. No usable pass escapes.
    pub fn preview_ids(&self, board:&str, ai:&str)->Vec<String>{
        let scratch=Self::default();
        if let Some(offer)=self.offer.get(){offer(&scratch,board,ai,"preview");}
        let ids=scratch.claims.lock().remove("preview").map(|(_,c)|c.ids).unwrap_or_default();
        ids
    }

    /// The server plugs its offer in once (the sign-ins start after the run loop). Before that runs get none.
    pub fn set_offer(&self, f: Offer) {
        let _ = self.offer.set(f);
    }

    /// What a run on `board` with `ai` gets now; mints its claim under `run_key`. Blocking.
    pub fn for_run(&self, board: &str, ai: &str, run_key: &str) -> RunConnections {
        match self.offer.get() {
            Some(f) => f(self, board, ai, run_key),
            None => RunConnections::default(),
        }
    }

    /// A claim for this run: a new secret, or the run's current one with these ids (a run key asked again keeps its
    /// secret, so a tool server started earlier in the run keeps working). No ids: no claim (and any old one ends).
    pub fn grant(&self, run_key: &str, board: &str, ai: &str, ids: &[String]) -> Option<String> {
        let mut m = self.claims.lock();
        if ids.is_empty() {
            m.remove(run_key);
            return None;
        }
        let claim = Claim { board: board.into(), ai: ai.into(), run_key: run_key.into(), ids: ids.to_vec() };
        let e = m.entry(run_key.to_string()).or_insert_with(|| (new_secret(), claim.clone()));
        e.1 = claim;
        Some(e.0.clone())
    }

    /// The claim behind a secret; None: unknown or released.
    pub fn check(&self, secret: &str) -> Option<Claim> {
        if secret.len() < 32 {
            return None;
        }
        let m = self.claims.lock();
        m.values().find(|(s, _)| constant_eq(s.as_bytes(), secret.as_bytes())).map(|(_, c)| c.clone())
    }

    /// The run ended: its claim ends.
    pub fn release(&self, run_key: &str) {
        self.claims.lock().remove(run_key);
    }

    /// How many claims are live (tests, the speed check).
    pub fn live(&self) -> usize {
        self.claims.lock().len()
    }
}

/// Compares two secrets in time that depends only on their length.
fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// Adds a run's connection servers to its tool servers: a name already taken (the board's own tools, a board browser,
/// the board's `ckanban`) gets `-ckanban`, then a number.
pub fn add_servers(servers: &mut Map<String, Value>, more: &Map<String, Value>) {
    for (name, v) in more {
        let mut n = name.clone();
        let mut i = 2;
        while servers.contains_key(&n) || n == "ckanban" {
            n = if i == 2 { format!("{name}-ckanban") } else { format!("{name}-ckanban-{i}") };
            i += 1;
        }
        servers.insert(n, v.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claims_are_per_run_and_end_with_it() {
        let c = Connections::new();
        assert_eq!(c.grant("b/t1", "b", "codex", &[]), None);
        let s = c.grant("b/t1", "b", "codex", &["n1".into()]).unwrap();
        assert_eq!(s.len(), 64);
        assert_eq!(c.check(&s).unwrap(), Claim { board: "b".into(), ai: "codex".into(), run_key: "b/t1".into(), ids: vec!["n1".into()] });
        // Asked again: same secret, new ids.
        assert_eq!(c.grant("b/t1", "b", "codex", &["n1".into(), "n2".into()]).unwrap(), s);
        assert_eq!(c.check(&s).unwrap().ids.len(), 2);
        let other = c.grant("b/t2", "b", "claude", &["n1".into()]).unwrap();
        assert_ne!(other, s);
        assert!(c.check("").is_none());
        assert!(c.check(&"0".repeat(64)).is_none());
        c.release("b/t1");
        assert!(c.check(&s).is_none());
        assert!(c.check(&other).is_some());
        assert_eq!(c.live(), 1);
    }

    #[test]
    fn routine_preview_rechecks_offer_and_board() {
        let c = Connections::new();
        c.set_offer(Arc::new(|claims, board, ai, key| {
            if ai == "claude" && board == "red" {
                claims.grant(key, board, ai, &["allowed".to_string()]);
            }
            RunConnections::default()
        }));
        assert!(c.preview_ids("red", "codex").is_empty());
        assert!(c.preview_ids("blue", "claude").is_empty());
        assert_eq!(c.preview_ids("red", "claude"), ["allowed"]);
        assert_eq!(c.live(), 0);
    }

    #[test]
    fn no_offer_gives_nothing() {
        let c = Connections::new();
        assert_eq!(c.for_run("b", "claude", "b/t1"), RunConnections::default());
        c.set_offer(Arc::new(|c: &Connections, b: &str, ai: &str, k: &str| {
            let s = c.grant(k, b, ai, &["x".into()]).unwrap();
            let mut servers = Map::new();
            servers.insert("notion".into(), json!({ "command": "ck", "args": ["connection-mcp", "--id", "x", "--claim", s] }));
            RunConnections { servers, hide_tools: vec!["mcp__claude_ai_Notion".into()] }
        }));
        let r = c.for_run("b", "claude", "b/t1");
        assert_eq!(r.hide_tools, vec!["mcp__claude_ai_Notion"]);
        assert_eq!(c.live(), 1);
    }

    #[test]
    fn names_never_clash() {
        let mut servers = Map::new();
        servers.insert("notion".into(), json!({}));
        let mut more = Map::new();
        more.insert("notion".into(), json!({ "a": 1 }));
        more.insert("ckanban".into(), json!({ "a": 2 }));
        add_servers(&mut servers, &more);
        assert_eq!(servers["notion-ckanban"], json!({ "a": 1 }));
        assert_eq!(servers["ckanban-ckanban"], json!({ "a": 2 }));
        assert_eq!(servers["notion"], json!({}));
    }
}

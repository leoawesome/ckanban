//! Where a run's time goes: while a run works (any AI: their events arrive in Claude's shape), the board adds up the wall time its tool calls take, by kind
//! (builds, tests, shell commands, browser, waiting for a shared device, helpers, other tools), from the live events
//! it already gets. Nothing reads a transcript or log. The counts are saved on the ticket as
//! `runTools {run, ms: {kind: ms}, open: {kind, since} | null}`; `set_plan` copies them into each step
//! (`run_plan.rs`), so a step's time splits into tool time and the rest (the model thinking and writing).
//!
//! Calls that overlap count once: each moment goes to the one open call of the highest kind in `KINDS`. Calls made
//! inside a helper (events with a `parent_tool_use_id`) are part of the helper call that made them.

use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};

/// The kinds, highest first: a moment with several calls open goes to the first one here.
pub const KINDS: [&str; 7] = ["device", "build", "tests", "browser", "helpers", "shell", "other"];

/// The least time between two saves of the counts while nothing ends (a call that ends always saves, see `feed`).
pub const SAVE_EVERY_MS: f64 = 1000.0;

/// The kind of one tool call, from its name and input.
pub fn kind(name: &str, input: Option<&Value>) -> &'static str {
    let tail = name.rsplit("__").next().unwrap_or(name);
    if tail == "take_devices" {
        return "device";
    }
    if name.starts_with("mcp__browser") || name.starts_with("mcp__claude-in-chrome") || name.starts_with("mcp__playwright") || name.starts_with("mcp__Claude_Browser") {
        return "browser";
    }
    match name {
        "Agent" | "Task" => "helpers",
        "Bash" => command_kind(input.and_then(|i| i.get("command")).and_then(Value::as_str).unwrap_or("")),
        "BashOutput" | "Monitor" | "KillShell" => "shell",
        _ => "other",
    }
}

/// A shell command's kind: tests, a build or type check, or another shell command.
pub fn command_kind(cmd: &str) -> &'static str {
    let c = cmd.to_lowercase();
    let words: Vec<&str> = c.split(|ch: char| ch.is_whitespace() || matches!(ch, ';' | '&' | '|' | '(' | ')')).filter(|w| !w.is_empty()).collect();
    // A program is matched by its file name, so `~/.cargo/bin/cargo test` is `cargo test`.
    let base = |w: &str| w.rsplit('/').next().unwrap_or(w).to_string();
    let after = |a: &str, b: &[&str]| words.windows(2).any(|w| base(w[0]) == a && b.contains(&w[1]));
    let runs = |script: &str| words.windows(3).any(|w| matches!(w[0], "bun" | "npm" | "pnpm" | "yarn") && w[1] == "run" && w[2].starts_with(script));
    let any = |list: &[&str]| words.iter().any(|w| list.iter().any(|l| w == l || w.ends_with(&format!("/{l}"))));
    if after("cargo", &["test", "nextest"])
        || after("bun", &["test"])
        || after("npm", &["test"])
        || after("go", &["test"])
        || runs("test")
        || runs("speedcheck")
        || any(&["pytest", "jest", "vitest", "playwright"])
        || words.windows(2).any(|w| w[0] == "bun" && w[1].starts_with("test/"))
    {
        return "tests";
    }
    if after("cargo", &["build", "check", "clippy", "run"])
        || runs("build")
        || any(&["tsc", "xcodebuild", "make", "gradle", "swift", "build-rust.sh", "build-bin.ts", "build-menubar.sh"])
        || words.iter().any(|w| w.starts_with("build:") || w.contains("scripts/build"))
    {
        return "build";
    }
    "shell"
}

/// The run's tool time as it adds up.
#[derive(Default)]
pub struct ToolClock {
    /// The run these counts belong to (the ticket's `runStartedAt`); None until the first event loads it.
    pub run: Option<Value>,
    pub ms: BTreeMap<String, f64>,
    /// Calls not yet answered, by call id: their kind.
    open: HashMap<String, &'static str>,
    /// Up to when time has been given out.
    last: f64,
    last_save: f64,
    dirty: bool,
}

impl ToolClock {
    /// Starts from the counts saved on the ticket when they belong to its current run `run` (a run carried on in a new
    /// process keeps them), else from zero.
    pub fn load(&mut self, run: Value, saved: Option<&Value>) {
        self.ms.clear();
        if let Some(s) = saved.and_then(Value::as_object).filter(|s| s.get("run").cloned().unwrap_or(Value::Null) == run)
            && let Some(ms) = s.get("ms").and_then(Value::as_object)
        {
            for (k, v) in ms {
                self.ms.insert(k.clone(), v.as_f64().unwrap_or(0.0));
            }
        }
        self.run = Some(run);
    }

    /// The open call kind that gets the time now.
    fn top(&self) -> Option<&'static str> {
        KINDS.iter().copied().find(|k| self.open.values().any(|o| o == k))
    }

    /// Gives the time since the last event to the open call on top.
    fn tick(&mut self, now: f64) {
        if let Some(k) = self.top() {
            *self.ms.entry(k.to_string()).or_default() += (now - self.last).max(0.0);
        }
        self.last = now;
    }

    /// One event of the run at `now` (ms). True when the counts should be saved now: a call started or ended (a run
    /// with no tool calls writes nothing).
    pub fn feed(&mut self, ev: &Value, now: f64) -> bool {
        if ev.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return false;
        }
        let ty = ev.get("type").and_then(Value::as_str);
        let Some(Value::Array(content)) = ev.get("message").and_then(|m| m.get("content")) else { return false };
        let before = self.top();
        let mut ended = false;
        self.tick(now);
        for b in content {
            let bt = b.get("type").and_then(Value::as_str);
            if ty == Some("assistant") && bt == Some("tool_use") {
                let (Some(id), Some(name)) = (b.get("id").and_then(Value::as_str), b.get("name").and_then(Value::as_str)) else { continue };
                self.open.insert(id.to_string(), kind(name, b.get("input")));
            } else if ty == Some("user") && bt == Some("tool_result") {
                if let Some(id) = b.get("tool_use_id").and_then(Value::as_str) {
                    ended |= self.open.remove(id).is_some();
                }
            }
        }
        if ended || self.top() != before {
            self.dirty = true;
        }
        let save = self.dirty && (ended || now - self.last_save >= SAVE_EVERY_MS);
        if save {
            self.dirty = false;
            self.last_save = now;
        }
        save
    }

    /// The ticket's `runTools`: whole ms by kind, and the call open now with when its time started counting.
    pub fn to_json(&self) -> Value {
        let ms: Map<String, Value> = self.ms.iter().filter(|(_, v)| **v >= 1.0).map(|(k, v)| (k.clone(), json!(v.round() as u64))).collect();
        let open = self.top().map(|k| json!({ "kind": k, "since": ckanban_core::time::iso(self.last) })).unwrap_or(Value::Null);
        json!({ "run": self.run.clone().unwrap_or(Value::Null), "ms": ms, "open": open })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str, name: &str, input: Value) -> Value {
        json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } })
    }
    fn result(id: &str) -> Value {
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": "ok" }] } })
    }

    #[test]
    fn kinds() {
        let bash = |c: &str| kind("Bash", Some(&json!({ "command": c })));
        assert_eq!(bash("cd rust && ~/.cargo/bin/cargo test -p x"), "tests");
        assert_eq!(bash("bun run test --related > logs/t.log 2>&1"), "tests");
        assert_eq!(bash("bun test test/contract/plan.test.ts"), "tests");
        assert_eq!(bash("npx vitest run"), "tests");
        assert_eq!(bash("cd rust && ~/.cargo/bin/cargo check -p ckanban-board-data"), "build");
        assert_eq!(bash("bun run build:web"), "build");
        assert_eq!(bash("scripts/build-rust.sh"), "build");
        assert_eq!(bash("bunx tsc --noEmit"), "build");
        assert_eq!(bash("git status && ls"), "shell");
        assert_eq!(bash("grep -rn latest_test src"), "shell");
        assert_eq!(kind("mcp__browser-kanban__browser_click", None), "browser");
        assert_eq!(kind("mcp__ckanban__take_devices", None), "device");
        assert_eq!(kind("Agent", None), "helpers");
        assert_eq!(kind("Read", None), "other");
        assert_eq!(kind("mcp__ckanban__set_plan", None), "other");
    }

    #[test]
    fn time_adds_up_by_kind_and_overlaps_count_once() {
        let mut c = ToolClock::default();
        c.load(json!("r1"), None);
        // The model thinks for 5 s: no tool open, nothing counted; the call that starts then is saved.
        assert!(c.feed(&call("a", "Bash", json!({ "command": "cargo test" })), 5000.0));
        assert_eq!(c.to_json()["open"]["kind"], json!("tests"));
        // A shell call starts while the tests run: the tests keep the time.
        c.feed(&call("b", "Bash", json!({ "command": "ls" })), 7000.0);
        assert!(c.feed(&result("b"), 9000.0));
        assert!(c.feed(&result("a"), 65000.0));
        assert_eq!(c.to_json()["ms"], json!({ "tests": 60000 }));
        assert_eq!(c.to_json()["open"], Value::Null);
        // A helper's own calls are inside the helper call.
        c.feed(&call("h", "Agent", json!({})), 70000.0);
        let inner = json!({ "type": "assistant", "parent_tool_use_id": "h", "message": { "content": [{ "type": "tool_use", "id": "x", "name": "Bash", "input": { "command": "cargo build" } }] } });
        assert!(!c.feed(&inner, 71000.0));
        c.feed(&result("h"), 80000.0);
        assert_eq!(c.to_json()["ms"], json!({ "tests": 60000, "helpers": 10000 }));
        assert_eq!(c.to_json()["run"], json!("r1"));
    }

    #[test]
    fn counts_carry_on_only_in_the_same_run() {
        let saved = json!({ "run": "r1", "ms": { "build": 4000 }, "open": null });
        let mut c = ToolClock::default();
        c.load(json!("r1"), Some(&saved));
        assert_eq!(c.to_json()["ms"], json!({ "build": 4000 }));
        c.load(json!("r2"), Some(&saved));
        assert_eq!(c.to_json()["ms"], json!({}));
    }

    #[test]
    fn saves_are_spaced_while_nothing_ends() {
        let mut c = ToolClock::default();
        c.load(json!("r1"), None);
        // Text only: nothing to save.
        assert!(!c.feed(&json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "hi" }] } }), 1500.0));
        assert!(c.feed(&call("a", "Read", json!({})), 2000.0));
        // Another call opens 100 ms later: the top kind is the same, nothing new to save.
        assert!(!c.feed(&call("b", "Read", json!({})), 2100.0));
        // One more open of a higher kind within a second waits for the next save.
        assert!(!c.feed(&call("c", "Bash", json!({ "command": "ls" })), 2200.0));
        assert!(c.feed(&call("d", "Read", json!({})), 3300.0));
    }
}

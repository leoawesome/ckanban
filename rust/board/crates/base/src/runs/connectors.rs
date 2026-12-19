//! What every board run leaves out of Claude's context (`src/runs/connectors.ts`): built-in tools board runs never
//! use, and the claude.ai connectors its board turned off.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use parking_lot::RwLock;
use serde_json::Value;

use super::js;

/// Claude Code tools board runs never use. Workflow stays for ultracode runs (see `run_disallowed`).
pub const UNUSED_TOOLS: [&str; 7] = ["Workflow", "ScheduleWakeup", "AskUserQuestion", "ShareOnboardingGuide", "CronCreate", "CronDelete", "CronList"];

/// Skills no board run used in 30 days (count of 1,229 runs, Dec 2026): hidden from a run's skill list so it doesn't pay
/// for them on every run. "user-invocable-only" keeps each one working when a message names it with a slash. Skills
/// from plugins ignore these overrides, so their unused ones (ui-ux-pro-max's extras) stay listed.
pub const HIDDEN_SKILLS: [&str; 16] = [
    "code-review", "security-review", "simplify", "ponytail-review", "docs", "deep-research", "computer-use", "built-in-browser",
    "claude-in-chrome", "artifact-emulator", "update-config", "claude-approvals", "schedule", "loop", "run", "workflow-authoring",
];

/// The run's --settings skillOverrides: the hidden skills, then any the run's own settings already set (those win).
pub fn skill_overrides(own: Option<&Value>) -> Value {
    let mut m: serde_json::Map<String, Value> = HIDDEN_SKILLS.iter().map(|s| (s.to_string(), Value::String("user-invocable-only".into()))).collect();
    if let Some(Value::Object(o)) = own {
        m.extend(o.clone());
    }
    Value::Object(m)
}

/// A run's --disallowedTools: its own list plus the unused tools, without repeats. Ultracode keeps Workflow.
pub fn run_disallowed(own: &[String], ultracode: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    let unused = UNUSED_TOOLS.iter().filter(|t| !(ultracode && **t == "Workflow")).map(|t| t.to_string());
    for t in own.iter().cloned().chain(unused) {
        if seen.insert(t.clone()) {
            out.push(t);
        }
    }
    out
}

/// "all" (the default), "none", or the connector names to keep ("Slack", without the "claude.ai " prefix).
#[derive(Debug, Clone, PartialEq)]
pub enum Connectors {
    All,
    None,
    Keep(Vec<String>),
}

impl Connectors {
    pub fn to_json(&self) -> Value {
        match self {
            Connectors::All => Value::String("all".into()),
            Connectors::None => Value::String("none".into()),
            Connectors::Keep(v) => Value::Array(v.iter().cloned().map(Value::String).collect()),
        }
    }
}

pub const CLAUDE_AI_PREFIX: &str = "claude.ai ";

/// "claude.ai Slack" and "Slack" both become "Slack".
pub fn short_connector_name(name: &str) -> String {
    js::trim(name.strip_prefix(CLAUDE_AI_PREFIX).unwrap_or(name)).to_string()
}

fn keep_list(v: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for n in v.iter().filter_map(Value::as_str).map(short_connector_name) {
        if !n.is_empty() && !out.contains(&n) {
            out.push(n);
        }
    }
    out
}

/// `connectorSetting`: the board's `claudeAiConnectors`; anything missing or unknown counts as "all".
pub fn connector_setting(v: Option<&Value>) -> Connectors {
    match v {
        Some(Value::String(s)) if s == "none" => Connectors::None,
        Some(Value::Array(a)) => Connectors::Keep(keep_list(a)),
        _ => Connectors::All,
    }
}

/// `parseConnectorSetting`: checks a PATCH value; None when it isn't one of the three forms.
pub fn parse_connector_setting(v: &Value) -> Option<Connectors> {
    match v {
        Value::String(s) if s == "all" => Some(Connectors::All),
        Value::String(s) if s == "none" => Some(Connectors::None),
        Value::Array(a) if a.iter().all(Value::is_string) => Some(connector_setting(Some(v))),
        _ => None,
    }
}

/// The tool name prefix Claude Code gives a connector's tools: "claude.ai Claude Docs" → "mcp__claude_ai_Claude_Docs".
pub fn connector_tool_prefix(name: &str) -> String {
    let full = if name.starts_with(CLAUDE_AI_PREFIX) { name.to_string() } else { format!("{CLAUDE_AI_PREFIX}{name}") };
    // JS replaces each UTF-16 unit: a character outside the BMP becomes two underscores.
    let mut out = String::from("mcp__");
    for c in full.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            out.push_str(&"_".repeat(c.len_utf16()));
        }
    }
    out
}

/// Environment that turns every claude.ai connector off for one run.
pub const NO_CONNECTORS_ENV: (&str, &str) = ("ENABLE_CLAUDEAI_MCP_SERVERS", "false");

/// What a run adds for its board's setting: more --disallowedTools entries and environment.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ConnectorRunOptions {
    pub disallowed: Vec<String>,
    /// Exact short names from the selection intersected with discovery. None for unrestricted or disabled.
    pub selected: Option<Vec<String>>,
    pub env: BTreeMap<String, String>,
}

fn no_connectors() -> ConnectorRunOptions {
    ConnectorRunOptions { selected: None, disallowed: Vec::new(), env: BTreeMap::from([(NO_CONNECTORS_ENV.0.to_string(), NO_CONNECTORS_ENV.1.to_string())]) }
}

/// Claude Code collapses punctuation and strips trailing underscores on account servers.
/// A tool name alone cannot distinguish "Slack" from "Slack!".
fn server_key(name: &str) -> String {
    connector_tool_prefix(name)["mcp__claude_ai_".len()..].split('_').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("_")
}

/// Deny rules take * globs, with no exception syntax. At each character of a
/// permitted server (including its __ separator), deny every other next character.
/// This also covers services added after discovery, without touching other MCP namespaces.
pub fn deny_unselected(names: &[String]) -> Vec<String> {
    const CHARS: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
    let mut next = BTreeMap::<String, BTreeSet<char>>::new();
    for name in names {
        let mut prefix = "mcp__claude_ai_".to_string();
        // Bound argument growth for long selections. The exact hook still guards every call.
        for c in server_key(name).chars().chain(['_', '_']).take(48) {
            next.entry(prefix.clone()).or_default().insert(c);
            prefix.push(c);
        }
    }
    let mut rules = Vec::new();
    for (prefix, allowed) in next.into_iter().take(24) {
        for c in CHARS.chars().filter(|c| !allowed.contains(c)) {
            rules.push(format!("{prefix}{c}*"));
        }
    }
    rules
}

/// A synchronous Claude PreToolUse hook. Check the original name even when a newly
/// added connector normalizes to the same identifier. Missing provenance fails closed.
pub fn permits_call(names: &[String], event: &Value) -> bool {
    if event["mcp_server"]["source"] != "claudeai" {
        return false;
    }
    let Some(server) = event["mcp_server"]["name"].as_str().and_then(|n| n.strip_prefix(CLAUDE_AI_PREFIX)) else { return false };
    names.iter().any(|n| n == server)
}

pub fn connector_run_options(setting: &Connectors, known: Option<&[String]>) -> ConnectorRunOptions {
    let keep = match setting {
        Connectors::All => return ConnectorRunOptions::default(),
        Connectors::None => return no_connectors(),
        Connectors::Keep(k) => k,
    };
    let known = match known {
        Some(k) if !k.is_empty() && !keep.is_empty() => k,
        _ => return no_connectors(),
    };
    let keep: Vec<String> = keep.iter().map(|n| short_connector_name(n)).collect();
    let mut known_short: Vec<String> = Vec::new();
    for n in known.iter().map(|n| short_connector_name(n)) {
        if !known_short.contains(&n) {
            known_short.push(n);
        }
    }
    let selected: Vec<_> = known_short.iter().filter(|n| keep.contains(n)).cloned().collect();
    if selected.is_empty() || selected.iter().any(|n| {
        let key = server_key(n);
        key.is_empty() || known_short.iter().any(|other| other != n && server_key(other) == key)
    }) {
        return no_connectors();
    }
    ConnectorRunOptions {
        selected: Some(selected),
        disallowed: known_short.iter().filter(|n| !keep.contains(n)).map(|n| connector_tool_prefix(n)).collect(),
        env: BTreeMap::new(),
    }
}

/// The account's claude.ai connectors, as the Connections list last saw them.
static KNOWN: RwLock<Option<Vec<String>>> = RwLock::new(None);

pub fn known_connectors() -> Option<Vec<String>> {
    KNOWN.read().clone()
}

/// `setKnownConnectors`: short names, without repeats, sorted like JS's `sort()`.
pub fn set_known_connectors(names: Option<&[String]>) {
    *KNOWN.write() = names.map(|n| {
        let mut v: Vec<String> = Vec::new();
        for s in n.iter().map(|x| short_connector_name(x)) {
            if !v.contains(&s) {
                v.push(s);
            }
        }
        v.sort_by(|a, b| js::cmp16(a, b));
        v
    });
}

/// `boardConnectorOptions`: for a run of a board whose profile has this `claudeAiConnectors` value.
pub fn board_connector_options(setting: Option<&Value>) -> ConnectorRunOptions {
    // Only an absent setting defaults to all. Corrupt saved values must never grant access.
    let setting = match setting {
        None => Connectors::All,
        Some(v) => parse_connector_setting(v).unwrap_or(Connectors::None),
    };
    connector_run_options(&setting, known_connectors().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_account_server_can_use_a_selected_prefix() {
        let names = vec!["Slack".to_string()];
        let event = |name: &str, source: &str| serde_json::json!({"mcp_server":{"name":name,"source":source}});
        assert!(permits_call(&names, &event("claude.ai Slack", "claudeai")));
        assert!(!permits_call(&names, &event("claude.ai Slack!", "claudeai")));
        assert!(!permits_call(&names, &event("claude.ai Slack", "dynamic")));
        assert!(!permits_call(&names, &Value::Null));
        let collision = ["Slack".into(), "Slack!".into()];
        assert_eq!(connector_run_options(&Connectors::Keep(names), Some(&collision)), no_connectors());
        for invalid in [serde_json::json!("unknown"), serde_json::json!(["Slack",42]), Value::Null] {
            assert_eq!(board_connector_options(Some(&invalid)), no_connectors());
        }
    }

    #[test]
    fn keep_list_hides_the_others() {
        let known = vec!["claude.ai Slack".to_string(), "Gmail".to_string()];
        let o = connector_run_options(&Connectors::Keep(vec!["Slack".into()]), Some(&known));
        assert_eq!(o.disallowed, vec!["mcp__claude_ai_Gmail"]);
        assert!(o.env.is_empty());
        assert_eq!(connector_run_options(&Connectors::Keep(vec!["X".into()]), Some(&known)), no_connectors());
        assert_eq!(connector_tool_prefix("Claude Docs"), "mcp__claude_ai_Claude_Docs");
    }
}

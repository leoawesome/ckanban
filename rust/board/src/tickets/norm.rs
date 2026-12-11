//! Small rules the ticket writes share, the same as Bun's: tags (`src/board/tags.ts`), resource names
//! (`normalizeNeeds` in `src/board/plan.ts`), a ⭐ at the start of a title (`starredTitle`) and slugs (`slugify` in
//! `src/core/util.ts`), task kinds and their default models (`web/src/lib/models.ts`), model and effort names
//! (`src/chat/commands.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::index::text::{is_space, js_trim, len16, slice16};

/// Longest tag kept, and most tags on one ticket.
pub const TAG_MAX_LEN: usize = 24;
pub const TAGS_MAX: usize = 10;

pub const STATUSES: [&str; 6] = ["backlog", "planning", "ready", "in_progress", "review", "done"];
/// Moves a ticket's own chat may ask for (`SELF_MOVES`).
pub const SELF_MOVES: [&str; 3] = ["done", "backlog", "ready"];
pub const TICKET_KINDS: [&str; 8] = ["explore", "build", "test", "review", "fix", "group", "round", "with_you"];
/// A planner restarts a child at most this often (`MAX_RETRIES`).
pub const MAX_RETRIES: f64 = 3.0;

/// `KIND_DEFAULTS`: the kinds with their default model and effort, in Bun's order.
pub const KIND_DEFAULTS: [(&str, &str, &str); 8] = [
    ("explore", "sonnet", "medium"),
    ("build", "opus", "medium"),
    ("fix", "opus", "medium"),
    ("test", "opus", "medium"),
    ("review", "fable", "high"),
    ("with_you", "sonnet", "medium"),
    ("group", "sonnet", "low"),
    ("round", "sonnet", "low"),
];

const MODEL_ALIASES: [&str; 5] = ["fable", "opus", "sonnet", "haiku", "opusplan"];
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// `MODEL_HELP`.
pub fn model_help() -> String {
    format!("{}, a full model id (claude-…), or default", MODEL_ALIASES.join(", "))
}

/// `EFFORT_HELP`.
pub fn effort_help() -> String {
    format!("{}, or default (turn ultracode on or off with /effort ultracode, /effort ultracode off)", EFFORTS.join(", "))
}

static MODEL_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^claude-[a-z0-9][a-z0-9.-]*$").unwrap());

/// `validModel`.
pub fn valid_model(name: &str) -> bool {
    let lower = name.to_lowercase();
    let base = lower.strip_suffix("[1m]").unwrap_or(&lower);
    MODEL_ALIASES.contains(&base) || MODEL_ID.is_match(base)
}

/// `validEffort`.
pub fn valid_effort(name: &str) -> bool {
    EFFORTS.contains(&name)
}

/// `kindDefaults(kind, profile)`: a tool ticket's model and effort from its kind (the board's Task models override,
/// else the default). None for no kind or an unknown one. Claude's names: a row that picks another AI is left out
/// here (see `kind_row`).
pub fn kind_defaults(kind: Option<&str>, task_models: Option<&Value>) -> Option<(String, String)> {
    let kind = kind.filter(|k| !k.is_empty())?;
    let (_, model, effort) = KIND_DEFAULTS.iter().find(|(k, _, _)| *k == kind)?;
    let o = task_models.and_then(|v| v.get(kind)).filter(|o| row_provider(o).is_none_or(|p| p == crate::provider::CLAUDE));
    let text = |k: &str| o.and_then(|o| o.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty());
    Some(match (text("model"), text("effort")) {
        (Some(m), Some(e)) => (m.to_string(), e.to_string()),
        _ => (model.to_string(), effort.to_string()),
    })
}

/// A Task models row's AI (`provider`), None when it is empty ("same as the ticket").
fn row_provider(row: &Value) -> Option<&str> {
    row.get("provider").and_then(Value::as_str).filter(|p| !p.is_empty())
}

/// The AI a kind's Task models row picks, if it picks one.
pub fn kind_provider<'a>(kind: Option<&str>, task_models: Option<&'a Value>) -> Option<&'a str> {
    let kind = kind.filter(|k| !k.is_empty())?;
    task_models.and_then(|v| v.get(kind)).and_then(row_provider)
}

/// A new tool ticket's model and effort once its AI is known: Claude's from `kind_defaults`; another AI's from its
/// kind's row when the row picks that AI, else the board's setting for it (Codex: `codexModel`, `codexEffort`; None
/// leaves it to the AI's own default).
pub fn kind_pick(provider: &str, kind: Option<&str>, profile: Option<&serde_json::Map<String, Value>>) -> (Option<String>, Option<String>) {
    let task_models = profile.and_then(|p| p.get("taskModels"));
    if provider == crate::provider::CLAUDE {
        return kind_defaults(kind, task_models).map(|(m, e)| (Some(m), Some(e))).unwrap_or((None, None));
    }
    let row = kind.and_then(|k| task_models.and_then(|v| v.get(k))).filter(|o| row_provider(o) == Some(provider));
    let text = |o: Option<&Value>, k: &str| o.and_then(|o| o.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let board = profile.map(|p| Value::Object(p.clone()));
    let (bm, be) = provider_setting_keys(provider);
    (text(row, "model").or_else(|| text(board.as_ref(), bm)), text(row, "effort").or_else(|| text(board.as_ref(), be)))
}

/// The board settings that hold an AI's model and effort: Claude's `model`/`effort`, Codex's `codexModel`/`codexEffort`,
/// Gemini's `geminiModel`/`geminiEffort`, Grok's `grokModel`/`grokEffort`.
pub fn provider_setting_keys(provider: &str) -> (&'static str, &'static str) {
    match provider {
        crate::provider::CODEX => ("codexModel", "codexEffort"),
        crate::provider::GEMINI => ("geminiModel", "geminiEffort"),
        crate::provider::GROK => ("grokModel", "grokEffort"),
        _ => ("model", "effort"),
    }
}

/// Every other AI than Claude, with its board settings for model and effort (`provider_setting_keys`).
pub const OTHER_AIS: [&str; 3] = [crate::provider::CODEX, crate::provider::GEMINI, crate::provider::GROK];

/// Codex's reasoning levels (its `model/list` gives each model's own; these are every name it uses).
pub const CODEX_EFFORTS: [&str; 8] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/// Gemini's thinking levels (agy's model ids end with one of them).
pub const GEMINI_EFFORTS: [&str; 4] = crate::provider::gemini::EFFORTS;
/// Grok's reasoning levels (its `--effort`; checked again once its dialect lands).
pub const GROK_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Another AI's model id ("gpt-6.2-sol", "gemini-4-hydrogen"): the AI lists its models at run time, so any plain id
/// passes except a Claude name.
static CODEX_MODEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$").unwrap());

/// `valid_model` for a ticket of `provider`.
pub fn valid_model_for(provider: &str, name: &str) -> bool {
    match provider {
        crate::provider::CODEX | crate::provider::GEMINI | crate::provider::GROK => CODEX_MODEL.is_match(name) && !valid_model(name) && name.to_lowercase() != "default",
        _ => valid_model(name),
    }
}

/// The effort levels of an AI other than Claude.
fn other_efforts(provider: &str) -> Option<&'static [&'static str]> {
    match provider {
        crate::provider::CODEX => Some(&CODEX_EFFORTS),
        crate::provider::GEMINI => Some(&GEMINI_EFFORTS),
        crate::provider::GROK => Some(&GROK_EFFORTS),
        _ => None,
    }
}

/// `valid_effort` for a ticket of `provider`.
pub fn valid_effort_for(provider: &str, name: &str) -> bool {
    match other_efforts(provider) {
        Some(e) => e.contains(&name),
        None => valid_effort(name),
    }
}

/// `model_help` for a ticket of `provider`.
pub fn model_help_for(provider: &str) -> String {
    match provider {
        crate::provider::CODEX => "a Codex model id (such as gpt-6.2-sol: see GET /api/providers), or default".into(),
        crate::provider::GEMINI => "a Gemini model id (such as gemini-4-hydrogen: see GET /api/providers), or default".into(),
        crate::provider::GROK => "a Grok model id (see GET /api/providers), or default".into(),
        _ => model_help(),
    }
}

/// `effort_help` for a ticket of `provider`.
pub fn effort_help_for(provider: &str) -> String {
    match other_efforts(provider) {
        Some(e) => format!("{}, or default", e.join(", ")),
        None => effort_help(),
    }
}

/// `s.replace(/\s+/g, sep)` with JavaScript's `\s`.
fn squash(s: &str, sep: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space {
                out.push_str(sep);
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `normalizeTag`: trimmed, lowercase, no leading #, spaces become dashes, at most 24 characters; "" when nothing is left.
pub fn normalize_tag(v: &str) -> String {
    let t = js_trim(v).trim_start_matches('#');
    let t = js_trim(t).to_lowercase();
    let t = squash(&t, "-");
    let cut = if len16(&t) > TAG_MAX_LEN { slice16(&t, TAG_MAX_LEN).to_string() } else { t };
    cut.trim_end_matches('-').to_string()
}

/// `normalizeTags`: normalized, no blanks or repeats, at most 10.
pub fn normalize_tags(v: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(a)) = v else { return Vec::new() };
    let mut out: Vec<String> = Vec::new();
    for t in a.iter().filter_map(Value::as_str).map(normalize_tag) {
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    out.truncate(TAGS_MAX);
    out
}

/// `normalizeNeeds`: trimmed, lowercase, no blanks or repeats.
pub fn normalize_needs(v: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(a)) = v else { return Vec::new() };
    let mut out: Vec<String> = Vec::new();
    for t in a.iter().filter_map(Value::as_str).map(|s| js_trim(s).to_lowercase()) {
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    out
}

/// The route helper `strings`: a list's non-blank strings, trimmed; None when it isn't a list.
pub fn strings(v: Option<&Value>) -> Option<Vec<String>> {
    let Some(Value::Array(a)) = v else { return None };
    Some(a.iter().filter_map(Value::as_str).filter(|s| !js_trim(s).is_empty()).map(|s| js_trim(s).to_string()).collect())
}

/// `starredTitle`: a ⭐ typed at the start of a title marks the ticket Important; the title keeps the rest.
pub fn starred_title(title: &str) -> (String, bool) {
    let mut rest = title.trim_start_matches(is_space);
    if !rest.starts_with('⭐') {
        return (title.to_string(), false);
    }
    while let Some(r) = rest.strip_prefix('⭐') {
        rest = r.strip_prefix('\u{FE0F}').unwrap_or(r).trim_start_matches(is_space);
    }
    (rest.to_string(), true)
}

/// `slugify(s, max)`: lowercase letters and digits joined by dashes, at most `max` characters, "task" when empty.
/// Accented Latin letters lose their accent as with `normalize("NFKD")` (the accent becomes a dash); other
/// characters NFKD would change (ligatures, full-width forms outside ASCII letters) are not decomposed here.
pub fn slugify(s: &str, max: usize) -> String {
    let mut decomposed = String::with_capacity(s.len());
    for c in s.chars() {
        match base_letter(c) {
            Some(b) => {
                decomposed.push(b);
                decomposed.push('\u{301}');
            }
            None => decomposed.push(c),
        }
    }
    let lower = decomposed.to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            dash = false;
            out.push(c);
        } else {
            dash = true;
        }
    }
    let cut: String = out.chars().take(max).collect();
    let cut = cut.trim_end_matches('-').to_string();
    if cut.is_empty() { "task".into() } else { cut }
}

/// The base letter of an accented Latin letter (what NFKD keeps before the combining mark); full-width ASCII
/// letters and digits map to ASCII.
fn base_letter(c: char) -> Option<char> {
    const TABLE: &[(&str, char)] = &[
        ("ÀÁÂÃÄÅĀĂĄǍ", 'A'),
        ("àáâãäåāăąǎ", 'a'),
        ("ÇĆĈĊČ", 'C'),
        ("çćĉċč", 'c'),
        ("ĎḌ", 'D'),
        ("ďḍ", 'd'),
        ("ÈÉÊËĒĔĖĘĚ", 'E'),
        ("èéêëēĕėęě", 'e'),
        ("ĜĞĠĢ", 'G'),
        ("ĝğġģ", 'g'),
        ("ĤḤ", 'H'),
        ("ĥḥ", 'h'),
        ("ÌÍÎÏĨĪĬĮİǏ", 'I'),
        ("ìíîïĩīĭįǐ", 'i'),
        ("Ĵ", 'J'),
        ("ĵ", 'j'),
        ("Ķ", 'K'),
        ("ķ", 'k'),
        ("ĹĻĽ", 'L'),
        ("ĺļľ", 'l'),
        ("ÑŃŅŇ", 'N'),
        ("ñńņň", 'n'),
        ("ÒÓÔÕÖŌŎŐǑ", 'O'),
        ("òóôõöōŏőǒ", 'o'),
        ("ŔŖŘ", 'R'),
        ("ŕŗř", 'r'),
        ("ŚŜŞŠȘ", 'S'),
        ("śŝşšș", 's'),
        ("ŢŤȚ", 'T'),
        ("ţťț", 't'),
        ("ÙÚÛÜŨŪŬŮŰŲǓ", 'U'),
        ("ùúûüũūŭůűųǔ", 'u'),
        ("Ŵ", 'W'),
        ("ŵ", 'w'),
        ("ÝŸŶ", 'Y'),
        ("ýÿŷ", 'y'),
        ("ŹŻŽ", 'Z'),
        ("źżž", 'z'),
    ];
    if ('\u{FF10}'..='\u{FF19}').contains(&c) || ('\u{FF21}'..='\u{FF3A}').contains(&c) || ('\u{FF41}'..='\u{FF5A}').contains(&c) {
        return char::from_u32(c as u32 - 0xFEE0);
    }
    TABLE.iter().find(|(set, _)| set.contains(c)).map(|(_, b)| *b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tags_like_bun() {
        assert_eq!(normalize_tag("  ##Big Thing  "), "big-thing");
        assert_eq!(normalize_tag("a-very-long-tag-name-that-goes-on"), "a-very-long-tag-name-tha");
        assert_eq!(normalize_tag("abcdefghijklmnopqrstuvw-x"), "abcdefghijklmnopqrstuvw");
        let many: Vec<Value> = (0..12).map(|i| json!(format!("t{i}"))).collect();
        assert_eq!(normalize_tags(Some(&Value::Array(many))).len(), 10);
        assert_eq!(normalize_tags(Some(&json!(["A", "a", " ", 3, "#b"]))), vec!["a", "b"]);
        assert_eq!(normalize_needs(Some(&json!([" Phone ", "phone", ""]))), vec!["phone"]);
    }

    #[test]
    fn stars_and_slugs() {
        assert_eq!(starred_title("⭐️ ⭐ Ship it"), ("Ship it".to_string(), true));
        assert_eq!(starred_title("Ship ⭐"), ("Ship ⭐".to_string(), false));
        assert_eq!(slugify("Other board", 40), "other-board");
        assert_eq!(slugify("Café Résumé", 40), "cafe-re-sume");
        assert_eq!(slugify("!!!", 40), "task");
        assert_eq!(slugify("abc-def", 4), "abc");
    }

    #[test]
    fn models_and_kinds() {
        assert!(valid_model("opus") && valid_model("Opus[1m]") && valid_model("claude-opus-5-5"));
        assert!(!valid_model("gpt") && !valid_model("claude-"));
        assert_eq!(kind_defaults(Some("review"), None), Some(("fable".into(), "high".into())));
        let o = json!({ "build": { "model": "sonnet", "effort": "low" } });
        assert_eq!(kind_defaults(Some("build"), Some(&o)), Some(("sonnet".into(), "low".into())));
        assert_eq!(kind_defaults(Some("nope"), None), None);
    }

    #[test]
    fn task_rows_pick_an_ai_and_its_names() {
        let rows = json!({ "review": { "provider": "codex", "model": "gpt-6.2-sol", "effort": "high" }, "build": { "model": "sonnet", "effort": "low" } });
        let profile = json!({ "taskModels": rows, "codexModel": "gpt-6-luna", "codexEffort": "low" });
        let p = profile.as_object();
        // A row that picks Codex is not Claude's override.
        assert_eq!(kind_defaults(Some("review"), Some(&rows)), Some(("fable".into(), "high".into())));
        assert_eq!(kind_provider(Some("review"), Some(&rows)), Some("codex"));
        assert_eq!(kind_provider(Some("build"), Some(&rows)), None);
        assert_eq!(kind_pick("codex", Some("review"), p), (Some("gpt-6.2-sol".into()), Some("high".into())));
        // A Codex ticket of a kind whose row is Claude's gets the board's Codex settings.
        assert_eq!(kind_pick("codex", Some("build"), p), (Some("gpt-6-luna".into()), Some("low".into())));
        assert_eq!(kind_pick("codex", Some("build"), None), (None, None));
        assert_eq!(kind_pick("claude", Some("build"), p), (Some("sonnet".into()), Some("low".into())));
        assert!(valid_model_for("codex", "gpt-6.2-sol") && !valid_model_for("codex", "opus") && !valid_model_for("codex", "claude-opus-5-5"));
        assert!(!valid_model_for("claude", "gpt-6.2-sol"));
        assert!(valid_effort_for("codex", "ultra") && !valid_effort_for("claude", "ultra"));
        assert!(valid_model_for("gemini", "gemini-4-hydrogen") && !valid_model_for("gemini", "opus"));
        assert!(valid_effort_for("gemini", "xhigh") && !valid_effort_for("gemini", "max"));
        assert_eq!(provider_setting_keys("gemini"), ("geminiModel", "geminiEffort"));
        assert_eq!(kind_pick("gemini", Some("build"), Some(&json!({ "geminiModel": "gemini-4-hydrogen", "geminiEffort": "low" }).as_object().unwrap().clone())), (Some("gemini-4-hydrogen".into()), Some("low".into())));
    }
}

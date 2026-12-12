//! Per-AI text cleaning: an AI's own commands taken out of its words before they reach the user or the board.
//!
//! Some AIs write commands for their own app into their messages. Codex's browser plugin tells the model to post a
//! message holding only `::browser-complete{title="Checked the page"}` (a command for the Codex desktop app); shown as
//! is, the chat would read as code. Each AI declares its `TextRules` on purpose (`Provider::text_rules`,
//! `Dialect::text_rules` for an ACP agent, and `rules_for` by id for code that knows only the id): Codex has rules,
//! Claude, Gemini and Grok have none.
//!
//! Cleaning happens where text is read, so old chat files and run logs look right without being rewritten:
//! - run events: Codex's and the ACP translators (`codex/translate.rs`, `acp/translate.rs`) clean each message; a
//!   command becomes a `system`/`ai_note` event (the card's live line shows it, the run-log chat shows it as a note);
//! - chat history: every reader (`claude/history/parser.rs`, `codex/history/parser.rs`, `gemini/history.rs`,
//!   `grok/history.rs`) cleans each assistant text and adds a `board` row per note (the chat's small note);
//! - answers: `final_text` and `turn_texts` (`Provider`) read through `final_text` / `clean_answer` here, so a message
//!   that holds nothing but a command is never a run's answer.
//!
//! Cheap: one `contains("::")` per message for an AI with rules, nothing for one without.

use std::borrow::Cow;

use serde_json::Value;

/// What one of an AI's own commands becomes.
pub struct Rule {
    /// The command's name (`browser-complete` in `::browser-complete{...}`); `*` for any other name.
    pub name: &'static str,
    /// The chat note for the command (it gets the command's `title`, empty when it has none); None: hidden.
    pub note: Option<fn(&str) -> String>,
}

/// One AI's cleaning rules.
pub struct TextRules {
    /// The provider id these rules belong to.
    pub ai: &'static str,
    pub rules: &'static [Rule],
}

/// A text after cleaning: what is left of it, and a note for each command taken out, in order.
#[derive(Debug, PartialEq)]
pub struct Cleaned<'a> {
    pub text: Cow<'a, str>,
    pub notes: Vec<String>,
}

impl Cleaned<'_> {
    /// Whether anything is left to show as the AI's words.
    pub fn has_text(&self) -> bool {
        !self.text.trim().is_empty()
    }
}

/// `::name{attrs}` or `::name[label]{attrs}` as a whole line: (name, attrs).
fn command(line: &str) -> Option<(&str, &str)> {
    let rest = line.trim().strip_prefix("::")?;
    let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))?;
    let (name, mut rest) = rest.split_at(end);
    if name.is_empty() || !name.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    if rest.starts_with('[') {
        rest = &rest[rest.find(']')? + 1..];
    }
    let attrs = rest.strip_prefix('{')?.strip_suffix('}')?;
    Some((name, attrs))
}

/// One attribute's value: `key="value"` (with `\"` inside), `key='value'` or `key=value`.
fn attr(attrs: &str, key: &str) -> String {
    let mut from = 0;
    while let Some(i) = attrs[from..].find(key).map(|i| i + from) {
        from = i + key.len();
        let before_ok = i == 0 || attrs[..i].ends_with(|c: char| c.is_whitespace() || c == ',');
        let Some(rest) = attrs[from..].trim_start().strip_prefix('=') else { continue };
        if !before_ok {
            continue;
        }
        let rest = rest.trim_start();
        let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'');
        let Some(q) = quote else {
            return rest.split(|c: char| c.is_whitespace() || c == ',').next().unwrap_or("").to_string();
        };
        let mut out = String::new();
        let mut chars = rest[1..].chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => out.extend(chars.next()),
                c if c == q => break,
                c => out.push(c),
            }
        }
        return out;
    }
    String::new()
}

impl TextRules {
    /// An AI that writes no commands of its own.
    pub const fn none(ai: &'static str) -> Self {
        TextRules { ai, rules: &[] }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    fn rule(&self, name: &str) -> Option<&Rule> {
        self.rules.iter().find(|r| r.name == name).or_else(|| self.rules.iter().find(|r| r.name == "*"))
    }

    /// Whether `line` is one of this AI's commands.
    pub fn is_command(&self, line: &str) -> bool {
        command(line).is_some_and(|(n, _)| self.rule(n).is_some())
    }

    /// `text` with this AI's command lines taken out (a note for each that has one). Borrowed when nothing changed.
    pub fn clean<'a>(&self, text: &'a str) -> Cleaned<'a> {
        if self.rules.is_empty() || !text.contains("::") {
            return Cleaned { text: Cow::Borrowed(text), notes: Vec::new() };
        }
        let mut notes = Vec::new();
        let mut kept: Vec<&str> = Vec::new();
        let mut removed = false;
        for line in text.split('\n') {
            if let Some((name, attrs)) = command(line)
                && let Some(rule) = self.rule(name)
            {
                removed = true;
                if let Some(note) = rule.note {
                    notes.push(note(&attr(attrs, "title")));
                }
                continue;
            }
            kept.push(line);
        }
        if !removed {
            return Cleaned { text: Cow::Borrowed(text), notes };
        }
        let joined = kept.join("\n");
        Cleaned { text: Cow::Owned(joined.trim_matches('\n').to_string()), notes }
    }

    /// The text as an answer: cleaned, and None when nothing but commands is left.
    pub fn answer<'a>(&self, text: &'a str) -> Option<Cow<'a, str>> {
        let c = self.clean(text);
        c.has_text().then_some(c.text)
    }
}

/// Every AI's rules by provider id (for code that knows only the id: chat readers, the run-log chat). None for an id
/// the board doesn't know.
pub fn rules_for(id: &str) -> Option<&'static TextRules> {
    match id {
        super::CLAUDE => Some(&super::claude::TEXT_RULES),
        super::CODEX => Some(&super::codex::TEXT_RULES),
        super::GEMINI => Some(&super::gemini::TEXT_RULES),
        super::GROK => Some(&super::grok::TEXT_RULES),
        _ => None,
    }
}

/// A note as a run event: the card's live line shows it, and the chat read from the run log shows it as a note.
pub fn note_event(text: &str) -> Value {
    serde_json::json!({ "type": "system", "subtype": "ai_note", "text": text })
}

/// A note as a chat row (the chat's small centred note, `kind: board`).
pub fn note_row(id: &str, n: usize, at: &str, text: &str) -> serde_json::Map<String, Value> {
    let mut e = serde_json::Map::new();
    e.insert("uuid".into(), Value::String(format!("{id}:note{n}")));
    e.insert("at".into(), Value::String(at.to_string()));
    e.insert("role".into(), Value::String("assistant".into()));
    e.insert("kind".into(), Value::String("board".into()));
    e.insert("text".into(), Value::String(text.to_string()));
    e
}

fn ty(v: &Value) -> Option<&str> {
    v.get("type").and_then(Value::as_str)
}

/// `Provider::final_text` with the AI's rules: the result's text, else the last assistant text that is more than a
/// command, both cleaned. An AI without rules reads exactly as `extract_final_text`.
pub fn final_text(rules: &TextRules, events: &[Value]) -> String {
    if rules.is_empty() {
        return crate::runs::activity::extract_final_text(events);
    }
    if let Some(r) = events.iter().rev().find_map(|e| (ty(e) == Some("result")).then(|| e.get("result").and_then(Value::as_str)).flatten()) {
        return rules.clean(r).text.into_owned();
    }
    for e in events.iter().rev().filter(|e| ty(e) == Some("assistant")) {
        let blocks = e.pointer("/message/content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        for b in blocks.iter().rev().filter(|b| ty(b) == Some("text")) {
            if let Some(t) = b.get("text").and_then(Value::as_str).and_then(|t| rules.answer(t)) {
                return t.into_owned();
            }
        }
    }
    String::new()
}

/// A `result` event's text, cleaned (`Provider::turn_texts`).
pub fn clean_answer(rules: &TextRules, text: &str) -> String {
    rules.clean(text).text.into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::provider::codex::TEXT_RULES as RULES;

    #[test]
    fn a_command_line_becomes_a_note() {
        let c = RULES.clean("::browser-complete{title=\"Confirmed browser access unavailable\"}");
        assert_eq!(c.text, "");
        assert_eq!(c.notes, vec!["Browser step ended: Confirmed browser access unavailable"]);
        assert!(!c.has_text());
        assert_eq!(RULES.answer("::browser-complete{title=\"x\"}"), None);
    }

    #[test]
    fn other_commands_are_hidden_and_words_stay() {
        let c = RULES.clean("Checked it.\n  ::open-panel[Files]{path='/a' }\nDone.");
        assert_eq!(c.text, "Checked it.\nDone.");
        assert!(c.notes.is_empty());
        // Not a whole line, or not a command: left alone (and borrowed).
        for t in ["Use `::browser-complete{}` when done", "a::b{c}", "::{x}", "::9x{}", "no colons"] {
            assert!(matches!(RULES.clean(t).text, Cow::Borrowed(_)), "{t}");
        }
        assert_eq!(RULES.clean("::browser-complete{}").notes, vec!["Browser step ended"]);
        assert_eq!(RULES.clean("::browser-complete{id=1 title=\"Said \\\"hi\\\"\"}").notes, vec!["Browser step ended: Said \"hi\""]);
    }

    #[test]
    fn rules_without_entries_change_nothing() {
        let none = TextRules::none("claude");
        let t = "::browser-complete{title=\"x\"}";
        assert_eq!(none.clean(t), Cleaned { text: Cow::Borrowed(t), notes: Vec::new() });
    }

    #[test]
    fn the_answer_skips_a_command_only_message() {
        let ev = |t: &str| serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": t }] } });
        let events = vec![ev("The answer."), ev("::browser-complete{title=\"x\"}")];
        assert_eq!(final_text(&RULES, &events), "The answer.");
        assert_eq!(final_text(&TextRules::none("claude"), &events), "::browser-complete{title=\"x\"}");
    }
}

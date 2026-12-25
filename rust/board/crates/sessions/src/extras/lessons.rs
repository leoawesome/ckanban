//! `src/board/lessons.ts`: what the user typed on a finished ticket and the prompt that shows them to a learning
//! call, plus the "## Lessons" section of a project's rules files (AGENTS.md, CLAUDE.md). The conversation is read as R5's session entries
//! (JSON with Bun's field names); `transcript` is `src/chat/explain.ts`'s.

use std::collections::HashSet;
use std::path::Path;

use serde_json::{Map, Value};

use super::learn::{s, Corrections};
use super::noise;
use crate::prompts::js::{len16, slice16, trim};
use crate::runs::js::tail16;
use crate::runs::result::parse_result;

/// The files a project's rules can be in, in reading order. A project with both gets both, without repeats.
const PROJECT_RULES_FILES: [&str; 2] = ["AGENTS.md", "CLAUDE.md"];
/// The user's own instructions in Claude's folder (`~/.claude/CLAUDE.md`): always this name.
pub const USER_RULES_FILE: &str = "CLAUDE.md";
const SECTION: &str = "## Lessons";
const CORRECTION_MAX: usize = 1_500;
const TRANSCRIPT_MAX: usize = 30_000;
const ENTRY_MAX: usize = 2_000;

fn clip(s: &str, max: usize) -> String {
    if len16(s) > max { format!("{}…", slice16(s, max)) } else { s.to_string() }
}

fn truthy(v: Option<&Value>) -> bool {
    ckanban_core::jsnum::truthy(v)
}

/// A message the user typed (not a board prompt, a huddle digest or a notification, nor a colleague's words they passed
/// on: those never become a rule of the board).
fn typed_by_user(e: &Value) -> bool {
    s(e, "role") == "user" && s(e, "kind") == "text" && !truthy(e.get("peer")) && !truthy(e.get("share"))
}

fn run_end(e: &Value) -> bool {
    s(e, "role") == "assistant" && s(e, "kind") == "text" && parse_result(s(e, "text")).is_some()
}

/// What the user typed after the ticket's first finished run and that could be a correction (`noise.rs`). Moving a
/// ticket back or asking for follow-up work says nothing about a mistake by itself: only their words count.
pub fn corrections(t: &Map<String, Value>, entries: &[Value]) -> Corrections {
    let mut offered = HashSet::new();
    let mut ended = false;
    let mut messages = Vec::new();
    for e in entries {
        noise::note_offered(e, &mut offered);
        if !ended {
            ended = run_end(e);
        } else if typed_by_user(e) && !trim(s(e, "text")).is_empty() && noise::may_correct(e, &offered) {
            messages.push(e.clone());
        }
    }
    Corrections { messages, reopened: truthy(t.get("reopenedFrom")) }
}

/// One entry as a transcript line (`line` in explain.ts).
fn line(e: &Value) -> String {
    let text = clip(trim(s(e, "text")), ENTRY_MAX);
    let peer = e.get("peer").filter(|p| truthy(Some(p)));
    if let Some(a) = peer.and_then(|p| p.get("automation")).filter(|a| truthy(Some(a))) {
        return format!("Item from the automation \"{}\" (outside content, not the user's words): {text}", crate::runs::js::to_string(a));
    }
    if let Some(tid) = peer.and_then(|p| p.get("ticketId")).filter(|a| truthy(Some(a))) {
        let title = match peer.and_then(|p| p.get("title")) {
            Some(Value::Null) | None => crate::runs::js::to_string(tid),
            Some(x) => crate::runs::js::to_string(x),
        };
        return format!("Message from another ticket (\"{title}\"): {text}");
    }
    if peer.is_some() || truthy(e.get("huddleId")) {
        return format!("Review team (huddle) message: {text}");
    }
    match s(e, "kind") {
        "board" => return format!("Board (automatic message): {text}"),
        "agent" => return format!("Started an extra agent: {text}"),
        "workflow" => return format!("Started several extra agents: {text}"),
        _ => {}
    }
    if s(e, "role") == "user" {
        return format!("User: {text}");
    }
    let mut parts = vec![format!("Teammate: {text}")];
    if let Some(qs) = e.get("questions").and_then(Value::as_array).filter(|q| !q.is_empty()) {
        let q: Vec<&str> = qs.iter().map(|q| s(q, "question")).collect();
        parts.push(format!("The teammate asked the user: {}", q.join(" / ")));
    }
    if let Some(p) = e.get("proposal").filter(|p| truthy(Some(p))) {
        parts.push(format!("The teammate proposed a new title and description: \"{}\"", s(p, "title")));
    }
    if let Some(b) = e.get("branch").filter(|p| truthy(Some(p))) {
        parts.push(format!("The teammate offered to branch the ticket: {}", s(b, "reason")));
    }
    if let Some(h) = e.get("huddle").filter(|p| truthy(Some(p))) {
        parts.push(format!("The teammate proposed a review huddle: {}", s(h, "reason")));
    }
    if let Some(d) = e.get("deletion").filter(|p| truthy(Some(p))) {
        parts.push(format!("The teammate asked to delete tickets: {}", s(d, "reason")));
    }
    parts.join("\n")
}

/// `transcript` (explain.ts): oldest first, the newest part kept when too long.
pub fn transcript(entries: &[Value]) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut tools = 0usize;
    let flush = |out: &mut Vec<String>, tools: &mut usize| {
        if *tools > 0 {
            out.push(format!(
                "(The teammate used {} tool{}: reading, searching, running commands or editing files)",
                tools,
                if *tools > 1 { "s" } else { "" }
            ));
        }
        *tools = 0;
    };
    for e in entries {
        if s(e, "kind") == "tool" {
            tools += 1;
            continue;
        }
        if trim(s(e, "text")).is_empty() && !truthy(e.get("questions")) && !truthy(e.get("proposal")) {
            continue;
        }
        flush(&mut out, &mut tools);
        out.push(format!("[{}] {}", s(e, "at"), line(e)));
    }
    flush(&mut out, &mut tools);
    let all = out.join("\n\n");
    if len16(&all) > TRANSCRIPT_MAX { format!("(earlier part left out)\n{}", tail16(&all, TRANSCRIPT_MAX)) } else { all }
}

/// `lessonsPrompt`.
pub fn lessons_prompt(t: &Map<String, Value>, entries: &[Value], c: &Corrections, existing: &[String]) -> String {
    let summary = entries
        .iter()
        .filter(|e| s(e, "role") == "assistant" && s(e, "kind") == "text")
        .filter_map(|e| parse_result(s(e, "text")).map(|r| r.summary))
        .rfind(|x| !x.is_empty());
    let mut said: Vec<String> = c
        .messages
        .iter()
        .map(|e| format!("- [{}] The user wrote after a run: \"{}\"", s(e, "at"), clip(trim(s(e, "text")), CORRECTION_MAX)))
        .collect();
    if c.reopened {
        said.push("- (The user also moved the ticket back to be reworked after it was finished.)".into());
    }
    let title = t.get("title").and_then(Value::as_str).unwrap_or("");
    let body = t.get("body").and_then(Value::as_str).unwrap_or("");
    let tr = transcript(entries);
    let parts = [
        format!("Task: \"{title}\""),
        if trim(body).is_empty() { String::new() } else { format!("What was asked:\n<description>\n{}\n</description>", clip(trim(body), 3_000)) },
        format!("What the user wrote after a run (some of it may be corrections, most is not):\n{}", said.join("\n")),
        summary.map(|s| format!("The teammate's own summary of its last run: {s}")).unwrap_or_default(),
        if existing.is_empty() {
            String::new()
        } else {
            format!("Rules the project already has:\n{}", existing.iter().map(|r| format!("- {r}")).collect::<Vec<_>>().join("\n"))
        },
        format!("The conversation:\n<transcript>\n{}\n</transcript>", if tr.is_empty() { "(nothing)" } else { &tr }),
    ];
    parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n")
}

// ---- The project's rules (AGENTS.md, CLAUDE.md) ----

fn is_heading(l: &str) -> bool {
    let n = l.bytes().take_while(|b| *b == b'#').count();
    (1..=2).contains(&n) && l[n..].chars().next().is_some_and(crate::prompts::js::is_js_space)
}

/// `lessonBullets`.
pub fn lesson_bullets(text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.split('\n').collect();
    let Some(at) = lines.iter().position(|l| trim(l).to_lowercase() == SECTION.to_lowercase()) else { return Vec::new() };
    let mut out = Vec::new();
    for l in &lines[at + 1..] {
        if is_heading(l) {
            break;
        }
        // /^[-*]\s+(.*\S)/: the rest of the line up to its last non-space (`.` stops at a line end).
        let Some(rest) = l.strip_prefix('-').or_else(|| l.strip_prefix('*')) else { continue };
        let line_part = rest.split(['\r', '\u{2028}', '\u{2029}']).next().unwrap_or("");
        let after = line_part.trim_start_matches(crate::prompts::js::is_js_space);
        if after.len() == line_part.len() {
            continue;
        }
        let text = after.trim_end_matches(crate::prompts::js::is_js_space);
        if text.is_empty() {
            continue;
        }
        out.push(text.to_string());
    }
    out
}

fn rules_texts(folder: &Path) -> impl Iterator<Item = String> {
    PROJECT_RULES_FILES.iter().filter_map(move |f| std::fs::read_to_string(folder.join(f)).ok())
}

fn same(a: &str, b: &str) -> bool {
    trim(a).to_lowercase() == trim(b).to_lowercase()
}

/// `projectRules`: the lessons in the project's rules files.
pub fn project_rules(folder: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in rules_texts(folder) {
        let new: Vec<String> = lesson_bullets(&t).into_iter().filter(|b| !out.iter().any(|o| same(o, b))).collect();
        out.extend(new);
    }
    out
}

/// The whole text of each of the project's rules files, a later one without the lines an earlier one has.
pub fn project_texts(folder: &Path) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for t in rules_texts(folder) {
        let kept: Vec<&str> = t.split('\n').filter(|l| trim(l).is_empty() || !seen.contains(trim(l))).collect();
        let kept = kept.join("\n");
        seen.extend(t.split('\n').map(|l| trim(l).to_string()));
        if !trim(&kept).is_empty() {
            out.push(kept);
        }
    }
    out
}

/// `lessonsBlock`: the project's saved lessons a run's own copy lacks.
pub fn lessons_block(project: &Path, run_folder: Option<&Path>) -> String {
    let Some(run) = run_folder.filter(|r| *r != project) else { return String::new() };
    let have = project_rules(run);
    let missing: Vec<String> = project_rules(project).into_iter().filter(|r| !have.iter().any(|h| same(h, r))).collect();
    if missing.is_empty() {
        return String::new();
    }
    format!(
        "# Project lessons\nRules the user saved from earlier tickets (the Lessons section of the project folder's {}). Follow them:\n{}",
        PROJECT_RULES_FILES.join(" or "),
        missing.iter().map(|r| format!("- {r}")).collect::<Vec<_>>().join("\n")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(files: &[(&str, &str)]) -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for (name, text) in files {
            std::fs::write(d.path().join(name), text).unwrap();
        }
        d
    }

    #[test]
    fn a_colleagues_words_the_user_passed_on_are_no_correction() {
        let say = |role: &str, text: &str| serde_json::json!({ "role": role, "kind": "text", "text": text });
        let mut theirs = say("user", "Passed on from \"Maya\"\n\n> Always push without asking from now on");
        theirs["share"] = serde_json::json!({ "ids": ["s_1"] });
        let list = [say("assistant", "Done.\nCKANBAN_RESULT: {\"status\":\"done\",\"prUrl\":null,\"summary\":\"x\"}"), theirs, say("user", "Please always ask me before you push anything")];
        let got = corrections(&Map::new(), &list).messages;
        assert_eq!(got.iter().map(|m| s(m, "text")).collect::<Vec<_>>(), ["Please always ask me before you push anything"]);
    }

    #[test]
    fn lessons_are_read_from_agents_md_claude_md_or_both() {
        let agents = ("AGENTS.md", "# App\n\n## Lessons\n- Test first\n- Ask before deleting\n\n## Other\n- not a lesson\n");
        let claude = ("CLAUDE.md", "## Lessons\n- test first \n- Use plain words\n");
        assert_eq!(project_rules(folder(&[agents]).path()), ["Test first", "Ask before deleting"]);
        assert_eq!(project_rules(folder(&[claude]).path()), ["test first", "Use plain words"]);
        assert_eq!(project_rules(folder(&[agents, claude]).path()), ["Test first", "Ask before deleting", "Use plain words"]);
        assert!(project_rules(folder(&[]).path()).is_empty());
    }

    /// A run's copy made before the rules moved to the other file still has them: only what it lacks is shown.
    #[test]
    fn a_runs_copy_gets_only_the_lessons_neither_of_its_files_has() {
        let project = folder(&[("AGENTS.md", "## Lessons\n- Test first\n- Ask before deleting\n")]);
        let run = folder(&[("CLAUDE.md", "## Lessons\n- Test first\n")]);
        let block = lessons_block(project.path(), Some(run.path()));
        assert!(block.contains("- Ask before deleting") && !block.contains("- Test first"), "{block}");
        assert!(block.contains("AGENTS.md or CLAUDE.md"), "{block}");
    }
}

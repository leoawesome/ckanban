//! Opening a ticket's conversation in a terminal, per AI (`Capabilities::terminal`): the command line that reopens it
//! (`resumeCommand` on a ticket) and how that command looks in `ps`, so the board sees a conversation open in a
//! terminal (`terminalOpen`, the card's "In terminal") and an unattended run doesn't take it over (`open_elsewhere`).
//!
//! - Claude: `claude --resume <id>` (unchanged; its matcher is `claude::install::live_session_match`).
//! - Codex: `codex resume <thread id>`, in the thread's folder.
//! - Gemini: `agy --conversation <id>` (agy may ask for a colour scheme the first time it opens).
//! - Grok: `grok --resume <id>`.
//!
//! Codex, agy and grok are written as the full path the board finds them at (they are often not on a terminal's
//! PATH); the lookup is cached for a minute, since ticket views ask for it.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Map, Value};

use super::{CLAUDE, CODEX, GEMINI, GROK, known_provider};

/// `shellQuote`: single quotes, a `'` inside written as `'\''`.
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// A path as a shell word: bare when it needs no quotes.
fn shell_word(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+".contains(c)) { s.to_string() } else { shell_quote(s) }
}

/// The program a provider is configured to start (its `CKANBAN_*_BIN`, else its usual name).
fn configured_bin(ai: &str) -> String {
    let (var, default) = match ai {
        CODEX => ("CKANBAN_CODEX_BIN", "codex"),
        GEMINI => ("CKANBAN_GEMINI_BIN", "agy"),
        GROK => ("CKANBAN_GROK_BIN", "grok"),
        _ => ("CKANBAN_CLAUDE_BIN", "claude"),
    };
    std::env::var(var).ok().filter(|b| !b.is_empty()).unwrap_or_else(|| default.to_string())
}

/// The program's file name, as `ps` shows it ("agy" for `~/.gemini/bin/agy`).
fn command_name(ai: &str) -> String {
    let bin = configured_bin(ai);
    bin.rsplit('/').next().unwrap_or(&bin).to_string()
}

static FOUND: LazyLock<Mutex<HashMap<&'static str, (Instant, Option<String>)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const FOUND_FOR: Duration = Duration::from_secs(60);

/// Where the board finds the AI's program (a few file checks; cached for `FOUND_FOR`), else its bare name.
fn program(ai: &'static str) -> String {
    if let Some((at, p)) = FOUND.lock().get(ai)
        && at.elapsed() < FOUND_FOR
    {
        return p.clone().unwrap_or_else(|| configured_bin(ai));
    }
    let bin = configured_bin(ai);
    let found = match ai {
        CODEX => super::codex::setup::find(&bin),
        GEMINI => super::gemini::find(&bin),
        GROK => super::grok::find(&bin),
        _ => None,
    }
    .map(|p| p.to_string_lossy().into_owned());
    FOUND.lock().insert(ai, (Instant::now(), found.clone()));
    found.unwrap_or(bin)
}

/// The terminal command that reopens conversation `id` of `ai` in `dir`.
pub fn resume_command(ai: &str, dir: &str, id: &str) -> String {
    let cd = shell_quote(dir);
    match ai {
        CODEX => format!("cd {cd} && {} resume {id}", shell_word(&program(CODEX))),
        GEMINI => format!("cd {cd} && {} --conversation {id}", shell_word(&program(GEMINI))),
        GROK => format!("cd {cd} && {} --resume {id}", shell_word(&program(GROK))),
        // Claude: exactly the command it always had.
        _ => format!("cd {cd} && claude --resume {id}"),
    }
}

/// A command line that runs this AI's program: a word whose file name is the program's (`/x/codex resume …`, not
/// `codexbar`).
fn runs_program(line: &str, name: &str) -> bool {
    line.split_whitespace().any(|w| w.rsplit('/').next() == Some(name))
}

/// Words every AI command line contains (`is_ai_command` is never true without one): "claude" and the other AIs'
/// program names. Lets the process list skip other processes before copying their arguments.
pub fn ai_program_names() -> Vec<String> {
    let mut names = vec!["claude".to_string()];
    names.extend([CODEX, GEMINI, GROK].iter().map(|ai| command_name(ai)));
    names
}

/// A command line of any AI's program (what the terminal watcher keeps from its one `ps`).
pub fn is_ai_command(line: &str) -> bool {
    super::claude::install::is_claude_command(line) || [CODEX, GEMINI, GROK].iter().any(|ai| runs_program(line, &command_name(ai)))
}

/// A command line with conversation `id` of `ai` open in it (`claude --resume <id>`, `codex resume <id>`,
/// `agy --conversation <id>`, `grok --resume <id>`). The board's own runs never carry the id on their command line
/// for Codex (`app-server`), Gemini (`acp`) and Grok (`agent stdio`), so they don't count.
pub fn is_open_command(ai: &str, line: &str, id: &str) -> bool {
    if id.is_empty() || !line.contains(id) {
        return false;
    }
    match ai {
        CODEX | GEMINI | GROK => runs_program(line, &command_name(ai)),
        _ => super::claude::install::is_claude_command(line),
    }
}

/// True when one of `commands` has conversation `id` of `ai` open (`open_elsewhere` of Codex, Gemini and Grok).
pub fn open_in(ai: &str, commands: &[String], id: &str) -> bool {
    commands.iter().any(|c| is_open_command(ai, c, id))
}

/// Whether some process has conversation `id` of `ai` open now (one `ps`).
pub async fn is_open(ai: &str, id: &str) -> bool {
    open_in(ai, &super::claude::install::process_commands().await, id)
}

/// The AI whose conversation a ticket's `sessionId` names: its conversation's AI, else its own `provider`, else
/// Claude. Pure: reads only the ticket's fields.
pub fn session_ai(t: &Map<String, Value>) -> &'static str {
    let own = t.get("provider").and_then(Value::as_str).filter(|p| known_provider(p));
    let ai = super::conversation_provider(t).or(own).unwrap_or(CLAUDE);
    super::PROVIDER_IDS.iter().find(|p| **p == ai).copied().unwrap_or(CLAUDE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_keeps_its_command() {
        assert_eq!(resume_command(CLAUDE, "/a b", "s1"), "cd '/a b' && claude --resume s1");
        assert_eq!(resume_command("nope", "/a", "s1"), "cd '/a' && claude --resume s1");
    }

    #[test]
    fn each_ai_resumes_its_own_way() {
        assert!(resume_command(CODEX, "/w", "t1").ends_with(" resume t1"));
        assert!(resume_command(CODEX, "/w", "t1").starts_with("cd '/w' && "));
        assert!(resume_command(GEMINI, "/w", "c1").ends_with(" --conversation c1"));
        assert!(resume_command(GROK, "/w", "g1").ends_with(" --resume g1"));
        assert_eq!(shell_word("/Users/x/.grok/bin/grok"), "/Users/x/.grok/bin/grok");
        assert_eq!(shell_word("/My Apps/agy"), "'/My Apps/agy'");
    }

    #[test]
    fn matches_each_ais_open_conversation_only() {
        let id = "019b-aaaa";
        assert!(is_open_command(CODEX, &format!("/opt/homebrew/Caskroom/codex/x/codex resume {id}"), id));
        assert!(is_open_command(CODEX, &format!("/bin/sh /opt/homebrew/bin/codex resume {id}"), id));
        assert!(!is_open_command(CODEX, "/opt/homebrew/bin/codex app-server", id));
        assert!(!is_open_command(CODEX, &format!("codexbar {id}"), id));
        assert!(!is_open_command(CODEX, &format!("vim {id}"), id));
        assert!(is_open_command(GEMINI, &format!("/Users/x/.gemini/bin/agy --conversation {id}"), id));
        assert!(!is_open_command(GEMINI, "/Users/x/.gemini/bin/agy acp --dangerously-skip-permissions", id));
        assert!(!is_open_command(GEMINI, &format!("grok --resume {id}"), id));
        assert!(is_open_command(GROK, &format!("/Users/x/.grok/bin/grok --resume {id}"), id));
        assert!(!is_open_command(GROK, "/Users/x/.grok/bin/grok --no-auto-update agent --always-approve stdio", id));
        assert!(is_open_command(CLAUDE, &format!("claude --resume {id}"), id));
        assert!(!is_open_command(CLAUDE, &format!("codex resume {id}"), id));
        assert!(!is_open_command(CODEX, "codex resume ", ""));
        assert!(open_in(GROK, &["zsh".into(), format!("grok --resume {id}")], id));
    }

    #[test]
    fn the_watcher_keeps_every_ais_lines() {
        assert!(is_ai_command("claude --resume a"));
        assert!(is_ai_command("codex resume a"));
        assert!(is_ai_command("/Users/x/.gemini/bin/agy --conversation a"));
        assert!(is_ai_command("grok --resume a"));
        assert!(!is_ai_command("vim notes.md"));
    }

    #[test]
    fn a_tickets_session_ai() {
        let m = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(session_ai(&m(json!({}))), CLAUDE);
        assert_eq!(session_ai(&m(json!({ "provider": "grok" }))), GROK);
        assert_eq!(session_ai(&m(json!({ "provider": "grok", "conversationProvider": "codex" }))), CODEX);
        assert_eq!(session_ai(&m(json!({ "provider": "bogus" }))), CLAUDE);
    }
}

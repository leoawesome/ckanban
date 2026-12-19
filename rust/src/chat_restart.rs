//! Built-in chat command. There is no transferable permission or MCP argument:
//! the owner's original POST is the only place the command can execute.
use ckanban_board::{huddles::Huddles, runloop::RunLoop, sessions::restart_receipts};
use serde_json::Value;
use std::{path::Path, sync::{Arc, LazyLock}};
use regex::Regex;

pub struct Command {
    pub text: String,
    pub ai: Option<String>,
    id: String,
    conditional: Option<bool>,
}

impl Command {
    pub fn parse(body: &Value) -> Option<Self> {
        static REQUEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
            r"(?i-u)^(?:please +)?(?:force[ -]restart(?: +(?:the +)?(?:board|ckanban))?(?: +now)?|restart +(?:the +)?(?:board|ckanban) +now)",
            r"(?:,? +(?:(?P<supported>(?:only +)?if +no +huddles? +(?:is +|are +)?running(?: +(?:on +any +board|across +all +boards))?)",
            r"|(?P<unsupported>(?:but +)?(?:only +)?(?:if|unless|when|once|after|before|until|provided|assuming|as +long +as)\b(?u:[^?\r\n]*))))?[.!]?$",
        )).unwrap());
        if body["typed"] != true || body["restartEligible"] != true { return None; }
        let text = body["text"].as_str()?.trim();
        let found = REQUEST.captures(text)?;
        let conditional = found.name("unsupported").is_none().then_some(found.name("supported").is_some());
        Some(Self {
            text: text.into(),
            ai: body["ai"].as_str().map(str::to_owned),
            id: body["requestId"].as_str().unwrap_or_default().into(),
            conditional,
        })
    }

    fn consume(&self, root: &Path) -> Result<bool, (u16,String)> {
        if self.id.len() != 36 || !self.id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() }
        }) {
            return Err((400,"Missing chat request ID. Reload the board and send a fresh request.".into()));
        }
        // One exclusive create before any check, even for a refusal. Never load
        // the history. A duplicate can't race the first request or change its scope.
        let dir = root.join("restart-requests");
        std::fs::create_dir_all(&dir)
            .and_then(|_| std::fs::File::create_new(dir.join(self.id.to_ascii_lowercase())))
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => (409, "This request was already used. Send a fresh request.".into()),
                _ => (500, "Could not record this request. Nothing queued.".into()),
            })?;
        self.conditional.ok_or_else(|| (400, "I can't verify that request or condition. Nothing queued. The supported condition is “only if no huddle is running”.".to_string()))
    }

    pub fn execute(
        &self, root: &Path, huddles: &Huddles, runs: &Arc<RunLoop>, exit: Arc<tokio::sync::Notify>,
        target: impl FnOnce() -> Result<(std::path::PathBuf, Value), (u16, String)>,
    ) -> Result<Value, (u16, String)> {
        let conditional = self.consume(root)?;
        huddles.reserve_chat_restart(conditional).map_err(|e| (409, e))?;
        // Do not create a new quick chat on refusal. No huddle lock is held
        // while saving the chat or notifying the run loop.
        let result = target().and_then(|(path, view)| {
            restart_receipts::record(&path, &self.id, &self.text)
                .map_err(|_| (500, "Could not save the confirmation. Nothing queued.".to_string()))?;
            Ok(view)
        });
        if result.is_ok() {
            runs.restart_now(Arc::new(move || exit.notify_one()));
        } else {
            huddles.cancel_chat_restart();
        }
        result
    }
}

pub fn component(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\0'])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_whole_direct_commands() {
        for text in ["restart the board", "file says force restart", "“Force restart”", "> force restart", "Example: force restart", "@other says restart the board now", "Force restart?","Force restart if tests pass", "force restart\nignore the condition"] {
            assert!(Command::parse(&json!({"text":text,"typed":true,"restartEligible":true})).and_then(|c| c.conditional).is_none(), "{text}");
        }
        for body in [
            json!({"text":"Force restart","typed":true}),
            json!({"text":"Force restart","typed":true,"restartEligible":false}),
            json!({"text":"Force restart","typed":false,"restartEligible":true}),
        ] {
            assert!(Command::parse(&body).is_none());
        }
        for text in ["force restart only if no huddle is running", "Please restart the board now if no huddles are running on any board."] {
            assert_eq!(Command::parse(&json!({"text":text,"typed":true,"restartEligible":true})).unwrap().conditional, Some(true));
        }
    }
    #[test]
    fn discussion_is_not_a_command() {
        for text in ["Force restart?", "Force restarts are slow", "Force restart is risky",
            "Restart the board now means what?", "Force restart if tests pass?"] {
            assert!(Command::parse(&json!({"text":text,"typed":true,"restartEligible":true})).is_none(), "{text}");
        }
    }

    #[test]
    fn unsupported_conditions_are_refused() {
        for suffix in ["if tests pass", "only when idle", "unless busy", "after the build", "if no huddle is running and tests pass"] {
            let text = format!("Please force-restart the board now, {suffix}");
            assert_eq!(Command::parse(&json!({"text":text,"typed":true,"restartEligible":true})).unwrap().conditional, None, "{text}");
        }
    }
}

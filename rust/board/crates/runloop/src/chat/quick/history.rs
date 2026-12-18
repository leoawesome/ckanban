//! Conversion runs on the blocking pool while the chat's making guard excludes edits and deletion.
use super::*;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

pub struct History<'a> {
    pub session: &'a str,
    pub provider: &'a str,
    log: Option<PathBuf>,
}

impl<'a> History<'a> {
    pub(super) fn prepare(chat: &'a Map<String, Value>, session: &'a str, path: PathBuf, cards: &mut Map<String, Value>) -> Result<Self, ChatError> {
        let provider = s(chat, "provider").unwrap_or(crate::provider::CLAUDE);
        if !crate::provider::known_provider(provider) {
            return fail(409, "The conversation's AI is unavailable.");
        }
        let log = match path.symlink_metadata() {
            Ok(m) if m.is_file() => Some(path),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return fail(500, "Could not read the chat log."),
        };
        let fallback = crate::sessions::log_chat::LazyLog::new(log.clone());
        // Index once if a transcript has expired. Avoid searching the full log for every switch.
        let logged = std::cell::LazyCell::new(|| {
            fallback.chat().into_iter().flat_map(|c| &c.sessions)
                .filter(|(_, p)| !p.entries.is_empty()).map(|(id, _)| id.as_str()).collect::<std::collections::HashSet<_>>()
        });
        let available = |ai: &str, sid: &str| {
            crate::chat::board::session_file_of(ai, sid).is_some_and(|p| p.is_file()) || logged.contains(sid)
        };
        if !available(provider, session) {
            return fail(409, "Could not keep the chat history.");
        }
        if let Some(earlier) = chat.get("earlierSessions").and_then(Value::as_array) {
            for e in earlier {
                let ai = e["provider"].as_str().unwrap_or(crate::provider::CLAUDE);
                if !e["sessionId"].as_str().is_some_and(|sid| available(ai, sid)) {
                    return fail(409, "Could not keep an earlier conversation.");
                }
            }
            cards.insert("earlierSessions".into(), Value::Array(earlier.clone()));
        }
        cards.insert("conversationProvider".into(), json!(provider));
        cards.insert("sessionStarted".into(), json!(true));
        Ok(Self { session, provider, log })
    }

    pub(super) fn retain(&self, dir: &Path) -> Result<(), String> {
        let Some(path) = &self.log else { return Ok(()) };
        // Stream the log including rewind markers. Never overwrite a ticket's own activity.
        let copy = || -> std::io::Result<()> {
            let mut source = File::open(path)?;
            let expected = source.metadata()?.len();
            let target = dir.join("activity.jsonl");
            let mut dest = fs::OpenOptions::new().write(true).create_new(true).open(&target)?;
            let result = std::io::copy(&mut source, &mut dest).and_then(|written| {
                if written != expected {
                    return Err(std::io::Error::other("chat log changed during conversion"));
                }
                dest.sync_all()
            });
            if result.is_err() {
                let _ = fs::remove_file(target);
            }
            result
        };
        copy().map_err(|_| "Could not save the chat history in the ticket.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_copy_keeps_both_files() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source.activity.jsonl");
        let dst = tmp.path().join("activity.jsonl");
        fs::write(&src, "source").unwrap();
        fs::write(&dst, "existing").unwrap();
        let history = History { session: "s", provider: "claude", log: Some(src.clone()) };
        assert!(history.retain(tmp.path()).is_err());
        assert_eq!(fs::read_to_string(src).unwrap(), "source");
        assert_eq!(fs::read_to_string(dst).unwrap(), "existing");
    }
}

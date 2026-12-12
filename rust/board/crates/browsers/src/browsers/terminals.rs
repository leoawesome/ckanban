//! Which tickets have their conversation open in a terminal right now (port of `src/browser/terminals.ts`,
//! `terminalOpen` in a ticket's view). One read of the process list per poll for all tickets (inside the daemon on
//! macOS, `procs.rs`; `ps` elsewhere); views read the last result.
//!
//! Every ticket with a conversation counts (Bun only watched tickets linked from an existing session, with a
//! `workdir`; a ticket's own "open in terminal" command resumes the same way, so the card never showed it). Each
//! board's tickets are turned into a lookup from conversation id to ticket once per change of its listing
//! (`linked_from_index`); a poll looks up the words of the few AI command lines `ps` shows, so it never walks every
//! ticket. Headless Claude lines (`claude -p`, the board's own runs and side calls) are not a terminal.
//! Linked tickets also match a Claude line by the session's title (`claude --resume "<title>"`), as Bun did.
//!
//! Bun keeps a title cache refreshed in passes because reading a session summary there could mean a transcript read
//! on its event loop; here titles come from `SessionInfo` (an in-memory cache), and the poll runs on a blocking
//! thread, so it simply asks each time.
//!
//! Every AI: a Claude ticket matches `claude` lines by session id or title (as Bun did); Codex, Gemini and Grok
//! tickets match their own program's lines with the conversation id in them (`provider::terminal::is_open_command`).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;

use super::shell::is_claude_command;
use crate::provider::terminal::{ai_program_names, is_ai_command, is_open_command};
use crate::api::SessionInfo;

/// A ticket with a conversation a terminal may have open.
#[derive(Clone, Debug)]
pub struct Convo {
    pub slug: String,
    pub id: String,
    /// The conversation (session) id.
    pub session: String,
    /// The AI whose conversation it is.
    pub ai: String,
    /// Linked from an existing session (has a `workdir`): also matched by its session's title.
    pub linked: bool,
}

/// One board's tickets with a conversation, by conversation id: built once per change of the board's listing.
#[derive(Default)]
pub struct Convos {
    rows: Vec<Convo>,
    by_session: HashMap<String, Vec<usize>>,
    linked: Vec<usize>,
}

impl Convos {
    pub fn new(rows: Vec<Convo>) -> Convos {
        let mut by_session: HashMap<String, Vec<usize>> = HashMap::with_capacity(rows.len());
        let mut linked = Vec::new();
        for (i, c) in rows.iter().enumerate() {
            by_session.entry(c.session.clone()).or_default().push(i);
            if c.linked {
                linked.push(i);
            }
        }
        Convos { rows, by_session, linked }
    }

    fn with_session(&self, word: &str) -> impl Iterator<Item = &Convo> {
        self.by_session.get(word).into_iter().flatten().map(|i| self.row(*i))
    }

    fn linked(&self) -> impl Iterator<Item = &Convo> {
        self.linked.iter().map(|i| self.row(*i))
    }

    /// A poll reads rows only through here, so a test can count how many it looked at.
    fn row(&self, i: usize) -> &Convo {
        #[cfg(test)]
        tests::ROWS_READ.with(|n| n.set(n.get() + 1));
        &self.rows[i]
    }
}

/// Every board's conversations (`Convos`), from the board index.
pub type Linked = Arc<dyn Fn() -> Vec<Arc<Convos>> + Send + Sync>;

/// A Claude line the board (or a script) runs headless: `-p`/`--print` is never a terminal the user has open.
fn headless(line: &str) -> bool {
    line.split_whitespace().any(|w| w == "-p" || w == "--print")
}

/// The words of a command line a conversation id may be (`--resume=<id>` and quoted ids too).
fn words(line: &str) -> impl Iterator<Item = &str> {
    line.split(|c: char| c.is_whitespace() || c == '=').map(|w| w.trim_matches(|c| c == '\'' || c == '"')).filter(|w| w.len() >= 8)
}

/// Told for a ticket whose open state changed: (board, ticket id).
pub type Changed = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct TerminalWatcher {
    open: Mutex<HashSet<String>>,
    /// None until the board index plugs in its listing (`set_linked`): nothing is watched then.
    linked: parking_lot::RwLock<Option<Linked>>,
    sessions: Arc<dyn SessionInfo>,
    /// Told for each ticket whose open state changed (`ticket.updated`).
    changed: Changed,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

/// The command lines of an AI's program only (claude, codex, agy, grok): read inside the daemon on the blocking pool
/// (`procs::command_lines`, macOS), else one `ps -axo args=` as before.
async fn ai_commands() -> Vec<String> {
    if let Ok(Some(lines)) = tokio::task::spawn_blocking(|| {
        let names = ai_program_names();
        super::procs::command_lines(&names.iter().map(String::as_str).collect::<Vec<_>>(), is_ai_command)
    })
    .await {
        return lines;
    }
    let out = tokio::process::Command::new("ps").args(["-axo", "args="]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().await;
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).split('\n').filter(|l| !l.is_empty() && is_ai_command(l)).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

impl TerminalWatcher {
    pub fn new(sessions: Arc<dyn SessionInfo>, changed: Changed) -> Arc<Self> {
        Arc::new(TerminalWatcher { open: Mutex::new(HashSet::new()), linked: parking_lot::RwLock::new(None), sessions, changed, timer: Mutex::new(None) })
    }

    pub fn set_linked(&self, f: Linked) {
        *self.linked.write() = Some(f);
    }

    fn linked(&self) -> Vec<Arc<Convos>> {
        let f = self.linked.read().clone();
        f.map(|f| f()).unwrap_or_default()
    }

    pub fn is_open(&self, slug: &str, id: &str) -> bool {
        self.open.lock().contains(&format!("{slug}/{id}"))
    }

    /// Which tickets the AI command lines show: a conversation id as a word of a line of its AI's program (a Claude
    /// line that isn't headless); for linked Claude tickets also the session's id or title anywhere in such a line.
    /// Work per poll: the words of the AI lines, looked up; plus the linked tickets (few).
    pub fn matches(&self, boards: Vec<Arc<Convos>>, cmds: &[String]) -> HashSet<String> {
        let mut next = HashSet::new();
        if cmds.is_empty() {
            return next;
        }
        let is_claude = |l: &str| is_claude_command(l) && !headless(l);
        let opens = |c: &Convo, l: &str| if c.ai == crate::provider::CLAUDE { is_claude(l) } else { is_open_command(&c.ai, l, &c.session) };
        for line in cmds {
            for w in words(line) {
                for b in &boards {
                    for c in b.with_session(w).filter(|c| opens(c, line)) {
                        next.insert(format!("{}/{}", c.slug, c.id));
                    }
                }
            }
        }
        let all = cmds.iter().filter(|l| is_claude(l)).cloned().collect::<Vec<_>>().join("\n");
        if all.is_empty() {
            return next;
        }
        for c in boards.iter().flat_map(|b| b.linked()).filter(|c| c.ai == crate::provider::CLAUDE) {
            let key = format!("{}/{}", c.slug, c.id);
            if next.contains(&key) {
                continue;
            }
            let title = || self.sessions.summary(&c.session).and_then(|s| s.get("title").and_then(|t| t.as_str()).map(str::to_string));
            if all.contains(&c.session) || title().is_some_and(|t| !t.is_empty() && all.contains(&t)) {
                next.insert(key);
            }
        }
        next
    }

    pub async fn poll(self: &Arc<Self>) {
        let me = self.clone();
        let Ok(linked) = tokio::task::spawn_blocking(move || me.linked()).await else { return };
        // No conversation on any board: nothing to look for (and no process list read).
        let cmds = if linked.iter().all(|b| b.rows.is_empty()) { Vec::new() } else { ai_commands().await };
        let me = self.clone();
        let Ok(next) = tokio::task::spawn_blocking(move || me.matches(linked, &cmds)).await else { return };
        let changed: Vec<String> = {
            let mut open = self.open.lock();
            let mut c: Vec<String> = next.iter().filter(|k| !open.contains(*k)).cloned().collect();
            c.extend(open.iter().filter(|k| !next.contains(*k)).cloned());
            *open = next;
            c
        };
        for k in changed {
            if let Some((slug, id)) = k.split_once('/') {
                (self.changed)(slug, id);
            }
        }
    }

    /// Polls every `every` until `stop`.
    pub fn start(self: &Arc<Self>, every: Duration) {
        let me = Arc::downgrade(self);
        let t = tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(me) = me.upgrade() else { return };
                me.poll().await;
            }
        });
        *self.timer.lock() = Some(t);
    }

    pub fn stop(&self) {
        if let Some(t) = self.timer.lock().take() {
            t.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::StandIn;

    thread_local! {
        /// Rows `Convos::row` handed out on this thread (each test runs on its own thread).
        pub(super) static ROWS_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    fn row(t: &str, s: &str, ai: &str, linked: bool) -> Convo {
        Convo { slug: "b".into(), id: t.into(), session: s.into(), ai: ai.into(), linked }
    }

    fn board(rows: Vec<Convo>) -> Vec<Arc<Convos>> {
        vec![Arc::new(Convos::new(rows))]
    }

    #[test]
    fn a_session_id_in_a_claude_command_marks_the_ticket_open() {
        let w = TerminalWatcher::new(Arc::new(StandIn), Arc::new(|_: &str, _: &str| {}));
        w.set_linked(Arc::new(|| board(vec![row("t1", "abc-12345", "claude", false), row("t2", "zzzzzzzz", "claude", true)])));
        let open = w.matches(w.linked(), &["claude --resume abc-12345".into()]);
        assert_eq!(open, HashSet::from(["b/t1".to_string()]));
        assert!(w.matches(w.linked(), &[]).is_empty());
        // `--resume=<id>` and a quoted id count too.
        assert_eq!(w.matches(w.linked(), &["/x/claude --resume='abc-12345'".into()]), HashSet::from(["b/t1".to_string()]));
    }

    #[test]
    fn the_boards_own_headless_claude_runs_are_no_terminal() {
        let w = TerminalWatcher::new(Arc::new(StandIn), Arc::new(|_: &str, _: &str| {}));
        let rows = board(vec![row("t1", "abc-12345", "claude", false), row("t2", "def-12345", "claude", true)]);
        let cmds: Vec<String> = vec![
            "claude -p --input-format stream-json --output-format stream-json --verbose --resume abc-12345".into(),
            "claude --print --resume def-12345".into(),
        ];
        assert!(w.matches(rows, &cmds).is_empty());
    }

    #[test]
    fn each_ai_matches_its_own_terminal_line() {
        let w = TerminalWatcher::new(Arc::new(StandIn), Arc::new(|_: &str, _: &str| {}));
        let rows = vec![
            row("c", "c-1-claude", "claude", false),
            row("x", "x-1-codex0", "codex", false),
            row("g", "g-1-gemini", "gemini", false),
            row("k", "k-1-grok00", "grok", false),
            row("k2", "k-2-grok00", "grok", true),
        ];
        let cmds: Vec<String> = vec![
            "/opt/homebrew/bin/codex resume x-1-codex0".into(),
            "/Users/u/.gemini/bin/agy --conversation g-1-gemini".into(),
            "/Users/u/.grok/bin/grok --resume k-1-grok00".into(),
            // A Grok id in a codex line, and the board's own Grok run: neither opens k-2.
            "codex resume k-2-grok00".into(),
            "/Users/u/.grok/bin/grok --no-auto-update agent stdio".into(),
        ];
        let open = w.matches(board(rows), &cmds);
        assert_eq!(open, HashSet::from(["b/x".to_string(), "b/g".to_string(), "b/k".to_string()]));
        // A Claude ticket still needs a claude line: another AI's line with its id doesn't count.
        let open = w.matches(board(vec![row("c", "c-1-claude", "claude", true)]), &["codex resume c-1-claude".into()]);
        assert!(open.is_empty());
    }

    #[test]
    fn a_big_board_is_looked_up_not_walked() {
        let w = TerminalWatcher::new(Arc::new(StandIn), Arc::new(|_: &str, _: &str| {}));
        let rows: Vec<Convo> = (0..20_000).map(|i| row(&format!("t{i}"), &format!("{i:08}-session"), if i % 2 == 0 { "claude" } else { "codex" }, false)).collect();
        let boards = board(rows);
        let cmds: Vec<String> = vec!["claude --resume 00000042-session".into(), "codex resume 00000043-session".into(), "claude -p --resume 00000044-session".into()];
        // Counts the rows looked at, not milliseconds: a timing limit failed now and then on a busy Mac.
        ROWS_READ.with(|n| n.set(0));
        let open = w.matches(boards, &cmds);
        assert_eq!(open, HashSet::from(["b/t42".to_string(), "b/t43".to_string()]));
        // Only the three rows whose conversation id is a word of a line, not the 20,000 on the board.
        assert_eq!(ROWS_READ.with(|n| n.get()), 3);
    }
}

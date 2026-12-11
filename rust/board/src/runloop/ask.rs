//! `askTicket` (`src/board/board-main.ts`): a family ticket answers a question in at most 5 sentences with read-only
//! tools; the answer reaches the asker as an event (or "no answer" after the timeout). It needs no run slot and works
//! while the ticket runs.
//!
//! A Claude ticket answers from a fork of its own conversation (`fork`, `start`, `discard`). A ticket worked by another
//! AI (Codex, Gemini, Grok) can't be forked into Claude, so a fresh Claude run reads its chat with the board's tools
//! instead. That run carries an Ask pass (`CKANBAN_ASK=<board>/<target>/<secret>`, `Identity::ask`): its board tools
//! list only `search_chat`, `read_chat`, `get_ticket` and `get_family`, and the daemon lets a request with the pass
//! read exactly that one ticket and nothing else (`ask_gate`, `ask_target`). A pass is valid only while its run lives.

use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;

use serde_json::Value;

use super::board::{RunLoop, ts};
use crate::provider::{BoardTools, CLAUDE, Conversation, Features, Identity, Narrow, RunSetup, RunWatch};
use crate::runs::js;

/// `oneLine`.
fn one_line(s: &str) -> String {
    js::trim(&js::squash_ws(s)).to_string()
}

/// `clip`.
fn clip(s: &str, n: usize) -> String {
    if js::len16(s) > n { format!("{}…", js::head16(s, n - 1)) } else { s.to_string() }
}

/// `sentences(text, 5)`: the first 5 sentences of `text` on one line, at most 1500 characters. A sentence ends only
/// at `.`, `!` or `?` followed by a space or the end, so "apple.txt", "claude.ai" and "v1.2" stay inside their
/// sentence; nothing before the cut is ever dropped, and text with no closing dot counts as one sentence.
pub fn sentences(text: &str) -> String {
    let flat = one_line(text);
    let mut ends = 0;
    let mut cut = flat.len();
    let mut chars = flat.char_indices().peekable();
    while let Some((_, c)) = chars.next() {
        if !matches!(c, '.' | '!' | '?') {
            continue;
        }
        let next = chars.peek().copied();
        if next.is_some_and(|(_, n)| !n.is_whitespace()) {
            continue; // "apple.txt", "v1.2", or more of "?!" / "..." still to come
        }
        ends += 1;
        if ends == 5 {
            cut = next.map_or(flat.len(), |(i, _)| i);
            break;
        }
    }
    clip(js::trim(&flat[..cut]), 1500)
}

/// The Ask pass's variable (`Identity::ask`) and the header the board's tools send it in.
pub const ASK_ENV: &str = "CKANBAN_ASK";
pub const ASK_HEADER: &str = "x-ckanban-ask";
/// The board tools an Ask run gets (the board's tool server lists only these when `CKANBAN_ASK` is set).
pub const ASK_TOOLS: [&str; 4] = ["search_chat", "read_chat", "get_ticket", "get_family"];

/// The passes of the Ask runs alive now (`<board>/<target>/<secret>`); at most a few, so a list.
static PASSES: LazyLock<Mutex<Vec<String>>> = LazyLock::new(|| Mutex::new(Vec::new()));

/// A new pass for an Ask run on `slug`'s ticket `target`, valid until `drop_pass`.
fn new_pass(slug: &str, target: &str) -> String {
    let mut b = [0u8; 24];
    let _ = getrandom::fill(&mut b);
    use base64::Engine;
    let pass = format!("{slug}/{target}/{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b));
    PASSES.lock().push(pass.clone());
    pass
}

fn drop_pass(pass: &str) {
    PASSES.lock().retain(|p| p != pass);
}

/// The board and ticket a pass may read, when it belongs to an Ask run alive now (compared in constant time).
pub fn ask_target(pass: &str) -> Option<(String, String)> {
    let mut it = pass.splitn(3, '/');
    let (slug, target, secret) = (it.next()?, it.next()?, it.next()?);
    if slug.is_empty() || target.is_empty() || secret.is_empty() {
        return None;
    }
    let live = PASSES.lock().iter().fold(false, |hit, p| hit | crate::gate::edge::secret_matches(pass.as_bytes(), p));
    live.then(|| (slug.to_string(), target.to_string()))
}

/// The daemon's gate for a request that carries an Ask pass (`x-ckanban-ask`), before any route: Err refuses it
/// (403). It must be a live pass, sent alone (no run, huddle, quick chat or front desk header: `other_identity`), and
/// a read of its own ticket: the ticket, its comments, its family, or chat search and read (whose route checks the
/// chat is that ticket's, `sessions::routes` `reach`). `path` is as sent (percent-encoded).
pub fn ask_gate(method: &str, path: &str, pass: &str, other_identity: bool) -> Result<(), String> {
    let Some((slug, target)) = ask_target(pass) else {
        return Err("this ask_ticket answer has ended; its board tools no longer work".into());
    };
    if other_identity {
        return Err("an ask_ticket answer can't act as another run".into());
    }
    let refuse = || Err(format!("an ask_ticket answer may only read ticket {target}'s chat, details and family"));
    if method != "GET" {
        return refuse();
    }
    let mut parts = Vec::new();
    for p in path.split('/').filter(|s| !s.is_empty()) {
        match percent_encoding::percent_decode_str(p).decode_utf8() {
            Ok(d) => parts.push(d.into_owned()),
            Err(_) => return refuse(),
        }
    }
    let p: Vec<&str> = parts.iter().map(String::as_str).collect();
    let ok = match p.as_slice() {
        ["api", "profiles", s, "chat", "search" | "read"] => *s == slug,
        ["api", "profiles", s, "tickets", t] | ["api", "profiles", s, "tickets", t, "comments" | "family"] => *s == slug && *t == target,
        _ => false,
    };
    if ok { Ok(()) } else { refuse() }
}

/// The question to a fresh Claude run that reads a non-Claude ticket's chat (`ai`: its AI's name).
fn read_prompt(asker: (&str, &str), target: (&str, &str), ai: &str, grok: bool, question: &str) -> String {
    let (asker_id, asker_title) = asker;
    let (id, title) = target;
    let grok_note = if grok { " Grok keeps no tool output in its chats (only the commands it ran and its own words), so say so when the answer would need what a command printed." } else { "" };
    format!(
        "{asker_title} ({asker_id}) asks a question about ticket {id} \"{title}\", which {ai} works on. Answer it from that ticket's chat: read it with the board tools search_chat (ticket: \"{id}\"; add includeTools to search commands and their output) and read_chat (with the refs search_chat gives), and get_ticket (id: \"{id}\") for its description, column and comments.{grok_note} Answer in at most 5 sentences, from what the chat shows; if it doesn't show the answer, say so. Don't change anything and don't start new work. Don't write a CKANBAN_RESULT line.\n\nQuestion: {}",
        js::trim(question)
    )
}

impl RunLoop {
    /// `askTicket`. Blocking; the answering run goes on in the background.
    pub fn ask_ticket(&self, slug: &str, asker_id: &str, target_id: &str, question: &str) -> Result<String, String> {
        let asker = self.get(slug, asker_id);
        let target = self.get(slug, target_id);
        let profile = self.profile(slug);
        let (Some(asker), Some(target), Some(profile)) = (asker, target, profile) else {
            return Err(format!("ticket {} not found", if self.get(slug, target_id).is_none() { target_id } else { asker_id }));
        };
        if js::trim(question).is_empty() {
            return Err("the question is empty".into());
        }
        let label = format!("{} \"{}\"", target.id, target.title);
        let sid = ts(&target, "sessionId").unwrap_or("").to_string();
        // The chat is looked for with its own AI's history: a Codex, Gemini or Grok conversation isn't in Claude's.
        let ai = crate::provider::conversation_provider(&target.json).unwrap_or(CLAUDE).to_string();
        let src = (!sid.is_empty()).then(|| crate::provider::transcript(&ai, &sid)).flatten();
        let dir = ts(&target, "workdir").or_else(|| ts(&target, "worktree")).map(str::to_string).or_else(|| profile.get("path").and_then(Value::as_str).map(str::to_string)).unwrap_or_default();
        let fam = self.families.clone();
        let (s2, a2) = (slug.to_string(), asker_id.to_string());
        let reply = move |line: String| fam.push_event(&s2, &a2, &line);
        let (Some(_), true) = (src, Path::new(&dir).exists()) else {
            let line = format!("no answer from {label} to \"{question}\": it has no conversation yet.");
            self.rt.spawn_blocking(move || reply(line));
            return Ok(format!("{} has no conversation yet, so it can't answer; you'll get that as an event.", target.id));
        };
        // `copy`: the fork to discard after (a Claude target); `pass`: the Ask pass to drop after (any other AI).
        let (setup, copy, pass) = if ai == CLAUDE {
            let fork = self.provider.fork(&sid, Path::new(&dir))?;
            let prompt = format!(
                "{} ({}) asks you a question about your work on this ticket. This is a copy of your conversation: answer from what you did and know, in at most 5 sentences. You may read files, but don't change anything and don't start new work. Don't write a CKANBAN_RESULT line.\n\nQuestion: {}",
                asker.title,
                asker.id,
                js::trim(question)
            );
            let model = ts(&target, "model").map(str::to_string).or_else(|| profile.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string));
            // Read only, no tool servers, no board settings: the fork answers from what it already knows.
            let setup = RunSetup {
                cwd: PathBuf::from(&dir),
                conversation: Some(Conversation::Resume(fork.clone())),
                prompt: Some(prompt),
                model,
                effort: Some("low".into()),
                no_edit: true,
                no_commands: true,
                tools: None,
                identity: Identity { output_dir: Some(self.tickets.ticket_dir(slug, &target.id).join("outputs").to_string_lossy().into_owned()), ..Default::default() },
                features: Features { chrome: true, artifacts: crate::provider::artifacts_on(Some(&profile)), ..Default::default() },
                ..Default::default()
            };
            (setup, Some(fork), None)
        } else {
            // Another AI's conversation can't be forked into Claude: a fresh Claude run reads it with the board's tools.
            let pass = new_pass(slug, &target.id);
            let id = uuid_v4();
            let prompt = read_prompt((&asker.id, &asker.title), (&target.id, &target.title), crate::provider::provider_name(&ai), ai == crate::provider::GROK, question);
            // The board's Claude model: the target's own model is its AI's (a Codex model id means nothing to Claude).
            let model = profile.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
            let setup = RunSetup {
                cwd: PathBuf::from(&dir),
                conversation: Some(Conversation::New(id.clone())),
                prompt: Some(prompt),
                model,
                effort: Some("low".into()),
                no_edit: true,
                no_commands: true,
                // Only the board's own tool server (no board servers, browsers or the user's own), and only reading tools.
                tools: Some(BoardTools { servers: Default::default(), ckanban: self.opts.mcp_argv.clone() }),
                // No built-in tools at all: it reads the chat through the board, never files on disk.
                narrow: Some(Narrow { tools: Some(Vec::new()), only_board_tools: true, ..Default::default() }),
                identity: Identity { ask: Some(pass.clone()), ..Default::default() },
                features: Features::default(),
                ..Default::default()
            };
            (setup, Some(id), Some(pass))
        };
        let handle = Arc::new(self.provider.start(setup, RunWatch { on_event: Box::new(|_| {}), on_waiting: None, stall_ms: 0, on_stall: None }));
        let reply = Arc::new(reply);
        let cut: Arc<dyn Fn() + Send + Sync> = {
            let (reply, label, q) = (reply.clone(), label.clone(), question.to_string());
            Arc::new(move || reply(format!("no answer from {label} to \"{q}\": the board restarted before it answered. Ask again if you still need it.")))
        };
        self.asks.lock().push((handle.clone(), cut));
        let timeout = self.opts.ask_timeout_ms;
        let minutes = ((timeout as f64) / 60_000.0).round() as u64;
        let me = self.arc();
        let q = question.to_string();
        let label2 = label.clone();
        self.rt.spawn(async move {
            let label = label2;
            let out = tokio::select! {
                o = handle.wait() => Some(o),
                _ = tokio::time::sleep(std::time::Duration::from_millis(timeout)) => None,
            };
            let timed_out = out.is_none();
            if timed_out {
                handle.stop();
            }
            let out = handle.wait().await;
            if let Some(pass) = &pass {
                drop_pass(pass);
            }
            me.asks.lock().retain(|(h, _)| !Arc::ptr_eq(h, &handle));
            if let Some(copy) = copy {
                let p = me.provider.clone();
                let _ = tokio::task::spawn_blocking(move || p.discard(&copy)).await;
            }
            if me.shutting_down() {
                return;
            }
            let text = js::trim(&super::text::result_body(&me.provider.final_text(&out.events))).to_string();
            let line = if timed_out || text.is_empty() {
                let within = if timed_out { format!(" within {} minute{}", if minutes == 0 { "a few".to_string() } else { minutes.to_string() }, if minutes == 1 { "" } else { "s" }) } else { String::new() };
                format!("no answer from {label} to \"{q}\"{within}.")
            } else {
                format!("answer from {label} to \"{q}\": {}", sentences(&text))
            };
            let _ = tokio::task::spawn_blocking(move || reply(line)).await;
        });
        Ok(format!(
            "Asked {label}. Its answer (or \"no answer\" after {} minutes) comes back as an event when you are woken; end your run if you have nothing else to do.",
            if minutes == 0 { 1 } else { minutes }
        ))
    }
}

/// A random UUID (v4), the id of a new Claude conversation.
fn uuid_v4() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_pass_reads_only_its_ticket() {
        let pass = new_pass("kb", "t_1");
        assert_eq!(ask_target(&pass), Some(("kb".into(), "t_1".into())));
        assert!(ask_gate("GET", "/api/profiles/kb/tickets/t_1", &pass, false).is_ok());
        assert!(ask_gate("GET", "/api/profiles/kb/tickets/t%5F1/comments", &pass, false).is_ok());
        assert!(ask_gate("GET", "/api/profiles/kb/tickets/t_1/family", &pass, false).is_ok());
        assert!(ask_gate("GET", "/api/profiles/kb/chat/search", &pass, false).is_ok());
        assert!(ask_gate("GET", "/api/profiles/kb/chat/read", &pass, false).is_ok());
        // Another ticket, board, route, a change, or another identity sent with it: refused.
        for (m, p) in [
            ("GET", "/api/profiles/kb/tickets/t_2"),
            ("GET", "/api/profiles/other/tickets/t_1"),
            ("GET", "/api/profiles/other/chat/search"),
            ("GET", "/api/profiles/kb/tickets/t_1/conversation"),
            ("GET", "/api/profiles"),
            ("GET", "/api/chat-search"),
            ("POST", "/api/profiles/kb/tickets/t_1/comments"),
            ("PATCH", "/api/profiles/kb/tickets/t_1"),
            ("GET", "/api/profiles/kb/tickets/t_1/../t_2"),
        ] {
            assert!(ask_gate(m, p, &pass, false).is_err(), "{m} {p}");
        }
        assert!(ask_gate("GET", "/api/profiles/kb/tickets/t_1", &pass, true).is_err());
        // A made-up or altered pass, and the pass once its run ended.
        assert_eq!(ask_target("kb/t_1/made-up"), None);
        assert_eq!(ask_target(&pass.replacen("t_1", "t_2", 1)), None);
        assert_eq!(ask_target(""), None);
        drop_pass(&pass);
        assert_eq!(ask_target(&pass), None);
        assert!(ask_gate("GET", "/api/profiles/kb/tickets/t_1", &pass, false).is_err());
    }

    #[test]
    fn sentences_keep_file_names_domains_and_versions() {
        let a = "I wrote APPLE into apple.txt in the folder. Publishing needs claude.ai artifacts, so that step needs a Claude ticket.";
        assert_eq!(sentences(a), a);
        assert_eq!(sentences("Updated to v1.2.3 and node 20.1. Done"), "Updated to v1.2.3 and node 20.1. Done");
        assert_eq!(sentences("  no final dot here,\n just words  "), "no final dot here, just words");
        assert_eq!(sentences("apple.txt"), "apple.txt");
        assert_eq!(sentences("Really?! Yes... see e.g.x"), "Really?! Yes... see e.g.x");
        assert_eq!(sentences(""), "");
    }

    #[test]
    fn sentences_stop_after_five() {
        let t = "One a.txt. Two b.io! Three? Four 1.5. Five. Six. Seven";
        assert_eq!(sentences(t), "One a.txt. Two b.io! Three? Four 1.5. Five.");
        assert_eq!(sentences("A. B. C. D. E."), "A. B. C. D. E.");
        let long = "x".repeat(2000);
        assert_eq!(js::len16(&sentences(&long)), 1500);
    }

    #[test]
    fn the_reader_is_told_which_ai_and_ticket() {
        let p = read_prompt(("t_a", "Feature"), ("t_b", "Step"), "Grok", true, " What ran? ");
        assert!(p.starts_with("Feature (t_a) asks a question about ticket t_b \"Step\", which Grok works on."));
        assert!(p.contains("search_chat (ticket: \"t_b\""));
        assert!(p.contains("Grok keeps no tool output"));
        assert!(p.ends_with("Question: What ran?"));
        assert!(!read_prompt(("a", "A"), ("b", "B"), "Codex", false, "q").contains("Grok keeps"));
    }
}

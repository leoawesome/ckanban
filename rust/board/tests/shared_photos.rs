//! Deleting a ticket keeps the pasted files another ticket still refers to (`tickets::shared_files`), on Claude's
//! transcripts in a throwaway `CLAUDE_CONFIG_DIR`. One test in its own process: it sets that variable.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ckanban_board::api::StandIn;
use ckanban_board::bus::Bus;
use ckanban_board::index::store::Index;
use ckanban_board::tickets::shared_files::settle;
use ckanban_board::tickets::writer::Tickets;
use serde_json::{Map, json};

const PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];

fn photo(root: &Path) -> String {
    ckanban_board::tickets::files::save_attachment(&root.join("attachments"), Some("png"), PNG).unwrap()
}

fn ticket(t: &Tickets, title: &str, body: &str) -> String {
    let mut m = Map::new();
    m.insert("title".into(), title.into());
    m.insert("status".into(), "backlog".into());
    m.insert("body".into(), body.into());
    t.create("b", m).unwrap().id.clone()
}

/// Gives ticket `id` a Claude chat with `lines` as its transcript.
fn chat(t: &Tickets, projects: &Path, id: &str, lines: &str) -> std::path::PathBuf {
    let sid = format!("s-{id}");
    let f = projects.join("-work").join(format!("{sid}.jsonl"));
    std::fs::write(&f, lines).unwrap();
    let mut p = Map::new();
    p.insert("sessionId".into(), sid.into());
    p.insert("sessionStarted".into(), true.into());
    t.patch("b", id, p).unwrap();
    f
}

/// An `ask_questions` call whose question shows `link`, as Claude's transcript holds it.
fn form(link: &str) -> String {
    let input = json!({ "questions": [{ "question": "Which one?", "options": ["a", "b"], "images": [link] }] });
    let line = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "tu1", "name": "mcp__ckanban__ask_questions", "input": input }] } });
    format!("{line}\n")
}

fn exists(root: &Path, name: &str) -> bool {
    root.join("attachments").join(name).exists()
}

#[test]
fn deleting_a_ticket_keeps_the_photos_other_tickets_still_use() {
    // Codex's chats (the AI crate, through the provider layer's AI table) as the program has them.
    ckanban_board::provider::install_ais();
    let config = tempfile::tempdir().unwrap();
    // SAFETY: the only test in this binary, set before anything reads them.
    let codex = tempfile::tempdir().unwrap();
    unsafe {
        std::env::set_var("CLAUDE_CONFIG_DIR", config.path());
        std::env::set_var("CODEX_HOME", codex.path());
    }
    let projects = config.path().join("projects");
    std::fs::create_dir_all(projects.join("-work")).unwrap();
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    std::fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
    std::fs::write(root.join("profiles/b/profile.json"), r#"{"name":"b","slug":"b","path":"/tmp","createdAt":"x"}"#).unwrap();
    let t = Tickets::new(Index::new(root), Arc::new(Bus::new()), Arc::new(StandIn), Arc::new(|s: &str| s.to_string()));

    // Ticket A has a pasted photo; ticket B's form shows it, plus one of B's own. Deleting B keeps A's photo only.
    let a_photo = photo(root);
    let b_photo = photo(root);
    let a = ticket(&t, "A", &format!("Look: ![shot](/api/attachments/{a_photo})"));
    let b = ticket(&t, "B", "Asks about A's photo");
    chat(&t, &projects, &b, &(form(&format!("/api/attachments/{a_photo}")) + &form(&format!("/api/attachments/{b_photo}"))));
    t.delete("b", &b).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &a_photo), "A still shows it");
    assert!(!exists(root, &b_photo), "only B used it");

    // A photo another ticket names only in its chat (read on the background thread) stays too; deleting that ticket
    // as well, the photo goes.
    let shared = photo(root);
    let c = ticket(&t, "C", "");
    chat(&t, &projects, &c, &form(&format!("{}/attachments/{shared}", root.display())));
    let e = ticket(&t, "E", &format!("![x](/api/attachments/{shared})"));
    t.delete("b", &e).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &shared), "C's chat still shows it");
    t.delete("b", &c).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(!exists(root, &shared), "nobody uses it any more");

    // A comment on another ticket keeps it as well.
    let commented = photo(root);
    let f = ticket(&t, "F", "");
    t.add_comment("b", &f, &format!("see /api/attachments/{commented}"), None).unwrap();
    let g = ticket(&t, "G", &format!("![x](/api/attachments/{commented})"));
    t.delete("b", &g).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &commented));

    assert!(exists(root, &a_photo), "the others are untouched");

    // A form in an earlier chat of another ticket (it started a fresh chat since) keeps it.
    let earlier = photo(root);
    let k = ticket(&t, "K", "");
    chat(&t, &projects, &k, &form(&format!("/api/attachments/{earlier}")));
    let mut p = Map::new();
    p.insert("earlierSessions".into(), json!([{ "sessionId": format!("s-{k}"), "endedAt": "2026-12-01T00:00:00.000Z" }]));
    p.insert("sessionId".into(), "s-fresh".into());
    t.patch("b", &k, p).unwrap();
    let l = ticket(&t, "L", &format!("![x](/api/attachments/{earlier})"));
    t.delete("b", &l).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &earlier), "K's earlier chat still shows it");

    // A lost chat shows from the ticket's run log: a photo named there stays.
    let lost = photo(root);
    let m = ticket(&t, "M", "");
    std::fs::write(t.ticket_dir("b", &m).join("activity.jsonl"), format!("{{\"text\":\"/api/attachments/{lost}\"}}\n")).unwrap();
    let mut p = Map::new();
    p.insert("earlierSessions".into(), json!([{ "sessionId": "s-gone", "endedAt": "2026-12-01T00:00:00.000Z", "lost": true }]));
    t.patch("b", &m, p).unwrap();
    let n = ticket(&t, "N", &format!("![x](/api/attachments/{lost})"));
    t.delete("b", &n).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &lost), "M's lost chat still shows it");

    // A waiting message, and a ticket on another board, keep it as well.
    let waiting = photo(root);
    let w = ticket(&t, "W", "");
    let mut p = Map::new();
    p.insert("queued".into(), json!([{ "text": format!("look at /api/attachments/{waiting}") }]));
    t.patch("b", &w, p).unwrap();
    let elsewhere = photo(root);
    std::fs::create_dir_all(root.join("profiles/other/tickets")).unwrap();
    std::fs::write(root.join("profiles/other/profile.json"), r#"{"name":"other","slug":"other","path":"/tmp","createdAt":"x"}"#).unwrap();
    let mut o = Map::new();
    o.insert("title".into(), "Elsewhere".into());
    o.insert("body".into(), format!("![x](/api/attachments/{elsewhere})").into());
    t.create("other", o).unwrap();
    let both = ticket(&t, "Both", &format!("/api/attachments/{waiting} /api/attachments/{elsewhere}"));
    t.delete("b", &both).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &waiting) && exists(root, &elsewhere));

    // A Codex ticket that started a fresh chat: its earlier chat (no AI noted, as a fresh chat leaves it) is Codex's,
    // and a form there keeps the photo.
    let codex_photo = photo(root);
    let thread = "00000000-0000-7000-8000-000000000001";
    let day = codex.path().join("sessions/1970/01/01");
    std::fs::create_dir_all(&day).unwrap();
    let call = json!({ "type": "McpToolCall", "server": "ckanban", "tool": "ask_questions", "arguments": { "questions": [{ "question": "This?", "images": [format!("/api/attachments/{codex_photo}")] }] } });
    std::fs::write(day.join(format!("rollout-1970-01-01T00-00-00-{thread}.jsonl")), format!("{call}\n")).unwrap();
    let x = ticket(&t, "X", "");
    let mut p = Map::new();
    p.insert("conversationProvider".into(), "codex".into());
    p.insert("sessionId".into(), "00000000-0000-7000-8000-000000000002".into());
    p.insert("earlierSessions".into(), json!([{ "sessionId": thread, "endedAt": "2026-12-01T00:00:00.000Z" }]));
    t.patch("b", &x, p).unwrap();
    let y = ticket(&t, "Y", &format!("![x](/api/attachments/{codex_photo})"));
    t.delete("b", &y).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &codex_photo), "X's earlier Codex chat still shows it");

    // A chat whose file time is older than the photo (data copied without its times) is still read.
    let copied = photo(root);
    let old = ticket(&t, "Old", "");
    let old_chat = chat(&t, &projects, &old, &form(&format!("/api/attachments/{copied}")));
    std::fs::File::options().write(true).open(&old_chat).unwrap().set_modified(std::time::SystemTime::now() - Duration::from_secs(86_400)).unwrap();
    let h = ticket(&t, "H", &format!("![x](/api/attachments/{copied})"));
    t.delete("b", &h).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &copied), "Old's chat still shows it");

    // Deleting the ticket that pasted it, with nobody else using it, deletes it as before.
    t.delete("b", &a).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(!exists(root, &a_photo));
}

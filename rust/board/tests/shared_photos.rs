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
    let config = tempfile::tempdir().unwrap();
    // SAFETY: the only test in this binary, set before anything reads it.
    unsafe { std::env::set_var("CLAUDE_CONFIG_DIR", config.path()) };
    let projects = config.path().join("projects");
    std::fs::create_dir_all(projects.join("-work")).unwrap();
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    std::fs::create_dir_all(root.join("profiles/b/tickets")).unwrap();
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

    // Deleting the ticket that pasted it, with nobody else using it, deletes it as before.
    t.delete("b", &a).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(!exists(root, &a_photo));
}

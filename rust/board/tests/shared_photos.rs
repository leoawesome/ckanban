//! Deleting a ticket keeps the pasted files another ticket or a chat still refers to (`tickets::shared_files`), on Claude's
//! transcripts in a throwaway `CLAUDE_CONFIG_DIR`. One test in its own process: it sets that variable.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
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
fn deleting_a_ticket_keeps_the_photos_others_still_use() {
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

    // The chats of the Chat page and the floating ones, on any board. `other` stands for the board the chats' home was on
    // before, or is on now.
    let chats = root.join("profiles/other/chats");
    let turns = chats.join("homepip.turns");
    std::fs::create_dir_all(&turns).unwrap();
    let link = |name: &str| format!("Put this on the page ![Photo 1](/api/attachments/{name})");
    let home = |more: serde_json::Value| {
        let mut c = json!({ "id": "homepip", "botId": "pip", "sessionId": "s-home", "started": true, "homeTurns": 2 });
        c.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        std::fs::write(chats.join("homepip.json"), c.to_string()).unwrap();
    };
    home(json!({}));
    // A ticket the chat made from a message with `name`, deleted again: is the photo still there?
    let passed_on = |name: &str| {
        let id = ticket(&t, "Passed on", &link(name));
        t.delete("b", &id).unwrap();
        assert!(settle(Duration::from_secs(10)));
        exists(root, name)
    };
    std::fs::write(turns.join("1.json"), json!({ "user": "Hello", "assistant": "Hi" }).to_string()).unwrap();
    std::fs::write(root.join("profiles/.DS_Store"), "what the Mac leaves in any folder").unwrap();
    assert!(!passed_on(&photo(root)), "no chat names it: it goes, as before");

    // An answered message.
    let p = photo(root);
    std::fs::write(turns.join("2.json"), json!({ "user": link(&p), "assistant": "It is in the ticket." }).to_string()).unwrap();
    assert!(passed_on(&p), "a finished turn");
    // A message whose reply was cut off.
    let p = photo(root);
    std::fs::write(turns.join("row-3.json"), json!({ "user": link(&p), "token": "t" }).to_string()).unwrap();
    assert!(passed_on(&p), "a question without a reply");
    // Being answered now, held by a limit or a sign-out, and waiting in line.
    let p = photo(root);
    home(json!({ "homePending": { "user": link(&p), "token": "t" } }));
    assert!(passed_on(&p), "the open question");
    let p = photo(root);
    home(json!({ "homePending": { "user": link(&p), "token": "t" }, "accountBlock": { "code": "account-signed-out", "press": true } }));
    assert!(passed_on(&p), "held");
    let p = photo(root);
    home(json!({ "homeQueue": [{ "id": "q", "text": "First" }, { "id": "r", "text": link(&p) }] }));
    assert!(passed_on(&p), "waiting in line");

    // A feature deleted with its tasks: each photo of the chat stays, the one only a task has goes.
    let (one, two, own) = (photo(root), photo(root), photo(root));
    std::fs::write(turns.join("4.json"), json!({ "user": format!("{} {}", link(&one), link(&two)), "assistant": "Two tasks." }).to_string()).unwrap();
    let main = ticket(&t, "Feature", "");
    t.patch("b", &main, json!({ "main": true }).as_object().unwrap().clone()).unwrap();
    let tasks = [&one, &two, &own].map(|n| {
        let id = ticket(&t, "Task", &link(n));
        t.patch("b", &id, json!({ "tool": true, "parentId": main }).as_object().unwrap().clone()).unwrap();
        id
    });
    t.delete("b", &main).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(tasks.iter().all(|id| t.get("b", id).is_none()), "its tasks went with it");
    assert!(exists(root, &one) && exists(root, &two) && !exists(root, &own));

    // A floating chat: its transcript, an earlier one of another AI, a lost one (only in the run log), a waiting message.
    let floating = |more: serde_json::Value| {
        let mut c = json!({ "id": "k3x9a2bq", "sessionId": "s-float", "started": true });
        c.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        std::fs::write(chats.join("k3x9a2bq.json"), c.to_string()).unwrap();
    };
    let transcript = projects.join("-work/s-float.jsonl");
    floating(json!({}));
    let p = photo(root);
    std::fs::write(&transcript, form(&format!("{}/attachments/{p}", root.display()))).unwrap();
    assert!(passed_on(&p), "a floating chat's transcript");
    let p = photo(root);
    let thread = "00000000-0000-7000-8000-000000000003";
    std::fs::write(day.join(format!("rollout-1970-01-01T00-00-00-{thread}.jsonl")), json!({ "text": link(&p) }).to_string()).unwrap();
    floating(json!({ "earlierSessions": [{ "sessionId": thread, "provider": "codex" }] }));
    assert!(passed_on(&p), "its earlier conversation with Codex");
    let p = photo(root);
    std::fs::write(chats.join("k3x9a2bq.activity.jsonl"), json!({ "text": link(&p) }).to_string()).unwrap();
    floating(json!({ "earlierSessions": [{ "sessionId": "s-gone", "lost": true }] }));
    assert!(passed_on(&p), "its lost conversation");
    let p = photo(root);
    floating(json!({ "pending": [{ "face": null, "prompt": link(&p) }] }));
    assert!(passed_on(&p), "its waiting message");

    // While the board looks (it stands at `5.json`, a pipe; the delete has answered already): a message comes into the
    // line, another one has moved on into a turn, a third reaches a floating chat's transcript.
    let pipe = turns.join("5.json");
    assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    let (lined, answered, said, unused) = (photo(root), photo(root), photo(root), photo(root));
    let id = ticket(&t, "Four", &[&lined, &answered, &said, &unused].map(|n| link(n)).join(" "));
    t.delete("b", &id).unwrap();
    // Opens once the board reads there.
    let (tx, rx) = std::sync::mpsc::channel();
    let end = pipe.clone();
    std::thread::spawn(move || tx.send(std::fs::File::options().write(true).open(end).unwrap()));
    let mut gate = rx.recv_timeout(Duration::from_secs(10)).expect("the chats' turns are read");
    std::fs::remove_file(&pipe).unwrap();
    std::fs::write(turns.join("6.json"), json!({ "user": link(&answered), "assistant": "Done." }).to_string()).unwrap();
    home(json!({ "homeQueue": [{ "id": "q", "text": link(&lined) }] }));
    std::fs::File::options().append(true).open(&transcript).unwrap().write_all(form(&link(&said)).as_bytes()).unwrap();
    gate.write_all(b"{}").unwrap();
    drop(gate);
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &lined), "it came into the line meanwhile");
    assert!(exists(root, &answered), "it was answered meanwhile");
    assert!(exists(root, &said), "a floating chat's message meanwhile");
    assert!(!exists(root, &unused));

    // What is there but can't be read counts as still used; readable again, it no longer keeps anything.
    let mode = |f: &Path, m: u32| std::fs::set_permissions(f, std::fs::Permissions::from_mode(m)).unwrap();
    for (f, open) in [(turns.join("1.json"), 0o600), (turns.clone(), 0o700), (chats.join("homepip.json"), 0o600), (chats.clone(), 0o700), (transcript.clone(), 0o600)] {
        mode(&f, 0);
        let kept = passed_on(&photo(root));
        mode(&f, open);
        assert!(kept, "{} can't be read", f.display());
    }
    std::fs::write(chats.join("broken.json"), "{ \"id\": ").unwrap();
    assert!(passed_on(&photo(root)), "a damaged chat file");
    std::fs::remove_file(chats.join("broken.json")).unwrap();
    assert!(!passed_on(&photo(root)));

    // What else still shows a photo: a ticket whose transcript Claude cleaned up (its chat comes from the run log), a
    // schedule, a job, an automation, a visiting teammate's message or answer, a huddle.
    let mut kept: Vec<(&str, bool)> = Vec::new();
    let said_in = |name: &str| format!("{}\n", json!({ "text": link(name) }));
    let patch = |id: &str, p: serde_json::Value| {
        t.patch("b", id, p.as_object().unwrap().clone()).unwrap();
    };
    let cleaned = |title: &str, p: serde_json::Value, name: &str| {
        let id = ticket(&t, title, "");
        patch(&id, p);
        let log = t.ticket_dir("b", &id).join("activity.jsonl");
        std::fs::write(&log, said_in(name)).unwrap();
        log
    };
    let gzip = |f: &Path| assert!(std::process::Command::new("gzip").arg(f).status().unwrap().success());
    let gz = |f: &Path| f.with_extension("jsonl.gz");
    let started = |sid: &str| json!({ "sessionId": sid, "sessionStarted": true });

    let p = photo(root);
    let plain_log = cleaned("Cleaned up", started("s-cleaned-1"), &p);
    kept.push(("a run log, plain", passed_on(&p)));
    let p = photo(root);
    let zipped = cleaned("Cleaned up, compressed", started("s-cleaned-2"), &p);
    gzip(&zipped);
    kept.push(("a run log, compressed", passed_on(&p)));
    let p = photo(root);
    gzip(&cleaned("Lost, compressed", json!({ "earlierSessions": [{ "sessionId": "s-cleaned-3", "lost": true }] }), &p));
    kept.push(("a lost chat's run log, compressed", passed_on(&p)));
    let p = photo(root);
    let id = ticket(&t, "Only its earlier chat cleaned up", "");
    chat(&t, &projects, &id, "{}\n");
    patch(&id, json!({ "earlierSessions": [{ "sessionId": "s-cleaned-4" }] }));
    std::fs::write(t.ticket_dir("b", &id).join("activity.jsonl"), said_in(&p)).unwrap();
    kept.push(("an earlier chat's run log", passed_on(&p)));
    let p = photo(root);
    cleaned("No session noted any more", json!({}), &p);
    kept.push(("the run log of a ticket without its session's id", passed_on(&p)));

    let other = root.join("profiles/other");
    for (what, file) in [
        ("a schedule", "schedules/aaaaaaaa.json"),
        ("a waiting job", "jobs/bbbbbbbb.json"),
        ("an automation", "loops/cccccccc.json"),
        ("a huddle", "huddles/h_dddddddd.json"),
        ("a huddle's message", "huddles/h_dddddddd.messages.jsonl"),
    ] {
        let p = photo(root);
        let f = other.join(file);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, said_in(&p)).unwrap();
        kept.push((what, passed_on(&p)));
    }
    let p = photo(root);
    let visited = ticket(&t, "Visited", "");
    patch(&visited, json!({ "guestTurns": [{ "id": "g1", "key": "rex", "status": "done", "text": link(&p) }] }));
    kept.push(("a message to a visiting teammate", passed_on(&p)));
    let p = photo(root);
    let answers = t.ticket_dir("b", &visited).join("guest-turns.jsonl");
    std::fs::write(&answers, format!("{}\n", json!({ "id": "g1", "answer": link(&p) }))).unwrap();
    kept.push(("a visiting teammate's answer", passed_on(&p)));

    // Too much to look through (a file with a hole: nothing is written to the disk), a damaged copy, a log or a folder
    // that can't be read.
    std::fs::File::options().write(true).open(&plain_log).unwrap().set_len(201 << 20).unwrap();
    kept.push(("too many logs to look through", passed_on(&photo(root))));
    std::fs::write(&plain_log, "{}\n").unwrap();
    let whole = std::fs::read(gz(&zipped)).unwrap();
    std::fs::write(gz(&zipped), &whole[..whole.len() / 2]).unwrap();
    kept.push(("a damaged compressed log", passed_on(&photo(root))));
    assert!(gz(&zipped).exists(), "looking changes nothing");
    std::fs::write(gz(&zipped), &whole).unwrap();
    for (what, f, open) in [("a log that can't be read", plain_log.clone(), 0o600), ("schedules that can't be read", other.join("schedules"), 0o700)] {
        mode(&f, 0);
        kept.push((what, passed_on(&photo(root))));
        mode(&f, open);
    }
    let lost: Vec<&str> = kept.iter().filter(|(_, k)| !k).map(|(what, _)| *what).collect();
    assert!(lost.is_empty(), "photos lost though still shown by: {lost:#?}");

    // A log from long before the photo can't name it, so it isn't even opened. A schedule's history keeps nothing.
    let days = |n: u64| std::time::SystemTime::now() - Duration::from_secs(n * 86_400);
    std::fs::File::options().write(true).open(&plain_log).unwrap().set_modified(days(3)).unwrap();
    mode(&plain_log, 0);
    let p = photo(root);
    std::fs::write(other.join("schedules/aaaaaaaa.history.jsonl"), said_in(&p)).unwrap();
    assert!(!passed_on(&p), "only the schedule's history names it");
    // Its file came long before that log's last line: the log is opened again.
    let p = photo(root);
    std::fs::File::options().write(true).open(root.join("attachments").join(&p)).unwrap().set_modified(days(9)).unwrap();
    assert!(passed_on(&p), "the log may name an older photo");
    mode(&plain_log, 0o600);

    // While the board stands at a huddle, a schedule and a visitor's answer come to name a photo: looked at again.
    let pipe = other.join("huddles/h_eeeeeeee.messages.jsonl");
    assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    let (planned, told, unused) = (photo(root), photo(root), photo(root));
    let id = ticket(&t, "Three", &[&planned, &told, &unused].map(|n| link(n)).join(" "));
    t.delete("b", &id).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let end = pipe.clone();
    std::thread::spawn(move || tx.send(std::fs::File::options().write(true).open(end).unwrap()));
    let mut gate = rx.recv_timeout(Duration::from_secs(10)).expect("the huddles are read");
    std::fs::remove_file(&pipe).unwrap();
    std::fs::write(other.join("schedules/ffffffff.json"), said_in(&planned)).unwrap();
    std::fs::File::options().append(true).open(&answers).unwrap().write_all(said_in(&told).as_bytes()).unwrap();
    gate.write_all(b"{}").unwrap();
    drop(gate);
    assert!(settle(Duration::from_secs(10)));
    assert!(exists(root, &planned), "a schedule made meanwhile");
    assert!(exists(root, &told), "a visitor's answer meanwhile");
    assert!(!exists(root, &unused));

    // Deleting the ticket that pasted it, with nobody else using it, deletes it as before.
    t.delete("b", &a).unwrap();
    assert!(settle(Duration::from_secs(10)));
    assert!(!exists(root, &a_photo));
}

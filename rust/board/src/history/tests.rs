use super::*;
use crate::{
    core::Services,
    index::{Index, ServicesLive},
};
use std::{fs, io::Write, time::Instant};

const AT: &str = "2026-05-01T12:00:00.000Z";
fn put(root: &Path, path: &str, text: impl AsRef<str>) {
    let file = root.join(path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text.as_ref()).unwrap();
}
fn ticket(root: &Path, id: &str, fields: &str) {
    put(root, &format!("profiles/shop/tickets/{id}/ticket.md"), format!("---\nid: {id}\ntitle: {id}\n{fields}\n---\n"));
}
fn reads(root: &Path) -> Reads {
    crate::provider::install_ais();
    put(root, "profiles/shop/profile.json", r#"{"name":"Shop","slug":"shop","path":"/shop"}"#);
    let index = Index::new(root);
    index.load_all();
    Reads::new(index, Arc::new(ServicesLive::new(root, Services::stand_ins())))
}
fn log(root: &Path, path: &str, rows: Vec<Value>) {
    let mut text = String::from("broken\n");
    for mut r in rows {
        r["at"] = AT.into();
        text.push_str(&format!("{r}\n"));
    }
    put(root, path, text);
}

#[test]
fn merge_equal_times_to_end_and_filter() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    ticket(root, "a", &format!("status: done\nrunCount: 1\ndoneAt: {AT}\nscheduleId: early"));
    ticket(root, "b", &format!("status: review\nrunEndedAt: {AT}\nlookRound: {{bot: pip}}\nscheduleId: lookpip"));
    ticket(root, "manual", &format!("status: done\nrunCount: 0\ndoneAt: {AT}"));
    log(root, "sent-messages.jsonl", (0..13).map(|n| json!({"text":format!("Note {n}"),"id":n,"to":"Pat","bot":"pip"})).collect());
    log(
        root,
        "bots-v1/active/pip/look.activity.jsonl",
        vec![json!({"kind":"did","board":"shop","ticket":"b"}), json!({"kind":"nothing"}), json!({"kind":"did"})],
    );
    put(root, "profiles/shop/schedules/early.json", r#"{"name":"Early"}"#);
    log(
        root,
        "profiles/shop/schedules/early.history.jsonl",
        vec![
            json!({"kind":"fired","ticketId":"a"}),
            json!({"kind":"fired","ticketId":"gone"}),
            json!({"kind":"fired","ticketId":"silent"}),
            json!({"kind":"quiet","ticketId":"silent","summary":"No orders"}),
            json!({"kind":"skipped"}),
            json!({"kind":"edited"}),
            json!({"kind":"error","message":"Cannot start"}),
        ],
    );
    put(root, "profiles/shop/schedules/lookpip.json", r#"{"lookAround":"pip"}"#);
    log(root, "profiles/shop/schedules/lookpip.history.jsonl", vec![json!({"kind":"error"})]);
    put(
        root,
        "dreaming/days/2026-05-01.json",
        json!({"nights":[{"endedAt":AT,"state":"done"},{"endedAt":AT,"state":"failed","error":{"text":"No reply"}}],
        "boards":[{"slug":"shop","name":"Shop","changes":[{"id":"a"},{"id":"b","undoneAt":AT}]}]})
        .to_string(),
    );
    let reads = reads(root);
    let h = History::default();
    let get = |q: &str| {
        let (code, v) = h.answer(&reads, q);
        assert_eq!(code, 200);
        assert_eq!(v["missing"], json!([]));
        v
    };
    let all = get("");
    let rows = list(&all, "rows");
    assert_eq!(rows.len(), 22, "{all}");
    assert!(all["before"].is_null());
    assert!(rows.windows(2).all(|w| s(&w[0], "key") > s(&w[1], "key")));
    let mut paged = vec![];
    let mut q = "limit=3".to_owned();
    loop {
        let v = get(&q);
        paged.extend_from_slice(list(&v, "rows"));
        assert!(paged.len() <= rows.len());
        let Some(next) = v["before"].as_str() else { break };
        q = format!("limit=3&before={next}");
    }
    assert_eq!(paged, rows);
    for (k, n) in [("look", 3), ("scheduled", 4), ("finished", 2), ("learned", 2), ("sent", 13)] {
        let v = get(&format!("kind={k}"));
        assert_eq!(list(&v, "rows").len(), n, "{v}");
        assert!(list(&v, "rows").iter().all(|r| list(r, "kinds").iter().any(|x| x == k)));
    }
    assert_eq!(rows[0]["origin"]["how"], "round");
    assert_eq!(rows[1]["origin"]["name"], "Early");
    assert!(rows.iter().any(|r| r["key"] == "sent:7" && r["message"]["to"] == "Pat" && r["outcome"] == "sent"));
    assert!(rows.iter().any(|r| r["outcome"] == "did"));
    assert!(rows.iter().any(|r| r["learned"] == 1 && r["outcome"] == "learned"));
    assert!(rows.iter().any(|r| r["board"].is_null() && r["outcome"] == "failed" && r["title"] == "No reply" && r["text"] == ""));
    let folds: BTreeSet<_> = rows
        .iter()
        .filter_map(|r| {
            assert_eq!(r.get("fold").is_some(), r["outcome"] == "nothing");
            r["fold"].as_str()
        })
        .collect();
    assert_eq!(folds, BTreeSet::from(["look:pip", "schedule:shop/early"]));
}

#[test]
fn hidden_task_text_outcomes_and_old_tickets() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    ticket(root, "main", "status: in_progress\nmain: true\njobId: noon");
    ticket(root, "task", &format!("status: review\nrunEndedAt: {AT}\ntool: true\nparentId: main\npartOf: main\nteammate: pip\nprovider: codex"));
    put(root, "profiles/shop/tickets/task/comments.jsonl", format!("{}\n", json!({"author":"ai","text":"🍎".repeat(310)})));
    let cases = [
        ("done", "finished"),
        ("failed", "failed"),
        ("needs_input", "asked"),
        ("limit", "limit"),
        ("blocked", "blocked"),
        ("stopped", "stopped"),
    ];
    for (o, _) in cases {
        ticket(root, o, &format!("status: review\noutcome: {o}\nrunEndedAt: {AT}"));
        ticket(root, &format!("old{o}"), &format!("status: done\noutcome: {o}\ndoneAt: {AT}"));
    }
    let reads = reads(root);
    let v = History::default().answer(&reads, "").1;
    let row = |id: &str| list(&v, "rows").iter().find(|r| r["open"]["id"] == id).unwrap();
    assert_eq!(list(&v, "rows").len(), 13);
    for (o, result) in cases {
        assert_eq!(row(o)["outcome"], result);
        assert_eq!(row(&format!("old{o}"))["outcome"], if matches!(o, "failed" | "stopped") { o } else { "finished" });
    }
    let m = row("main");
    assert_eq!(m["via"], json!({"id":"task","title":"task"}));
    assert_eq!(m["origin"], json!({"kind":"job","id":"noon","name":null}));
    assert_eq!(m["who"]["ai"], "codex");
    assert_eq!(m["text"], "🍎".repeat(300));
}

#[test]
fn bad_query_missing_kind_and_append() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    fs::create_dir(root.join("sent-messages.jsonl")).unwrap();
    let path = "bots-v1/active/pip/look.activity.jsonl";
    log(root, path, vec![json!({"kind":"nothing"})]);
    let reads = reads(root);
    let h = History::default();
    for q in ["limit=0", "limit=101", "limit=1.5", "limit=abc", "before=bad", "before=2026-05-01T12:00:00.000Z~sent:x", "kind=wrong"] {
        assert_eq!(h.answer(&reads, q).0, 400);
    }
    let v = h.answer(&reads, "").1;
    assert_eq!(v["missing"], json!(["sent"]));
    assert_eq!(list(&v, "rows").len(), 1);
    let mut file = fs::OpenOptions::new().append(true).open(root.join(path)).unwrap();
    writeln!(file, "{}", json!({"at":"2026-05-02T11:00:00+01:00","kind":"did"})).unwrap();
    let v = h.answer(&reads, "kind=look").1;
    assert_eq!(v["missing"], json!([]));
    assert_eq!(list(&v, "rows").len(), 2);
    assert_eq!(v["rows"][0]["at"], "2026-05-02T10:00:00.000Z");
}

#[test]
#[ignore = "large trial folder, run explicitly with --ignored"]
fn large_folder() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut sent = io::BufWriter::new(fs::File::create(root.join("sent-messages.jsonl")).unwrap());
    for n in 0..10000 {
        let at = iso(1700000000000. + n as f64 * 1000.);
        ticket(root, &format!("t_{n}"), &format!("status: done\nrunEndedAt: {at}"));
        writeln!(sent, "{}", json!({"at":at,"id":n,"text":"An order is ready"})).unwrap();
    }
    sent.flush().unwrap();
    let reads = reads(root);
    let h = History::default();
    let start = Instant::now();
    h.warm(&reads);
    eprintln!("history startup {:?}", start.elapsed());
    for q in ["", "before=2023-11-14T22:21:40.000Z~ticket:shop/t_500"] {
        let start = Instant::now();
        let v = h.answer(&reads, q).1;
        eprintln!("page {q:?} {:?}", start.elapsed());
        assert_eq!(list(&v, "rows").len(), 30);
        assert_eq!(v["missing"], json!([]));
        assert_eq!(v["rows"][0]["at"], iso(if q.is_empty() { 1700009999000. } else { 1700000500000. }));
    }
}

#[test]
fn two_dreams_and_an_undo() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let files = crate::dreaming::store::Files::new(root);
    let mut day = json!({"date":"2026-05-01","nights":[{"state":"done","at":AT},{"state":"done","at":"2026-05-01T17:00:00.000Z"}],
        "boards":[{"slug":"shop","name":"Shop","changes":[{"id":"first"},{"id":"last"}]}]});
    files.save("days/2026-05-01.json", &day).unwrap();
    files.save("nights/2026-05-01-1.json", &json!({"parts":[{"agreed":["first"]}]})).unwrap();
    let reads = reads(root);
    let h = History::default();
    let v = h.answer(&reads, "kind=learned").1;
    assert_eq!(list(&v, "rows").len(), 2);
    assert_eq!(v["rows"][0]["key"], "dream:2026-05-01/2/shop");
    day["boards"][0]["changes"][1]["undoneAt"] = AT.into();
    files.save("days/2026-05-01.json", &day).unwrap();
    let v = h.answer(&reads, "kind=learned").1;
    assert_eq!(list(&v, "rows").len(), 1);
    assert_eq!(v["rows"][0]["key"], "dream:2026-05-01/1/shop");
}

#[test]
fn deleted_ticket_leaves_schedule_line_and_live_work_has_an_owner() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    ticket(root, "order", &format!("status: done\nrunEndedAt: {AT}\nscheduleId: early\nprovider: codex"));
    log(root, "profiles/shop/schedules/early.history.jsonl", vec![json!({"kind":"fired","ticketId":"order"})]);
    let reads = reads(root);
    let h = History::default();
    let guard = crate::activity::start_by(crate::activity::Kind::Run, "shop", Some("order"), None, Some("pip"), None);
    let menu = reads.activity().1;
    let item = list(&menu, "items").iter().find(|r| r["id"] == "order").unwrap();
    assert_eq!(item["who"], json!({"bot":"pip","name":"pip","ai":"codex"}));
    drop(guard);
    let v = h.answer(&reads, "").1;
    assert_eq!(list(&v, "rows").len(), 1);
    assert_eq!(v["rows"][0]["key"], "ticket:shop/order");
    reads.index.saved("shop", "order", None);
    let v = h.answer(&reads, "").1;
    assert_eq!(list(&v, "rows").len(), 1);
    assert_eq!(v["rows"][0]["key"], "schedule:shop/early/7");
}

#[test]
fn fix_conversation_owner_for_old_work_and_sent_messages() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    ticket(root, "old", &format!("status: done\nrunEndedAt: {AT}\nsessionStarted: true"));
    ticket(root, "new", &format!("status: done\nrunEndedAt: {AT}\nconversationProvider: codex\nprovider: claude"));
    log(root, "sent-messages.jsonl", vec![json!({"board":"shop","ticketId":"old","text":"Hello"})]);
    let reads = reads(root);
    put(root, "profiles/shop/profile.json", r#"{"name":"Shop","slug":"shop","path":"/shop","provider":"codex"}"#);
    let v = History::default().answer(&reads, "").1;
    let rows = list(&v, "rows");
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["who"], json!({"bot":null,"name":null,"ai":"claude"}));
    assert_eq!(rows[1]["who"]["ai"], "codex");
    assert_eq!(rows[2]["who"], rows[0]["who"]);
}

#[test]
fn fix_schedule_without_teammate() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let reads = reads(root);
    put(root, "profiles/shop/profile.json", r#"{"name":"Shop","slug":"shop","path":"/shop","provider":"codex"}"#);
    put(root, "profiles/shop/schedules/check.json", r#"{"name":"Orders"}"#);
    log(root, "profiles/shop/schedules/check.history.jsonl", vec![json!({"kind":"error","message":"Offline"})]);
    let v = History::default().answer(&reads, "kind=scheduled").1;
    assert_eq!(v["rows"][0]["who"], json!({"bot":null,"name":null,"ai":"codex"}));
}

#[test]
fn fix_fired_without_ticket() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    log(
        root,
        "profiles/shop/schedules/check.history.jsonl",
        vec![json!({"kind":"fired","ticketId":"gone"}), json!({"kind":"fired","ticketId":"other","note":"Check orders"})],
    );
    let v = History::default().answer(&reads(root), "").1;
    assert_eq!(list(&v, "rows").len(), 2);
    for r in list(&v, "rows") {
        assert_eq!(r["outcome"], "did");
    }
    assert_eq!(
        list(&v, "rows").iter().map(|r| s(r, "text")).collect::<BTreeSet<_>>(),
        BTreeSet::from(["Check orders", "Its ticket was deleted."])
    );
}

#[test]
fn fix_dream_titles_ignore_undo() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    put(
        root,
        "dreaming/days/2026-05-01.json",
        json!({"nights":[{"at":AT,"state":"done"}],"boards":[
        {"slug":"shop","changes":[{"title":"Old","undoneAt":AT},{"title":"Orders"},{"title":"Returns"},{"title":"Hours"}]},
        {"slug":"cafe","changes":[{"title":"Tea"}]}]})
        .to_string(),
    );
    let v = History::default().answer(&reads(root), "").1;
    let rows = list(&v, "rows");
    assert_eq!(rows[0]["title"], "Orders");
    assert_eq!(rows[0]["text"], "And: Returns; Hours");
    assert_eq!(rows[0]["learned"], 3);
    assert_eq!(rows[1]["title"], "Tea");
    assert_eq!(rows[1]["text"], "");
}

#[test]
fn fix_current_teammate_without_a_board() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let bot = "a".repeat(32);
    put(root, "bots-v1/active/backup/scope.json", r#"{"rows":[],"settings":{},"overrides":{}}"#);
    put(
        root,
        "bots-v1/active/index.json",
        json!({"version":1,"revision":1,"enabled":true,"upgraded":true,
        "bots":[{"id":bot,"profile":{"name":"pip","label":"Pip","does":"","agent":{"provider":"claude"}},"origin":"claude"}]})
        .to_string(),
    );
    log(root, &format!("bots-v1/active/{bot}/look.activity.jsonl"), vec![json!({"kind":"nothing"})]);
    let reads = reads(root);
    reads.index.set_team(Arc::new(crate::team::Team::for_daemon(root)));
    assert_eq!(reads.index.people("shop").handle_of(&bot), Some("pip"));
    let v = History::default().answer(&reads, "kind=look").1;
    assert_eq!(v["rows"][0]["who"], json!({"bot":bot,"name":"pip","ai":"claude"}));
}

#[test]
fn unfinished_round_opens_existing_card_or_stays_here() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    ticket(root, "order", "status: in_progress");
    ticket(root, "main", "status: in_progress\nmain: true");
    ticket(root, "task", "status: in_progress\ntool: true\nparentId: main\npartOf: main");
    log(root, "bots-v1/active/pip/look.activity.jsonl", vec![
        json!({"kind":"did","board":"shop","ticket":"order","title":"Order"}),
        json!({"kind":"did","board":"shop","ticket":"task","title":"Task"}),
        json!({"kind":"did","board":"shop","ticket":"gone","title":"Deleted"}),
        json!({"kind":"did","title":"No ticket"}),
    ]);
    let v = History::default().answer(&reads(root), "kind=look").1;
    let open = |title: &str| list(&v, "rows").iter().find(|r| r["title"] == title).unwrap()["open"].clone();
    assert_eq!(open("Order"), json!({"to":"ticket","board":"shop","id":"order"}));
    assert_eq!(open("Task"), json!({"to":"ticket","board":"shop","id":"main"}));
    assert_eq!(open("Deleted"), json!({"to":"here"}));
    assert_eq!(open("No ticket"), json!({"to":"here"}));
}

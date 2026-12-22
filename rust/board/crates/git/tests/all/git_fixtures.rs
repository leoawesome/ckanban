//! The R6 port gives Bun's answers (tests/fixtures/git.json; `UPDATE_RUST_FIXTURES=1` records new ones, see `fixture_update`): diff
//! parsing, PR status, merge blocks and messages, a ticket's PR list, slugs, download headers, markdown titles, setup
//! blocks, setup detection's profile fields and the file name order. Compared as JSON text, so key order counts.

use std::collections::HashMap;

use ckanban_board_git::git::{diff, files, landing, pr, setup, share};
use serde_json::Value;

use crate::fixture_update::{record, updating};

fn fixtures() -> Value {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/git.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

/// The answer at `pointer` of the table is `got`, compared as JSON text; with `UPDATE_RUST_FIXTURES=1` a new one is recorded.
fn check(f: &Value, pointer: &str, got: Value) {
    let want = f.pointer(pointer).unwrap_or(&Value::Null);
    if got.to_string() != want.to_string() && updating() {
        return record("git.json", pointer, &got);
    }
    assert_eq!(got.to_string(), want.to_string(), "{pointer}");
}

fn arr<'a>(f: &'a Value, k: &str) -> impl Iterator<Item = (usize, &'a Value)> {
    f[k].as_array().unwrap().iter().enumerate()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

#[test]
fn parse_diff() {
    let f = fixtures();
    for (i, c) in arr(&f, "parseDiff") {
        let got: Vec<Value> = diff::parse_diff(s(&c["in"])).iter().map(diff::DiffFile::to_json).collect();
        check(&f, &format!("/parseDiff/{i}/out"), Value::Array(got));
    }
}

#[test]
fn pr_status_blocks_and_messages() {
    let f = fixtures();
    for (i, c) in arr(&f, "parsePrStatus") {
        let got = pr::parse_pr_status(s(&c["url"]), &c["raw"], s(&c["now"]));
        check(&f, &format!("/parsePrStatus/{i}/mergeBlock"), Value::from(pr::merge_block(Some(&got))));
        check(&f, &format!("/parsePrStatus/{i}/out"), got);
    }
    check(&f, "/mergeBlockNull", Value::from(pr::merge_block(None)));
    for (i, c) in arr(&f, "failureMessage") {
        let logs: Vec<pr::CheckLog> = arr(c, "logs")
            .map(|(_, l)| pr::CheckLog { name: s(&l["name"]).into(), log: l["log"].as_str().map(str::to_string), url: l["url"].as_str().map(str::to_string) })
            .collect();
        check(&f, &format!("/failureMessage/{i}/out"), pr::failure_message(&c["pr"], &logs).into());
    }
    for (i, c) in arr(&f, "conflictMessage") {
        check(&f, &format!("/conflictMessage/{i}/out"), pr::conflict_message(&c["pr"], s(&c["base"])).into());
    }
    for (i, c) in arr(&f, "tail") {
        check(&f, &format!("/tail/{i}/out"), pr::tail(s(&c["log"]), c["max"].as_u64().unwrap() as usize).into());
    }
}

#[test]
fn ticket_prs() {
    let f = fixtures();
    for (i, c) in arr(&f, "prs") {
        let t = &c["ticket"];
        check(&f, &format!("/prs/{i}/ticketPrs"), Value::Array(pr::ticket_prs(t)));
        check(&f, &format!("/prs/{i}/addPrs"), Value::Object(pr::add_prs(t, &["b".into(), "c".into(), "c".into()])));
        let seen = HashMap::from([
            ("b".to_string(), pr::Seen { state: "CLOSED".into(), base: Some("dev".into()) }),
            ("u1".to_string(), pr::Seen { state: "MERGED".into(), base: None }),
        ]);
        check(&f, &format!("/prs/{i}/updatePrs"), Value::Object(pr::update_prs(t, &seen)));
    }
}

#[test]
fn names_titles_and_slugs() {
    let f = fixtures();
    for (i, c) in arr(&f, "attachmentHeader") {
        check(&f, &format!("/attachmentHeader/{i}/out"), share::attachment_header(s(&c["name"])).into());
    }
    for (i, c) in arr(&f, "markdownTitle") {
        check(&f, &format!("/markdownTitle/{i}/out"), share::markdown_title(s(&c["md"]), s(&c["file"])).into());
    }
    for (i, c) in arr(&f, "slugify") {
        check(&f, &format!("/slugify/{i}/out"), landing::slugify(s(&c["title"])).into());
    }
    for (i, c) in arr(&f, "localeSort") {
        let mut names: Vec<&str> = arr(c, "names").map(|(_, v)| s(v)).collect();
        names.sort_by(|a, b| files::locale_cmp(a, b));
        check(&f, &format!("/localeSort/{i}/out"), names.into());
    }
}

#[test]
fn setup_text_and_detection() {
    let f = fixtures();
    for (i, c) in arr(&f, "tailLines") {
        check(&f, &format!("/tailLines/{i}/out"), setup::tail_lines(s(&c["text"]), c["n"].as_u64().unwrap() as usize).into());
    }
    for (i, c) in arr(&f, "setupBlock") {
        let block = setup::setup_block(&c["result"]);
        let wrapped = format!("before\n{block}\nafter");
        check(&f, &format!("/setupBlock/{i}/block"), block.into());
        check(&f, &format!("/setupBlock/{i}/parsed"), setup::parse_setup_block(&wrapped).unwrap());
    }
    for (i, c) in arr(&f, "withBoardText") {
        check(&f, &format!("/withBoardText/{i}/out"), setup::with_board_text(s(&c["prompt"]), s(&c["text"]), s(&c["note"])).into());
    }
    for (i, c) in arr(&f, "applyDetection") {
        check(&f, &format!("/applyDetection/{i}/out"), setup::apply_detection(&c["profile"], &c["detected"], c["overwrite"].as_bool().unwrap()));
    }
}

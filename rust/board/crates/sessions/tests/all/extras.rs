//! R12 parity: every case of the extras fixture table (`tests/fixtures/extras.json`, first written by
//! Bun; `UPDATE_RUST_FIXTURES=1` records new ones, see `fixture_update`) gives Bun's answer in Rust, as the same JSON text.

use std::sync::Arc;

use ckanban_board_sessions::extras::learn::{self, Corrections, Learned};
use ckanban_board_sessions::extras::linker::{self, LinkTicket};
use ckanban_board_sessions::extras::recall::{self, RecallQuery, RecallRow, RecallTicket};
use ckanban_board_sessions::extras::{clean, lessons, mockups, usage};
use ckanban_board_sessions::team::notes::Note;
use ckanban_core::datafile::{to_text, Layout};
use serde_json::{json, Map, Value};

use crate::fixture_update::{record, updating};

fn st(v: &Value) -> String {
    v.as_str().unwrap_or("").to_string()
}
fn opt(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(String::from)
}
fn map(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}
fn arr(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}
fn strs(v: &Value) -> Vec<String> {
    arr(v).iter().map(st).collect()
}
fn note(v: &Value) -> Note {
    Note { text: st(&v["text"]), by: st(&v["by"]), date: v["date"].as_str().map(String::from), huddle: v["huddle"].as_str().map(String::from), replies: v["replies"].as_bool(), ..Default::default() }
}
fn notes(v: &Value) -> Vec<Note> {
    arr(v).iter().map(note).collect()
}
fn corrections(v: &Value) -> Corrections {
    Corrections {
        messages: arr(&v["messages"]),
        reopened: v["reopened"].as_bool().unwrap_or(false),
    }
}
fn corrections_json(c: &Corrections) -> Value {
    json!({ "messages": c.messages, "reopened": c.reopened })
}
fn learned(v: &Value) -> Learned {
    Learned { text: st(&v["text"]), r#match: opt(&v["match"]), standing: opt(&v["standing"]), evidence: st(&v["evidence"]), mistake: st(&v["mistake"]), replies: v["replies"].as_bool(), fact: None }
}
fn link_ticket(v: &Value) -> LinkTicket {
    LinkTicket {
        id: st(&v["id"]),
        title: st(&v["title"]),
        body: st(&v["body"]),
        status: st(&v["status"]),
        updated_at: st(&v["updatedAt"]),
        part_of: opt(&v["partOf"]),
        part_of_chat: v["partOfVia"].as_str() == Some("chat"),
        parent_id: opt(&v["parentId"]),
    }
}
fn rows(v: &Value) -> Vec<RecallRow> {
    arr(v).iter().map(|r| RecallRow { ticket: RecallTicket::of(&map(&r["ticket"])), summary: r["summary"].as_str().map(String::from) }).collect()
}
fn notes_json(ns: &[Note]) -> Value {
    serde_json::to_value(ns).unwrap()
}
fn run(f: &str, a: &[Value]) -> Value {
    let n = |i: usize| a.get(i).cloned().unwrap_or(Value::Null);
    match f {
        "correctionKeys" => json!(learn::correction_keys(&corrections(&a[0]))),
        "newCorrections" => corrections_json(&learn::new_corrections(&corrections(&a[0]), &strs(&a[1]))),
        "ticketKey" => {
            let chain: Vec<(String, Option<String>)> = arr(&a[2]).iter().map(|t| (st(&t["id"]), opt(&t["madeFrom"]))).collect();
            json!(learn::ticket_key(&st(&a[0]), &st(&a[1]["id"]), a[1]["madeFrom"].as_str(), &chain))
        }
        "shortlist" => json!(learn::shortlist(&a[0], &st(&a[1]), &a[2], &st(&a[3]), a[4].as_u64().unwrap() as usize).iter().map(|c| c["id"].clone()).collect::<Vec<_>>()),
        "shouldPromote" => json!(learn::should_promote(&a[0])),
        "addToPile" => {
            let mut pile = a[0].clone();
            let o = &a[2];
            let mut k = 0;
            let mut id = || {
                k += 1;
                format!("c{k}")
            };
            let i = learn::add_to_pile(&mut pile, &learned(&a[1]), &st(&o["kind"]), &o["dest"], &o["source"], o["userText"].as_str(), &mut id);
            let id = learn::candidates(&pile)[i]["id"].clone();
            json!({ "pile": pile, "id": id })
        }
        "prune" => {
            let mut pile = a[0].clone();
            learn::prune(&mut pile, a[1].as_f64().unwrap(), a[2].as_u64().unwrap() as usize);
            pile
        }
        "serializeRules" => json!(learn::serialize_rules(&notes(&a[0]))),
        "shiftNotes" => notes_json(&learn::shift_notes(&notes(&a[0]), a[1].as_str(), a[2].as_str())),
        "parseLearned" => {
            let o = n(2);
            let max = o["max"].as_u64().unwrap_or(3) as usize;
            let keep = o["keepEmpty"].as_bool().unwrap_or(false);
            learn::parse_learned(&st(&a[0]), &strs(&a[1]), max, keep).map_or(Value::Null, |v| json!(v.iter().map(Learned::to_json).collect::<Vec<_>>()))
        }
        "pileText" => json!(learn::pile_text(&arr(&a[0]))),
        "huddleLearnPrompt" => {
            let ls: Vec<(String, String)> = arr(&a[1]).iter().map(|l| (st(&l["text"]), st(&l["evidence"]))).collect();
            json!(learn::huddle_learn_prompt(&ls, &arr(&a[2])))
        }
        "texts" => json!({
            "learn": *learn::LEARN_SYSTEM, "huddle": *learn::HUDDLE_LEARN_SYSTEM, "clean": *clean::SYSTEM,
            "suggest": linker::SUGGEST_SYSTEM, "find": linker::FIND_SYSTEM,
        }),
        "corrections" => corrections_json(&lessons::corrections(&map(&a[0]), &arr(&a[1]))),
        "lessonsPrompt" => {
            let i = &a[0];
            json!(lessons::lessons_prompt(&map(&i["ticket"]), &arr(&i["entries"]), &corrections(&i["corrections"]), &strs(&i["existing"])))
        }
        "lessonBullets" => json!(lessons::lesson_bullets(&st(&a[0]))),
        "transcript" => json!(lessons::transcript(&arr(&a[0]))),
        "candidates" => {
            let ts = arr(&a[0]).iter().map(link_ticket).collect();
            json!(linker::candidates(ts, a[1].as_f64().unwrap()).iter().map(|t| t.id.clone()).collect::<Vec<_>>())
        }
        "suggestPrompt" => json!(linker::suggest_prompt(&link_ticket(&a[0]), &arr(&a[1]).iter().map(link_ticket).collect::<Vec<_>>())),
        "parseSuggestion" => linker::parse_suggestion(&st(&a[0]), &strs(&a[1])).map_or(Value::Null, |(id, reason)| json!({ "id": id, "reason": reason })),
        "findPrompt" => json!(linker::find_prompt(&arr(&a[0]).iter().map(link_ticket).collect::<Vec<_>>())),
        "parseFound" => linker::parse_found(&st(&a[0]), &arr(&a[1]).iter().map(link_ticket).collect::<Vec<_>>()).map_or(Value::Null, Value::Array),
        "words" => json!(recall::words(&st(&a[0]))),
        "recallBlock" => json!(recall::recall_block(&RecallQuery::of(&map(&a[0])), &rows(&a[1]))),
        "pickRelated" => json!(recall::pick_related(&RecallQuery::of(&map(&a[0])), &rows(&a[1])).iter().map(|r| r.ticket.id.clone()).collect::<Vec<_>>()),
        "extractMockups" => json!(mockups::extract_mockups(&st(&a[0])).iter().map(|m| json!({ "name": m.name, "html": m.html })).collect::<Vec<_>>()),
        "ticketRuns" => json!(usage::ticket_runs(&arr(&a[0])).iter().map(|r| r.to_json()).collect::<Vec<_>>()),
        "huddleUsage" => {
            let input: Vec<(String, Arc<Value>, Option<String>)> = arr(&a[0]).iter().map(|x| (st(&x["board"]), Arc::new(x["huddle"].clone()), x["title"].as_str().map(String::from))).collect();
            usage::huddle_usage(&input)
        }
        "teammateSpend" => {
            let hs: Vec<Arc<Value>> = arr(&a[0]).into_iter().map(Arc::new).collect();
            usage::teammate_spend(&hs, &st(&a[1]))
        }
        other => panic!("no case for {other}"),
    }
}

fn text(v: &Value) -> String {
    to_text(&ckanban_core::jsnum::normalize(v.clone()), Layout::Compact)
}

#[test]
fn extras_match_bun() {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/extras.json")).unwrap();
    let cases: Vec<Value> = serde_json::from_str(&raw).unwrap();
    let mut bad = Vec::new();
    for (i, c) in cases.iter().enumerate() {
        let f = c["fn"].as_str().unwrap();
        let got = run(f, c["args"].as_array().unwrap());
        let (want, have) = (text(&c["json"]), text(&got));
        if want != have && updating() {
            record("extras.json", &format!("/{i}/json"), &ckanban_core::jsnum::normalize(got));
        } else if want != have {
            bad.push(format!("#{i} {f}\n  bun:  {want}\n  rust: {have}"));
        }
    }
    assert!(bad.is_empty(), "{} of {} cases differ:\n{}", bad.len(), cases.len(), bad.join("\n"));
}

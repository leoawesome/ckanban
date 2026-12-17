//! A receipt is display data only. Never replay a command from disk.
//! Hide the answer in the accepting daemon, including during shutdown.
//! The next process sees the same stable entry on every read.
use serde_json::{Value, json};
use parking_lot::Mutex;
use std::path::Path;
use ckanban_core::{datafile, time};

static PENDING: Mutex<Option<String>> = Mutex::new(None);

pub fn record(path: &Path, id: &str, text: &str) -> std::io::Result<()> {
    let mut entries = read(path);
    let at = time::iso(time::now_ms());
    entries.push(json!({"uuid":format!("request-{id}"),"role":"user","text":text,"at":at}));
    entries.push(json!({"uuid":id,"role":"assistant","kind":"board","text":"The board restarted and is back online.","at":at}));
    // Keep the latest 32 exchanges. Replay protection is separate and never ages out.
    entries.drain(..entries.len().saturating_sub(64));
    // The restart reservation serializes writers. Hide the answer before
    // publishing the file and roll back before releasing a failed reservation.
    *PENDING.lock() = Some(id.to_owned());
    let result = datafile::write_json(path, &Value::Array(entries), datafile::formats::PROFILE);
    if result.is_err() {
        *PENDING.lock() = None;
    }
    result
}

fn read(path: &Path) -> Vec<Value> {
    match datafile::read_json(path) {
        Ok(Some(Value::Array(v))) => v,
        _ => vec![],
    }
}

pub fn merge(path: &Path, entries: &mut Vec<Value>) -> usize {
    let mut added = 0;
    let receipts = read(path);
    let pending = PENDING.lock().clone();
    for item in receipts {
        if pending.as_ref().is_some_and(|id| item["uuid"] == *id) { continue; }
        let pos = entries.partition_point(|e| e["at"].as_str() <= item["at"].as_str());
        entries.insert(pos, item);
        added += 1;
    }
    added
}

#[test]
fn failed_receipt_does_not_expose_the_next_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    assert!(record(dir.path(), "failed", "Force restart").is_err());
    let other = dir.path().join("other.json");
    record(&other, "accepted", "Force restart").unwrap();
    let mut visible = vec![];
    merge(&other, &mut visible);
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0]["uuid"], "request-accepted");
    assert_eq!(read(&other)[1]["uuid"], "accepted");
}

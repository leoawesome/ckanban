//! What an automation keeps and tells when it breaks (the whole path is in `test/contract/automation-alerts.test.ts`).

use serde_json::{Value, json};

use super::files::Obj;
use super::runs_on_tests::board_with;

const KEY: &str = "s3cret-value";

fn input(v: Value) -> Obj {
    v.as_object().cloned().unwrap()
}

/// The look at an item (Ask your teammate first) can fail with a text that holds a saved key.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_key_in_an_error_after_the_check_is_masked() {
    let b = board_with("refused for s3cret-value", |t| t.replace(KEY, "***"));
    let s = b.s.clone();
    let l = tokio::task::spawn_blocking(move || {
        let made = s.create_loop("b", &input(json!({ "name": "Orders", "script": "cat items 2>/dev/null; true", "askClaude": { "on": true, "prompt": "x" } }))).unwrap();
        let id = made["id"].as_str().unwrap().to_string();
        s.check_now("b", &id).unwrap();
        std::fs::write(b.d.path().join("project/items"), "{\"id\":\"1\",\"title\":\"One\"}\n").unwrap();
        s.check_now("b", &id).unwrap()
    })
    .await
    .unwrap();
    assert_eq!(l["lastError"], json!("The look at the item failed: refused for ***"));
}

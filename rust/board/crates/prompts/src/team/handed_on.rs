//! What a deletion handed to somebody whose own deletion handed it on (the default, a job, a schedule): Undo of the
//! first one takes it from whoever has it at the end, and the deletions in between no longer say anything about it. So
//! undoing several in any order gives each thing back to who had it first.
//!
//! An entry is `{board, key | id, was, now}`, one value before and after. Plain helpers, no files.

use serde_json::Value;

fn same(a: &Value, b: &Value) -> bool {
    ["board", "key", "id"].iter().all(|k| a[*k] == b[*k])
}

/// The value that stands now for entry `e` if nobody changed it since: its own `now`, or what the last of the `later`
/// deletions (their lists of entries, oldest first) that handed it on made of it. Those entries are taken out. A later
/// one that found another value (the user's pick) ends the chain. Again after a stop: `e["now"]`, nothing changed.
pub fn take_out<'a>(e: &Value, later: impl Iterator<Item = &'a mut Value>) -> Value {
    let mut now = e["now"].clone();
    for list in later.filter_map(Value::as_array_mut) {
        let Some(i) = list.iter().position(|x| same(x, e)) else { continue };
        if list[i]["was"] != now {
            break;
        }
        now = list.remove(i)["now"].clone();
    }
    now
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn e(was: Option<&str>, now: &str) -> Value {
        json!({ "board": null, "key": "default", "was": was, "now": now })
    }

    #[test]
    fn follows_the_chain_to_its_end() {
        let other = json!({ "board": "a", "key": "default", "was": "b", "now": "x" });
        let mut later = [json!([other, e(Some("b"), "c")]), json!([]), json!([e(Some("c"), "d")])];
        assert_eq!(take_out(&e(None, "b"), later.iter_mut()), "d");
        assert_eq!(later, [json!([other]), json!([]), json!([])]);
        // The board stopped before all of it was written down.
        assert_eq!(take_out(&e(None, "b"), later.iter_mut()), "b");
    }

    #[test]
    fn a_pick_the_user_made_ends_it() {
        let mut later = [json!([e(Some("mine"), "c")]), json!([e(Some("b"), "d")])];
        let was = later.clone();
        assert_eq!(take_out(&e(Some("a"), "b"), later.iter_mut()), "b");
        assert_eq!(later, was);
    }
}

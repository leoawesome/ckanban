//! What the user can answer without opening the ticket (the Chat page's `answer`): the open questions form with every
//! question and choice, or a box for words when the ticket asked in words, or stopped and goes on after a reply. All of
//! it is in memory. A message that waits for Send, a key, a connection or a card has no answer here: those need the ticket.

use serde_json::{Value, json};

use super::attention::form_waiting;
use super::family::form_closed;
use super::store::BoardList;
use super::ticket::Tk;
use super::view::recovery_for;
use crate::tickets::send_cards;

/// Which question an answer is for: the open form's id, else the reply it asked in. Null once a message is on its way.
/// The page sends it back with the answer (`answers` of `POST .../chat`), so an older question is never answered.
pub fn question_id(t: &Tk, s: Option<&Value>, running: bool) -> Option<String> {
    if running || t.status == "done" || t.get("queued").and_then(Value::as_array).is_some_and(|q| !q.is_empty()) {
        return None;
    }
    if form_waiting(t, s).is_some() {
        return s?.get("openFormId")?.as_str().map(str::to_string);
    }
    let said = s.and_then(|s| s.get("lastMessage")?.get("at")?.as_str()).unwrap_or("");
    Some(format!("words:{said}/{}", t.s("runEndedAt").unwrap_or("")))
}

/// Where the page keeps the form's picks: the first of the forms asked one after another without an answer
/// (`formStates` in `web/src/features/ticket/questionForms.ts`). One the user closed ends such a row.
fn form_key(t: &Tk, s: &Value) -> Option<String> {
    let id = s.get("openFormId")?.as_str()?;
    let Some(row) = s.get("openFormRow").and_then(Value::as_array) else { return Some(id.into()) };
    let closed = |f: &str| t.get("closedForms").and_then(|c| c.get(f)).and_then(|c| c.get("sessionId")).and_then(Value::as_str).is_some_and(|x| Some(x) == t.s("sessionId"));
    let ids: Vec<&str> = row.iter().filter_map(Value::as_str).collect();
    let from = ids.iter().rposition(|f| closed(f)).map_or(0, |i| i + 1);
    Some(ids.get(from).copied().unwrap_or(id).into())
}

/// `{ticketId, id, form}` or null. `attention`: the ticket's own; a task's question is answered in the task's chat.
pub fn answer_of(list: &BoardList, t: &Tk, attention: &Value, session: &dyn Fn(&Tk) -> Option<Value>, running: &dyn Fn(&str) -> bool) -> Value {
    let s = |k: &str| attention.get(k).and_then(Value::as_str);
    let step = s("stepId").and_then(|id| list.get(id));
    // Another task waits for something, and the ticket's words tell of that one.
    if step.is_none() && s("step").is_some() {
        return Value::Null;
    }
    let to: &Tk = step.map(|x| &**x).unwrap_or(t);
    let own = session(to);
    let waits = form_waiting(to, own.as_ref());
    let asks = s("kind") == Some("questions");
    let form = asks && waits.is_some() && (step.is_some() || waits.as_deref() == s("label"));
    let words = match (step, s("kind"), s("label")) {
        _ if waits.is_some() => false,
        (Some(x), Some("questions"), _) => x.with_you(),
        (None, Some("reply"), _) | (None, Some("questions"), Some("Needs your answer")) | (None, Some("blocked"), Some("Blocked")) => true,
        (None, Some("failed"), Some("Run failed")) => recovery_for(t.s("error")).is_null() && !t.s("error").is_some_and(|e| e.starts_with("corrupt")),
        _ => false,
    };
    if !form && !words || send_cards::waiting_key(&to.json).is_some() || step.is_some() && !form && super::attention::box_waiting(to, own.as_ref()).is_some() {
        return Value::Null;
    }
    let Some(id) = question_id(to, own.as_ref(), running(&to.id)) else { return Value::Null };
    let form = match own.as_ref().filter(|_| form) {
        Some(o) => json!({ "key": form_key(to, o), "questions": o.get("openForm") }),
        None => Value::Null,
    };
    json!({ "ticketId": to.id, "id": id, "form": form })
}

/// The open form in words, for an AI that tells the user what is asked: every question with its choices. None without one.
pub fn form_text(t: &Tk, s: Option<&Value>) -> Option<String> {
    if t.status == "done" || form_closed(t, s) {
        return None;
    }
    let form = s?.get("openForm")?.as_array().filter(|f| !f.is_empty())?;
    let str = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let yes = |v: &Value, k: &str| v.get(k) == Some(&Value::Bool(true));
    let mut out = vec![format!("Open question form, waiting for the user ({} question{}):", form.len(), if form.len() == 1 { "" } else { "s" })];
    for (n, q) in form.iter().enumerate() {
        out.push(format!("{}. {}{}", n + 1, str(q, "question"), if yes(q, "multiSelect") { " (pick any)" } else { "" }));
        let context = str(q, "context");
        if !context.is_empty() {
            out.push(format!("   Details: {}", context.replace('\n', "\n   ")));
        }
        for o in q.get("options").and_then(Value::as_array).into_iter().flatten() {
            let says = str(o, "description");
            out.push(format!(
                "   - {}{}{}{}",
                str(o, "label"),
                if yes(o, "recommended") { " (recommended)" } else { "" },
                if says.is_empty() { String::new() } else { format!(": {}", says.replace('\n', " ")) },
                if str(o, "mockup").is_empty() { "" } else { " [has a preview]" }
            ));
        }
    }
    Some(out.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::family::tests::{board, tk};

    fn form() -> Value {
        json!({ "openQuestions": 2, "openFormId": "f2", "openForm": [
            { "question": "Which cover?", "options": [{ "label": "Pink", "recommended": true, "mockup": "a.html" }, { "label": "Green", "description": "Calmer" }] },
            { "question": "Which boxes?", "context": "Three sizes", "multiSelect": true, "options": [{ "label": "Small" }, { "label": "Large" }] },
        ] })
    }
    fn of(t: &Value, s: &Value, a: Value, running: bool) -> Value {
        let l = board(vec![]);
        answer_of(&l, &tk(t.clone()), &a, &|_| Some(s.clone()), &|_| running)
    }

    #[test]
    fn a_form_comes_whole_and_words_get_a_box() {
        let t = json!({ "id": "a", "status": "review", "outcome": "needs_input", "sessionId": "s", "runEndedAt": "E" });
        let asks = json!({ "kind": "questions", "label": "Answer 2 questions" });
        let got = of(&t, &form(), asks.clone(), false);
        assert_eq!((got["ticketId"].as_str(), got["id"].as_str(), got["form"]["key"].as_str()), (Some("a"), Some("f2"), Some("f2")));
        assert_eq!(got["form"]["questions"], form()["openForm"]);
        assert_eq!(of(&t, &form(), asks.clone(), true), Value::Null);
        let said = json!({ "lastMessage": { "role": "assistant", "at": "T" } });
        let words = of(&t, &said, json!({ "kind": "questions", "label": "Needs your answer" }), false);
        assert_eq!(words, json!({ "ticketId": "a", "id": "words:T/E", "form": null }));
        assert_eq!(of(&t, &said, json!({ "kind": "blocked", "label": "Blocked" }), false)["id"], "words:T/E");
        // These need the ticket itself.
        for (kind, label) in [("questions", "Send to Mei Ling?"), ("questions", "Add keys"), ("questions", "Connect a service"), ("proposal", "Review proposal"), ("blocked", "Plan stuck"), ("limit", "Limit hit"), ("review", "Ready for review"), ("huddle", "Huddle asks to close")] {
            assert_eq!(of(&t, &said, json!({ "kind": kind, "label": label }), false), Value::Null, "{label}");
        }
        assert_eq!(of(&t, &said, json!({ "kind": "questions", "label": "Cart asks a question", "step": "questions" }), false), Value::Null);
        // A message on its way: nothing is asked any more.
        let mut sent = t.clone();
        sent["queued"] = json!([{ "text": "My answers:" }]);
        assert_eq!(of(&sent, &form(), asks, false), Value::Null);
    }

    #[test]
    fn a_tasks_question_is_answered_in_the_task() {
        let main = json!({ "id": "m", "status": "review", "main": true });
        let task = tk(json!({ "id": "k", "status": "review", "tool": true, "parentId": "m", "outcome": "needs_input", "sessionId": "s" }));
        let l = board(vec![main.clone(), task.json.clone().into()]);
        let a = json!({ "kind": "questions", "label": "Cart asks a question", "step": "questions", "stepId": "k" });
        let got = answer_of(&l, &tk(main), &a, &|t| (t.id == "k").then(form), &|_| false);
        assert_eq!((got["ticketId"].as_str(), got["id"].as_str()), (Some("k"), Some("f2")));
    }

    #[test]
    fn a_form_asked_again_keeps_the_place_of_its_picks() {
        let mut s = form();
        s["openFormRow"] = json!(["f0", "f1", "f2"]);
        let t = |closed: Value| tk(json!({ "id": "a", "sessionId": "s", "closedForms": closed }));
        assert_eq!(form_key(&t(json!({})), &s).as_deref(), Some("f0"));
        assert_eq!(form_key(&t(json!({ "f0": { "sessionId": "s" } })), &s).as_deref(), Some("f1"));
    }

    #[test]
    fn a_form_in_words_has_every_question_and_choice() {
        let t = tk(json!({ "id": "a", "status": "review" }));
        assert_eq!(
            form_text(&t, Some(&form())).unwrap(),
            "Open question form, waiting for the user (2 questions):\n1. Which cover?\n   - Pink (recommended) [has a preview]\n   - Green: Calmer\n2. Which boxes? (pick any)\n   Details: Three sizes\n   - Small\n   - Large"
        );
        assert_eq!(form_text(&t, Some(&json!({ "openForm": [] }))), None);
    }
}

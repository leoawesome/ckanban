//! What the user can answer without opening the ticket (the Chat page's `answer`): the open questions form with every
//! question and choice, or a box for words when the ticket asked in words, or stopped and goes on after a reply. All of
//! it is in memory. A message that waits for Send, a key, a connection or a card has no answer here: those need the ticket.
//! `buttons` are the quick buttons the ticket's own chat shows at that moment.

use std::collections::HashSet;

use serde_json::{Value, json};

use ckanban_core::jsnum::truthy;

use super::attention::{card_waiting, form_waiting, next_check, plan_written, proposal_pending};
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

/// What a tap that names its question (`answers`) gets when the ticket has moved on since: it does nothing.
pub fn moved_on(t: &Tk, s: Option<&Value>, running: bool, asked: Option<&str>) -> Option<(u16, String)> {
    let asked = asked?;
    (question_id(t, s, running).as_deref() != Some(asked)).then(|| (409, "The ticket has moved on, so this tap did nothing.".into()))
}

/// Whether a suggested reply is exactly `words`, whatever its case and end.
fn says(text: &str, words: &str) -> bool {
    text.trim().trim_end_matches(['.', '!']).eq_ignore_ascii_case(words)
}

fn says_start(text: &str) -> bool {
    says(text, "start work")
}

/// Whether the ticket offers Start work of its own now (`offersStart` in `web/src/features/ticket/TicketDrawer.tsx`), and
/// no plan waits that the user has to read first.
fn may_start(list: &BoardList, t: &Tk, s: Option<&Value>, running: &dyn Fn(&str) -> bool) -> bool {
    t.status == "planning"
        && !t.tool
        && !t.outcome_is("stopped")
        && !t.outcome_is("failed")
        && !t.is("ticketPaused")
        && !matches!(t.plan_state(), Some("running" | "finishing" | "paused" | "stuck" | "done"))
        && !list.direct_tasks(&t.id).any(|k| running(&k.id))
        && !proposal_pending(t, s)
}

/// The quick buttons of a question asked in words, the main one first: `{do: "start", oneSession?}`, `{do: "retry"}` after a
/// failed run, and `{do: "say", text}` for each reply the teammate suggests. `start`: what `may_start` says.
fn quick(t: &Tk, s: Option<&Value>, kind: &str, start: bool) -> Value {
    let get = |k: &str| s.and_then(|s| s.get(k));
    let cut = t.get("interrupted").is_some_and(|i| truthy(i.get("partial")));
    let mut replies: Vec<&str> = get("replies").filter(|_| !cut).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    let mut out = vec![];
    if kind == "failed" {
        out.push(json!({ "do": "retry" }));
    } else if start {
        // Under other suggested answers the next step is an answer, as in the ticket. So it is when the ticket comes back
        // by itself, or has a question from before its last check: then only a plan its newest card wrote starts here.
        let older = || kind == "reply" && replies.is_empty() && next_check(t).is_none() && !t.is(crate::families::plan::ASKED_IN_WORDS);
        let plan = plan_written(t) && (truthy(get("pendingProposal")) || older());
        if plan || replies.iter().any(|x| says_start(x)) {
            let mut b = json!({ "do": "start" });
            if get("smallJob") == Some(&Value::Bool(true)) {
                b["oneSession"] = true.into();
            }
            out.push(b);
            // "go ahead" starts the work too (`PLANNING_GO_AHEAD_RULE`), so beside the button it is a second one for the same.
            replies.retain(|x| !says_start(x) && !says(x, "go ahead"));
        }
    }
    if proposal_pending(t, s) {
        replies.retain(|x| !says_start(x));
    }
    out.extend(replies.iter().map(|x| json!({ "do": "say", "text": x })));
    out.into()
}

/// Whether the row of such an answer (`answer_of`) offers Start work: a plan waits for the user.
pub fn offers_start(answer: &Value) -> bool {
    answer["buttons"].as_array().into_iter().flatten().any(|b| b["do"] == "start")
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

/// `{ticketId, id, form, buttons, words?}` or null; `words: false`: only its button, there is nothing to write. `attention`: the ticket's own; a task's question is answered in the task's chat.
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
    // Its one button does what the ticket's does.
    let alone = match (s("step"), s("kind"), s("label")) {
        (None, Some("blocked"), Some("Done check failed")) => Some("check"),
        (None, Some("limit"), _) => Some("tryNow"),
        // A card to read first (a delete card may be of a schedule that is gone, so it doesn't count): the ticket opens at it.
        (None, Some(k), _) if words && k != "failed" && card_waiting(to, own.as_ref(), Some(&HashSet::new())).is_some() => Some("open"),
        _ => None,
    };
    if !form && !words && alone.is_none() || send_cards::waiting_key(&to.json).is_some() || step.is_some() && !form && super::attention::box_waiting(to, own.as_ref(), &Default::default()).is_some() {
        return Value::Null;
    }
    let Some(id) = question_id(to, own.as_ref(), running(&to.id)) else { return Value::Null };
    let form = match own.as_ref().filter(|_| form) {
        Some(o) => json!({ "key": form_key(to, o), "questions": o.get("openForm") }),
        None => Value::Null,
    };
    if let Some(what) = alone {
        return json!({ "ticketId": to.id, "id": id, "form": null, "words": false, "buttons": [{ "do": what }] });
    }
    let buttons = if form.is_null() { quick(to, own.as_ref(), s("kind").unwrap_or(""), step.is_none() && may_start(list, to, own.as_ref(), running)) } else { json!([]) };
    json!({ "ticketId": to.id, "id": id, "form": form, "buttons": buttons })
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
        assert_eq!(words, json!({ "ticketId": "a", "id": "words:T/E", "form": null, "buttons": [] }));
        assert_eq!(of(&t, &said, json!({ "kind": "blocked", "label": "Blocked" }), false)["id"], "words:T/E");
        // These need the ticket itself.
        for (kind, label) in [("questions", "Send to Mei Ling?"), ("questions", "Add keys"), ("questions", "Connect a service"), ("proposal", "Review proposal"), ("blocked", "Plan stuck"), ("review", "Ready for review"), ("huddle", "Huddle asks to close")] {
            assert_eq!(of(&t, &said, json!({ "kind": kind, "label": label }), false), Value::Null, "{label}");
        }
        assert_eq!(of(&t, &said, json!({ "kind": "questions", "label": "Cart asks a question", "step": "questions" }), false), Value::Null);
        // A message on its way: nothing is asked any more.
        let mut sent = t.clone();
        sent["queued"] = json!([{ "text": "My answers:" }]);
        assert_eq!(of(&sent, &form(), asks, false), Value::Null);
    }

    /// What the ticket's own chat offers at that moment, in the row: `reply` as the last message's buttons.
    fn buttons(t: Value, reply: Value, kind: &str, label: &str) -> Value {
        let mut s = json!({ "lastMessage": { "role": "assistant", "at": "T" } });
        s.as_object_mut().unwrap().extend(reply.as_object().unwrap().clone());
        of(&t, &s, json!({ "kind": kind, "label": label }), false)["buttons"].clone()
    }
    fn say(text: &str) -> Value {
        json!({ "do": "say", "text": text })
    }

    #[test]
    fn a_planned_ticket_starts_from_its_row() {
        let planned = || json!({ "id": "a", "status": "planning", "sessionId": "s", "cardWrite": { "uuid": "p1", "before": { "title": "x", "body": "" } } });
        let card = |more: Value| {
            let mut v = json!({ "pendingProposal": { "title": "a" }, "pendingProposalId": "p1" });
            v.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            v
        };
        // The suggested reply and the card's button are one.
        let both = card(json!({ "replies": ["Start work", "Change something first"] }));
        assert_eq!(buttons(planned(), both.clone(), "reply", "New reply"), json!([{ "do": "start" }, say("Change something first")]));
        assert_eq!(buttons(planned(), card(json!({ "smallJob": true })), "reply", "New reply"), json!([{ "do": "start", "oneSession": true }]));
        // One button for one thing.
        for go in ["go ahead", "Go ahead.", " Go ahead! "] {
            let got = buttons(planned(), card(json!({ "replies": [go, "Heading even smaller"] })), "reply", "New reply");
            assert_eq!(got, json!([{ "do": "start" }, say("Heading even smaller")]), "{go}");
        }
        let blue = card(json!({ "replies": ["Go ahead with blue", "Heading even smaller"] }));
        assert_eq!(buttons(planned(), blue, "reply", "New reply"), json!([{ "do": "start" }, say("Go ahead with blue"), say("Heading even smaller")]));
        // The plan from an earlier reply: Start work waits while this one has answers of its own.
        assert_eq!(buttons(planned(), json!({}), "reply", "New reply"), json!([{ "do": "start" }]));
        assert_eq!(buttons(planned(), json!({ "replies": ["Blue", "Red"] }), "reply", "New reply"), json!([say("Blue"), say("Red")]));
        // Its next check comes by itself, or a question from before the last check waits: an old plan isn't the next step.
        for (k, v) in [("followUp", json!({ "dueAt": "D" })), ("askedInWords", json!("Which size?"))] {
            let mut t = planned();
            t[k] = v;
            assert_eq!(buttons(t.clone(), json!({}), "reply", "New reply"), json!([]), "{k}");
            assert_eq!(buttons(t, card(json!({})), "reply", "New reply"), json!([{ "do": "start" }]), "{k}");
        }
        // It asks in words: the answer comes first.
        assert_eq!(buttons(planned(), json!({}), "questions", "Needs your answer"), json!([]));
        // No plan in the ticket, and the teammate doesn't offer it.
        let bare = || json!({ "id": "a", "status": "planning", "sessionId": "s" });
        assert_eq!(buttons(bare(), json!({}), "reply", "New reply"), json!([]));
        assert_eq!(buttons(bare(), json!({ "replies": ["start work."] }), "reply", "New reply"), json!([{ "do": "start" }]));
        assert!(offers_start(&json!({ "buttons": buttons(planned(), both.clone(), "reply", "New reply") })));
        assert!(!offers_start(&json!({ "buttons": [say("Start work")] })) && !offers_start(&Value::Null));
        // Outside Planning the words are only words.
        let mut review = planned();
        review["status"] = "review".into();
        assert_eq!(buttons(review, both.clone(), "questions", "Needs your answer"), json!([say("Start work"), say("Change something first")]));
        // Without Start work beside it "go ahead" stays: in Review, and in Planning without a plan.
        let go = json!({ "replies": ["go ahead", "Heading even smaller"] });
        let whole = json!([say("go ahead"), say("Heading even smaller")]);
        let mut review = planned();
        review["status"] = "review".into();
        assert_eq!(buttons(review, card(go.clone()), "questions", "Needs your answer"), whole);
        assert_eq!(buttons(bare(), go, "reply", "New reply"), whole);
        // A plan the user has to read first: no yes to it from here.
        let mut edited = planned();
        edited["cardWrite"] = json!({ "skipped": { "uuid": "p1", "why": "edited" } });
        edited["title"] = "b".into();
        assert_eq!(buttons(edited.clone(), both.clone(), "questions", "Needs your answer"), json!([{ "do": "open" }]));
        assert_eq!(buttons(edited, both.clone(), "blocked", "Blocked"), json!([{ "do": "open" }]));
        // A running plan, a task and a stopped ticket don't start here.
        for (k, v) in [("plan", json!({ "state": "stuck" })), ("tool", json!(true)), ("outcome", json!("stopped"))] {
            let mut t = planned();
            t[k] = v;
            assert_eq!(buttons(t, card(json!({})), "reply", "New reply"), json!([]), "{k}");
        }
        // A reply that was cut off has no buttons, as in the ticket.
        let mut cut = planned();
        cut["interrupted"] = json!({ "partial": "I w" });
        assert_eq!(buttons(cut, both, "reply", "New reply"), json!([{ "do": "start" }]));
    }

    #[test]
    fn a_stopped_ticket_has_its_own_button() {
        let t = |more: Value| {
            let mut v = json!({ "id": "a", "status": "review", "sessionId": "s" });
            v.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            v
        };
        assert_eq!(buttons(t(json!({ "outcome": "failed", "error": "Boom" })), json!({}), "failed", "Run failed"), json!([{ "do": "retry" }]));
        assert_eq!(buttons(t(json!({ "outcome": "blocked" })), json!({ "replies": ["Go on without it"] }), "blocked", "Blocked"), json!([say("Go on without it")]));
        let s = json!({ "lastMessage": { "role": "assistant", "at": "T" } });
        // Nothing to write to these: the button alone.
        for (kind, label, what) in [("blocked", "Done check failed", "check"), ("limit", "Limit hit", "tryNow")] {
            let got = of(&t(json!({})), &s, json!({ "kind": kind, "label": label }), false);
            assert_eq!((&got["words"], &got["buttons"]), (&json!(false), &json!([{ "do": what }])), "{label}");
            assert_eq!(of(&t(json!({})), &s, json!({ "kind": kind, "label": label, "step": kind }), false), Value::Null, "{label}");
        }
    }

    #[test]
    fn a_tap_counts_only_for_its_own_question() {
        let t = tk(json!({ "id": "a", "status": "planning", "sessionId": "s", "runEndedAt": "E" }));
        let s = json!({ "lastMessage": { "role": "assistant", "at": "T" } });
        assert_eq!(moved_on(&t, Some(&s), false, Some("words:T/E")), None);
        assert_eq!(moved_on(&t, Some(&s), false, None), None);
        for (running, asked) in [(true, "words:T/E"), (false, "words:S/E")] {
            assert_eq!(moved_on(&t, Some(&s), running, Some(asked)).unwrap().0, 409);
        }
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

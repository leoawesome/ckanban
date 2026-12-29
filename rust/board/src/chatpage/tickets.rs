//! How a ticket is now, in the few words of the page, for one ticket and for all boards together. From memory (the
//! index), by the Inbox's own rules, so the page and the Inbox never say different things.

use serde_json::{Map, Value, json};

use super::ChatPage;
use crate::index::attention::next_check;
use crate::index::desk::{People, rest, rests_json};
use crate::index::recap::card_of;
use crate::index::reply_here::offers_start;
use crate::index::routes::{ask_of, last_words, result_of, said_above, said_of_plan};
use crate::index::store::BoardList;
use crate::index::ticket::Tk;
use crate::index::view::attention_of;
use crate::provider::choice::{AiInfo, offline_ais};
use crate::team::ai::ai_label;
use crate::team::people::runs_on_json;

/// The finished tickets of today the list shows at most; the counts say how many there are.
const DONE_MAX: usize = 60;

/// The page's word for what a ticket needs: `asks`, `check` or `stuck`.
pub fn state_of(attention_kind: &str) -> &'static str {
    match attention_kind {
        "review" => "check",
        "blocked" | "failed" | "limit" | "stalled" => "stuck",
        _ => "asks",
    }
}

/// Its next check, for the badge's words on the page (`followUpText.ts`): when, and what it waits for.
fn check_json(t: &Tk) -> Value {
    next_check(t).map_or(Value::Null, |f| json!({ "dueAt": f["dueAt"], "wait": f["wait"] }))
}

/// The AIs with their models' names, asked for at most once for a whole list, and only when a ticket needs them.
pub type Ais = std::cell::OnceCell<Vec<AiInfo>>;

impl ChatPage {
    /// The AIs as the board knows them already. Never waits for one to answer: until the first look at them a model
    /// other than Claude's has its plain id as its name.
    pub(super) fn ais(&self) -> Vec<AiInfo> {
        self.d.runs.ai_infos_kept().unwrap_or_else(offline_ais)
    }

    /// `runsOn` of a ticket that runs on something else than its teammate; null for all others.
    fn runs_on(&self, list: &BoardList, t: &Tk, profile: &Map<String, Value>, people: &People, ais: &Ais) -> Value {
        let Some(r) = people.runs_apart(list, t, profile) else { return Value::Null };
        let ais = ais.get_or_init(|| self.ais());
        // "opus" and the name of today's Opus are the same model to the user.
        if r.mate.is_some_and(|(ai, model)| ai_label(ais, ai, model.as_deref()) == ai_label(ais, &r.ai, r.model.as_deref())) {
            return Value::Null;
        }
        runs_on_json(ais, &r.ai, r.model.as_deref(), r.effort.as_deref())
    }

    /// What the user can answer in place (`index::reply_here`).
    fn answer_here(&self, board: &str, list: &BoardList, t: &Tk, attention: &Value) -> Value {
        if attention.is_null() {
            return Value::Null;
        }
        let live = &*self.d.core.reads.live;
        let session = |x: &Tk| x.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
        crate::index::reply_here::answer_of(list, t, attention, &session, &|x| live.running(board, x))
    }

    /// One ticket for the texts the teammate gets: `ask` is only what it really asks, as they call it a question.
    pub fn ticket(&self, board: &str, id: &str) -> Value {
        self.ticket_now(board, id, &Ais::new(), false)
    }

    /// One ticket as the page's row shows it: without a question `ask` has its last words, of a finished one its result,
    /// and `said` what it says above its form, or what a plan says that waits for Start work.
    pub(super) fn ticket_with(&self, board: &str, id: &str, ais: &Ais) -> Value {
        self.ticket_now(board, id, ais, true)
    }

    /// `state` `gone` when it was deleted.
    fn ticket_now(&self, board: &str, id: &str, ais: &Ais, words: bool) -> Value {
        let index = &self.d.core.index;
        let list = index.list(board);
        let profile = self.data().profile(board).map(|p| p.record.0).unwrap_or_default();
        let name = profile.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(board).to_string();
        let Some(t) = list.get(id) else {
            return json!({ "board": board, "boardName": name, "id": id, "title": null, "state": "gone", "status": null, "label": null, "ask": null, "who": null, "at": null, "runsOn": null, "answer": null, "rests": null });
        };
        let live = &*self.d.core.reads.live;
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
        let (attention, snoozed) = attention_of(index.root(), board, &list, t, live, session.as_ref());
        let works = || live.running(board, id) || (t.main && list.direct_tasks(id).any(|k| live.running(board, &k.id)));
        let (state, at) = match attention["kind"].as_str() {
            Some(kind) => (state_of(kind), attention["since"].clone()),
            None if t.status == "done" => ("done", t.get("doneAt").cloned().unwrap_or(Value::Null)),
            // The user put it off: what it needs isn't shown until then.
            None if !snoozed.is_null() => ("snoozed", snoozed["attention"]["since"].clone()),
            None if works() => ("working", t.get("runStartedAt").cloned().unwrap_or(Value::Null)),
            None => ("waiting", t.get("updatedAt").cloned().unwrap_or(Value::Null)),
        };
        let people = index.people(board);
        let ask = ask_of(t, &attention, session.as_ref()).or_else(|| last_words(&attention, session.as_ref()).filter(|_| words));
        let ask = ask.or_else(|| result_of(t, session.as_ref()).filter(|_| words && state == "done"));
        let answer = self.answer_here(board, &list, t, &attention);
        // A task's form stands in its main ticket's row, whose last reply is about something else.
        let own_form = !answer["form"].is_null() && answer["ticketId"] == *id;
        let mut out = json!({
            "board": board, "boardName": name, "id": id, "title": t.title, "state": state, "status": t.status,
            "label": attention["label"], "ask": ask,
            "who": people.sits(&list, t, &profile), "at": at, "runsOn": self.runs_on(&list, t, &profile, &people, ais),
            "answer": answer,
            "rests": rests_json(&list, t, &attention, &|id| live.running(board, id)),
        });
        if state == "snoozed" {
            out["snoozedUntil"] = snoozed["until"].clone();
        }
        if state == "asks" {
            self.add_asker(&mut out, &people);
        }
        if words && let Some(e) = self.record().ok().and_then(|r| r.get(&(board.to_string(), id.to_string())).cloned()) {
            out["by"] = e.at.bot.into();
            out["byAt"] = e.since.into();
        }
        if state == "waiting" {
            out["followUp"] = check_json(t);
        }
        if words {
            let plan = t.status == "planning" && out["answer"]["form"].is_null() && offers_start(&out["answer"]);
            out["said"] = json!(if state == "snoozed" { None } else if plan { said_of_plan(session.as_ref()) } else { said_above(t, session.as_ref()).filter(|_| own_form) });
        }
        out
    }

    /// `asksIn`: the teammate in whose chat its question stands (`desk.rs`). `whoName`: who asks, when that isn't the one at
    /// the desk, who then has no chat here.
    fn add_asker(&self, v: &mut Value, people: &People) {
        let asks_in = v["board"].as_str().zip(v["id"].as_str()).and_then(|(b, id)| self.asks_in(b, id));
        let who = v["who"].as_str().unwrap_or("").to_string();
        if asks_in.as_ref().is_some_and(|b| *b != who) {
            v["whoName"] = json!(people.label_of(&who));
        }
        v["asksIn"] = json!(asks_in);
    }

    /// `GET /api/chat-page/tickets`: every board's tickets that need the user, are ready to check or work now, the
    /// ones the user snoozed (`snoozed`, with `snoozedUntil`), the ones that rest at a usage limit and go on by themselves (`waiting` with `rests`) or come
    /// back at their next check (`waiting` with `followUp`), and what was done since `since`
    /// (the page sends its own midnight).
    pub fn all_tickets(&self, since: &str) -> Value {
        let reads = &self.d.core.reads;
        let handed = self.handed();
        let mut out: Vec<Value> = Vec::new();
        let mut seen: std::collections::HashSet<(String, String)> = Default::default();
        let mut boards: std::collections::HashMap<String, (Map<String, Value>, crate::index::desk::People)> = Default::default();
        let ais = Ais::new();
        let mut row = |r: &Value, state: &str, attention: &Value, line: Value, at: Value| {
            let (Some(slug), Some(id)) = (r["profile"].as_str(), r["id"].as_str()) else { return };
            if !seen.insert((slug.into(), id.into())) {
                return;
            }
            let (profile, people) = boards.entry(slug.into()).or_insert_with(|| (self.data().profile(slug).map(|p| p.record.0).unwrap_or_default(), self.d.core.index.people(slug)));
            let list = self.d.core.index.list(slug);
            let Some(t) = list.get(id) else { return };
            let session = || t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| reads.live.session(s));
            let line = match (state, line) {
                ("done", _) => json!(result_of(t, session().as_ref())),
                (_, Value::Null) => json!(last_words(attention, session().as_ref())),
                (_, line) => line,
            };
            let mut v = json!({
                "board": slug, "boardName": r["profileName"], "id": id, "title": t.title, "state": state, "status": t.status,
                "label": attention["label"], "ask": line, "who": people.sits(&list, t, profile), "at": at, "by": handed.get(&(slug.to_string(), id.to_string())),
                "runsOn": self.runs_on(&list, t, profile, people, &ais),
                "answer": self.answer_here(slug, &list, t, attention),
                "rests": rests_json(&list, t, attention, &|id| reads.live.running(slug, id)),
            });
            if state == "snoozed" {
                v["snoozedUntil"] = r["snoozedUntil"].clone();
            }
            if state == "waiting" {
                v["followUp"] = check_json(t);
            }
            if state == "asks" {
                self.add_asker(&mut v, people);
            }
            out.push(v);
        };
        if let (_, Value::Array(rows)) = reads.inbox() {
            for r in &rows {
                let a = &r["attention"];
                if !r["snoozedUntil"].is_null() {
                    row(r, "snoozed", &Value::Null, Value::Null, a["since"].clone());
                    continue;
                }
                row(r, state_of(a["kind"].as_str().unwrap_or("")), a, r["ask"].clone(), a["since"].clone());
            }
        }
        let (status, v) = reads.since(&format!("scope=since&limit={DONE_MAX}&since={since}"));
        if status == 200 {
            for r in v["tickets"].as_array().into_iter().flatten() {
                match r["group"].as_str() {
                    Some("working") => row(r, "working", &Value::Null, r["line"].clone(), r["at"].clone()),
                    Some("finished") if r["status"] == "done" => row(r, "done", &Value::Null, Value::Null, r["at"].clone()),
                    _ => {}
                }
            }
        }
        // Last, so a ticket that stands in a group stays there.
        for p in self.data().list_profiles().unwrap_or_default() {
            let Some(slug) = p.slug() else { continue };
            let list = self.d.core.index.list(slug);
            // The desks in use, kept with the listing. A task rests on its main ticket's card.
            let rests: std::collections::BTreeSet<usize> = list.seated().iter().filter(|&&i| rest(list.at(i)).is_some_and(|r| r.1)).filter_map(|&i| card_of(&list, i)).collect();
            // Those that come back by themselves are kept with the listing too: no look at the whole board.
            let checks: std::collections::BTreeSet<usize> = list.checks().iter().copied().collect();
            for (i, t) in rests.union(&checks).map(|&i| (i, list.at(i))) {
                let works = || reads.live.running(slug, &t.id) || (t.main && list.direct_tasks(&t.id).any(|k| reads.live.running(slug, &k.id)));
                let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| reads.live.session(s));
                let (attention, snoozed) = attention_of(self.d.core.index.root(), slug, &list, t, &*reads.live, session.as_ref());
                // What it asks was put off: it isn't in the list, as in the Inbox.
                let waits = || checks.contains(&i) && !works() || !rests_json(&list, t, &attention, &|id| reads.live.running(slug, id)).is_null();
                if !attention.is_null() || !snoozed.is_null() || !waits() {
                    continue;
                }
                let r = json!({ "profile": slug, "profileName": p.name(), "id": t.id });
                row(&r, "waiting", &Value::Null, Value::Null, t.get("updatedAt").cloned().unwrap_or(Value::Null));
            }
        }
        json!({ "tickets": out })
    }
}

use super::*;
use crate::index::{
    recap::{card_of, ended_at},
    ticket::Tk,
};
use std::sync::Weak;

#[derive(Default)]
pub(super) struct Cards {
    snapshot: Weak<BoardList>,
    rows: BTreeMap<Position, (usize, usize)>,
    look: BTreeMap<Position, (usize, usize)>,
    scheduled: BTreeMap<Position, (usize, usize)>,
    pub(super) covered: BTreeSet<String>,
}

fn worked(t: &Tk) -> bool {
    t.is("runEndedAt") || t.is("lastRunAt") || t.is("started") || t.is("outcome") || t.is("runCount")
}
fn look(t: &Tk) -> Option<(&str, &str)> {
    if let Some(id) = t.get("lookRound").and_then(|v| v["bot"].as_str()) {
        return Some((id, "round"));
    }
    let v = &t.get("startedBy")?["look"];
    Some((v["bot"].as_str()?, if v["how"] == "continued" { "continued" } else { "started" }))
}
fn schedule(t: &Tk) -> Option<(&'static str, &str)> {
    t.s("scheduleId").map(|id| ("schedule", id)).or_else(|| t.s("jobId").map(|id| ("job", id)))
}
fn outcome(t: &Tk) -> &'static str {
    match t.s("outcome") {
        Some("failed") => "failed",
        Some("stopped") => "stopped",
        _ if t.status == "done" => "finished",
        Some("needs_input") => "asked",
        Some("blocked") => "blocked",
        Some("limit") => "limit",
        _ => "finished",
    }
}

impl History {
    /// A board publishes a new immutable listing on change. Reuse the order and membership until then.
    pub(super) fn cards(&self, b: &str, list: Option<&Arc<BoardList>>) -> Arc<Cards> {
        let Some(l) = list else { return Arc::default() };
        if let Some(c) = self.cards.lock().get(b)
            && c.snapshot.ptr_eq(&Arc::downgrade(l))
        {
            return c.clone();
        }
        let mut cards = Cards { snapshot: Arc::downgrade(l), ..Default::default() };
        let mut latest = HashMap::new();
        for (i, t) in l.tickets.iter().enumerate() {
            if !worked(t) {
                continue;
            }
            let Some(at) = utc(&ended_at(t)) else { continue };
            let Some(c) = card_of(l, i) else { continue };
            cards.covered.insert(t.id.clone());
            let entry = latest.entry(c).or_insert((String::new(), i));
            if at > entry.0 || (at == entry.0 && i == c) {
                *entry = (at, i);
            }
        }
        for (c, (at, i)) in latest {
            let card = l.at(c);
            cards.covered.insert(card.id.clone());
            let pos = (at, format!("ticket:{b}/{}", card.id));
            if look(card).is_some() {
                cards.look.insert(pos.clone(), (c, i));
            } else if schedule(card).is_some() {
                cards.scheduled.insert(pos.clone(), (c, i));
            }
            cards.rows.insert(pos, (c, i));
        }
        let cards = Arc::new(cards);
        self.cards.lock().insert(b.into(), cards.clone());
        cards
    }
}
impl Page<'_> {
    pub(super) fn tickets(&mut self) {
        for slug in self.boards.keys().cloned().collect::<Vec<_>>() {
            let cards = self.boards[&slug].cards.clone();
            let rows = match self.kind.as_deref() {
                Some("look") => &cards.look,
                Some("scheduled") => &cards.scheduled,
                _ => &cards.rows,
            };
            for (p, &(c, i)) in rows.range(..self.before.clone()).rev().take(self.limit + 1) {
                self.add(p.clone(), Pick::Ticket(slug.clone(), c, i));
            }
        }
    }
    pub(super) fn ticket_who(&self, b: &str, list: &BoardList, t: &Tk, sender: Option<&str>) -> Value {
        // The conversation can predate both provider settings and the current roster.
        let ai = crate::provider::conversation_provider(&t.json).unwrap_or_else(|| crate::index::desk::ai_of(list, t, &self.boards[b].profile));
        self.who(b, sender.or_else(|| t.s("teammate")), Some(ai))
    }

    pub(super) fn ticket(&self, b: &str, c: usize, i: usize) -> Value {
        let l = self.boards[b].list.as_ref().unwrap();
        let (card, t) = (l.at(c), l.at(i));
        let text: String = self.reads.finished_line(b, t).chars().take(300).collect();
        let mut row = json!({"kinds":["finished"],"board":b,"title":card.title,"text":text,"outcome":outcome(t),
            "who":self.ticket_who(b,l,t,None),
            "open":{"to":"ticket","id":card.id,"board":b}});
        if c != i {
            row["via"] = json!({"id":t.id,"title":t.title});
        }
        if let Some((bot, how)) = look(card) {
            row["kinds"] = json!(["finished", "look"]);
            let name = self.boards[b].people.who.as_ref().and_then(|w| w.get(bot)).and_then(|r| r.get("handle"));
            row["origin"] = json!({"kind":"look","bot":bot,"name":name,"how":how});
        } else if let Some((kind, id)) = schedule(card) {
            let d = DataDir::new(self.reads.index.root());
            let path = if kind == "schedule" { d.schedule(b, id) } else { d.job(b, id) };
            let source = path.and_then(|p| ckanban_core::datafile::read_json(&p).ok().flatten()).unwrap_or_default();
            row["kinds"] = json!(["finished", "scheduled"]);
            row["origin"] = json!({"kind":kind,"id":id,"name":source["name"]});
        }
        row
    }
}
